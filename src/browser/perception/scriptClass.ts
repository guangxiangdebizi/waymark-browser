/**
 * What a script given to `evaluate` does, for the ledger (#186): which abilities of the web platform it names. Decided
 * here, from the text, which is not kept. It says what to build next, and guards nothing: a script can hide anything.
 */
export type ScriptClass = 'reads' | 'acts' | 'scrolls' | 'fetches' | 'storage' | 'changes' | 'unsure';

/** One entry per class, with the interfaces and members of the platform that make a script one of it. */
const RULES: ReadonlyArray<{ is: Exclude<ScriptClass, 'reads'>; when: RegExp }> = [
  { is: 'acts', when: /\.(click|submit|requestSubmit|dispatchEvent|focus|blur|showPicker|execCommand|play|pause)\s*\(|\bnew\s+\w*Event\b/ },
  { is: 'scrolls', when: /\b(scroll|scrollTo|scrollBy|scrollIntoView|scrollIntoViewIfNeeded)\s*\(|\.scroll(Top|Left)\s*[-+]?=(?!=)/ },
  { is: 'fetches', when: /\b(fetch|sendBeacon|importScripts|import)\s*\(|\b(XMLHttpRequest|WebSocket|EventSource|WebTransport)\b/ },
  { is: 'storage', when: /\b(localStorage|sessionStorage|indexedDB|cookieStore|caches)\b|\bdocument\s*\.\s*cookie\b/ },
  { is: 'changes', when: new RegExp([
    /\.(append|appendChild|prepend|before|after|remove|removeChild|replaceWith|replaceChild|replaceChildren|insertBefore|insertAdjacent\w+|setAttribute\w*|removeAttribute\w*|toggleAttribute|attachShadow|pushState|replaceState|setProperty|insertRule|setRangeText)\s*\(/,
    /\.classList\s*\.\s*(add|remove|toggle|replace)\s*\(/,
    /\.(innerHTML|outerHTML|textContent|innerText|className|cssText|selectedIndex|checked|designMode|contentEditable|style(\s*\.\s*\w+)?|dataset\s*\.\s*\w+|on[a-z]+)\s*[-+]?=(?![=>])/,
    /\blocation(\s*\.\s*(href|hash|search|pathname))?\s*=(?![=>])|\blocation\s*\.\s*(assign|replace|reload)\s*\(|\bhistory\s*\.\s*(back|forward|go)\s*\(|\b(document|window)\s*\.\s*(write|writeln|open|close|stop)\s*\(/
  ].map(part => part.source).join('|')) },
  // A member picked at run time, code made from text, a function of the page itself, or `.value = `, which may be a field's.
  { is: 'unsure', when: /\]\s*\(|\beval\s*\(|\bFunction\s*\(|\b(window|globalThis|self|top|parent)\s*\.\s*(?!get|match|scroll|fetch|open|close|stop|request|cancel|set|clear|parse|encode|decode|atob|btoa|structuredClone|query|is[A-Z]|[A-Z])\w+\s*\(|\.(value|disabled|hidden|selected|src)\s*[-+]?=(?![=>])/ }
];

/** What a browser lets a page do only shortly after a press: it presses something itself, or opens a window, a picker or the full screen, plays, or shares. */
const PRESSES = /\.(click|submit|requestSubmit|dispatchEvent|play|requestFullscreen|requestPointerLock|requestPictureInPicture|share|show\w*Picker)\s*\(|\bshow\w+Picker\s*\(|\bclipboard\s*\.|(?<![.\w$])open\s*\(|\bwindow\s*\.\s*open\s*\(/;
/** Whether a script given to `evaluate` stands for a press of the AI, and its page is told of one. One that reads is no press (#509). */
export const pressesInPage = (script: string): boolean => PRESSES.test(withoutText(script));

export function classifyScript(script: string): ScriptClass[] {
  const code = withoutText(script), found = RULES.filter(({ when }) => when.test(code)).map(({ is }) => is);
  return found.length ? found : ['reads'];
}

/** The script without comments and without what its strings and patterns say: only the code speaks. */
export function withoutText(script: string): string {
  const REGEX = /^\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/;
  const from = (start: number, end?: string): [text: string, at: number] => {
    let out = '', at = start, depth = 0;
    while (at < script.length) {
      const char = script[at], rest = script.slice(at, at + 2);
      if (end && char === end && depth === 0) return [out, at + 1];
      if (rest === '//') { const line = script.indexOf('\n', at); at = line < 0 ? script.length : line; continue; }
      if (rest === '/*') { const close = script.indexOf('*/', at + 2); at = close < 0 ? script.length : close + 2; out += ' '; continue; }
      if (char === '"' || char === '\'') { at = endOfString(script, at); out += '""'; continue; }
      if (char === '`') { const [inner, next] = template(at + 1); out += inner; at = next; continue; }
      // A slash begins a pattern where a value may begin.
      const pattern = char === '/' && /(^|[(,=:[!&|?{};>+\-*%~^]|\b(return|typeof|case|in|of))\s*$/.test(out.slice(-12)) ? REGEX.exec(script.slice(at, at + 5000)) : null;
      if (pattern) { at += pattern[0].length; out += '/x/'; continue; }
      if (char === '{') depth++;
      if (char === '}') depth--;
      out += char;
      at++;
    }
    return [out, at];
  };
  /** The code inside `${}` counts, the text around it does not. */
  const template = (start: number): [string, number] => {
    let out = '""', at = start;
    while (at < script.length && script[at] !== '`') {
      if (script[at] === '\\') { at += 2; continue; }
      if (script.slice(at, at + 2) === '${') { const [inner, next] = from(at + 2, '}'); out += `+(${inner})`; at = next; continue; }
      at++;
    }
    return [out, at + 1];
  };
  return from(0)[0];
}
function endOfString(script: string, start: number): number {
  let at = start + 1;
  while (at < script.length && script[at] !== script[start] && script[at] !== '\n') at += script[at] === '\\' ? 2 : 1;
  return at + 1;
}
