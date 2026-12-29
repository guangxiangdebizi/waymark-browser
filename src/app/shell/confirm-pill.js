(() => {
  // The words come with each request, in the shell's language (src/app/windowText.ts).

  const card = document.getElementById('pill-card');
  const titleEl = document.getElementById('pill-title');
  const queueEl = document.getElementById('pill-queue');
  const summaryEl = document.getElementById('pill-summary');
  const reasonEl = document.getElementById('pill-reason');
  const draftEl = document.getElementById('pill-draft');
  const originEl = document.getElementById('pill-origin');
  const timerEl = document.getElementById('pill-timer');
  const barEl = document.getElementById('pill-bar');
  const btnDeny = document.getElementById('btn-deny');
  const btnTakeover = document.getElementById('btn-takeover');
  const btnAllow = document.getElementById('btn-allow');
  const actions = btnAllow.parentElement;
  /** The next question stands where the last one stood. So long it cannot be answered: a press that began a moment ago,
   *  the second one of a double click or a key held down, was not meant for it. */
  const READ_MS = 600;

  let current = null;
  let remainingMs = 30000;
  let totalMs = 30000;
  let paused = false;
  let settingDefaultFocus = false;
  let tickTimer = null, readTimer = null;
  let lastTick = 0;


  function safeOrigin(url) {
    try { return new URL(url).host || url; } catch { return String(url || '').slice(0, 64); }
  }

  function emitDecision(decision) {
    if (!current || (decision !== 'timeout' && actions.ariaDisabled)) return;
    const id = current.requestId;
    current = null;
    clearInterval(tickTimer);
    window.waymarkConfirm?.decide({ requestId: id, decision });
    window.dispatchEvent(new CustomEvent('waymark-confirm-local', { detail: { requestId: id, decision } }));
  }

  function updateClock() {
    if (!current) return;
    const pack = current.text;
    const pct = totalMs > 0 ? Math.max(0, Math.min(100, (remainingMs / totalMs) * 100)) : 0;
    barEl.style.width = `${pct.toFixed(1)}%`;
    timerEl.textContent = paused ? pack.paused : pack.secs.replace('{0}', String(Math.max(0, Math.ceil(remainingMs / 1000))));
  }

  function startCountdown() {
    clearInterval(tickTimer);
    lastTick = performance.now();
    updateClock();
    tickTimer = setInterval(() => {
      const now = performance.now();
      const dt = now - lastTick;
      lastTick = now;
      if (!paused) {
        remainingMs -= dt;
        if (remainingMs <= 0) {
          remainingMs = 0;
          updateClock();
          emitDecision('timeout');
          return;
        }
      }
      updateClock();
    }, 100);
  }

  /** The text that would go, so that the person says yes to it and not to a button. */
  function renderDraft(fields, pack) {
    draftEl.replaceChildren(...fields.flatMap(field => {
      const label = document.createElement('dt'), text = document.createElement('dd'), whole = { file: pack.file, account: pack.account }[field.fieldLabel];
      label.textContent = whole ? whole : `${field.fieldLabel || pack.text} · ${pack.chars.replace('{0}', String(field.charCount))}`;
      text.textContent = field.masked ? pack.hidden : field.snippet + (field.charCount > field.snippet.length ? '…' : '');
      return [label, text];
    }));
    draftEl.hidden = !fields.length;
  }

  function render(data) {
    const sameRequest = Boolean(current && data && current.requestId === data.requestId);
    current = data;
    if (sameRequest) {
      queueEl.hidden = !(data.pendingCount && data.pendingCount > 1);
      if (!queueEl.hidden) queueEl.textContent = `1 / ${data.pendingCount}`;
      return;
    }
    const pack = data.text;
    document.documentElement.lang = pack.locale;
    document.documentElement.dir = pack.dir;
    if (data.theme === 'dark' || data.theme === 'light') {
      document.documentElement.setAttribute('data-theme', data.theme);
    }
    titleEl.textContent = pack.title;
    btnDeny.textContent = pack.deny;
    btnTakeover.textContent = pack.takeover;
    btnAllow.textContent = pack.allow;
    summaryEl.textContent = String(data.summary || data.actionKind || '');
    reasonEl.textContent = Array.isArray(data.reasons) && data.reasons.length ? data.reasons[0] : '';
    reasonEl.hidden = !reasonEl.textContent;
    renderDraft(Array.isArray(data.draftPreview) ? data.draftPreview : [], pack);
    originEl.textContent = safeOrigin(data.url);
    if (data.pendingCount && data.pendingCount > 1) {
      queueEl.hidden = false;
      queueEl.textContent = `1 / ${data.pendingCount}`;
    } else {
      queueEl.hidden = true;
    }
    actions.ariaDisabled = 'true';
    clearTimeout(readTimer);
    readTimer = setTimeout(() => { actions.ariaDisabled = null; }, READ_MS);
    totalMs = Math.max(2000, Number(data.timeoutMs || 30000));
    remainingMs = totalMs;
    paused = false;
    startCountdown();
    // Safe default focus on Deny without prematurely pausing the fail-closed countdown.
    settingDefaultFocus = true;
    btnDeny.focus();
    settingDefaultFocus = false;
    requestAnimationFrame(() => {
      const rect = card.getBoundingClientRect();
      window.waymarkConfirm?.reportSize(Math.ceil(rect.height + 16));
    });
  }

  card.addEventListener('mouseenter', () => { paused = true; updateClock(); });
  card.addEventListener('mouseleave', () => { paused = false; lastTick = performance.now(); updateClock(); });
  card.addEventListener('focusin', () => { if (settingDefaultFocus) return; paused = true; updateClock(); });
  card.addEventListener('focusout', () => { if (!card.matches(':hover')) { paused = false; lastTick = performance.now(); updateClock(); } });

  btnDeny.addEventListener('click', e => { if (e.isTrusted) emitDecision('deny'); });
  btnTakeover.addEventListener('click', e => { if (e.isTrusted) emitDecision('deny-takeover'); });
  btnAllow.addEventListener('click', e => { if (e.isTrusted) emitDecision('allow'); });
  window.addEventListener('keydown', e => {
    if (!e.isTrusted || !current || e.repeat) return;
    if (e.key === 'Escape') { e.preventDefault(); emitDecision('deny'); }
    else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); emitDecision('allow'); }
  });

  window.waymarkConfirm?.onShow(render);
  window.__waymarkConfirmRender = render;
})();
