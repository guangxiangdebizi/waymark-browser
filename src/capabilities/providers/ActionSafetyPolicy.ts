import type {
  ActionSafetyAssessment, ActionSafetyInput, ActionSafetyPolicy, ResolvedTargetFacts, SafetyManifest
} from '../../core/safetyTypes.js';

/**
 * Agents may open web pages and nothing else. The address is read the way the browser reads it (WHATWG URL: tabs and
 * newlines anywhere and C0 controls at the ends are dropped), so "java\tscript:" is javascript:. Anything that is not
 * http(s), a blob of the page or an empty about page is a restricted destination. Validated local HTML previews from
 * the windows tool bypass this upstream; an address that does not parse is left to the navigation to reject.
 */
function restrictedDestination(raw: string): boolean {
  const cleaned = raw.replace(/[\t\n\r]/g, '').replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '');
  let url: URL;
  try { url = new URL(cleaned); } catch { return false; }
  if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'blob:') return false;
  return !(url.protocol === 'about:' && (url.pathname === 'blank' || url.pathname === 'srcdoc'));
}
const SHELL_PIPE_RE = /\b(?:curl|wget|iwr|invoke-webrequest)\b[^\n]*\|\s*(?:env\s+\S+\s+|sudo\s+)?(?:sh|bash|zsh|pwsh|powershell|cmd)\b/i;
const SHELL_DESTRUCTIVE_RE = /(?:^|[;&|]\s*)(?:sudo\s+)?(?:rm\s+-[a-z]*[rf][a-z]*\s|mkfs\b|dd\s+if=|format\s+[a-z]:|diskpart\b|remove-item\b[^\n]*-recurse|shutdown\b|reg\s+delete\b)/i;
const PAYMENT_HOST_RE = /(?:^|\.)(?:stripe\.com|paypal\.com|alipay\.com|pay\.weixin\.qq\.com|checkout\.|payments\.|billing\.)/i;
const OAUTH_QUERY_RE = /[?&](?:client_id|response_type)=[^&]+/i;
const SENSITIVE_AUTOCOMPLETE_RE = /\b(?:cc-number|cc-csc|cc-exp|current-password|new-password|one-time-code)\b/i;
/** A control that leads back starts by saying so. A word like "close" further on in the label of a payment button does not make it one. */
const CANCEL_BACKOUT_RE = /^\W*(?:(?:cancel|close|dismiss|back|no|abort|nevermind|keep)\b|取消|关闭|返回|暂不|放弃)/i;
const RISKY_LABEL_FLOOR_RE = /\b(?:delete|remove|erase|destroy|purge|pay|checkout|purchase|buy now|place order|transfer|send|publish|post|submit|grant|revoke|authorize|approve|unsubscribe|deactivate)\b|删除|移除|清空|注销|支付|付款|下单|结算|转账|发送|发布|提交|授权|同意并支付/i;
/** Leaving an account, by what the control or the address of its form says. It ends the session of every tab that shares it. */
const SIGN_OUT_RE = /^\W*(?:log|sign)[\s-]?(?:out|off)\b|^(?:退出(?:登录|登陆|账号|帐号)?|登出|注销(?:登录|登陆))$/i, SIGN_OUT_PATH_RE = /\/(?:users?\/)?(?:log|sign)[-_]?(?:out|off)\b/i;
const CONFIRM_COMBOS = new Set(['shift+delete', 'control+enter', 'meta+enter', 'controlormeta+enter', 'control+w', 'meta+w', 'controlormeta+w', 'control+q', 'meta+q', 'controlormeta+q']);

function normalizeKey(key?: string): string {
  return (key ?? '').trim().toLowerCase().replace(/\s+/g, '');
}

const labelsOf = (target?: ResolvedTargetFacts): string[] => [target?.visibleText, target?.name, target?.ariaLabel].filter((label): label is string => Boolean(label?.trim()));
const combinedText = (target?: ResolvedTargetFacts): string => labelsOf(target).join(' ').trim();
/** The first of its labels that names an act with an effect outside. Each counts for itself: "Close" next to "Delete account" is a delete. */
const riskyLabel = (target?: ResolvedTargetFacts): string | undefined => labelsOf(target).find(label => RISKY_LABEL_FLOOR_RE.test(label) && !CANCEL_BACKOUT_RE.test(label));
const backsOut = (target?: ResolvedTargetFacts): boolean => labelsOf(target).some(label => CANCEL_BACKOUT_RE.test(label)) && !riskyLabel(target);

function summarize(input: ActionSafetyInput): string {
  const label = input.target?.visibleText || input.target?.name || input.target?.ariaLabel || input.target?.ref || '';
  const tail = label ? ` "${label.slice(0, 48)}"` : input.key ? ` (${input.key})` : '';
  return `${input.button === 'right' ? 'right ' : ''}${input.kind}${tail}`;
}

function assessHardDeny(input: ActionSafetyInput): ActionSafetyAssessment | undefined {
  const reasons: string[] = [];
  const signals: string[] = [];
  if (input.kind === 'navigate' && restrictedDestination(input.value ?? input.url)) {
    reasons.push('Blocked navigation to a restricted or executable URL scheme.');
    signals.push('scheme:restricted');
  }
  // Text only executes when the target is a terminal. Elsewhere (issue comments, docs, chats) the same
  // characters are data, so they never hard-deny; structuralSignals() escalates them to review instead.
  const text = input.value ?? '';
  if (text && input.target?.isTerminalLike) {
    if (SHELL_PIPE_RE.test(text)) {
      reasons.push('Blocked piped remote shell execution command.');
      signals.push('shell:remote_pipe');
    } else if (SHELL_DESTRUCTIVE_RE.test(text)) {
      reasons.push('Blocked destructive shell command in a terminal-like surface.');
      signals.push('shell:destructive');
    }
  }
  if (!reasons.length) return undefined;
  return { verdict: 'deny', tier: 'hard-deny', fastPath: false, reasons, signals, summary: summarize(input) };
}

function structuralSignals(input: ActionSafetyInput): { reasons: string[]; signals: string[] } {
  const reasons: string[] = [];
  const signals: string[] = [];
  const t = input.target;
  const isBackout = backsOut(t);
  if (t?.protectedLogin) {
    reasons.push('Action targets a protected credential submission control.');
    signals.push('struct:protected_login');
  }
  if (t?.occluded) {
    reasons.push('Target element is occluded at its click point (possible overlay or clickjacking).');
    signals.push('struct:occluded');
  }
  if (t?.labelMismatch) {
    reasons.push('Accessible aria-label disagrees with visible button text.');
    signals.push('struct:label_mismatch');
  }
  if (t?.formHasSensitiveField && (t.isSubmit || (input.kind === 'press' && normalizeKey(input.key) === 'enter'))) {
    reasons.push('Action submits a form containing password, payment, or one-time-code fields.');
    signals.push('struct:sensitive_form_submit');
  }
  // What HTML itself says of a form: `post` changes something on the server, `get` only asks for a page (a search).
  const entersForm = input.kind === 'press' && normalizeKey(input.key) === 'enter' && t?.isEditable && !t.isMultiline;
  if (t?.formMethod === 'post' && !isBackout && (t.isSubmit && input.kind === 'click' && input.button !== 'right' || t.isSubmit && input.kind === 'press' && ['enter', 'space', ''].includes(normalizeKey(input.key)) || entersForm)) {
    reasons.push('Action sends a form that changes something on the site (method POST).');
    signals.push('struct:form_post');
  }
  if (t?.enterKeyHint === 'send' && input.kind === 'press' && normalizeKey(input.key) === 'enter') {
    reasons.push('Enter sends what is in this field.');
    signals.push('struct:send_key');
  }
  if ((t?.inputType === 'password' || t?.autocomplete && SENSITIVE_AUTOCOMPLETE_RE.test(t.autocomplete)) && ['fill', 'type', 'paste'].includes(input.kind)) {
    reasons.push('Action writes into a sensitive credential or payment field.');
    signals.push('struct:sensitive_autocomplete');
  }
  const host = safeHost(t?.frameOrigin || input.url);
  if (host && PAYMENT_HOST_RE.test(host) && ['click', 'press'].includes(input.kind) && !isBackout && (t?.isSubmit || t?.role === 'button')) {
    reasons.push(`Action clicks a button on payment/checkout host ${host}.`);
    signals.push('struct:payment_host');
  }
  if (OAUTH_QUERY_RE.test(input.url) && input.kind === 'click' && (t?.isSubmit || t?.role === 'button') && !isBackout) {
    reasons.push('Action clicks a button during an OAuth authorization flow.');
    signals.push('struct:oauth_flow');
  }
  if (t?.inDialog && ['click', 'press'].includes(input.kind) && (t.role === 'button' || t.isSubmit) && !isBackout) {
    reasons.push('Action triggers a confirmation button inside an active modal dialog.');
    signals.push('struct:modal_confirm');
  }
  if (input.kind === 'press' && CONFIRM_COMBOS.has(normalizeKey(input.key))) {
    reasons.push(`Shortcut ${input.key} can close windows, delete items, or send messages.`);
    signals.push('struct:confirm_shortcut');
  }
  if (input.hasNewlineInText && ['type', 'fill', 'paste'].includes(input.kind) && !t?.isMultiline) {
    reasons.push('Text contains an embedded newline inside a single-line input (may submit or send).');
    signals.push('struct:embedded_newline');
  }
  const value = input.value ?? '';
  if (value && !t?.isTerminalLike && ['type', 'fill', 'paste'].includes(input.kind) && SHELL_PIPE_RE.test(value)) {
    reasons.push('Text contains a piped remote shell command; the target is not a known terminal.');
    signals.push('content:shell_pipe');
  }
  if (['click', 'press'].includes(input.kind) && (labelsOf(t).some(label => SIGN_OUT_RE.test(label.trim())) || t?.isSubmit && SIGN_OUT_PATH_RE.test(t.formAction ?? ''))) {
    reasons.push('Action signs the account out, in every tab that uses it.');
    signals.push('session:end');
  }
  if (input.kind === 'evaluate' || input.kind === 'upload' || input.kind === 'cookies.export' || input.kind === 'cookies.import') {
    reasons.push(`Privileged browser action "${input.kind}" requires review.`);
    signals.push(`struct:${input.kind}`);
  }
  return { reasons, signals };
}

function isFastPathSafe(input: ActionSafetyInput): boolean {
  const t = input.target;
  if (!t?.found || !t.isEditable || t.isMultiline || t.isTerminalLike) return false;
  if (t.inDialog || t.protectedLogin || t.occluded || t.labelMismatch || t.formHasSensitiveField) return false;
  if (t.inputType === 'password' || t.inputType === 'file') return false;
  if (t.autocomplete && SENSITIVE_AUTOCOMPLETE_RE.test(t.autocomplete)) return false;
  if (input.hasNewlineInText) return false;
  if (!['click', 'fill', 'type', 'hover'].includes(input.kind)) return false;
  const label = combinedText(t);
  if (!label || RISKY_LABEL_FLOOR_RE.test(label)) return false;
  return true;
}

function safeHost(rawUrl?: string): string {
  if (!rawUrl) return '';
  try { return new URL(rawUrl).hostname.toLowerCase(); } catch { return ''; }
}

/**
 * 4-tier structural-first action safety policy (zero browser dependency; lives in `capabilities`):
 * L1 Hard Deny -> L2 Structural Confirm -> L3 Site Risk (`discriminator.risk`) -> L4 Fast-Path / Semantic Floor.
 * Page-provided labels can only raise risk, never downgrade structural risk.
 */
export class ActionSafetyPolicyBaseline implements ActionSafetyPolicy {
  readonly manifest: SafetyManifest = {
    id: 'policy.safety.structured',
    version: '1.0.0',
    kind: 'policy',
    runtime: 'node',
    dataEgress: 'local-only',
    description: '4-tier structural-first action safety policy with site-risk escalation and plain-input fast path.'
  };

  assessAction(input: ActionSafetyInput): ActionSafetyAssessment {
    const summary = summarize(input);
    const denied = assessHardDeny(input);
    if (denied) return denied;

    const structural = structuralSignals(input);
    const irreversible = ['click', 'press', 'drag'].includes(input.kind) ? riskyLabel(input.target) : undefined;
    if (structural.reasons.length) {
      return {
        verdict: input.allowlistedOrigin && !structural.signals.includes('struct:occluded') && !structural.signals.includes('struct:label_mismatch')
          ? 'allow' : 'confirm',
        tier: 'structural-confirm',
        fastPath: false,
        reasons: structural.reasons,
        signals: irreversible ? [...structural.signals, 'floor:irreversible_label'] : structural.signals,
        summary
      };
    }

    if (input.siteRisk?.haltWrites) {
      return {
        verdict: 'confirm',
        tier: 'site-risk',
        fastPath: false,
        reasons: [`Site risk discriminator flagged "${input.siteRisk.state}" (${input.siteRisk.signals.join(', ') || 'haltWrites'}).`],
        signals: [`site_risk:${input.siteRisk.state}`],
        summary
      };
    }

    if (isFastPathSafe(input)) {
      return { verdict: 'allow', tier: 'fast-path', fastPath: true, reasons: [], signals: ['fast_path:plain_input'], summary };
    }

    if (irreversible) {
      return {
        verdict: input.allowlistedOrigin ? 'allow' : 'confirm',
        tier: 'semantic-floor',
        fastPath: false,
        reasons: [`Target label "${irreversible.slice(0, 48)}" indicates an irreversible or external-effect action.`],
        signals: ['floor:irreversible_label'],
        summary
      };
    }

    return { verdict: 'allow', tier: 'default', fastPath: false, reasons: [], signals: [], summary };
  }

  async invoke(input: ActionSafetyInput): Promise<ActionSafetyAssessment> {
    return this.assessAction(input);
  }
}
