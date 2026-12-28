import type {
  BrowserPolicyModel, CapabilityManifest, ContentDiscriminator, ContentScoreInput, ContentScoreResult,
  PolicyPlanInput, PolicyPlanResult, RiskAssessInput, RiskAssessResult, RiskDiscriminator, RiskState
} from '../../core/options.js';

const AI_SLOP_MARKERS = [
  'delve', 'tapestry', "in today's fast-paced", 'landscape of', 'game-changer',
  'moreover, it is crucial', 'underscore the importance', 'notable milestone', 'testament to'
];
const OTP_HINT = /one[- ]?time|verification code|confirm your identity|\u9a8c\u8bc1\u7801|auth_code|otp/i;
const CAPTCHA_HINT = /verify you are human|are you a robot|turnstile|hcaptcha|recaptcha|geetest|\u4eba\u673a\u9a8c\u8bc1|\u5b89\u5168\u9a8c\u8bc1/i;
const SOFT_BLOCK_HINT = /too many requests|rate limit|temporarily locked|unusual activity|try again later|\u64cd\u4f5c\u8fc7\u4e8e\u9891\u7e41|\u8bf7\u7a0d\u540e\u518d\u8bd5/i;
const SHADOWBAN_HINT = /account suspended|visibility limited|search ban|account restricted|\u8d26\u53f7\u5df2\u88ab\u5c01\u7981|\u8d26\u53f7\u5f02\u5e38/i;

export class ContentDiscriminatorHeuristic implements ContentDiscriminator {
  readonly manifest: CapabilityManifest = {
    id: 'discriminator.content.heuristic', version: '1.0.0', kind: 'discriminator',
    runtime: 'node', dataEgress: 'local-only',
    description: 'Heuristic small-model baseline checking content quality, AI-slop markers, and topical relevance'
  };

  scoreContent(input: ContentScoreInput): ContentScoreResult {
    const text = (input.text ?? '').trim();
    const reasons: string[] = [], { minLength } = input, short = text.length < (minLength ?? 12);
    if (short) reasons.push('content too short');
    const lower = text.toLowerCase();
    const slopHits = AI_SLOP_MARKERS.filter(m => lower.includes(m));
    if (slopHits.length) reasons.push(`ai-slop markers: ${slopHits.slice(0, 3).join(', ')}`);
    const hashtags = (text.match(/#\S+/g) ?? []).length;
    if (hashtags > 4) reasons.push(`excessive hashtags (${hashtags})`);
    const urls = (text.match(/https?:\/\//gi) ?? []).length;
    if (urls > 2) reasons.push(`excessive links (${urls})`);
    const quality = Math.max(0, Math.min(1, (text.length >= 24 || minLength !== undefined && !short ? 0.88 : text.length / 28) - urls * 0.12 - (hashtags > 4 ? 0.25 : 0)));
    const humanLikeness = Math.max(0, Math.min(1, 0.92 - slopHits.length * 0.28 - (hashtags > 4 ? 0.2 : 0)));
    let relevance = 0.85;
    if (input.topic?.trim()) {
      const terms = input.topic.toLowerCase().split(/[\s,]+/).filter(Boolean);
      const matched = terms.filter(t => lower.includes(t) || (input.title ?? '').toLowerCase().includes(t));
      relevance = terms.length ? Math.min(1, 0.25 + (matched.length / terms.length) * 0.75) : 0.85;
      if (relevance < 0.45) reasons.push('low topical relevance');
    }
    const minScore = Math.min(quality, humanLikeness, relevance);
    return { quality: round2(quality), humanLikeness: round2(humanLikeness), relevance: round2(relevance), allowAction: minScore >= 0.45 && !short, reasons };
  }

  async invoke(input: ContentScoreInput): Promise<ContentScoreResult> { return this.scoreContent(input); }
}

export class RiskDiscriminatorHeuristic implements RiskDiscriminator {
  readonly manifest: CapabilityManifest = {
    id: 'discriminator.risk.heuristic', version: '1.0.0', kind: 'discriminator',
    runtime: 'node', dataEgress: 'local-only',
    description: 'Heuristic risk discriminator separating benign OTP checks from CAPTCHAs, rate-limits, and shadowbans'
  };

  assessRisk(input: RiskAssessInput): RiskAssessResult {
    const signals: string[] = [];
    const blob = `${input.title ?? ''}\n${(input.text ?? '').slice(0, 8000)}`;
    let state: RiskState = 'clean';
    let confidence = 0.9;
    if (input.challengeKind && input.challengeKind !== 'none') {
      state = 'captcha'; confidence = 0.96; signals.push(`challengeKind=${input.challengeKind}`);
    } else if (CAPTCHA_HINT.test(blob)) {
      state = 'captcha'; confidence = 0.9; signals.push('captcha signal matched');
    } else if (SHADOWBAN_HINT.test(blob)) {
      state = 'shadowban'; confidence = 0.88; signals.push('shadowban/suspension signal matched');
    } else if (input.httpStatus === 429 || input.httpStatus === 403 || SOFT_BLOCK_HINT.test(blob)) {
      state = 'soft_block'; confidence = input.httpStatus ? 0.94 : 0.82;
      signals.push(input.httpStatus ? `http ${input.httpStatus}` : 'rate-limit text matched');
    } else if (OTP_HINT.test(blob) && !CAPTCHA_HINT.test(blob)) {
      state = 'otp_verification'; confidence = 0.85; signals.push('email/sms otp verification');
    } else if (input.authState === 'logged_out') {
      state = 'soft_block'; confidence = 0.85; signals.push('session logged_out');
    }
    const haltWrites = state === 'captcha' || state === 'soft_block' || state === 'shadowban';
    return { state, confidence, haltWrites, signals };
  }

  async invoke(input: RiskAssessInput): Promise<RiskAssessResult> { return this.assessRisk(input); }
}

export class DeclarativePolicyBaseline implements BrowserPolicyModel {
  readonly manifest: CapabilityManifest = {
    id: 'policy.browser.declarative', version: '1.0.0', kind: 'policy',
    runtime: 'node', dataEgress: 'local-only',
    description: 'Declarative fast-path browser policy for routine UI actions with cloud escalation fallback'
  };

  planSteps(input: PolicyPlanInput): PolicyPlanResult {
    const minConf = input.minConfidence ?? 0.7;
    const goal = (input.goal ?? '').toLowerCase();
    const lines = (input.snapshotText ?? '').split('\n');
    const findRef = (roleRe: RegExp, labelRe: RegExp) => {
      for (const line of lines) {
        const refMatch = /\b(e\d+)\b/.exec(line);
        if (refMatch && roleRe.test(line) && labelRe.test(line)) return refMatch[1];
      }
      return undefined;
    };
    const steps: Array<Record<string, unknown>> = [];
    let confidence = 0.25;
    let rationale = 'Complex or ambiguous UI goal; escalating to frontier planner.';
    if (/dismiss|accept cookie|close modal|\u5173\u95ed\u5f39\u7a97|\u540c\u610f/.test(goal)) {
      const ref = findRef(/button|link/i, /accept|agree|close|dismiss|ok|\u5173\u95ed|\u540c\u610f|\u786e\u5b9a/i);
      if (ref) { steps.push({ kind: 'click', ref }); confidence = 0.88; rationale = `Matched modal/cookie dismiss button ${ref}`; }
    } else if (/next page|pagination|\u4e0b\u4e00\u9875/.test(goal)) {
      const ref = findRef(/button|link/i, /next|\u4e0b\u4e00\u9875|more|>/i);
      if (ref) { steps.push({ kind: 'click', ref }); confidence = 0.86; rationale = `Matched pagination control ${ref}`; }
    } else if (/search|\u641c\u7d22/.test(goal)) {
      const box = findRef(/textbox|searchbox|input/i, /search|\u641c\u7d22|query/i);
      const q = /(?:search(?: for)?|\u641c\u7d22)\s+["']?([^"'\n]{1,60})["']?/i.exec(input.goal)?.[1]?.trim();
      if (box && q) {
        steps.push({ kind: 'fill', fields: { [box]: q } }, { kind: 'press', key: 'Enter' });
        confidence = 0.84;
        rationale = `Matched search box ${box} for query "${q}"`;
      }
    }
    const maxSteps = input.maxSteps ?? 6;
    const bounded = steps.slice(0, maxSteps);
    const escalateToCloud = bounded.length === 0 || confidence < minConf;
    return { steps: escalateToCloud ? [] : bounded, confidence, escalateToCloud, rationale };
  }

  async invoke(input: PolicyPlanInput): Promise<PolicyPlanResult> { return this.planSteps(input); }
}

const round2 = (n: number) => Math.round(n * 100) / 100;
