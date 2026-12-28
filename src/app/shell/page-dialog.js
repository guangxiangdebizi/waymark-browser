(() => {
  // The page's own words are shown as text only, under a title that says who is speaking.
  // The words come with each dialog, in the shell's language (src/app/windowText.ts).
  const el = id => document.getElementById(id);
  const form = el('dialog'), field = el('field'), cancel = el('cancel'), accept = el('accept');
  let kind = '';

  function reply(accepted) {
    window.waymarkDialog.answer({ accept: accepted, ...(accepted && kind === 'prompt' ? { text: field.value } : {}), mute: el('mute').checked });
  }
  form.addEventListener('submit', event => { event.preventDefault(); reply(true); });
  cancel.addEventListener('click', () => reply(false));
  document.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); reply(kind === 'alert'); } });

  window.waymarkDialog.onShow(data => {
    const s = data.text;
    document.documentElement.lang = s.locale;
    document.documentElement.dir = s.dir;
    kind = data.kind;
    const leaving = kind === 'beforeunload', known = Boolean(data.defaultValue);
    el('title').textContent = leaving ? s.leaveTitle : data.origin ? s.says.replace('{0}', data.origin) : s.saysPage;
    el('message').textContent = leaving ? (known ? s.leaveText : s.leaveAgain) : data.message;
    field.hidden = kind !== 'prompt';
    if (kind === 'prompt') field.value = data.defaultValue;
    cancel.hidden = kind === 'alert';
    cancel.textContent = leaving ? s.stay : s.cancel;
    accept.textContent = leaving ? (known ? s.leave : s.allowLeave) : s.ok;
    el('mute-row').hidden = !data.repeated;
    el('mute-text').textContent = s.mute;
    if (kind === 'prompt') { field.focus(); field.select(); } else accept.focus();
    window.waymarkDialog.reportSize(Math.ceil(form.getBoundingClientRect().height) + 34);
  });
})();
