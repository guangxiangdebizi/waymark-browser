import { CLICKABLE_SOURCE, CONTROL_SELECTOR, EDITOR_SOURCE } from './clickables.js';
import { DEEP_DOM_SOURCE } from './deepDom.js';
import { LABEL_SOURCE } from './labelText.js';
import { OPEN_DIALOGS_SOURCE } from './openDialogs.js';
import { REF_SOURCE } from './refRegistrySource.js';
import { ROW_SOURCE } from './rowContext.js';
import { SPLIT_FIELD_SOURCE } from './splitFields.js';
import { UPLOAD_SLOT_SOURCE } from './uploadSlots.js';
import { VISIBLE_SOURCE } from './visibility.js';

/**
 * Browser-side accessible-name helpers (clean, labelOf, nameOf, stableNameOf). The snapshot names refs with this text and the
 * safety probe re-reads names with the same text, so a drift check compares like with like. Needs DEEP_DOM_SOURCE.
 */
export const ACCESSIBLE_NAME_SOURCE = `${LABEL_SOURCE}
      const clean = (text) => oneLine(text).slice(0, 180);
      const labelOf = (el) => clean(labelledBy(el) || (el.localName === 'label' ? labelText(el) : ''));
      const nameFrom = (el, withText) => clean(
        el.getAttribute('aria-label') || labelOf(el) || el.getAttribute('title') ||
        (el instanceof HTMLInputElement ? el.placeholder || (['button', 'submit', 'reset'].includes(el.type) ? el.value : '') : '') ||
        (el instanceof HTMLTextAreaElement || el.isContentEditable ? el.getAttribute('placeholder') || el.getAttribute('name') : '') ||
        (withText && !(el instanceof HTMLSelectElement) ? flatText(el) : '') || el.getAttribute('name') || ''
      );
      const nameOf = (el) => nameFrom(el, true);
      // The same name without the element's own text, which typing changes.
      const stableNameOf = (el) => nameFrom(el, false);
`;

/** `secretField(el)`. Needs DEEP_DOM_SOURCE and ACCESSIBLE_NAME_SOURCE. */
export const SECRET_FIELD_SOURCE = `${SPLIT_FIELD_SOURCE}      // Fields whose value is never shown: passwords, payment cards, one-time codes in one field or in boxes, files, and fields named like them.
      const SECRET_HINT = /(^|[^a-z])(pass(word|wd|code|phrase)?|pwd|pin|cvv2?|cvc2?|csc|otp|ssn)([^a-z]|$)|card.?(number|num|no)|cc.?(num|csc|cvv|exp)|security.?code|one.?time|verif(y|ication).?code|sms.?code|auth.?code|密码|口令|卡号|验证码|校验码|安全码|动态码/i;
      const secretField = (el) => {
        if (el.type === 'password' || el.type === 'file' || codeBox(el)) return true;
        const tokens = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/);
        if (tokens.some(token => token.startsWith('cc-') || token === 'one-time-code' || token.endsWith('-password'))) return true;
        return SECRET_HINT.test([el.name, el.id, el.getAttribute('aria-label'), labelOf(el), el.placeholder].filter(Boolean).join(' '));
      };
`;

/** What a snapshot line can say of a control after its value or tick. */
export const STATE_FLAGS = ['selected', 'current', 'pressed', 'not pressed', 'disabled', 'read-only', 'invalid'] as const;

const snapshotPrelude = `(() => {
${DEEP_DOM_SOURCE}
${VISIBLE_SOURCE}
${ACCESSIBLE_NAME_SOURCE}${SECRET_FIELD_SOURCE}      const VALUE_LIMIT = 60;
      const shownValue = (value) => {
        const chars = Array.from(value);
        return chars.length > VALUE_LIMIT ? JSON.stringify(chars.slice(0, VALUE_LIMIT).join('') + '…') + ' (' + chars.length + ' chars)' : JSON.stringify(value);
      };
      const says = (el, name) => (el.getAttribute('aria-' + name) || '').toLowerCase();
      const tickOf = (el) => {
        const own = el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type);
        if (!own && !/^(checkbox|radio|switch|menuitemcheckbox|menuitemradio)$/.test((el.getAttribute('role') || '').toLowerCase())) return '';
        const tick = own ? el.indeterminate ? 'mixed' : String(el.checked) : says(el, 'checked');
        return tick === 'true' ? ' checked' : tick === 'mixed' ? ' mixed' : ' unchecked';
      };
      // What a person sees by its look: the open tab, a button that is held down, one that is switched off (STATE_FLAGS).
      const flagsOf = (el) => [
        [says(el, 'selected') === 'true', 'selected'], [/^(true|page|step|location|date|time)$/.test(says(el, 'current')), 'current'],
        [says(el, 'pressed') === 'true', 'pressed'], [says(el, 'pressed') === 'false', 'not pressed'],
        [el.matches(':disabled') || says(el, 'disabled') === 'true' || getComputedStyle(el).cursor === 'not-allowed', 'disabled'],
        [el.matches('input,textarea') && el.readOnly || says(el, 'readonly') === 'true', 'read-only'], [/^(true|grammar|spelling)$/.test(says(el, 'invalid')), 'invalid']
      ].map(([on, flag]) => on ? ' ' + flag : '').join('');
      const someOf = (texts) => texts.slice(0, 15).map(text => JSON.stringify(text)).join(', ') + (texts.length > 15 ? ', +' + (texts.length - 15) + ' more' : '');
      // The list a choice names or holds. Of the others on the page the nearest that is open is its own, or the only one while it is closed.
      const listOf = (el) => {
        const named = (says(el, 'controls') || says(el, 'owns')) && byId(el, el.getAttribute('aria-controls') || el.getAttribute('aria-owns')), own = named || el.querySelector('[role="listbox"]');
        if (own) return own;
        const lists = deepAll(document, n => n.matches('[role="listbox"]')), at = el.getBoundingClientRect();
        if (says(el, 'expanded') !== 'true') return lists.length === 1 && !visible(lists[0]) && deepAll(document, n => n.matches('[role="combobox"],[aria-haspopup="listbox"]')).length === 1 ? lists[0] : null;
        const far = list => { const r = list.getBoundingClientRect(); return Math.hypot(Math.max(0, r.left - at.right, at.left - r.right), Math.max(0, r.top - at.bottom, at.top - r.bottom)); };
        return lists.filter(visible).sort((a, b) => far(a) - far(b))[0] || null;
      };
      // [what the agent is shown, what the ledger keeps]: the ledger never gets a field's value.
      const stateOf = (el) => valueOf(el).map(state => state + flagsOf(el));
      const valueOf = (el) => {
        if (el instanceof HTMLSelectElement) {
          const options = Array.from(el.options).filter(o => !o.disabled).map(o => clean(o.label || o.text)).filter(Boolean);
          const state = ' selected=' + (someOf(Array.from(el.selectedOptions, o => clean(o.label))) || '""') + ' options=[' + someOf(options) + ']';
          return [state, state];
        }
        const tick = tickOf(el);
        if (tick) return [tick, tick];
        if ((el instanceof HTMLInputElement && !['button', 'submit', 'reset', 'image'].includes(el.type)) || el instanceof HTMLTextAreaElement) {
          if (el instanceof HTMLInputElement && el.type === 'file') {
            const accept = clean(el.getAttribute('accept') || '');
            const meta = (accept ? ' accept=' + JSON.stringify(accept) : '') + (el.multiple ? ' multiple' : '');
            return [(el.value ? ' filled (value hidden)' : ' empty') + meta, (el.value ? ' filled' : ' empty') + meta];
          }
          if (!el.value) return [' empty', ' empty'];
          return [secretField(el) ? ' filled (value hidden)' : ' filled value=' + shownValue(el.value) + (el.type === 'range' ? ' (' + (el.min || 0) + ' to ' + (el.max || 100) + ')' : ''), ' filled'];
        }
        // Custom ARIA combobox/listbox widget: show the selected value and options like a <select>, reading the options
        // from its listbox so a snapshot lists them (#6). The option the keys are on at the moment is not chosen yet.
        const role = (el.getAttribute('role') || '').toLowerCase();
        if (role === 'combobox' || el.getAttribute('aria-haspopup') === 'listbox') {
          const list = listOf(el), rows = list ? Array.from(list.querySelectorAll('[role="option"]')) : [], textOf = row => clean(row.getAttribute('aria-label') || flatText(row));
          const chosen = rows.find(row => says(row, 'selected') === 'true'), text = el.value || textIn(el, [list], null, false) || chosen && textOf(chosen) || el.getAttribute('data-value') || '';
          const options = rows.map(textOf).filter(Boolean), expanded = says(el, 'expanded');
          const state = ' selected=' + JSON.stringify(clean(text)) + (options.length ? ' options=[' + someOf(options) + ']' : expanded ? ' expanded=' + expanded : '');
          return [state, state];
        }
        if (/^(slider|spinbutton)$/.test(role) && says(el, 'valuenow')) {
          const text = clean(el.getAttribute('aria-valuetext') || ''), now = says(el, 'valuenow');
          return [' filled value=' + JSON.stringify(text || now) + (el.hasAttribute('aria-valuemax') ? ' (' + (says(el, 'valuemin') || 0) + ' to ' + says(el, 'valuemax') + ')' : ''), ' filled'];
        }
        const expanded = el.getAttribute('aria-expanded');
        return expanded ? [' expanded=' + expanded, ' expanded=' + expanded] : ['', ''];
      };
      // Name from content when an element has no text: alt of images, aria-label of parts, <title> of SVG icons.
      const fromContent = (node, depth) => {
        if (depth > 6) return '';
        const parts = [];
        for (const child of flatChildren(node)) {
          if (child.nodeType === 3) { parts.push(child.textContent); continue; }
          if (child.nodeType !== 1 || child.getAttribute('aria-hidden') === 'true' || /^(style|script)$/.test(child.localName)) continue;
          const label = child.getAttribute('aria-label');
          if (label && label.trim()) { parts.push(label); continue; }
          const tag = child.tagName.toLowerCase();
          if (tag === 'img' || (tag === 'input' && child.type === 'image')) { parts.push(child.hasAttribute('alt') ? child.getAttribute('alt') : child.getAttribute('title') || ''); continue; }
          if (tag === 'svg') { parts.push(child.querySelector('title')?.textContent || child.getAttribute('title') || ''); continue; }
          const inner = fromContent(child, depth + 1);
          parts.push(inner.trim() ? inner : child.getAttribute('title') || '');
        }
        return parts.join(' ');`;

const captureHelpers = `
      };
      // Inferred names (shown in parentheses): hints the page left for people or developers, never the accessible name.
      const GENERIC = new Set(['icon', 'icons', 'iconfont', 'ico', 'i', 'btn', 'button', 'buttons', 'header', 'toolbar', 'nav', 'navbar', 'bar', 'item', 'link', 'wrap', 'wrapper', 'container', 'box', 'svg', 'img', 'image', 'sprite', 'fa', 'fas', 'far', 'fab', 'fal', 'fad', 'fat', 'solid', 'regular', 'light', 'thin', 'duotone', 'brands', 'sharp', 'fw', 'lg', 'sm', 'xs', 'xl', 'bi', 'ri', 'mdi', 'ti', 'la', 'las', 'lar', 'lab', 'el', 'anticon', 'glyphicon', 'material', 'symbols', 'outlined', 'round', 'rounded', 'filled', 'fill', 'outline', 'line', 'default', 'primary', 'secondary', 'active', 'small', 'large', 'mini', 'inner', 'outer', 'main', 'common', 'global', 'ui', 'js', 'is', 'has']);
      const words = (token) => token.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9\\u00c0-\\uffff]+/)
        .filter(word => word && !GENERIC.has(word) && !/^[0-9]+x?$/.test(word)).join(' ');
      const ICON_CLASS = /icon|btn|^(fa|fas|far|fab|bi|ri|mdi|ti|las|lar|lab)-/i;
      const iconOfClass = (node) => {
        for (const token of (node.getAttribute('class') || '').split(/\\s+/)) if (ICON_CLASS.test(token)) { const w = words(token); if (w) return w; }
        return '';
      };
      const inferredName = (el) => {
        const hinted = [el, ...Array.from(el.querySelectorAll('[data-tooltip],[data-title],[data-original-title],[data-bs-original-title]')).slice(0, 10)];
        for (const node of hinted) for (const attr of ['data-tooltip', 'data-title', 'data-original-title', 'data-bs-original-title']) {
          const hint = clean(node.getAttribute(attr));
          if (hint) return { name: '(tooltip: ' + hint + ')' };
        }
        for (const use of Array.from(el.querySelectorAll('use')).slice(0, 5)) {
          const ref = use.getAttribute('href') || use.getAttribute('xlink:href') || '';
          const w = ref.includes('#') ? words(ref.slice(ref.lastIndexOf('#') + 1)) : '';
          if (w) return { name: '(icon: ' + w + ')' };
        }
        for (const node of [...Array.from(el.querySelectorAll('[class]')).slice(0, 20), el]) { const w = iconOfClass(node); if (w) return { name: '(icon: ' + w + ')' }; }
        if (el instanceof HTMLAnchorElement && /^https?:$/.test(el.protocol)) {
          const samePage = el.origin === location.origin && el.pathname === location.pathname && el.search === location.search;
          if (!(samePage && el.hash)) return { link: el.href };
        }
        const img = el.matches('img,input[type="image"]') ? el : el.querySelector('img');
        const src = img ? img.getAttribute('src') || '' : '';
        if (src && !src.startsWith('data:')) {
          let file = src.split(/[?#]/)[0].split('/').pop() || '';
          try { file = decodeURIComponent(file); } catch { /* keep as written */ }
          file = clean(file.replace(/\\.[a-z0-9]{2,5}$/i, ''));
          if (file) return { name: '(image: ' + file + ')' };
        }
        return { name: '' };
      };
      const textField = (el) => el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !['button', 'submit', 'reset', 'image'].includes(el.type));
      const named = (el) => {
        const name = nameOf(el);
        if (name || textField(el)) return { name };
        const content = clean((el instanceof HTMLInputElement ? el.alt : '') || fromContent(el, 0));
        if (content) return { name: content };
        const inferred = inferredName(el);
        return inferred.link ? { name: '', link: inferred.link } : { name: inferred.name, inferred: Boolean(inferred.name) };
      };`;

/**
 * `describeControl(el, marks)`: the line of an element that declares itself a control, and `target`, the element its ref goes
 * on; undefined when it is not on show. Styled controls hide the real input and draw their own look. A checkbox/radio
 * is clicked through its visible label; a styled file input inside an active upload container keeps its ref on the
 * <input type="file"> for direct upload, with its place among the inputs of that container (#71); a transparent submit/button laid over a visible button face still takes the
 * click itself.
 */
const DESCRIBE_SOURCE = `
      const describeControl = (el, marks) => {
        if (el.type === 'hidden') return undefined;
        let target = el;
        let uploadHost = null;
        if (!visible(el)) {
          const input = el instanceof HTMLInputElement ? el : null;
          const label = input && ['checkbox', 'radio'].includes(input.type) ? ((input.labels && input.labels[0]) || input.closest('label')) : null;
          const r = el.getBoundingClientRect();
          if (label && visible(label)) target = label;
          else if (input && input.type === 'file') {
            uploadHost = uploadHostOf(input);
            if (!uploadHost) return undefined;
          }
          else if (!(input && ['submit', 'button'].includes(input.type) && r.width > 1 && r.height > 1 && el.parentElement && visible(el.parentElement))) return undefined;
        }
        if (isEditor(el) && /^(textbox|searchbox)?$/.test(el.getAttribute('role') || '')) return { target, ...describeEditor(el) };
        // The grip of a slider challenge Waymark found (often a bare div) is listed too, so an agent can drag it (#18).
        const grip = el.hasAttribute('data-agent-challenge-handle');
        const role = el.getAttribute('role') || (grip ? 'slider' : el instanceof HTMLInputElement ? el.type : el.tagName.toLowerCase());
        const [state, stored] = stateOf(el);
        let label = named(el);
        if (!label.name && !label.link && uploadHost) {
          const hostText = clean(nameOf(uploadHost) || fromContent(uploadHost, 0));
          const mark = marks.get(el);
          if (hostText || mark) label = { name: '(upload: ' + [hostText, mark].filter(Boolean).join('; ') + ')', inferred: true };
        }
        return { target, role, ...(grip && !label.name && !label.link ? { name: '(challenge slider handle)', inferred: true } : label), state, stored };
      };`;

/** The part of a document that is on screen, in its own viewport's pixels. A frame can be scrolled half out of the page. */
export interface Clip { left: number; top: number; right: number; bottom: number }

/**
 * after: the last ref number used on the tab. New refs go on from there, so a ref names one element across documents and
 * frames. fresh: the caller gets to see all of it, see ROW_SOURCE.
 */
export const CAPTURE_SOURCE = `(after, bounds, fresh) => ${snapshotPrelude}${captureHelpers}
${REF_SOURCE}
${ROW_SOURCE}
${CLICKABLE_SOURCE}
${UPLOAD_SLOT_SOURCE}
${EDITOR_SOURCE}
${DESCRIBE_SOURCE}
${OPEN_DIALOGS_SOURCE}
      const internal = '[data-waymark-internal],#waymark-agent-pointer,#waymark-guide-host';
      const describeAll = (all, heard) => {
        knowLabels(all);
        const entries = new Map(), listed = new Set(), marks = uploadMarks(all.filter(el => el.matches(FILE_INPUT)));
        for (const el of all) {
          if (!el.matches(${JSON.stringify(CONTROL_SELECTOR)}) || el.closest(internal)) continue;
          const entry = describeControl(el, marks);
          if (entry) { entries.set(el, entry); listed.add(entry.target); }
        }
        for (const [el, text] of findClickables(all, listed, heard)) if (!el.closest(internal)) entries.set(el, { target: el, ...describeClickable(el, text, listed) });
        return entries;
      };
      // Kept with the refs, so that a name from this snapshot finds its element (#251). It holds no element itself.
      const lookAgain = heard => () => Array.from(describeAll(deepAll(document), heard).values(), ({ target, role, name }) => ({ el: target, role, name }));
      const capture = () => {
        registry.seq = Math.max(registry.seq, after);
        for (const [ref, held] of registry.at) if (!held.deref()) registry.at.delete(ref);
        const all = deepAll(document), entries = standing(() => describeAll(all, registry.heard));
        registry.look = lookAgain(registry.heard);
        registry.heard = new WeakSet();
        const clip = bounds || { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
        const onScreen = el => {
          let r = boundsOf(el);
          for (let n = el; n && r.width <= 1 && r.height <= 1; n = composedParent(n)) r = n.getBoundingClientRect(); // a hidden file input is where its box is
          return r.right > clip.left && r.bottom > clip.top && r.left < clip.right && r.top < clip.bottom;
        };
        const dialogs = openDialogs(all).filter(({ el }) => !el.closest(internal));
        noteRows(Array.from(entries.values(), ({ target, role, name, link }) => ({ el: target, key: role + '|' + (name || link || '') })), fresh);
        const items = all.filter(el => entries.has(el)).map(el => {
          const { target, ...entry } = entries.get(el), dialog = dialogs.length ? dialogOf(target, dialogs) : -1;
          return { ref: refFor(target), ...entry, onScreen: onScreen(target), ...(dialog >= 0 ? { dialog } : {}) };
        });
        const headings = all.filter(el => /^h[123]$/.test(el.localName) && visible(el))
          .map(el => el.tagName.toLowerCase() + ': ' + nameOf(el)).slice(0, 60);
        return { items, headings, dialogs: dialogs.map(({ el, modal }) => ({ name: dialogName(el), modal })), seq: registry.seq, title: document.title, loginCandidate: !!document.querySelector('input[type="password" i]'), document: registry.document };
      };
      return capture();
    })()`;

export const captureScript = (after: number, clip?: Clip) => `(${CAPTURE_SOURCE})(${after}, ${JSON.stringify(clip ?? null)})`;

export interface CapturedItem { ref: string; role: string; name: string; inferred?: boolean; link?: string; state: string; stored: string; onScreen?: boolean; dialog?: number }
export interface Captured { items: CapturedItem[]; headings: string[]; dialogs?: Array<{ name: string; modal: boolean }>; seq: number; title: string; document: string; loginCandidate?: boolean }
