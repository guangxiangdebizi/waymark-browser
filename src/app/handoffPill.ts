export interface HandoffPillOptions {
  title: string;
  body: string;
  helpId?: string;
  engine?: string;
  profile?: string;
  onOpen: () => void;
  onResolve?: () => void;
  onCancel?: () => void;
  /** The shell's translator (#122); the card's own words go through it. */
  t?: (key: string, values?: unknown[]) => string;
}

export interface HandoffPillState {
  active: boolean;
  title: string;
  body: string;
  helpId?: string;
  engine?: string;
  profile?: string;
  hasResolve: boolean;
  hasCancel: boolean;
}

let currentPill: HandoffPillOptions | undefined;

export function setActivePill(options?: HandoffPillOptions): void {
  currentPill = options;
}

export function clearActivePill(onlyHelpId?: string): boolean {
  if (onlyHelpId && currentPill?.helpId && currentPill.helpId !== onlyHelpId) return false;
  currentPill = undefined;
  return true;
}

export function getActiveToastState(): HandoffPillState {
  if (!currentPill) return { active: false, title: '', body: '', hasResolve: false, hasCancel: false };
  return {
    active: true,
    title: currentPill.title,
    body: currentPill.body,
    helpId: currentPill.helpId,
    engine: currentPill.engine,
    profile: currentPill.profile,
    hasResolve: Boolean(currentPill.onResolve),
    hasCancel: Boolean(currentPill.onCancel)
  };
}

export function triggerToastAction(action: 'open' | 'resolve' | 'cancel' | 'close'): boolean {
  const pill = currentPill;
  if (!pill) return false;
  clearActivePill();
  if (action === 'open') pill.onOpen();
  else if (action === 'resolve') pill.onResolve?.();
  else if (action === 'cancel') pill.onCancel?.();
  return true;
}

function escapeHtml(text: string): string {
  return String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
}

export function renderHandoffPillHtml(opts: HandoffPillOptions): string {
  const badge = opts.engine ? `<span class="badge">${escapeHtml(opts.engine)}</span>` : '';
  const prof = opts.profile && opts.profile !== 'default' ? `<span class="prof">${escapeHtml(opts.profile)}</span>` : '';
  const t = (key: string) => escapeHtml(opts.t ? opts.t(key) : key);
  const actions = [
    opts.onCancel ? `<button class="btn ghost" id="cancel">${t('取消')}</button>` : '',
    opts.onResolve ? `<button class="btn ok" id="done">${t('完成')}</button>` : '',
    `<button class="cta" id="go">${t('我来处理 →')}</button>`
  ].filter(Boolean).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; user-select: none; }
    body { margin: 0; padding: 12px 14px; font: 13px/1.4 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; background: linear-gradient(135deg, #181c26, #131720); color: #f3f4f6; border: 1px solid #38bdf8; border-radius: 12px; height: 100vh; display: flex; flex-direction: column; justify-content: space-between; cursor: pointer; box-shadow: 0 12px 32px rgba(0,0,0,.6); }
    .top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .tag { color: #38bdf8; font-weight: 700; font-size: 12px; display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; }
    .badge, .prof { background: rgba(56,189,248,.16); color: #7dd3fc; border: 1px solid rgba(56,189,248,.3); border-radius: 999px; padding: 1px 7px; font-size: 10.5px; font-weight: 600; text-transform: uppercase; }
    .prof { background: rgba(167,139,250,.16); color: #c4b5fd; border-color: rgba(167,139,250,.3); text-transform: none; }
    .close { background: transparent; border: none; color: #9ca3af; font-size: 16px; cursor: pointer; padding: 0 4px; line-height: 1; }
    .close:hover { color: #fff; }
    .body { color: #e5e7eb; font-size: 12.5px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
    .foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .hint { color: #9ca3af; font-size: 11px; white-space: nowrap; }
    .acts { display: flex; align-items: center; gap: 6px; }
    .cta, .btn { border: none; border-radius: 6px; padding: 4px 10px; font-size: 12px; font-weight: 600; cursor: pointer; }
    .cta { background: #0284c7; color: #fff; }
    .cta:hover { background: #0369a1; }
    .btn.ok { background: #15803d; color: #fff; }
    .btn.ok:hover { background: #166534; }
    .btn.ghost { background: rgba(255,255,255,.08); color: #d1d5db; }
    .btn.ghost:hover { background: rgba(255,255,255,.15); color: #fff; }
  </style></head><body>
    <div class="top"><div class="tag">Waymark · ${opts.title ? escapeHtml(opts.title) : t('需要您协助')} ${badge}${prof}</div><button class="close" id="x">×</button></div>
    <div class="body">${opts.body ? escapeHtml(opts.body) : t('请点击前往协同视图完成扫码或验证登录')}</div>
    <div class="foot"><span class="hint">${t('同源指纹保护已开启')}</span><div class="acts">${actions}</div></div>
    <script>
      const { ipcRenderer } = require('electron');
      const send = (ch) => (e) => { e.stopPropagation(); ipcRenderer.send(ch); };
      document.getElementById('x').onclick = send('waymark-toast:close');
      document.getElementById('go').onclick = send('waymark-toast:open');
      const done = document.getElementById('done'); if (done) done.onclick = send('waymark-toast:resolve');
      const cancel = document.getElementById('cancel'); if (cancel) cancel.onclick = send('waymark-toast:cancel');
      document.body.onclick = () => ipcRenderer.send('waymark-toast:open');
    </script>
  </body></html>`;
}
