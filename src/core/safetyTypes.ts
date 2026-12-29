export interface SafetyManifest { id: string; version: string; kind: 'policy'; runtime: 'node' | 'python' | 'external-process'; dataEgress: 'local-only' | 'remote'; description: string }
export interface SiteRiskSummary { state: string; confidence: number; haltWrites: boolean; signals: string[] }

/**
 * Marks a tab request whose file:// URL the windows tool already validated as a local .html preview. A Symbol key
 * cannot be sent in JSON tool arguments, so only in-process callers can set it.
 */
export const LOCAL_PREVIEW = Symbol('waymark.localPreview');

/** A privileged call with no element target, gated like an element action. */
export interface PrivilegedRequest {
  kind: 'navigate' | 'upload' | 'cookies.export' | 'cookies.import';
  url: string;
  pageId?: number;
  /** Cookie transfers: effective domains including SSO companions (empty = all sites). */
  domains?: string[];
  /** cookies.import: what is carried (#87): cookies, storage, bookmarks, history. Left out: cookies. */
  parts?: readonly string[];
  /** navigate: a validated local HTML preview opened by the windows tool. */
  localPreview?: boolean;
  /** upload: the names of the files, which a person who is asked has to know. */
  files?: string[];
}

/** What a side-effecting privileged call returns instead of running while the safety mode is dry-run. */
export interface DryRunPreview {
  ok: true;
  dryRun: true;
  kind: PrivilegedRequest['kind'] | 'evaluate';
  verdict: ActionSafetyVerdict;
  summary: string;
  reasons: string[];
  note: string;
}

export const SAFETY_MODES = ['off', 'guard', 'review-writes', 'review', 'dry-run'] as const;
export type SafetyMode = typeof SAFETY_MODES[number];

/** Signs of a page that is odd, not of an act that has an effect outside it: `review-writes` does not ask for these alone. */
const ODD_ONLY: ReadonlySet<string> = new Set(['struct:label_mismatch', 'struct:occluded', 'content:shell_pipe']);
/** Acts that leave the page as it is. */
const LOOKS: ReadonlySet<string> = new Set(['hover', 'scroll', 'copy', 'navigate']);

/**
 * Whether a mode puts a `confirm` verdict before the person. `review` asks for every one. `review-writes` asks where
 * the act may send, pay, delete, grant or hand over a secret, and where the site pushes back; it lists what it leaves
 * out, so a signal it does not know (of another policy provider) is asked about.
 */
export function asksPerson(mode: SafetyMode, kind: string, assessment: Pick<ActionSafetyAssessment, 'verdict' | 'signals'>): boolean {
  if (assessment.verdict !== 'confirm') return false;
  if (mode === 'review') return true;
  return mode === 'review-writes' && !LOOKS.has(kind) && !(assessment.signals.length && assessment.signals.every(signal => ODD_ONLY.has(signal)));
}

export interface SafetyOptions {
  /** User-owned safety gate mode: off | guard (default, zero popups) | review-writes (asks before what sends, pays, deletes or grants) | review (asks for every risk sign) | dry-run. */
  mode?: SafetyMode;
  /** Maximum time to wait for local user confirmation before fail-closed denial (default 30000 ms). */
  confirmTimeoutMs?: number;
  /** Exact origins (e.g. https://example.com) exempted from review confirmations (still subject to hard deny and drift checks). */
  allowlistOrigins?: string[];
  /** Consecutive no-progress write actions before returning a soft loop warning (default 3). */
  loopWarnAt?: number;
  /** Consecutive no-progress write actions in one document before failing with LOOP_DETECTED (default 4). */
  loopHaltAt?: number;
  /** Sliding window size of write actions tracked for oscillation detection (default 12). */
  loopWindow?: number;
  /** Number of identical state-returning A-B cycles before halting oscillation (default 3). */
  maxOscillations?: number;
}

export const DEFAULT_SAFETY: Required<SafetyOptions> = {
  mode: 'guard',
  // Long enough to take out a phone, read the text and change a word (#102), and shorter than the two minutes a caller waits.
  confirmTimeoutMs: 90_000,
  allowlistOrigins: [],
  loopWarnAt: 3,
  loopHaltAt: 4,
  loopWindow: 12,
  maxOscillations: 3
};

export type ActionSafetyVerdict = 'allow' | 'confirm' | 'deny';
export type ActionSafetyTier = 'hard-deny' | 'structural-confirm' | 'site-risk' | 'semantic-floor' | 'fast-path' | 'default';

export interface TargetBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ResolvedTargetFacts {
  found: boolean;
  /** The addressed element, when `offset` lands on another element inside it (which the other facts describe). */
  host?: Pick<ResolvedTargetFacts, 'accName' | 'stableName' | 'visibleText' | 'isEditable'>;
  ref?: string;
  /** What its row said when the caller last saw the page, and what it says now, when the page has put something else into it. */
  row?: { was: string; now: string };
  tag?: string;
  role?: string;
  inputType?: string;
  autocomplete?: string;
  name?: string;
  /** Accessible name computed the way the snapshot names refs (aria-label, labels, title, placeholder, text). */
  accName?: string;
  /** The same name without the element's own text (labels, title, placeholder, name attribute). */
  stableName?: string;
  visibleText?: string;
  ariaLabel?: string;
  labelMismatch?: boolean;
  inForm?: boolean;
  formAction?: string;
  formHasSensitiveField?: boolean;
  /** How the form is sent, `formmethod` of the button included: `post` changes something on the server, `get` only looks. */
  formMethod?: string;
  /** What the Enter key of this field does, as the page declares it to on-screen keyboards (`enterkeyhint`). */
  enterKeyHint?: string;
  isSubmit?: boolean;
  inDialog?: boolean;
  isEditable?: boolean;
  isMultiline?: boolean;
  isTerminalLike?: boolean;
  protectedLogin?: boolean;
  occluded?: boolean;
  box?: TargetBox;
  documentId?: string;
  frameOrigin?: string;
  /** Address of the document the target lives in (differs from the tab's for elements inside iframes). */
  frameUrl?: string;
  url?: string;
  nameHash?: string;
}

export interface ActionSafetyInput {
  kind: string;
  url: string;
  title?: string;
  /** click: the mouse button when the call names one. */
  button?: string;
  key?: string;
  value?: string;
  fieldsCount?: number;
  hasNewlineInText?: boolean;
  target?: ResolvedTargetFacts;
  siteRisk?: SiteRiskSummary;
  allowlistedOrigin?: boolean;
}

export interface ActionSafetyAssessment {
  verdict: ActionSafetyVerdict;
  tier: ActionSafetyTier;
  fastPath: boolean;
  reasons: string[];
  signals: string[];
  summary: string;
}

export interface ActionSafetyPolicy {
  readonly manifest: SafetyManifest;
  assessAction(input: ActionSafetyInput): ActionSafetyAssessment | Promise<ActionSafetyAssessment>;
  invoke(input: ActionSafetyInput): Promise<ActionSafetyAssessment>;
  close?(): Promise<void>;
}

export interface ConfirmRequest {
  requestId: string;
  pageId: number;
  taskId?: string;
  actionKind: string;
  summary: string;
  url: string;
  reasons: string[];
  signals: string[];
  targetBox?: TargetBox;
  targetLabel?: string;
  timeoutMs: number;
  /** What the act would send, the main text first. Shown to the person and to nobody else; never in the ledger. */
  draftPreview?: DraftField[];
}

/** One field of a draft. A field with a secret in it has a length and no text. */
export interface DraftField {
  fieldLabel: string;
  charCount: number;
  snippet: string;
  masked?: boolean;
  /** The whole text, where the person may change it before it goes. */
  text?: string;
}
/** A longer text is shown in part and cannot be edited in the confirmation. */
export const DRAFT_EDIT_LIMIT = 5000;
export const DRAFT_SNIPPET = 200;

/** Hovering the desktop pill pauses its countdown; a request still ends within this many times its limit. */
export const HOVER_ALLOWANCE = 3;

export type ConfirmDecisionKind = 'allow' | 'deny' | 'deny-takeover' | 'timeout' | 'cancelled' | 'unavailable';

export interface ConfirmDecision {
  requestId: string;
  decision: ConfirmDecisionKind;
  decidedBy: 'pill' | 'console' | 'cli' | 'http' | 'esc' | 'takeover' | 'pause' | 'timeout' | 'system';
  reason?: string;
  /** allow: what the person made of the main text of the draft. */
  editedValue?: string;
}

export interface ConfirmPort {
  isAvailable(): boolean;
  requestConfirm(req: ConfirmRequest, signal?: AbortSignal): Promise<ConfirmDecision>;
  cancelConfirm(requestId: string, reason?: string): void;
}
