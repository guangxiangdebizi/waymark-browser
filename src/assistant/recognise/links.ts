import { fromFile, gather, objectsIn, type Piece } from './files.js';
import type { Raw } from './fields.js';
import { readToml } from './toml.js';
import { protocolIn, type Spoken } from './values.js';

/**
 * Links with which a site sets up a chat program: Cherry Studio, CC Switch, NextChat, LobeHub and a dozen more. They
 * are read and never opened, and nothing they point to is fetched.
 */

const OWN = /\b(?!https?:|wss?:|file:)[a-z][a-z0-9-]{2,30}:(?:\/{2,3}[^\s?]*\?|provider\/[^\s?]*\?|v1:)/gi;
const WEB = /\bhttps?:\/\/[^\s"'<>?]{1,300}\?(?:[^\s"'<>=]{1,40}=[^\s"'<>&]{0,300}&){0,5}(?:settings|provider|url|config|data)=/gi;

/** To the end of the link. One with JSON written out in it has quotes and spaces, so its brackets are followed. */
function endOf(text: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{' && text[i - 1] === '=') {
      let depth = 0;
      for (; i < text.length; i++) { if (text[i] === '{') depth++; else if (text[i] === '}' && !--depth) break; }
    } else if (/[\s"'`<>，。；、）]/.test(text[i])) return i;
  }
  return text.length;
}

const decoded = (value: string): string => { try { return decodeURIComponent(value); } catch { return value; } };

/** Names and values behind the first question mark, also when that comes after a `#`. A name keeps its spaces, base64 its plus. */
function valuesOf(link: string): [string, string][] {
  const query = link.slice(link.indexOf('?') + 1).replace(/#[^?&={]*\?/, '&');
  const rows: [string, string][] = [];
  for (let from = 0; link.includes('?') && from < query.length; ) {
    const equals = query.indexOf('=', from);
    if (equals < 0) break;
    const end = query[equals + 1] === '{' ? endOf(query, equals + 1) : (at => at < 0 ? query.length : at)(query.indexOf('&', equals));
    rows.push([query.slice(from, equals), query.slice(equals + 1, end)]);
    from = end + 1;
  }
  return rows;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
/** Two alphabets are in use for the last two letters, and Cherry Studio has them the other way round. */
function fromBase64(value: string, swapped: boolean): string | undefined {
  const plain = value.replace(/\s/g, '+').replace(/[-_]/g, sign => (sign === '-') === swapped ? '/' : '+');
  if (!/^[A-Za-z0-9+/]{8,}=*$/.test(plain)) return undefined;
  try { return utf8.decode(Buffer.from(plain, 'base64')); } catch { return undefined; }
}

function payload(value: string, swapped: boolean): Piece[] {
  const texts = [value, decoded(value), fromBase64(decoded(value), swapped), fromBase64(decoded(value), !swapped)];
  for (const text of texts) if (text?.trimStart().startsWith('{')) { const { pieces } = objectsIn(text); if (pieces.length) return pieces; }
  const toml = texts.slice(2).find(text => text && /^\s*[\w".-]+\s*=/m.test(text));
  return toml ? [{ value: readToml(toml), from: 'toml' }] : [];
}

/** Which program a link of CC Switch is for says which protocol its address speaks. */
const PROGRAMS: Record<string, Spoken> = { claude: 'anthropic', 'claude-desktop': 'anthropic', codex: 'openai-responses', grokbuild: 'openai-responses', gemini: 'gemini', agy: 'gemini' };

export function fromLink(link: string, depth = 0): Raw[] {
  const scheme = /^[a-z][a-z0-9+.-]*/i.exec(link)![0].toLowerCase();
  if (scheme === 'ai-provider') return payload(link.slice(link.indexOf('v1:') + 3), false).flatMap(fromFile).map(asLink);
  const values = valuesOf(link);
  const inside = values.map(([, value]) => decoded(value)).find(value => /^(?!https?:)[a-z][a-z0-9-]+:\/\/./i.test(value) || /^https?:\/\/.*[?&](?:settings|provider)=/i.test(value));
  if (inside && depth < 3) return fromLink(inside, depth + 1);
  const all = Object.fromEntries(values.map(([name, value]) => [name, decoded(value.replace(/\+/g, ' '))]));
  if (scheme === 'ccswitch' && all.resource && all.resource !== 'provider') return [];
  const packed = values.filter(([name]) => /^(?:data|config|payload|settings|provider|providerConfig)$/i.test(name)).flatMap(([, value]) => payload(value, scheme === 'cherrystudio')).flatMap(fromFile);
  const { data: _data, config: _config, payload: _payload, settings: _settings, manifest: _manifest, configUrl: _url, ...plain } = all;
  const app = scheme === 'ccswitch' ? { apiFormat: all.apiFormat ?? '', app: '' } : {};
  const own = gather({ ...plain, ...app }, { from: 'url' });
  if (scheme === 'ccswitch') own.api = protocolIn(all.apiFormat) ?? PROGRAMS[all.app] ?? 'openai-chat';
  const [first] = packed;
  if (!first && !own.address && !own.key) return [];
  return [asLink({ ...first, ...Object.fromEntries(Object.entries(own).filter(([, value]) => value !== undefined)) } as Raw), ...packed.slice(1).map(asLink)];
}
const asLink = (raw: Raw): Raw => ({ ...raw, from: 'url', at: undefined });

/** A page gives one link, a list of a panel a few; each is read to its end, so their number has one. */
const MANY = 40;

/** The links of a text that carry settings, and the text without them. */
export function linksIn(text: string): { raws: Raw[]; rest: string } {
  const starts = [...text.matchAll(OWN), ...text.matchAll(WEB)].map(found => found.index).sort((a, b) => a - b).slice(0, MANY);
  const raws: Raw[] = [];
  let rest = '', from = 0;
  for (const start of starts) {
    if (start < from) continue;
    const end = endOf(text, start);
    const found = fromLink(text.slice(start, end));
    if (!found.length) continue;
    raws.push(...found);
    rest += `${text.slice(from, start)} `;
    from = end;
  }
  return { raws, rest: rest + text.slice(from) };
}
