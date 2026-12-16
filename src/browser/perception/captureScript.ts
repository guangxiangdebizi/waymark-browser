const snapshotPrelude = `(() => {
      // Visible to a person: has size, no transparent/hidden ancestor, not clipped away by an overflow:hidden|clip ancestor.
      // Scroll containers (overflow:auto|scroll) do not count as clipping: their content is reachable by scrolling.
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 1 || rect.height <= 1) return false;
        if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        const style = getComputedStyle(el);
        if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) <= 0.05) return false;
        let pastScrollport = false;
        for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
          const ps = getComputedStyle(p);
          const flow = ps.overflow + ps.overflowX + ps.overflowY;
          // A real scroll container reaches its content by scrolling, so it never clips; note we are now inside its scrollport.
          if (/auto|scroll/.test(flow) && (p.scrollHeight > p.clientHeight + 1 || p.scrollWidth > p.clientWidth + 1)) { pastScrollport = true; continue; }
          if (!/hidden|clip/.test(flow)) continue;
          // A rounded overflow:hidden wrapper around that scrollport only frames it; the scrollport already governs
          // what is in view, so don't let the wrapper falsely clip options scrolled within a listbox popup (#6).
          if (pastScrollport) continue;
          const pr = p.getBoundingClientRect();
          if (Math.min(rect.right, pr.right) - Math.max(rect.left, pr.left) <= 1 || Math.min(rect.bottom, pr.bottom) - Math.max(rect.top, pr.top) <= 1) return false;
        }
        return true;
      };
      const clean = (text) => (text || '').replace(/\\s+/g, ' ').trim().slice(0, 180);
      const labelOf = (el) => {
        const by = el.getAttribute('aria-labelledby');
        if (by) { const text = by.split(/\\s+/).map(id => document.getElementById(id)?.innerText || '').join(' '); if (clean(text)) return clean(text); }
        if (el.labels && el.labels.length) return clean(Array.from(el.labels).map(l => l.innerText).join(' '));
        const wrap = el.closest('label');
        return wrap ? clean(wrap.innerText) : '';
      };
      const nameOf = (el) => clean(
        el.getAttribute('aria-label') || labelOf(el) || el.getAttribute('title') ||
        (el instanceof HTMLInputElement ? el.placeholder || (['button', 'submit', 'reset'].includes(el.type) ? el.value : '') : '') ||
        (el instanceof HTMLSelectElement ? '' : el.textContent) || el.getAttribute('name') || ''
      );
      // Fields whose value is never shown: passwords, payment cards, one-time codes, files, and fields named like them.
      const SECRET_HINT = /(^|[^a-z])(pass(word|wd|code|phrase)?|pwd|pin|cvv2?|cvc2?|csc|otp|ssn)([^a-z]|$)|card.?(number|num|no)|cc.?(num|csc|cvv|exp)|security.?code|one.?time|verif(y|ication).?code|sms.?code|auth.?code|密码|口令|卡号|验证码|校验码|安全码|动态码/i;
      const secretField = (el) => {
        if (el.type === 'password' || el.type === 'file') return true;
        const tokens = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/);
        if (tokens.some(token => token.startsWith('cc-') || token === 'one-time-code' || token.endsWith('-password'))) return true;
        return SECRET_HINT.test([el.name, el.id, el.getAttribute('aria-label'), labelOf(el), el.placeholder].filter(Boolean).join(' '));
      };
      const VALUE_LIMIT = 60;
      const shownValue = (value) => {
        const chars = Array.from(value);
        return chars.length > VALUE_LIMIT ? JSON.stringify(chars.slice(0, VALUE_LIMIT).join('') + '…') + ' (' + chars.length + ' chars)' : JSON.stringify(value);
      };
      // [what the agent is shown, what the ledger keeps]: the ledger never gets a field's value.
      const stateOf = (el) => {
        if (el instanceof HTMLSelectElement) {
          const options = Array.from(el.options).filter(o => !o.disabled).map(o => clean(o.label || o.text)).filter(Boolean);
          const shown = options.slice(0, 15).map(o => JSON.stringify(o)).join(', ') + (options.length > 15 ? ', +' + (options.length - 15) + ' more' : '');
          const state = ' selected=' + JSON.stringify(clean(el.selectedOptions[0]?.label || '')) + ' options=[' + shown + ']';
          return [state, state];
        }
        if (el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type)) return el.checked ? [' checked', ' checked'] : [' unchecked', ' unchecked'];
        if ((el instanceof HTMLInputElement && !['button', 'submit', 'reset', 'image'].includes(el.type)) || el instanceof HTMLTextAreaElement) {
          if (el instanceof HTMLInputElement && el.type === 'file') {
            const accept = clean(el.getAttribute('accept') || '');
            const meta = (accept ? ' accept=' + JSON.stringify(accept) : '') + (el.multiple ? ' multiple' : '');
            return [(el.value ? ' filled (value hidden)' : ' empty') + meta, (el.value ? ' filled' : ' empty') + meta];
          }
          if (!el.value) return [' empty', ' empty'];
          return [secretField(el) ? ' filled (value hidden)' : ' filled value=' + shownValue(el.value), ' filled'];
        }
        // Custom ARIA combobox/listbox widget: show the selected value and options like a <select>, reading the options
        // from the associated listbox (aria-controls/aria-owns, or an open [role="listbox"]) so a snapshot lists them (#6).
        const role = (el.getAttribute('role') || '').toLowerCase();
        if (role === 'combobox' || el.getAttribute('aria-haspopup') === 'listbox') {
          const active = el.getAttribute('aria-activedescendant');
          const own = el.querySelector('[role="listbox"]');
          const picked = (active && document.getElementById(active)?.textContent) || (own ? '' : (el.value || el.textContent || ''));
          const selected = clean(picked || el.getAttribute('data-value') || '');
          const listId = el.getAttribute('aria-controls') || el.getAttribute('aria-owns');
          const list = (listId && document.getElementById(listId)) || own || document.querySelector('[role="listbox"]');
          const options = list ? Array.from(list.querySelectorAll('[role="option"]')).map(o => clean(o.getAttribute('aria-label') || o.textContent)).filter(Boolean) : [];
          const expandedC = el.getAttribute('aria-expanded');
          const opts = options.length ? ' options=[' + options.slice(0, 15).map(o => JSON.stringify(o)).join(', ') + (options.length > 15 ? ', +' + (options.length - 15) + ' more' : '') + ']' : (expandedC ? ' expanded=' + expandedC : '');
          const state = ' selected=' + JSON.stringify(selected) + opts;
          return [state, state];
        }
        const expanded = el.getAttribute('aria-expanded');
        return expanded ? [' expanded=' + expanded, ' expanded=' + expanded] : ['', ''];
      };
      // Name from content when an element has no text: alt of images, aria-label of parts, <title> of SVG icons.
      const fromContent = (node, depth) => {
        if (depth > 6) return '';
        const parts = [];
        for (const child of Array.from(node.childNodes)) {
          if (child.nodeType === 3) { parts.push(child.textContent); continue; }
          if (child.nodeType !== 1 || child.getAttribute('aria-hidden') === 'true') continue;
          const label = child.getAttribute('aria-label');
          if (label && label.trim()) { parts.push(label); continue; }
          const tag = child.tagName.toLowerCase();
          if (tag === 'img' || (tag === 'input' && child.type === 'image')) { parts.push(child.hasAttribute('alt') ? child.getAttribute('alt') : child.getAttribute('title') || ''); continue; }
          if (tag === 'svg') { parts.push(child.querySelector('title')?.textContent || child.getAttribute('title') || ''); continue; }
          const inner = fromContent(child, depth + 1);
          parts.push(inner.trim() ? inner : child.getAttribute('title') || '');
        }
        return parts.join(' ');`;

// seed: refs handed out in frames are numbered on from the page's, so a ref names one element across all frames.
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
      };
      const fileAnchor = (input) => {
        if (!(input instanceof HTMLInputElement) || input.type !== 'file' || input.disabled || input.getAttribute('aria-disabled') === 'true') return null;
        const lbl = (input.labels && input.labels[0]) || input.closest('label');
        if (lbl && visible(lbl)) return lbl;
        let p = input.parentElement;
        for (let depth = 0; p && p !== document.body && p !== document.documentElement && depth < 5; depth++) {
          if (p.hasAttribute('hidden') || p.getAttribute('aria-hidden') === 'true') return null;
          if (visible(p)) return p;
          p = p.parentElement;
        }
        return null;
      };`;

export const captureScript = (seed: number) => `${snapshotPrelude}${captureHelpers}
      const selector = 'a[href],button,input,textarea,select,summary,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="combobox"],[role="option"],[role="menuitem"],[role="slider"],[contenteditable="true"],[data-agent-challenge-handle]';
      window.__agentRefSeq = Math.max(window.__agentRefSeq || 0, ${seed});
      const items = [];
      for (const el of Array.from(document.querySelectorAll(selector))) {
        if (el.type === 'hidden') continue;
        // Styled controls hide the real input and draw their own look. A checkbox/radio is clicked through its visible label;
        // a styled file input inside an active upload container keeps its ref on the <input type="file"> for direct upload;
        // a transparent submit/button laid over a visible button face still takes the click itself.
        let target = el;
        let uploadHost = null;
        if (!visible(el)) {
          const input = el instanceof HTMLInputElement ? el : null;
          const label = input && ['checkbox', 'radio'].includes(input.type) ? ((input.labels && input.labels[0]) || input.closest('label')) : null;
          const r = el.getBoundingClientRect();
          if (label && visible(label)) target = label;
          else if (input && input.type === 'file') {
            uploadHost = fileAnchor(input);
            if (!uploadHost) continue;
          }
          else if (!(input && ['submit', 'button'].includes(input.type) && r.width > 1 && r.height > 1 && el.parentElement && visible(el.parentElement))) continue;
        }
        let ref = target.getAttribute('data-agent-ref');
        if (!ref) { ref = 'e' + (++window.__agentRefSeq); target.setAttribute('data-agent-ref', ref); }
        // The grip of a slider challenge Waymark found (often a bare div) is listed too, so an agent can drag it (#18).
        const grip = el.hasAttribute('data-agent-challenge-handle');
        const role = el.getAttribute('role') || (grip ? 'slider' : el instanceof HTMLInputElement ? el.type : el.tagName.toLowerCase());
        const [state, stored] = stateOf(el);
        let label = named(el);
        if (!label.name && !label.link && uploadHost) {
          const hostText = clean(nameOf(uploadHost) || fromContent(uploadHost, 0));
          if (hostText) label = { name: '(upload: ' + hostText + ')', inferred: true };
        }
        items.push({ ref, role, ...(grip && !label.name && !label.link ? { name: '(challenge slider handle)', inferred: true } : label), state, stored });
      }
      const headings = Array.from(document.querySelectorAll('h1,h2,h3')).filter(visible)
        .map(el => el.tagName.toLowerCase() + ': ' + nameOf(el)).slice(0, 60);
      return { items, headings, loginCandidate: !!document.querySelector('input[type="password" i]'), document: window.__waymarkDocumentId ||= Math.random().toString(36).slice(2) };
    })()`;

export type Captured = { items: Array<{ ref: string; role: string; name: string; inferred?: boolean; link?: string; state: string; stored: string }>; headings: string[]; document: string; loginCandidate?: boolean };
