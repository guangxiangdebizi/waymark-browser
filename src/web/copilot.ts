const STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; background: #111318; color: #e8eaf0; display: flex; flex-direction: column; height: 100vh; overflow: hidden; user-select: none; }
  .bar { display: flex; align-items: center; gap: 8px; padding: 7px 12px; background: #1b1e26; border-bottom: 1px solid #2b303d; flex-shrink: 0; flex-wrap: wrap; }
  .badge { background: rgba(16,185,129,.16); color: #34d399; border: 1px solid rgba(52,211,153,.35); padding: 2px 8px; border-radius: 999px; font-weight: 600; font-size: 12px; white-space: nowrap; }
  .url { flex: 1; min-width: 160px; color: #9aa3b5; font-family: ui-monospace, Consolas, monospace; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .help { display: none; align-items: center; gap: 10px; padding: 8px 14px; background: linear-gradient(90deg, #3b2a0a, #2c2109); border-bottom: 1px solid #855c14; color: #fde68a; flex-shrink: 0; }
  .help.show { display: flex; flex-wrap: wrap; }
  .help-text, .badge { overflow-wrap: anywhere; min-width: min(100%, 180px); }
  .badge { overflow: hidden; text-overflow: ellipsis; }
  .help-text { flex: 1; font-size: 13px; }
  .help-text b { color: #fff; }
  .input-row { display: flex; max-width: 100%; align-items: center; gap: 6px; }
  input.txt { background: #101217; color: #f3f4f6; border: 1px solid #363c4c; border-radius: 6px; padding: 4px 9px; width: 220px; font-size: 12px; outline: none; }
  @media (max-width: 600px), (pointer: coarse) {
    .input-row { width: 100%; flex-wrap: wrap; }
    .input-row .txt { min-width: 0; width: auto; flex: 1 1 160px; height: 44px; font-size: 16px; }
    .input-row button, .help button { min-height: 44px; flex: auto; }
    .bar { max-height: 50vh; overflow-y: auto; }
  }
  input.txt:focus { border-color: #38bdf8; }
  button { background: #282e3d; color: #e5e7eb; border: 1px solid #3b4357; border-radius: 6px; padding: 4px 10px; font-size: 12px; cursor: pointer; white-space: nowrap; }
  button:hover { background: #333b4d; }
  button.ok { background: #059669; border-color: #10b981; color: #fff; font-weight: 600; }
  button.ok:hover { background: #047857; }
  .stage { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; position: relative; overflow: hidden; padding: 8px; background: #0d0f14; }
  .frame-wrap { position: relative; min-height: 0; max-width: 100%; max-height: 100%; display: inline-flex; box-shadow: 0 12px 36px rgba(0,0,0,.55); border-radius: 6px; overflow: hidden; border: 1px solid #262b36; }
  img#screen { display: block; max-width: 100%; max-height: calc(100vh - 96px); width: auto; height: auto; object-fit: contain; cursor: pointer; background: #fff; }
  .ripple { position: absolute; width: 20px; height: 20px; margin: -10px 0 0 -10px; border-radius: 50%; border: 2px solid #38bdf8; background: rgba(56,189,248,.25); pointer-events: none; animation: pop .45s ease-out forwards; }
  @keyframes pop { from { transform: scale(.4); opacity: 1; } to { transform: scale(1.9); opacity: 0; } }
  .status-pill { position: absolute; right: 14px; bottom: 12px; background: rgba(17,19,24,.82); color: #9ca3af; padding: 3px 9px; border-radius: 999px; font-size: 11px; border: 1px solid #2b303d; pointer-events: none; }
  #keytrap { position: fixed; left: -9999px; top: 0; width: 1px; height: 1px; opacity: 0; }`;

const CLIENT_EVENTS = `
  const rel = (ev) => {
    const r = img.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return { rx: Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)), ry: Math.max(0, Math.min(1, (ev.clientY - r.top) / r.height)), px: ev.clientX - r.left, py: ev.clientY - r.top };
  };
  img.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    const p = rel(ev);
    if (p) { downAt = p; img.setPointerCapture(ev.pointerId); }
  });
  img.addEventListener('pointerup', (ev) => {
    if (!downAt) return;
    const up = rel(ev) || downAt;
    const dist = Math.hypot(up.px - downAt.px, up.py - downAt.py);
    const dot = document.createElement('div');
    dot.className = 'ripple'; dot.style.left = up.px + 'px'; dot.style.top = up.py + 'px';
    wrap.appendChild(dot); setTimeout(() => dot.remove(), 460);
    if (dist > 14) void postAct({ kind: 'drag', fromRx: downAt.rx, fromRy: downAt.ry, toRx: up.rx, toRy: up.ry }, '拟人拖动滑块…');
    else { keytrap.focus(); void postAct({ kind: 'click', rx: up.rx, ry: up.ry }, '拟人轨迹点击…'); }
    downAt = null;
  });
  let wheelTimer = null, accY = 0, lastW = { rx: 0.5, ry: 0.5 };
  img.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const p = rel(ev); if (p) lastW = p;
    accY += ev.deltaY;
    if (!wheelTimer) wheelTimer = setTimeout(() => {
      const dy = Math.max(-900, Math.min(900, accY)); accY = 0; wheelTimer = null;
      void postAct({ kind: 'wheel', rx: lastW.rx, ry: lastW.ry, deltaX: 0, deltaY: dy }, '滚动页面…');
    }, 110);
  }, { passive: false });
  let typeBuf = '', typeTimer = null;
  keytrap.addEventListener('keydown', (ev) => {
    if (document.activeElement === quickText) return;
    if (ev.key === 'Backspace' || ev.key === 'Enter' || ev.key === 'Tab' || ev.key === 'Escape') {
      ev.preventDefault(); void postAct({ kind: 'key', key: ev.key }, '按键 ' + ev.key);
    }
  });
  keytrap.addEventListener('input', () => {
    if (!keytrap.value) return;
    typeBuf += keytrap.value; keytrap.value = '';
    clearTimeout(typeTimer);
    typeTimer = setTimeout(() => { const t = typeBuf; typeBuf = ''; if (t) void postAct({ kind: 'type', text: t }, '拟人节奏输入…'); }, 180);
  });`;

function clientPoller(pageId: number): string {
  return `(() => {
  const pageId = ${pageId};
  const img = document.getElementById('screen'), wrap = document.getElementById('wrap'), pill = document.getElementById('pill');
  const urlBox = document.getElementById('urlBox'), badge = document.getElementById('engineBadge');
  const helpBanner = document.getElementById('helpBanner'), helpReason = document.getElementById('helpReason');
  const resolveBtn = document.getElementById('resolveBtn'), quickText = document.getElementById('quickText'), keytrap = document.getElementById('keytrap');
  let activeHelpId = null, busyFrame = false, downAt = null, lastUrl = '';
  const postAct = async (payload, label) => {
    pill.textContent = label || '拟人代发中…';
    try { await fetch('/api/copilot/' + pageId + '/act', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); setTimeout(pullFrame, 80); } catch {}
  };
  ${CLIENT_EVENTS}
  const sendQuick = (submit) => {
    const val = quickText.value; if (!val && !submit) return;
    quickText.value = '';
    if (val) void postAct({ kind: 'type', text: val, submit: !!submit }, '拟人节奏输入…');
    else if (submit) void postAct({ kind: 'key', key: 'Enter' }, '按键 Enter');
  };
  document.getElementById('sendBtn').onclick = () => sendQuick(false);
  document.getElementById('enterBtn').onclick = () => postAct({ kind: 'key', key: 'Enter' }, '按键 Enter');
  document.getElementById('bkspBtn').onclick = () => postAct({ kind: 'key', key: 'Backspace' }, '按键 Backspace');
  quickText.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); sendQuick(false); } });
  resolveBtn.onclick = async () => {
    if (!activeHelpId) return;
    await fetch('/api/human-help/' + encodeURIComponent(activeHelpId) + '/resolve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note: 'completed via co-pilot' }) }).catch(() => {});
    void pullMeta();
  };
  async function pullFrame() {
    if (busyFrame || document.visibilityState === 'hidden') return;
    busyFrame = true;
    try {
      const r = await fetch('/api/copilot/' + pageId + '/frame?t=' + Date.now(), { cache: 'no-store' });
      if (r.ok) { const next = URL.createObjectURL(await r.blob()); const prev = lastUrl; lastUrl = next; img.src = next; if (prev) URL.revokeObjectURL(prev); pill.textContent = '实时同源投射 · 点击/扫码即生效'; }
    } catch {} finally { busyFrame = false; }
  }
  async function pullMeta() {
    if (document.visibilityState === 'hidden') return;
    try {
      const r = await fetch('/api/copilot/' + pageId + '/meta', { cache: 'no-store' });
      if (!r.ok) return;
      const m = await r.json();
      if (m.title) document.title = m.title;
      urlBox.textContent = m.url || '';
      badge.textContent = '🛡️ 同源指纹沙盒 · ' + (m.engine || 'chrome').toUpperCase() + (m.profile ? ' (' + m.profile + ')' : '');
      if (m.help && m.help.id) { activeHelpId = m.help.id; helpReason.textContent = m.help.reason || '需要您协助登录或验证'; helpBanner.classList.add('show'); }
      else { activeHelpId = null; helpBanner.classList.remove('show'); }
    } catch {}
  }
  setInterval(pullFrame, 380); setInterval(pullMeta, 1200); void pullMeta(); void pullFrame();
})();`;
}

export function copilotHtml(pageId: number, _lang = 'zh-CN'): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>协同视图 · Tab ${pageId}</title><style>${STYLE}</style></head>
<body>
  <div id="helpBanner" class="help">
    <div class="help-text">🔐 <b id="helpReason">需要您协助登录或验证</b> — 可直接手机扫码，或在下方画面点击/输入验证码（Waymark 按拟人曲线与节奏同源代发，绝不改变底层浏览器指纹与视口）</div>
    <button class="ok" id="resolveBtn">✅ 我已完成登录，让 AI 继续</button>
  </div>
  <div class="bar">
    <span class="badge" id="engineBadge">🛡️ 同源指纹沙盒</span>
    <span class="url" id="urlBox">正在连接实时画面…</span>
    <div class="input-row">
      <input class="txt" id="quickText" placeholder="粘贴/输入手机号或验证码，回车发送" autocomplete="off">
      <button id="sendBtn">拟人键入</button><button id="enterBtn">回车</button><button id="bkspBtn">退格</button>
    </div>
  </div>
  <div class="stage"><div class="frame-wrap" id="wrap"><img id="screen" alt="实时画面加载中…" draggable="false"></div><div class="status-pill" id="pill">同源投射中</div></div>
  <input id="keytrap" autocomplete="off"><script>${clientPoller(pageId)}</script>
</body></html>`;
}
