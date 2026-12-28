(() => {
  'use strict';
  /**
   * Something changed, so read again, but not for every single change (#382).
   *
   * The first word sets the time and later ones leave it, so that a stream without a pause cannot put the reading off for
   * as long as it lasts. What happens while a reading is under way asks for one more after it. Two never overlap: an
   * answer that comes late cannot replace a newer one.
   */
  window.WaymarkPace = (ms, read) => {
    let timer, reading = false, again = false;
    const go = async () => {
      timer = undefined;
      reading = true;
      try { await read(); } catch { /* what is shown stays; the next word tries again */ }
      reading = false;
      if (again) { again = false; soon(); }
    };
    function soon() {
      if (reading) again = true;
      else timer ??= setTimeout(go, ms);
    }
    return soon;
  };
})();
