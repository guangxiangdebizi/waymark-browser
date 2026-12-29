// What the keys do in an open menu, the same in the window and in the console: the arrows, Home and End choose, Tab
// leaves it. Whoever closes the menu gives the focus back to what opened it.
(function (root) {
  'use strict';
  root.WaymarkMenuKeys = (box, close) => {
    box.onkeydown = event => {
      if (event.key === 'Tab') { close(); return; }
      const all = [...box.querySelectorAll('button')], at = Math.max(0, all.indexOf(document.activeElement));
      const to = { ArrowDown: (at + 1) % all.length, ArrowUp: at - 1, Home: 0, End: -1 }[event.key];
      if (to === undefined) return;
      event.preventDefault();
      all.at(to)?.focus();
    };
  };
})(window);
