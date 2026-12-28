/**
 * Browser-side: the dialogs a person has in front of them (#103). An overlay is often the last thing in the document, so
 * document order alone lists it after everything it covers.
 *
 * `openDialogs(all)`: elements that say they are a dialog, are on show with some area, and are hit where they are drawn,
 * so that one covered by another does not count. Modal ones come first, then the later in the document, which lies on
 * top. A wrapper without area of its own stands for what it holds.
 * `dialogOf(el, dialogs)`: the innermost of them that `el` is in, as an index, or -1.
 * Needs DEEP_DOM_SOURCE, VISIBLE_SOURCE, HIT_SOURCE and nameOf.
 */
export const OPEN_DIALOGS_SOURCE = `
      const DIALOG = 'dialog[open],[role="dialog" i],[role="alertdialog" i],[aria-modal="true" i]', DIALOG_SIDE = 40;
      const openDialogs = all => {
        const roomy = el => { const r = el.getBoundingClientRect(); return r.width >= DIALOG_SIDE && r.height >= DIALOG_SIDE && visible(el) ? r : null; };
        const found = [];
        all.forEach((el, order) => {
          if (!el.matches(DIALOG) || el.getAttribute('aria-hidden') === 'true') return;
          let r = roomy(el);
          if (!r) for (const part of deepAll(el)) if ((r = roomy(part))) break;
          if (!r) return;
          const left = Math.max(0, r.left), top = Math.max(0, r.top), width = Math.min(innerWidth, r.right) - left, height = Math.min(innerHeight, r.bottom) - top;
          const hit = width > 0 && height > 0 && [[0.5, 0.5], [0.5, 0.1], [0.5, 0.9], [0.1, 0.5], [0.9, 0.5]].some(([x, y]) => within(el, hitAt(left + width * x, top + height * y)));
          if (hit) found.push({ el, order, modal: el.matches(':modal') || el.getAttribute('aria-modal') === 'true' || (el.getAttribute('role') || '').toLowerCase() === 'alertdialog' });
        });
        return found.sort((a, b) => Number(b.modal) - Number(a.modal) || b.order - a.order);
      };
      const dialogOf = (el, dialogs) => {
        for (let n = el; n; n = composedParent(n)) { const at = dialogs.findIndex(dialog => dialog.el === n); if (at >= 0) return at; }
        return -1;
      };
      const dialogName = el => clean(el.getAttribute('aria-label') || labelOf(el) || (deepAll(el, n => /^h[1-6]$/.test(n.localName) && visible(n))[0] || {}).innerText || '');`;
