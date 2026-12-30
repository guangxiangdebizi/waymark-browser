// What stands half filled in in a form, until it is saved or given up. Escape, a press beside the dialog, Back and
// another page close a form by mistake, and a new language or a refresh begins the page anew: the next time the same form
// is opened it has what stood there, says so, and can begin empty. Of this tab only; nothing of it is sent anywhere.
(function () {
  'use strict';

  const { th } = window.WaymarkI18n;
  const KEY = 'waymark.form.', SOON_MS = 250;
  const kept = new Map(), open = new Set();
  addEventListener('pagehide', () => { for (const { note } of open) note(); });
  const area = work => { try { return work(sessionStorage); } catch { return undefined; /* a private window */ } };

  /** `lasting` is what may outlive a refresh, or null: a form leaves out what can hold a password or a key, such as the text of a script. */
  function put(name, value, lasting) {
    kept.set(name, value);
    area(store => lasting === null ? store.removeItem(KEY + name) : store.setItem(KEY + name, JSON.stringify(lasting)));
  }
  const drop = name => { kept.delete(name); area(store => store.removeItem(KEY + name)); };
  function of(name) {
    if (!kept.has(name)) { const text = area(store => store.getItem(KEY + name)); try { if (text) kept.set(name, JSON.parse(text)); } catch { /* it was cut */ } }
    return kept.get(name);
  }

  /**
   * Notes what stands in the form in `box` whenever somebody changes something. `read()` answers with it, and with what
   * of it may last in `lasting`. The answer is called when the form is closed, with whether it is over: saved or given up.
   */
  function follow(box, name, read) {
    let timer;
    const first = JSON.stringify(read().value);
    // To look at a form and to press in it changes nothing yet.
    const note = () => { clearTimeout(timer); const { value, lasting } = read(); if (kept.has(name) || JSON.stringify(value) !== first) put(name, value, lasting); };
    for (const one of open) if (!one.box.isConnected) open.delete(one);
    const own = { box, note };
    open.add(own);
    const change = () => { clearTimeout(timer); if (open.has(own)) timer = setTimeout(note, SOON_MS); };
    for (const type of ['input', 'change', 'click', 'paste']) box.addEventListener(type, change);
    return over => { open.delete(own); if (over) { clearTimeout(timer); drop(name); } else note(); };
  }

  /** Above a form that has something from before. */
  const notice = () => `<p class="rc-kept" role="status">${th('这是你上次没填完的。')} <button type="button" data-afresh>${th('从头填')}</button></p>`;

  window.WaymarkDrafts = { of, drop, follow, notice };
})();
