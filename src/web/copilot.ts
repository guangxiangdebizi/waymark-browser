import { createTranslator } from '../i18n.js';

const STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; background: #111318; color: #e8eaf0; display: flex; flex-direction: column; height: 100vh; height: 100dvh; overflow: hidden; user-select: none; }
  .bar { display: flex; align-items: center; gap: 8px; padding: 7px 12px; background: #1b1e26; border-bottom: 1px solid #2b303d; flex-shrink: 0; flex-wrap: wrap; }
  .badge { background: rgba(16,185,129,.16); color: #34d399; border: 1px solid rgba(52,211,153,.35); padding: 2px 8px; border-radius: 999px; font-weight: 600; font-size: 12px; white-space: nowrap; }
  .url { flex: 1; min-width: 160px; color: #9aa3b5; font-family: ui-monospace, Consolas, monospace; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .help { display: none; align-items: center; gap: 10px; padding: 8px 14px; background: linear-gradient(90deg, #3b2a0a, #2c2109); border-bottom: 1px solid #855c14; color: #fde68a; flex-shrink: 0; }
  .help.show { display: flex; flex-wrap: wrap; }
  .help-text, .badge { overflow-wrap: anywhere; min-width: min(100%, 180px); }
  .badge { overflow: hidden; text-overflow: ellipsis; }
  .help-text { flex: 1; font-size: 13px; }
  .help-text b { color: #fff; }
  /* Under the picture, where the thumb is; the keyboard of a phone pushes it up. */
  .input-row { display: flex; align-items: center; justify-content: center; gap: 6px; padding: 8px 12px; background: #1b1e26; border-top: 1px solid #2b303d; flex-shrink: 0; }
  input.txt { background: #101217; color: #f3f4f6; border: 1px solid #363c4c; border-radius: 6px; padding: 4px 9px; min-height: 44px; width: 420px; min-width: 0; font-size: 14px; outline: none; }
  @media (max-width: 600px), (pointer: coarse) {
    .input-row { padding: 8px; }
    .input-row .txt { width: auto; flex: 1 1 120px; height: 44px; font-size: 16px; }
    .help button { min-height: 44px; flex: auto; }
    .bar { max-height: 50vh; overflow-y: auto; }
  }
  input.txt:focus { border-color: #38bdf8; }
  button { background: #282e3d; color: #e5e7eb; border: 1px solid #3b4357; border-radius: 6px; min-width: 44px; min-height: 44px; padding: 4px 10px; font-size: 12px; cursor: pointer; white-space: nowrap; }
  button:hover { background: #333b4d; }
  #home { display: inline-flex; align-items: center; min-height: 44px; padding: 0 10px; color: #a5b4fc; text-decoration: none; white-space: nowrap; }
  button.ok { background: #059669; border-color: #10b981; color: #fff; font-weight: 600; }
  button.ok:hover { background: #047857; }
  button[aria-pressed=true] { background: #92400e; border-color: #d97706; }
  select { background:#202839; color:#e5e7eb; border:1px solid #45516a; border-radius:6px; padding:6px; min-height:44px; min-width:44px; max-width:100%; }
  #tabs { flex:1 1 130px; max-width:270px; font-size:14px }
  [hidden] { display:none!important }
  .watching .bar > :not(#layout), .watching .stage, .watching .input-row, .watching #pill { display:none }
  #grid { display:grid; min-height:0; flex:1; gap:8px; padding:8px; grid-template-columns:repeat(2,minmax(0,1fr)); grid-auto-rows:minmax(165px,1fr); overflow:auto }
  #grid:empty { display:none }
  #grid[data-count="1"] { grid-template-columns:minmax(0,1fr) }
  #grid article { min-height:0; display:grid; grid-template-rows:auto minmax(0,1fr); background:#1b1e26; border-radius:10px; padding:6px; gap:4px }
  #grid header { display:flex; gap:6px }
  #grid select { flex:1; width:0 }
  #grid img { display:block; width:100%; height:100%; object-fit:contain; background:#0d0f14; border-radius:4px }
  #grid p { margin:auto; text-align:center; color:#adc0de }
  .status-panel { display:flex; align-items:center; gap:12px; justify-content:center }
  .offline .stage, .offline .input-row { display:none }
  .offline .status-panel { flex:1; flex-direction:column; text-align:center; padding:18px; background:#10151e }
  .offline #pill { font-size:16px; max-width:32em }
  .offline #retry { background:#2256ce; padding-inline:24px }
  img#screen:not([src]) { display:none }
  #hand { min-width:110px }
  @media (max-width:700px), (pointer:coarse) {
    #grid { grid-template-columns:minmax(0,1fr); gap:4px; padding:4px }
    .bar { gap:6px; padding:8px }
    .url { order:4; flex-basis:100%; min-width:0; font-size:11px }
    .badge { min-width:0; max-width:48%; padding:5px 8px }
    #layout { flex:1 1 45% }
    #tabs { flex:1 1 90px }
    #hand { min-width:84px }
    #back { padding:4px 6px }
  }
  .stage { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; position: relative; overflow: hidden; padding: 8px; background: #0d0f14; }
  img#screen { display: block; max-width: 100%; max-height: 100%; width: auto; height: auto; cursor: pointer; touch-action: none; }
  .status-pill { padding: 6px 12px; color: #adc0de; font-size: 12px; }
  #keytrap { position: fixed; left: -9999px; top: 0; width: 1px; height: 1px; opacity: 0; }`;

/** The live view in the console's language (#122). */
export function copilotHtml(pageId: number, language = 'zh-CN'): string {
  const { th, locale, dir } = createTranslator(language);
  return `<!doctype html><html lang="${locale}" dir="${dir}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content"><title>${th('协同视图 · 标签页 {0}', [pageId])}</title><style>${STYLE}</style></head>
<body data-page="${pageId}">
  <div id="helpBanner" class="help">
    <div class="help-text"><b id="helpReason"></b></div>
    <button class="ok" id="resolveBtn">${th('已完成，让 AI 继续')}</button>
    <button id="cancelBtn">${th('取消这次求助')}</button>
  </div>
  <div class="bar">
    <a id="home" hidden>${th('返回管理页')}</a>
    <select id="layout" aria-label="${th('观看布局')}">
      <option value="0">${th('单页操作')}</option><option value="1">${th('观看 1 页')}</option>
      <option value="2">${th('观看 2 页')}</option><option value="4">${th('观看 4 页')}</option>
    </select>
    <span class="badge" id="engineBadge">Waymark</span>
    <span class="url" id="urlBox"></span>
    <button id="back" hidden>${th('返回原标签')}</button>
    <select id="tabs" aria-label="${th('切换标签页')}"></select>
    <button id="hand" disabled>${th('接管此页')}</button>
  </div>
  <main id="grid"></main>
  <div class="stage"><img id="screen" alt="" draggable="false"></div>
  <div class="input-row">
    <input class="txt" id="quickText" maxlength="500" placeholder="${th('输入或粘贴文字')}" autocomplete="off">
    <button id="sendBtn">${th('发送')}</button><button id="enterBtn">${th('回车')}</button><button id="bkspBtn">${th('退格')}</button>
  </div>
  <div class="status-panel">
    <div class="status-pill" id="pill" role="status"></div><button id="retry" hidden>${th('重新连接')}</button>
  </div>
  <input id="keytrap" tabindex="-1" autocomplete="off">
  <script src="/assets/i18n/${locale}.js"></script><script src="/assets/i18n.cjs"></script>
  <script type="module" src="/assets/copilot.js"></script>
</body></html>`;
}
