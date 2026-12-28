(() => {
  // The card that says a file came (src/app/savedFiles.ts, #292). It holds names and words only, no paths: what a button
  // does is decided in the main process, which knows the file by its number.
  const el = id => document.getElementById(id);
  const ICONS = { saved: 'M3.5 8.5l3 3 6-7', running: 'M8 2.5v7.5M4.8 7 8 10.2 11.2 7M3 13.5h10', bad: 'M8 2.5 14 13H2zM8 6.5v3M8 11.3v.1' };
  const LOOK = { saved: 'saved', running: 'running', quarantined: 'bad', not_saved: 'bad' };
  /** The end of a name says what kind of file it is, so a long one loses its middle. */
  const short = name => { const all = [...name]; return all.length > 56 ? all.slice(0, 36).join('') + '…' + all.slice(-16).join('') : name; };

  function rowOf({ key, name, status, problem }, text) {
    const row = document.createElement('div'), look = LOOK[status];
    row.className = 'row ' + look;
    row.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${ICONS[look]}"/></svg><div class="say"></div>`;
    const called = Object.assign(document.createElement('bdi'), { textContent: short(name), title: name });
    const [before, after] = text[status].split('{0}');
    row.querySelector('.say').append(before, called, after ?? '');
    if (problem) row.append(Object.assign(document.createElement('div'), { className: 'problem', textContent: problem }));
    const acts = Object.assign(document.createElement('div'), { className: 'acts' });
    for (const act of status === 'saved' ? ['folder', 'save'] : ['list']) {
      const button = Object.assign(document.createElement('button'), { type: 'button', textContent: text[act] });
      button.dataset.act = act;
      button.addEventListener('click', () => window.waymarkFiles.act(key, act));
      acts.append(button);
    }
    row.append(acts);
    return row;
  }

  window.waymarkFiles.onShow(({ rows, more, text }) => {
    document.documentElement.lang = text.locale;
    document.documentElement.dir = text.dir;
    el('rows').replaceChildren(...rows.map(row => rowOf(row, text)));
    el('more').hidden = !more;
    el('more').textContent = text.more.replace('{0}', more);
    el('shut').title = text.shut;
    el('shut').setAttribute('aria-label', text.shut);
  });
  el('more').addEventListener('click', () => window.waymarkFiles.act(0, 'list'));
  el('shut').addEventListener('click', () => window.waymarkFiles.act(0, 'shut'));
  // Whoever reads or aims at it has all the time they need.
  const card = el('card');
  new ResizeObserver(() => window.waymarkFiles.reportSize(Math.ceil(card.getBoundingClientRect().height) + 14)).observe(card);
  card.addEventListener('pointerenter', () => window.waymarkFiles.hold(true));
  card.addEventListener('pointerleave', () => window.waymarkFiles.hold(false));
  document.addEventListener('focusin', event => { if (event.target.matches(':focus-visible')) window.waymarkFiles.hold(true); });
  window.addEventListener('blur', () => window.waymarkFiles.hold(false));
})();
