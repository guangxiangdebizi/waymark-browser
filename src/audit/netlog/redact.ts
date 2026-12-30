import { createHmac, randomBytes } from 'node:crypto';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { seenSecrets } from '../../core/secrets/seenSecrets.js';

/**
 * Masking for the network record (#196). Two rules work together: a field is masked when its own name says it holds a
 * secret, read as words, so that `author` is not `auth`; and a value that was used as a secret anywhere (a cookie, a
 * header, the token of the link that opened the page) is masked wherever it appears again.
 */
const key = randomBytes(16);
/** The length and a fingerprint that holds for this run only, so that one can see that two masked values are the same. */
export const mask = (value: string): string => `***${value.length}#${createHmac('sha256', key).update(value).digest('hex').slice(0, 4)}`;

/** Always a secret. */
const SECRET_WORDS = new Set(['password', 'passwd', 'pwd', 'passcode', 'passphrase', 'secret', 'credential', 'credentials', 'cookie', 'cookies', 'otp', 'totp', 'jwt', 'bearer', 'authorization', 'cvv', 'cvc', 'apikey', 'sessionid']);
/** Two words that make one: apiKey, card_number. */
const SECRET_PAIRS = new Set(['api key', 'access key', 'private key', 'session id', 'session token', 'access token', 'refresh token', 'id token', 'auth token', 'csrf token', 'xsrf token', 'bearer token', 'card number', 'auth code', 'verification code', 'magic link']);
/** A secret when it is a longer text: a site signs and numbers other things under these names too. */
const TOKEN_WORDS = new Set(['token', 'nonce', 'signature', 'sig', 'ticket', 'auth', 'session', 'csrf', 'xsrf', 'sid', 'pass', 'code']);

const words = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).filter(Boolean);

/**
 * `sent`: from the browser. `answer`: from the site, where `code` says what went wrong. `content`: an answer someone asked
 * to keep and parse, where tokens that merely name content stay.
 */
export type Scope = 'sent' | 'answer' | 'content';

export function isSecret(name: string, value: string, scope: Scope = 'sent'): boolean {
  const parts = words(name);
  if (parts.some(word => SECRET_WORDS.has(word)) || parts.some((word, i) => i > 0 && SECRET_PAIRS.has(`${parts[i - 1]} ${word}`))) return value !== '';
  if (scope === 'content') return false;
  const tokens = parts.filter(word => TOKEN_WORDS.has(word) && (word !== 'code' || scope === 'sent'));
  // A one-time code is a run of digits or a long text; a language or a currency has a code as well.
  return tokens.length > 0 && (value.length >= 16 || /^\d{4,8}$/.test(value) || tokens.some(word => word !== 'code') && value.length >= 6);
}

/**
 * Text that may be good only once: long, with letters and digits, not words with hyphens. The id of a post or a document
 * looks the same, so it counts only in an address that is about signing in, or as a signed token (a JWT) anywhere.
 */
export const looksRandom = (part: string): boolean => part.length >= 16 && /\d/.test(part) && /[a-z]/i.test(part) && !/^[a-z0-9]+(?:-[a-z]+){2,}$/i.test(part);
const isSigned = (part: string): boolean => /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/.test(part);
const SIGN_IN_WORDS = new Set(['login', 'signin', 'logon', 'signup', 'passport', 'oauth', 'sso', 'auth', 'verify', 'magic', 'reset', 'confirm', 'activate', 'activation', 'invite', 'invitation', 'session', 'token', 'password', 'passwordless', 'recover', 'recovery', 'verification', 'validate', 'confirmation', 'onetime']);
const PAY_WORDS = new Set(['pay', 'payment', 'payments', 'checkout', 'billing', 'cashier', 'wallet']);

/** The words an address is made of: labels of its host and parts of its path. */
function addressWords(url: URL): string[] {
  return [...url.hostname.split('.').slice(0, -1), ...url.pathname.split('/')].flatMap(words);
}
const pairs = (list: string[]) => list.map((word, i) => list[i - 1] === undefined ? '' : list[i - 1] + word);
const anyOf = (list: string[], set: Set<string>) => list.some(word => set.has(word)) || pairs(list).some(word => set.has(word));

/** Sign-in, payment and passport addresses, whose answers are never kept on request (#140). */
export function isSignInOrPayment(address: string): boolean {
  try { const list = addressWords(new URL(address)); return anyOf(list, SIGN_IN_WORDS) || anyOf(list, PAY_WORDS); } catch { return true; }
}

/** `document`: the address a tab was sent to, whose path may itself be the secret (a one-time link). */
export function redactAddress(address: string, options: { document?: boolean; fragment?: string; names?: boolean } = {}): string {
  let url: URL;
  try { url = new URL(address); } catch { return scrub(address); }
  let changed = false;
  if (url.username || url.password) { seenSecrets.note(decodeURIComponent(url.password)); url.username = ''; url.password = ''; changed = true; }
  const oneTime = anyOf(addressWords(url), SIGN_IN_WORDS), secretPart = (part: string) => isSigned(part) || oneTime && looksRandom(part);
  if (options.names !== false) {
    // By hand: URLSearchParams would write every other parameter anew.
    const query = url.search.slice(1).split('&').map(pair => {
      const cut = pair.indexOf('='), name = cut < 0 ? pair : pair.slice(0, cut), value = cut < 0 ? '' : decode(pair.slice(cut + 1));
      if (!isSecret(decode(name), value)) return pair;
      seenSecrets.note(value, 12);
      changed = true;
      return `${name}=${mask(value)}`;
    }).join('&');
    if (changed && query) url.search = query;
    if (options.document) {
      const path = url.pathname.split('/').map(part => {
        if (!secretPart(part)) return part;
        seenSecrets.note(decode(part), 12);
        changed = true;
        return mask(part);
      }).join('/');
      if (path !== url.pathname) url.pathname = path;
    }
  }
  // What follows the # is never sent, but the page reads it and posts it on.
  for (const pair of (options.fragment ?? '').replace(/^#/, '').split('&')) {
    const [name, value] = pair.split(/=(.*)/s);
    if (value && isSecret(decode(name), decode(value))) seenSecrets.note(decode(value), 12);
    for (const part of pair.split(/[^A-Za-z0-9_.~+%-]+/)) if (secretPart(part)) seenSecrets.note(decode(part), 12);
  }
  return scrub(changed ? url.href.replaceAll('%23', '#') : address);
}

const decode = (text: string): string => { try { return decodeURIComponent(text.replaceAll('+', ' ')); } catch { return text; } };
export const scrub = (text: string): string => seenSecrets.scrub(text, mask);

/** `a=1; b=2` with every value masked: which cookies went out matters, their values do not. */
function redactCookie(header: string): string {
  return header.split(';').map(part => {
    const cut = part.indexOf('=');
    if (cut < 0) return part;
    const value = part.slice(cut + 1).trim();
    seenSecrets.note(value, 12);
    return `${part.slice(0, cut)}=${mask(value)}`;
  }).join(';');
}

function redactSetCookie(header: string): string {
  return header.split('\n').map(line => {
    const [first, ...rest] = line.split(';'), cut = first.indexOf('=');
    seenSecrets.note(first.slice(cut + 1).trim(), 12);
    return [`${first.slice(0, cut)}=${mask(first.slice(cut + 1))}`, ...rest].join(';');
  }).join('\n');
}

const CREDENTIAL_HEADERS = new Set(['authorization', 'proxy-authorization', 'www-authenticate-token']);
export function redactHeaders(headers: Record<string, unknown> = {}): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, raw] of Object.entries(headers)) {
    const value = String(raw), lower = name.toLowerCase();
    if (lower === 'cookie') result[name] = redactCookie(value);
    else if (lower === 'set-cookie') result[name] = redactSetCookie(value);
    else if (CREDENTIAL_HEADERS.has(lower) || !lower.startsWith('sec-') && isSecret(name, value)) {
      seenSecrets.note(value.replace(/^\S+\s+/, ''), 12);
      result[name] = mask(value);
    } else if (/^(?:referer|location|content-location|origin)$/.test(lower)) result[name] = redactAddress(value, { document: true });
    else result[name] = scrub(value);
  }
  return result;
}

function redactText(name: string, value: string, scope: Scope, depth: number): string {
  if (isSecret(name, value, scope)) { seenSecrets.note(value, 12); return mask(value); }
  // JSON is often sent as the text of a field.
  const inner = depth < 6 && /^\s*[[{]/.test(value) ? redactJson(value, scope, depth + 1) : undefined;
  return inner ?? scrub(hidesSecret(value) ? mask(value) : value);
}

/** Whether a base64 text has a known secret in it, as a token wrapped in JSON has. */
function hidesSecret(text: string): boolean {
  if (text.length < 24 || !/^[A-Za-z0-9+/_-]+=*$/.test(text)) return false;
  return seenSecrets.has(Buffer.from(text, 'base64').toString('latin1'));
}

/** A string and the colon after a name, or a number. */
const JSON_PARTS = /("[^"\\]*(?:\\.[^"\\]*)*")(\s*:)?|-?\d[\d.eE+-]*/g;
/** Masks inside the text, so that all else stays as it was written: a number of 19 digits would not survive being parsed. */
function redactJson(text: string, scope: Scope, depth = 0): string | undefined {
  try { JSON.parse(text); } catch { return undefined; }
  let name = '';
  return text.replace(JSON_PARTS, (part: string, quoted?: string, colon?: string) => {
    if (quoted === undefined) return isSecret(name, part, 'content') ? JSON.stringify(mask(part)) : part;
    const value = JSON.parse(quoted) as string;
    if (colon !== undefined) { name = value; return scrub(part); }
    const clean = redactText(name, value, scope, depth);
    return clean === value ? part : JSON.stringify(clean);
  });
}

function redactForm(text: string, scope: Scope): string {
  return text.split('&').map(pair => {
    const cut = pair.indexOf('=');
    if (cut < 0) return scrub(pair);
    const name = decode(pair.slice(0, cut)), value = decode(pair.slice(cut + 1)), clean = redactText(name, value, scope, 0);
    return clean === value ? pair : `${pair.slice(0, cut)}=${encodeURIComponent(clean).replaceAll('%23', '#')}`;
  }).join('&');
}

/** A part whose name is a secret loses its content; the rest is searched for known values. */
function redactMultipart(text: string, boundary: string, scope: Scope): string {
  return text.split(boundary).map(part => {
    const name = /name="([^"]*)"/.exec(part)?.[1], cut = part.indexOf('\r\n\r\n');
    if (name === undefined || cut < 0) return part;
    const value = part.slice(cut + 4).replace(/\r\n(--)?$/, '');
    return part.slice(0, cut + 4) + redactText(name, value, scope, 0) + part.slice(cut + 4 + value.length);
  }).join(boundary);
}

const packedAs = (body: Buffer, encoding: string) => body[0] === 0x1f && body[1] === 0x8b ? gunzipSync : body[0] === 0x78 && ((body[0] << 8) + body[1]) % 31 === 0 ? inflateSync : /\bbr\b/.test(encoding) ? brotliDecompressSync : undefined;
const UNPACKED_MAX = 4 * 1024 * 1024;
/** A body a page compressed itself, unpacked. A brotli stream has no mark of its own, so it is only tried when named. */
export function unpack(body: Buffer, encoding = ''): Buffer | undefined {
  try { return packedAs(body, encoding)?.(body, { maxOutputLength: UNPACKED_MAX }); } catch { return undefined; }
}

export const isText = (body: Buffer): boolean => {
  const head = body.subarray(0, 4096);
  if (head.includes(0)) return false;
  return !head.toString('utf8').replace(/\uFFFD$/, '').includes('\uFFFD');
};

export interface CleanBody { body: Buffer; text: boolean; unpacked?: boolean }

/** A body as it may be written. What a page compressed is stored unpacked, or a secret in it would go unnoticed. */
export function redactBody(given: Buffer, headers: { type?: string; encoding?: string } = {}, scope: Scope = 'sent'): CleanBody {
  const unpacked = unpack(given, headers.encoding), body = unpacked ?? given, type = (headers.type ?? '').toLowerCase();
  const boundary = /boundary="?([^";]+)/i.exec(headers.type ?? '')?.[1];
  if (boundary) {
    const text = body.toString('latin1'), clean = redactMultipart(text, boundary, scope);
    return { body: clean === text ? body : Buffer.from(clean, 'latin1'), text: isText(body), ...(unpacked ? { unpacked: true } : {}) };
  }
  if (!isText(body)) {
    // The form of a binary body matters to who reads it, so its length stays.
    const text = body.toString('latin1'), clean = seenSecrets.scrub(text, secret => '*'.repeat(secret.length));
    return { body: clean === text ? body : Buffer.from(clean, 'latin1'), text: false, ...(unpacked ? { unpacked: true } : {}) };
  }
  const text = body.toString('utf8');
  let clean = /^\s*[[{"]/.test(text) ? redactJson(text, scope) : undefined;
  // Asked before the form: the padding of base64 looks like a field without a value.
  clean ??= hidesSecret(text) ? scrub(mask(text)) : type.includes('x-www-form-urlencoded') || /^[\w.%[\]-]+=[^\s<>]*$/.test(text) ? redactForm(text, scope) : scrub(text);
  return { body: clean === text ? body : Buffer.from(clean, 'utf8'), text: true, ...(unpacked ? { unpacked: true } : {}) };
}
