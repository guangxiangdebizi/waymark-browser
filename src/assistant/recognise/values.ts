import type { ModelApi } from '../types.js';

/** What one value of a pasted text is: a key, a name that stands for a key, an address, a word for a protocol. */

export type Spoken = ModelApi | 'gemini';

/** They come along from web pages and make a key wrong without anybody seeing why. A Chinese keyboard writes wide letters and `https：//`. */
export const tidy = (text: string): string => text.replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '').replace(/[\u00A0\u3000]/g, ' ').replace(/\r\n?/g, '\n')
  .replace(/[０-９Ａ-Ｚａ-ｚ＿－．／]/g, wide => String.fromCharCode(wide.charCodeAt(0) - 0xfee0)).replace(/\b(https?)[:：]\/\//gi, '$1://');

const CUT = /(?<![A-Za-z0-9_-])((?:sk|cr|gsk|xai|hf|pplx|ark|tp|ak|rk)[-_][A-Za-z0-9_-]{6,}|AIza[\w-]{6,})([ \t]*\n[ \t]*|[ \t]+)([A-Za-z0-9_-]{4,})(?![A-Za-z0-9_.:/=-])/g;
/** Signs without a meaning: letters and digits that change places all the time. A name, a date and a model keep theirs together. */
const random = (text: string): boolean => text.length >= 8 && !/-/.test(text) && (text.match(/[a-z](?=[A-Z\d])|[A-Z](?=[a-z\d])|\d(?=[A-Za-z])/g)?.length ?? 0) >= text.length / 3;
/**
 * A chat or a mail breaks a long key in two, and the first half looks like a key as well. It is put together when both make
 * a key of a known length, or when what stands alone on the next line can be nothing but the rest of one. `whole` knows the lengths.
 */
export function mended(text: string, whole: (key: string) => boolean): string {
  let out = text;
  for (let again = true; again;) {
    again = false;
    out = out.replace(CUT, (all, first: string, gap: string, second: string) => {
      const joins = !whole(first) && !/^(?:sk|cr|gsk|xai)[-_]/.test(second) && (whole(first + second) || gap.includes('\n') && second.length <= first.length && random(second));
      again ||= joins;
      return joins ? first + second : all;
    });
  }
  return out;
}

const CHINESE = /[\u3400-\u9fff]/;
/** Quotes, brackets and full stops that a sentence or Markdown puts around a value. Three dots at its end say that something is missing. */
export const bare = (value: string): string => value.trim().replace(/^[\s"'`“”‘’「」【】《》<(（*[]+/, '').replace(/[\s"'`“”‘’「」【】《》>)）*,，。；;、！？\]]+$/, '').replace(/(?<=[^.\s])\.$/, '');

const REFERENCE = /^(?:os\.environ\/|\{env:|process\.env\.|(?:import\.meta|Deno)\.env\.|\$env:|\$\{?|%)([A-Za-z_]\w*)(?::-[^}]*)?[}%]?$/;
const PLACEHOLDER = /^(?:sk-)?(?:x{3,}|\*{3,}|0+)$|your|<|>|^\{|example[-_]?key|^(?:none|null|undefined|empty|todo|test|(?:my[-_]?)?(?:api[-_]?)?key|token|secret|password)$/i;
/** A login of an account and the keys of an administrator look like keys, and no model answers to them. */
const NOT_FOR_MODELS = /^sk-(?:ant-(?:oat|admin)|admin-)/;
/** A page shows `sk-ab…yz`; what is copied with the mouse is that, and not the key. */
export const MASKED = /\.{3}|…|\*{3}|[●•·]{2}|x{8}/;

export type Key = { key: string } | { reference: string } | { masked: true } | undefined;

/** A key, or what stands in its place. `sure`: it stood where a key belongs, so any form will do. */
export function keyIn(value: unknown, sure = true): Key {
  if (typeof value !== 'string') return undefined;
  const text = bare(value).replace(/^Bearer\s+/i, '');
  const reference = REFERENCE.exec(text)?.[1];
  if (reference) return { reference };
  if (!text || PLACEHOLDER.test(text) || NOT_FOR_MODELS.test(text) || CHINESE.test(text)) return undefined;
  if (MASKED.test(text)) return { masked: true };
  if (/[^\x21-\x7e]/.test(text) || /^https?:/i.test(text)) return undefined;
  return text.length >= (sure ? 6 : 20) ? { key: text } : undefined;
}

/** Several keys in one field: a program may take turns with them, one is enough here. */
export const keysIn = (value: string): string[] => value.replace(/^[\s"']*Bearer\s+/i, '').split(/[\s,，;；]+/).map(bare).filter(Boolean);

const ENDS: readonly [RegExp, Spoken | undefined][] = [
  [/\/chat\/completions$/i, 'openai-chat'], [/\/responses$/i, 'openai-responses'], [/\/messages(?:\/count_tokens)?$/i, 'anthropic'],
  [/\/models\/[^/]+:(?:stream)?generateContent$/i, 'gemini'], [/\/(?:completions|embeddings|models)$/i, undefined]
];
const FOR_ANTHROPIC = /\/(?:anthropic|claude|claude-code)(?:\/|$)/i;
const LOCAL = /^(?:localhost|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[::1?\])/i;
export const VERSION = /\/v\d+(?:alpha|beta)?(?:\/|$)/i;

export interface Address { url: string; api?: Spoken; model?: string; key?: string; exact?: true }

/** An address without the end that only one kind of request has, and what that end tells about the protocol. */
export function addressIn(value: unknown): Address | undefined {
  if (typeof value !== 'string') return undefined;
  let text = bare(value);
  if (/^https?%3A/i.test(text)) try { text = decodeURIComponent(text); } catch { return undefined; }
  // Two programs let a person end an address with one of these to say: take it as it is, add no version.
  const exact = /[^/][#!]$/.test(text);
  if (exact) text = text.slice(0, -1);
  if (!/^https?:\/\//i.test(text)) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || !/^(?:localhost|\[::1?\]|[\w-]+(?:\.[\w-]+)+)(?::\d+)?(?:\/|$)/i.test(text)) return undefined;
    text = `${LOCAL.test(text) ? 'http' : 'https'}://${text}`;
  }
  if (CHINESE.test(text) || /[{}<>]|\/\/(?:xxx+|your)[.-]/i.test(text)) return undefined;
  let url: URL;
  try { url = new URL(text); } catch { return undefined; }
  if (!url.hostname.includes('.') && !LOCAL.test(url.hostname)) return undefined;
  if (['0.0.0.0', '[::]'].includes(url.hostname)) url.hostname = 'localhost';
  let path = url.pathname.replace(/\/+$/, '');
  const end = ENDS.find(([look]) => look.test(path));
  const model = end?.[1] === 'gemini' ? decodeURIComponent(/\/models\/([^/]+):/.exec(path)![1]) : undefined;
  if (end) path = path.replace(end[0], '');
  path = path.replace(/(\/v\d+)\1$/, '$1');
  const key = url.searchParams.get('key') ?? undefined;
  const api = end?.[1] ?? (FOR_ANTHROPIC.test(path) ? 'anthropic' : undefined);
  return { url: url.origin + path, ...api && { api }, ...model && { model }, ...key && { key }, ...exact && { exact } };
}

const PROTOCOLS: readonly [RegExp, Spoken][] = [
  [/anthropic|claude|messages/, 'anthropic'], [/gemini|google|generatecontent|vertex/, 'gemini'], [/responses?$/, 'openai-responses'],
  [/^openai|chat|completions|compatible|^newapi$|^oneapi$|^gateway$|^custom$/, 'openai-chat']
];
/** Every program has its own word for the protocol: `openai_chat`, `@ai-sdk/openai-compatible`, `anthropic_messages`. */
export function protocolIn(value: unknown): Spoken | undefined {
  if (typeof value !== 'string') return undefined;
  const word = value.toLowerCase().replace(/[^a-z]/g, '');
  return PROTOCOLS.find(([look]) => look.test(word))?.[1];
}

const ALIASES = /^(?:default|best|fable|opus|sonnet|haiku|opusplan)$/i;
/** The name of a model as its provider knows it, without the marks programs add. An alias of Claude Code is none. */
export function modelIn(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = bare(value.replace(/\[1m\]/i, '')).replace(/^models\//, '');
  return !text || text.length > 200 || ALIASES.test(text) || /[\s<>{}$]|^https?:/.test(text) || CHINESE.test(text) || /^(?:your|xxx+|model(?:[-_ ]?(?:name|id))?$)/i.test(text) ? undefined : text;
}
export const isAlias = (value: unknown): value is string => typeof value === 'string' && ALIASES.test(value.replace(/\[1m\]/i, '').trim());
