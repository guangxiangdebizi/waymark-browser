/**
 * What looks like something that signs somebody in, for text that is about to be kept or handed on. The recorder of
 * traces masks the first two (TraceExporter); a profile's memory refuses all of them (src/tasks/ProfileMemory.ts).
 * To know another form, add a line here.
 */
export const AUTH_RE = /(authorization[:=]\s*bearer\s+|bearer\s+|authorization[:=]\s*|cookie[:=]\s*|[?&](?:token|code|secret|sig|auth|password|pass|pwd|apikey|api_key)=)([^\s&"';]+)/gi;
export const API_KEY_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/g;

/** `prose` is the text without the paths of addresses: those hold ids, which say nothing to who is not signed in. */
interface SecretForm { kind: string; found: (text: string, prose: string) => boolean }
const like = (pattern: RegExp) => { const once = new RegExp(pattern.source, pattern.flags.replace('g', '')); return (text: string) => once.test(text); };

/** The check digit of a payment card, so that an order number of the same length passes nine times in ten. */
const luhn = (digits: string) => [...digits].reverse().reduce((sum, digit, i) => sum + (i % 2 ? [0, 2, 4, 6, 8, 1, 3, 5, 7, 9][+digit] : +digit), 0) % 10 === 0;

const SECRET_FORMS: readonly SecretForm[] = [
  // "Bearer in" is a word in a sentence; a credential has a length.
  { kind: 'an authorization header, a cookie or a key in an address', found: text => [...text.matchAll(AUTH_RE)].some(([, , value]) => value.length >= 6 || /\d/.test(value)) },
  { kind: 'an API key', found: like(API_KEY_RE) },
  { kind: 'an API key', found: like(/\b(?:gh[pousr]_|github_pat_|glpat-|xox[abeprs]-|AKIA|ASIA|AIza|wmk_|npm_|pypi-|hf_|[rs]k_(?:live|test)_)[A-Za-z0-9_-]{12,}/) },
  { kind: 'a private key', found: like(/-----BEGIN [A-Z ]*PRIVATE KEY/) },
  { kind: 'a signed token', found: like(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/) },
  { kind: 'a password or code', found: like(/(?:pass(?:word|code|phrase|wd)?|pwd|secret|token|api[ _-]?key|\botp|\bpin|密码|口令|密钥|令牌|验证码|动态码)\s*(?:[:=：]|is|是|为)\s*["'“`]?(?=[^\s"'”`]*[\d!@#$%^&*])[^\s"'”`]{4,}/i) },
  { kind: 'a one-time code', found: like(/(?:\botp|passcode|verification code|security code|验证码|动态码|校验码)[^\d\n]{0,12}\d{4,8}(?!\d)/i) },
  { kind: 'a six-digit code', found: (_text, prose) => /(?<![\w.,-])(?:\d{6}|\d{3}[ -]\d{3})(?![ ,-]?\d)(?![.\w-]*[A-Za-z_])/.test(prose) },
  { kind: 'a card number', found: text => [...text.matchAll(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g)].some(([digits]) => luhn(digits.replace(/\D/g, ''))) },
  { kind: 'a long key or hash', found: (_text, prose) => (prose.match(/[A-Za-z0-9+/_-]{32,}/g) ?? []).some(run => /^[0-9a-f]+$/i.test(run) || (/[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run))) }
];

/** What kind of secret a text seems to hold, or undefined. Never says which part. */
export function secretIn(text: string): string | undefined {
  const prose = text.replace(/https?:\/\/[^\s?#]+/g, ' ');
  return SECRET_FORMS.find(({ found }) => found(text, prose))?.kind;
}
