export function bindInput({img,pill,keytrap,quickText,act,pullFrame,needsPolling}) {
  const {t} = window.WaymarkI18n;
  const dropped = t('操作不完整，未发送。请重试。');
  const uncertain = t('传输中断，操作可能已生效。请先检查画面。');
  const ready = t('实时画面 · 拖动时同步操作');
  const stopped = t('拖动已中断，部分操作可能已生效。请检查画面后重试。');
  let queue = Promise.resolve(), generation = 0;
  function send(events) {
    const samples = events.map((event, seq) => ({...event, seq}));
    const payload = {kind:'human.raw', samples, count:samples.length};
    const current = generation;
    queue = queue.then(async () => {
      if (current !== generation) return;
      const r = await act(payload);
      if (!r.ok) { generation++; pill.textContent = r.status === 400 ? dropped : uncertain; }
      else pill.textContent = ready;
      void pullFrame();
      return r.ok;
    }).catch(() => { generation++; pill.textContent = uncertain; });
    return queue;
  }

  const loc = e => {
    const r = img.getBoundingClientRect();
    const unit = v => Math.min(1, Math.max(0, v));
    return {rx: unit((e.clientX-r.left)/r.width), ry: unit((e.clientY-r.top)/r.height)};
  };
  let contact, keys = [], hover = [], composing = false, hoverTimer;
  const sending = new Set();
  const held = new Set();
  const interrupt = g => {
    if (!sending.delete(g)) return;
    if (contact === g) contact = undefined;
    g.cancelled = true;
    g.finish?.();
    clearInterval(g.pulse);
    clearInterval(g.frames);
    pill.textContent = stopped;
    act({kind:'human.stream',id:g.id,cancel:true},{keepalive:true}).catch(()=>{});
  };
  const discard = () => {
    keys = []; hover = []; held.clear(); composing = false;
    if (sending.size) sending.forEach(interrupt);
    else pill.textContent = dropped;
  };
  const flush = g => {
    if (!g.active || g.cancelled || g.inFlight) return;
    const samples = g.pending.splice(0,128);
    const payload = {kind:'human.stream', id:g.id, chunk:g.chunk++, count:samples.length, samples};
    const last = samples.at(-1)?.type === 'pointerup';
    g.inFlight = true;
    act(payload,{signal:AbortSignal.timeout(850)}).then(r=>{
      if (!r.ok) return interrupt(g);
      if (last && sending.delete(g)) {
        clearInterval(g.frames);
        g.finish();
        pill.textContent = ready;
        void pullFrame();
      }
    }).catch(()=>interrupt(g)).finally(()=>{
      g.inFlight = false;
      if (g.pending.length) flush(g);
    });
  };
  const point = e => ({type:e.type, ...loc(e), pressure:e.pressure, pointerId:e.pointerId,
    pointerType:e.pointerType, buttons:e.buttons, t:e.timeStamp});
  const flushHover = () => { clearTimeout(hoverTimer); hoverTimer = undefined; if (hover.length) send(hover); hover = []; };
  const append = e => contact.pending.push({...point(e),seq:contact.seq++});
  img.addEventListener('pointerdown', e => {
    if (!e.isPrimary || e.button !== 0 || contact) return discard();
    flushHover();
    img.setPointerCapture(e.pointerId);
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
    const g = contact = {id,pointerId:e.pointerId,chunk:0,seq:0,pending:[],generation};
    sending.add(g);
    append(e);
    const start = performance.now();
    queue = queue.then(() => {
      if (g.cancelled) return;
      if (performance.now()-start>600 || generation !== g.generation) return interrupt(g);
      return new Promise(done=>{
        g.finish = done;
        g.active = true;
        flush(g);
        if (contact === g) g.pulse = setInterval(()=>flush(g),180);
        if (needsPolling()) g.frames = setInterval(pullFrame,50);
      });
    });
  });
  img.addEventListener('pointermove', e => {
    if (contact ? e.pointerId !== contact.pointerId : e.buttons || e.pointerType !== 'mouse') return;
    const samples = e.getCoalescedEvents?.() || [];
    for (const p of samples.length ? samples : [e]) contact ? append(p) : hover.push(point(p));
    if (contact) {
      if (contact.pending.length > 256) return discard();
      flush(contact);
    } else hoverTimer ??= setTimeout(flushHover, 40);
  });
  img.addEventListener('pointerup', e => {
    if (!contact || e.pointerId !== contact.pointerId) return;
    append(e);
    clearInterval(contact.pulse);
    flush(contact);
    contact = undefined;
    if (e.pointerType !== 'touch') keytrap.focus({preventScroll:true});
  });
  img.addEventListener('pointercancel', discard);
  img.addEventListener('lostpointercapture', () => { if (contact) discard(); });
  img.addEventListener('contextmenu', e => e.preventDefault());
  img.addEventListener('wheel', e => {
    e.preventDefault(); flushHover();
    send([{type:'wheel', ...loc(e), dx:e.deltaX, dy:e.deltaY, t:e.timeStamp}]);
  }, {passive:false});
  const leave = () => { if (held.size || sending.size || composing) discard(); };
  for (const name of ['blur','pagehide','offline']) window.addEventListener(name,leave);
  document.addEventListener('visibilitychange', () => { if (document.hidden) leave(); });
  const keyEvent = e => {
    if (composing || e.isComposing || e.key === 'Process' || e.key === 'Unidentified') return;
    if (e.key === 'Dead' || (Array.from(e.key).length === 1 && e.key.codePointAt(0) > 126)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) { if (held.size) discard(); return; }
    if (e.type === 'keydown') held.add(e.code || e.key);
    else if (!held.delete(e.code || e.key)) return;
    e.preventDefault();
    keys.push({type:e.type, key:e.key, code:e.code, keyCode:e.keyCode, isComposing:e.isComposing, t:e.timeStamp});
    if (keys.length > 4096) return discard();
    if (!held.size) { send(keys); keys = []; }
  };
  keytrap.addEventListener('keydown', keyEvent);
  keytrap.addEventListener('keyup', keyEvent);
  keytrap.addEventListener('blur', () => { if (held.size) discard(); });
  keytrap.addEventListener('compositionstart', () => { held.clear(); keys = []; composing = true; });
  keytrap.addEventListener('compositionend', e => {
    composing = false;
    if (e.data) send([{type:'composition', text:e.data, t:e.timeStamp}]);
    keytrap.value = '';
  });
  keytrap.addEventListener('input', e => {
    if (composing || e.isComposing || e.inputType === 'insertCompositionText') return;
    if (keytrap.value) send([{type:'text', text:keytrap.value, t:e.timeStamp}]);
    keytrap.value = '';
  });
  const sendButton = document.getElementById('sendBtn');
  const quick = async () => {
    if (sendButton.disabled || !quickText.value) return;
    const text = quickText.value;
    sendButton.disabled = true;
    try {
      const ok = await send([{type:'text', text, t:performance.now()}]);
      if (ok && quickText.value === text) quickText.value = '';
    } finally { sendButton.disabled = false; }
  };
  sendButton.onclick = quick;
  for (const [id,key] of [['enterBtn','Enter'],['bkspBtn','Backspace']]) {
    document.getElementById(id).onclick = () => send([{type:'command', key, t:performance.now()}]);
  }
  quickText.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); quick(); }
  });

  return () => { generation++; clearTimeout(hoverTimer); discard(); };
}
