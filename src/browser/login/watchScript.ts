import { DEEP_DOM_SOURCE } from '../perception/deepDom.js';
import { PRINT_SOURCE } from './form.js';

/** What a page's watcher says. `begin`: somebody types a password. `attempt`: it may have been sent just now. `account`: the first step of two. */
export type WatchMessage =
  | { type: 'begin' | 'account'; origin: string; user?: string; storage: Record<string, string>; document: string }
  | { type: 'attempt'; origin: string; user: string | null; secret: string; storage: Record<string, string>; document: string };

/**
 * Listens in an isolated world for a password that a person or an agent types, and says so over a function that only
 * that world has. The page sees neither: no attribute, no global, no change to its events. Only real input counts, only
 * in the top document of an https site. A second run in the same document only changes the function's name.
 */
export const watchScript = (send: string) => `(() => {
    const own = globalThis[Symbol.for('waymark.signIn')];
    if (own) { own.send = ${JSON.stringify(send)}; return; }
    if (window !== top || location.protocol !== 'https:') return;
    const state = globalThis[Symbol.for('waymark.signIn')] = { send: ${JSON.stringify(send)} };
${DEEP_DOM_SOURCE}
${PRINT_SOURCE}
    const say = message => { const go = globalThis[state.send]; if (typeof go === 'function') go(JSON.stringify({ origin: location.origin, storage: storagePrints(), document: String(performance.timeOrigin), ...message })); };
    const tokens = el => (el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/);
    const laidOut = el => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
    const isText = el => el instanceof HTMLInputElement && ['text', 'email', 'tel', 'number'].includes(el.type);
    const isAccount = el => isText(el) && (el.type === 'email' || tokens(el).some(t => t === 'username' || t === 'email' || t === 'tel') || /user|mail|login|account|phone|mobile|identifier|账|帐|賬|帳|用户|用戶|邮|郵|手机|手機|ユーザー|メール|아이디|이메일|benutzer|utilisateur|usu[aá]rio|correo/i.test([el.name, el.id, el.placeholder, el.getAttribute('aria-label'), ...Array.from(el.labels || []).map(l => l.textContent)].join(' ')));
    // A field that shows its password is still one.
    const secrets = new WeakSet();
    let field, account, last = '', lastAt = 0;
    const wanted = el => !tokens(el).some(t => t === 'new-password' || t === 'one-time-code');
    addEventListener('input', event => {
      const el = event.composedPath()[0];
      if (!event.isTrusted || !(el instanceof HTMLInputElement)) return;
      if (el.type === 'password' || secrets.has(el)) {
        secrets.add(el);
        if (field !== el && wanted(el)) { field = el; last = ''; say({ type: 'begin' }); }
      } else if (isAccount(el)) account = el;
    }, true);
    const accountOf = el => {
      const root = closestDeep(el, 'form') || document, texts = deepAll(root, isText).filter(other => other.value && !secrets.has(other));
      const before = texts.filter(other => laidOut(other) && other.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
      const named = before.filter(isAccount).pop() || before.pop();
      if (named) return named.value;
      const kept = deepAll(document, other => other instanceof HTMLInputElement && tokens(other).includes('username') && other.value)[0];
      return kept ? kept.value : account && account.isConnected && account.value ? account.value : null;
    };
    const sent = () => {
      if (field && field.isConnected && field.value) {
        // Two filled passwords: a sign-up, or a change of password.
        if (deepAll(document, el => (el.type === 'password' || secrets.has(el)) && el.value && laidOut(el)).length > 1) return;
        const message = { type: 'attempt', user: accountOf(field), secret: field.value }, now = JSON.stringify(message);
        // One press of a button is a click and a submit.
        if (now === last && performance.now() - lastAt < 1500) return;
        last = now; lastAt = performance.now();
        say(message);
      } else if (account && account.value && !deepAll(document, el => el.type === 'password' && laidOut(el)).length) say({ type: 'account', user: account.value });
    };
    addEventListener('submit', sent, true);
    addEventListener('click', event => { if (event.isTrusted && event.composedPath().some(el => el instanceof Element && el.matches('button,input,a,[role="button"],[onclick],div,span'))) sent(); }, true);
    addEventListener('keydown', event => { if (event.isTrusted && event.key === 'Enter') sent(); }, true);
    addEventListener('pagehide', sent, true);
  })()`;
