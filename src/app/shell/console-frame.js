// The frame around a page: how much room there is, the menu, and the dock at the right. The widths are named in
// src/web/tokensCss.ts.
(function () {
  'use strict';

  const root = document.documentElement, style = getComputedStyle(root);
  /** A length of the tokens in pixels of this window; in the tokens it may follow the reader's size of type. */
  const px = name => { const text = style.getPropertyValue('--' + name).trim(), size = parseFloat(text) || 0; return text.endsWith('rem') ? size * parseFloat(style.fontSize) : size; };

  /**
   * The menu can be folded to a rail and unfolded, and stays so on this device. As long as nobody has, and again when they
   * take it back, it goes by the window: `data-menu` stands only for a choice.
   */
  window.WaymarkMenu = ({ ic }) => {
    const { t } = window.WaymarkI18n, button = Object.assign(document.createElement('button'), { type: 'button', className: 'menu-fold', id: 'menu-fold' });
    button.setAttribute('aria-controls', 'nav');
    document.querySelector('#nav').append(button);
    const full = () => px('nav') >= px('at-word');
    function draw() {
      const open = full(), said = open ? t('收起菜单') : t('展开菜单');
      if (button.title === said) return;
      button.innerHTML = `${ic('menu')}<span>${said}</span>`;
      button.title = said;
      button.setAttribute('aria-label', said);
      button.setAttribute('aria-expanded', String(open));
    }
    button.onclick = () => {
      const wanted = full() ? 'rail' : 'full';
      delete root.dataset.menu;
      lay();
      const same = full() === (wanted === 'full');
      if (!same) root.dataset.menu = wanted;
      try { if (same) localStorage.removeItem('waymark.menu'); else localStorage.setItem('waymark.menu', wanted); } catch { /* a private window */ }
      lay();
    };
    changed = draw;
    draw();
  };

  const dock = document.querySelector('#dock');
  /** Told after each change of the frame. */
  let changed = () => undefined;
  let width = 0;
  /**
   * Beside the page as long as the page keeps the least it needs, and over it otherwise. The menu gives way first: it
   * takes the form it has in a window that is narrower by the width of the dock.
   */
  function lay() {
    delete root.dataset.dock;
    root.removeAttribute('data-tight');
    root.style.setProperty('--dock', '0px');
    if (!width) { changed(); return; }
    root.toggleAttribute('data-tight', innerWidth - width < px('at-names'));
    const beside = root.clientWidth - px('nav') - width >= px('at-hand');
    if (!beside) root.removeAttribute('data-tight');
    root.style.setProperty('--dock', beside ? width + 'px' : '0px');
    root.style.setProperty('--dock-w', width + 'px');
    root.dataset.dock = beside ? 'beside' : 'over';
    changed();
  }
  addEventListener('resize', lay);

  window.WaymarkDock = {
    /** Where its content goes. Empty and hidden until somebody opens it. */
    root: dock,
    /** Shows it, `wide` pixels wide. Called again while it is open it only changes the width, so it can follow a pointer. */
    open(wide) { width = Math.max(1, Math.round(wide)); dock.hidden = false; lay(); },
    close() { width = 0; dock.hidden = true; lay(); },
    /** It lies over the page, as there is no room beside it. Changes with the window. */
    get over() { return root.dataset.dock === 'over'; }
  };

  /** What the keyboard of a phone covers. A page somebody has zoomed into has a smaller view too, and no keyboard for it. */
  const view = window.visualViewport;
  function keys() {
    const covered = view.scale < 1.05 ? innerHeight - view.height - view.offsetTop : 0;
    // The bar with the address comes and goes by less than this.
    root.style.setProperty('--keys', covered > 80 ? Math.round(covered) + 'px' : '0px');
  }
  for (const change of ['resize', 'scroll']) view?.addEventListener(change, keys);

  window.WaymarkRoom = { px };
})();
