import { normalizeLanguage } from '../i18n.js';

/**
 * The 0.9 console: one page at /home (also the new-tab page) with hash routes, rendered by /assets/console.js.
 * Home #/ · History #/history · Task #/history/<id> · Skills #/skills · Connected AI #/agents · Settings #/settings.
 * Everything visible is drawn by the script from DESIGN_0.9 section 2 data; this file only holds the frame and styles.
 */
export interface ConsoleOptions {
  /** How a script is included; the preview build inlines them. Default: served from /assets. */
  script?: (name: string) => string;
  /** The MCP address, shown before /api/clients answers. */
  mcp?: string;
  /** Quick links from config.home.quickLinks; shown under the search box only when configured. */
  quickLinks?: { name: string; url: string; color?: string; icon?: string }[];
}

const SCRIPTS = ['translations.cjs', 'i18n.cjs', 'labels.js', 'clients.js', 'charts.js', 'console-insights.js', 'console.js'];
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));

export function consoleHtml(language: string | undefined, options: ConsoleOptions = {}): string {
  const locale = normalizeLanguage(language);
  const script = options.script ?? ((name: string) => `<script src="/assets/${name}"></script>`);
  const links = (options.quickLinks ?? []).filter(link => /^(https?:\/\/|\/)/i.test(link.url)).slice(0, 10);
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Waymark</title><link rel="icon" href="data:,">
<script>try{var t=JSON.parse(localStorage.getItem('wm.theme')||'"system"');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t}catch(e){}</script>
<style>${CONSOLE_CSS}</style></head>
<body>
<div class="app" id="app">
  <aside class="nav" id="nav">
    <a class="brand" href="#/"><span class="logo">W</span><span>Waymark</span></a>
    <nav class="links" id="nav-links"></nav>
    <div class="nav-foot"><a class="connected" id="nav-connected" href="#/agents"></a></div>
  </aside>
  <main class="main" id="main" tabindex="-1"><div class="view" id="view"></div></main>
</div>
<div class="layer" id="layer" hidden></div>
<div class="toast" id="toast" role="status" aria-live="polite" hidden></div>
<script type="application/json" id="boot">${JSON.stringify({ mcp: options.mcp ?? '', quickLinks: links }).replace(/</g, '\\u003c')}</script>
${SCRIPTS.map(script).join('\n')}
</body></html>`;
}

export const CONSOLE_CSS = `
:root{
--bg:#f6f7fb;--glow:#eceeff;--surface:#fff;--surface-2:#f4f5f9;--surface-3:#eceef4;--line:#e6e8ef;--line-2:#d6d9e3;
--text:#1b1d2a;--text-2:#575b70;--text-3:#8a8ea2;--accent:#5b5bd6;--accent-hover:#4c4bc8;--accent-soft:#eeedff;--accent-text:#4a48c4;
--ok:#1f9d55;--ok-soft:#e3f6ea;--warn:#b86e00;--warn-soft:#fdf3dc;--warn-line:#f3d69a;--bad:#d14343;--bad-soft:#fde8e8;--bad-line:#f5c2c2;
--shadow:0 1px 2px rgba(22,24,44,.05),0 2px 10px rgba(22,24,44,.04);--shadow-pop:0 12px 32px rgba(22,24,44,.16),0 2px 6px rgba(22,24,44,.08);
--series-1:#2a78d6;--series-2:#eb6834;--series-3:#1baf7a;--series-4:#eda100;--series-5:#e87ba4;--series-6:#008300;--series-7:#6250d6;--series-8:#e34948;
--seq-0:#f1f3f8;--seq-1:#cde2fb;--seq-2:#9ec5f4;--seq-3:#5598e7;--seq-4:#256abf;--seq-5:#104281;
--r:12px;--r-lg:16px;--nav:240px;color-scheme:light}
@media(prefers-color-scheme:dark){html:not([data-theme=light]){
--bg:#15161c;--glow:#1f2033;--surface:#20212a;--surface-2:#1a1b22;--surface-3:#2a2b36;--line:#2d2e39;--line-2:#3b3c4a;
--text:#e8e9f0;--text-2:#a8aaba;--text-3:#787a8c;--accent:#8b8bff;--accent-hover:#9d9dff;--accent-soft:#2c2c4f;--accent-text:#b4b4ff;
--ok:#4cc38a;--ok-soft:#1d3729;--warn:#f0b429;--warn-soft:#3a3019;--warn-line:#5c4a1e;--bad:#f87171;--bad-soft:#432528;--bad-line:#6b3337;
--series-1:#3987e5;--series-2:#d95926;--series-3:#199e70;--series-4:#c98500;--series-5:#d55181;--series-6:#0ca30c;--series-7:#9085e9;--series-8:#e66767;
--seq-0:#26272f;--seq-1:#184f95;--seq-2:#1c5cab;--seq-3:#2a78d6;--seq-4:#5598e7;--seq-5:#9ec5f4;
--shadow:0 1px 2px rgba(0,0,0,.3);--shadow-pop:0 12px 32px rgba(0,0,0,.5);color-scheme:dark}}
html[data-theme=dark]{
--bg:#15161c;--glow:#1f2033;--surface:#20212a;--surface-2:#1a1b22;--surface-3:#2a2b36;--line:#2d2e39;--line-2:#3b3c4a;
--text:#e8e9f0;--text-2:#a8aaba;--text-3:#787a8c;--accent:#8b8bff;--accent-hover:#9d9dff;--accent-soft:#2c2c4f;--accent-text:#b4b4ff;
--ok:#4cc38a;--ok-soft:#1d3729;--warn:#f0b429;--warn-soft:#3a3019;--warn-line:#5c4a1e;--bad:#f87171;--bad-soft:#432528;--bad-line:#6b3337;
--series-1:#3987e5;--series-2:#d95926;--series-3:#199e70;--series-4:#c98500;--series-5:#d55181;--series-6:#0ca30c;--series-7:#9085e9;--series-8:#e66767;
--seq-0:#26272f;--seq-1:#184f95;--seq-2:#1c5cab;--seq-3:#2a78d6;--seq-4:#5598e7;--seq-5:#9ec5f4;
--shadow:0 1px 2px rgba(0,0,0,.3);--shadow-pop:0 12px 32px rgba(0,0,0,.5);color-scheme:dark}
*{box-sizing:border-box}
html,body{margin:0;min-height:100%}
body{background:var(--bg);color:var(--text);font:14px/1.55 "Segoe UI Variable Text","Segoe UI","Microsoft YaHei UI","PingFang SC",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round;flex:none}
button,input,select,textarea{font:inherit;color:inherit}
a{color:inherit;text-decoration:none}
[hidden]{display:none!important}
code,.mono{font-family:"Cascadia Mono","SF Mono",Consolas,monospace;font-size:12.5px}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
::-webkit-scrollbar{width:10px;height:10px}::-webkit-scrollbar-thumb{background:var(--line-2);border-radius:5px;border:3px solid var(--bg)}

/* frame */
.app{display:grid;grid-template-columns:var(--nav) minmax(0,1fr);min-height:100vh;background:linear-gradient(90deg,var(--surface-2) calc(var(--nav) - 1px),var(--line) calc(var(--nav) - 1px),var(--line) var(--nav),transparent var(--nav))}
.nav{position:sticky;top:0;height:100vh;display:flex;flex-direction:column;padding:20px 14px 16px;background:var(--surface-2);border-right:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:10px;padding:4px 10px 22px;font-weight:650;font-size:16px;letter-spacing:.1px}
.logo{width:28px;height:28px;border-radius:9px;display:grid;place-items:center;color:#fff;font-weight:700;font-size:14px;background:linear-gradient(135deg,#7c6cf0,#4f8df5);box-shadow:0 2px 6px rgba(80,90,200,.3)}
.links{display:flex;flex-direction:column;gap:2px}
.links a{display:flex;align-items:center;gap:12px;height:40px;padding:0 12px;border-radius:10px;color:var(--text-2);font-size:14.5px;position:relative}
.links a:hover{background:var(--surface-3);color:var(--text)}
.links a.on{background:var(--accent-soft);color:var(--accent-text);font-weight:600}
.links a svg{width:18px;height:18px}
.links .badge{margin-left:auto;min-width:20px;height:20px;padding:0 6px;border-radius:10px;background:var(--bad);color:#fff;font-size:11.5px;font-weight:600;display:grid;place-items:center}
.nav-foot{margin-top:auto;padding-top:14px;border-top:1px solid var(--line)}
.connected{display:flex;align-items:center;gap:10px;padding:12px;border-radius:12px;background:var(--surface);border:1px solid var(--line);font-size:13px;color:var(--text-2)}
.connected:hover{border-color:var(--line-2)}
.stack{display:flex}.stack .cl-av{margin-left:-6px;box-shadow:0 0 0 2px var(--surface)}.stack .cl-av:first-child{margin-left:0}
.main{min-width:0;background:radial-gradient(900px 340px at 60% -120px,var(--glow),transparent 70%)}
.main:focus{outline:0}
.view{max-width:1040px;margin:0 auto;padding:32px 32px 64px}

/* avatars */
.cl-av,.site-av{display:inline-grid;place-items:center;border-radius:50%;flex:none;font-weight:700;letter-spacing:-.3px;color:#fff;background:var(--c);line-height:1}
.site-av{border-radius:6px}

/* type */
h1.page{font-size:34px;line-height:1.15;font-weight:750;letter-spacing:-.4px;margin:0 0 8px}
.lede{color:var(--text-2);font-size:15.5px;margin:0 0 26px;max-width:640px}
h2.sec{font-size:19px;font-weight:700;letter-spacing:-.1px;margin:34px 0 14px;display:flex;align-items:center;gap:10px}
h2.sec .more{margin-left:auto;font-size:13.5px;font-weight:500;color:var(--accent-text);display:inline-flex;align-items:center;gap:4px}
h2.sec .more:hover{text-decoration:underline}
.muted{color:var(--text-3)}
.sub{color:var(--text-2)}

/* controls */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;height:34px;padding:0 14px;border-radius:9px;border:1px solid var(--line-2);background:var(--surface);color:var(--text);font-weight:550;font-size:13.5px;cursor:pointer;white-space:nowrap}
.btn:hover{background:var(--surface-2);border-color:var(--text-3)}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.btn.primary:hover{background:var(--accent-hover)}
.btn.soft{background:var(--accent-soft);border-color:transparent;color:var(--accent-text)}
.btn.soft:hover{filter:brightness(.97)}
.btn.ghost{background:transparent;border-color:transparent;color:var(--text-2)}
.btn.ghost:hover{background:var(--surface-3);color:var(--text)}
.btn.danger{color:var(--bad)}
.btn.sm{height:28px;padding:0 10px;font-size:12.5px;border-radius:8px}
.btn svg{width:15px;height:15px}
.btn:disabled{opacity:.5;cursor:default}
.icon-btn{width:32px;height:32px;display:inline-grid;place-items:center;border:0;border-radius:8px;background:transparent;color:var(--text-3);cursor:pointer}
.icon-btn:hover{background:var(--surface-3);color:var(--text)}
.input{height:38px;border:1px solid var(--line-2);border-radius:10px;background:var(--surface);padding:0 12px;outline:0;min-width:0}
.input:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.search{position:relative;display:flex;align-items:center}
.search svg{position:absolute;left:12px;color:var(--text-3);pointer-events:none}
.search .input{padding-left:36px;width:100%}
.select{height:34px;border:1px solid var(--line-2);border-radius:9px;background:var(--surface);padding:0 30px 0 12px;appearance:none;cursor:pointer;
background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='m4 6 4 4 4-4' fill='none' stroke='%238a8ea2' stroke-width='1.6' stroke-linecap='round'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 9px center;background-size:14px}
.seg{display:inline-flex;gap:2px;padding:3px;border-radius:10px;background:var(--surface-3)}
.seg button{height:30px;padding:0 14px;border:0;border-radius:8px;background:transparent;color:var(--text-2);font-weight:550;cursor:pointer;display:inline-flex;align-items:center;gap:6px}
.seg button:hover{color:var(--text)}
.seg button.on{background:var(--surface);color:var(--text);box-shadow:var(--shadow)}
.seg button.on.accent{background:var(--accent);color:#fff}
.switch{position:relative;width:44px;height:26px;flex:none;cursor:pointer}
.switch input{position:absolute;opacity:0;width:100%;height:100%;margin:0;cursor:pointer}
.switch span{position:absolute;inset:0;border-radius:13px;background:var(--line-2);transition:background .15s;pointer-events:none}
.switch span::after{content:"";position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);transition:transform .15s}
.switch input:checked+span{background:var(--accent)}
.switch input:checked+span::after{transform:translateX(18px)}
.switch input:focus-visible+span{outline:2px solid var(--accent);outline-offset:2px}
.switch input:disabled+span{opacity:.45}
.pill{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border-radius:12px;font-size:12px;font-weight:600;white-space:nowrap;background:var(--surface-3);color:var(--text-2);border:1px solid transparent}
.pill svg{width:12px;height:12px;stroke-width:2}
.pill.working{background:var(--accent-soft);color:var(--accent-text);border-color:color-mix(in srgb,var(--accent) 25%,transparent)}
.pill.working svg{animation:spin 1s linear infinite}
.pill.waiting_human{background:var(--warn-soft);color:var(--warn);border-color:var(--warn-line)}
.pill.done{background:var(--ok-soft);color:var(--ok);border-color:color-mix(in srgb,var(--ok) 25%,transparent)}
.pill.failed{background:var(--bad-soft);color:var(--bad);border-color:var(--bad-line)}
.pill.stopped{background:var(--surface-3);color:var(--text-2)}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes pulse{50%{opacity:.4}}
.dot{width:8px;height:8px;border-radius:50%;background:var(--text-3);display:inline-block;flex:none}
.dot.ok{background:var(--ok);box-shadow:0 0 0 3px var(--ok-soft)}
.dot.warn{background:var(--warn);box-shadow:0 0 0 3px var(--warn-soft)}
.dot.bad{background:var(--bad);box-shadow:0 0 0 3px var(--bad-soft)}
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);box-shadow:var(--shadow)}
.meta{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;color:var(--text-3);font-size:12.5px;min-width:0}
.meta .sep::before{content:"·"}
.meta .who{display:inline-flex;align-items:center;gap:6px;color:var(--text-2)}
.ellipsis{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}

/* home */
.home-head{display:flex;align-items:flex-start;gap:24px}
.home-head .hello{flex:1;min-width:0}
.home-head .search{width:260px;margin-top:6px}
.home-head .search .input{height:36px;border-radius:18px;background:var(--surface)}
.quick{display:flex;flex-wrap:wrap;gap:8px;margin:-8px 0 20px}
.quick a{display:inline-flex;align-items:center;gap:8px;height:30px;padding:0 12px 0 6px;border-radius:15px;background:var(--surface);border:1px solid var(--line);font-size:12.5px;color:var(--text-2)}
.quick a:hover{border-color:var(--line-2);color:var(--text)}
.saved{display:flex;align-items:baseline;flex-wrap:wrap;gap:8px 18px;padding:14px 0 2px}
.saved b{font-size:26px;font-weight:750;letter-spacing:-.3px}
.saved span{color:var(--text-2)}
.saved .tok-pill{display:inline-flex;align-items:center;gap:6px;padding:4px 11px;border-radius:999px;background:var(--accent-soft);color:var(--accent-text);font-size:13px;font-weight:600}
.saved .more{margin-left:auto;font-size:13.5px;color:var(--accent-text);display:inline-flex;align-items:center;gap:4px;font-weight:550}
.saved .more:hover{text-decoration:underline}

/* insights */
.ins-head{display:flex;align-items:flex-end;justify-content:space-between;flex-wrap:wrap;gap:14px;margin-bottom:22px}
.ins-ctrls{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.ins-hero{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin-bottom:20px}
.ins-kpi{padding:18px 20px;display:flex;flex-direction:column;gap:4px;min-height:118px}
.ins-kpi.accent{background:color-mix(in srgb,var(--accent-soft) 55%,var(--surface));border-color:color-mix(in srgb,var(--accent) 22%,var(--line))}
.ins-kpi.ins-ring{flex-direction:row;align-items:center;gap:14px}
.ins-kpi.ins-ring>div{display:flex;flex-direction:column;gap:4px;flex:1;min-width:0}
.ins-kpi .k{font-size:12.5px;color:var(--text-3)}
.ins-kpi .v{font-size:28px;font-weight:750;letter-spacing:-.5px;line-height:1.15;font-variant-numeric:tabular-nums}
.ins-kpi .n{font-size:12px;color:var(--text-3);margin-top:auto}
.ins-autos{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.ins-auto{padding:14px 16px}
.ins-auto .ic{width:30px;height:30px;border-radius:9px;display:grid;place-items:center;margin-bottom:8px;background:var(--accent-soft);color:var(--accent-text)}
.ins-auto .v{font-size:21px;font-weight:700;font-variant-numeric:tabular-nums}
.ins-auto .k{font-size:12.5px;color:var(--text-2);margin-top:2px}
.ins-auto .n{font-size:11.5px;color:var(--text-3);margin-top:2px}
.ins-grid2{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);gap:14px;margin-top:20px}
.ins-grid3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;margin-top:20px}
.ins-box{padding:18px 20px;min-width:0}
.ins-box h3{margin:0 0 10px;font-size:14px;font-weight:650}
.ins-legend{display:flex;flex-wrap:wrap;gap:12px;margin:0 0 8px;font-size:12px;color:var(--text-2)}
.ins-legend span{display:inline-flex;align-items:center;gap:5px}
.ins-chart-wrap{overflow-x:auto;max-width:100%}
.ins-save{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 0;border-bottom:1px solid var(--line);font-size:13px}
.ins-save:last-child{border-bottom:0}
.ins-save b{font-variant-numeric:tabular-nums}
.est{display:inline-block;font-size:10.5px;font-weight:600;padding:1px 6px;border-radius:6px;background:var(--warn-soft);color:var(--warn);margin-left:5px}
.swatch{display:inline-block;width:10px;height:10px;border-radius:3px;flex:none}
.viz{display:block;overflow:visible;width:auto;height:auto;stroke:none;fill:none}
.viz text{stroke:none}
svg.ring{width:64px;height:64px;stroke:none;flex:none}
.viz .grid{stroke:var(--line);stroke-width:1;stroke-dasharray:2 4}
.viz .axis{stroke:var(--line-2);stroke-width:1}
.viz .tick{fill:var(--text-3);font-size:11px}
.viz .hit{fill:transparent;cursor:default}
.viz-empty{color:var(--text-3);text-align:center;margin-top:-120px;height:120px}
.viz-tip{position:fixed;left:0;top:0;z-index:100;pointer-events:none;min-width:150px;max-width:320px;padding:10px 12px;border-radius:12px;background:var(--surface);color:var(--text);box-shadow:var(--shadow-pop);border:1px solid var(--line);font-size:12.5px}
.viz-tip .row{display:flex;align-items:center;gap:8px;margin-top:4px;padding:0;border:0}
.viz-tip .row i{width:9px;height:9px;border-radius:3px}
.viz-tip .row span{flex:1;color:var(--text-2)}
.heat{display:grid;grid-template-columns:30px repeat(24,minmax(0,1fr));gap:3px;font-size:10px;color:var(--text-3)}
.heat .hc{aspect-ratio:1/1;border-radius:3px;min-height:8px}
.heat .hy{align-self:center}
.hbar{display:grid;grid-template-columns:minmax(72px,40%) 1fr 48px;align-items:center;gap:8px;padding:5px 0;font-size:12.5px}
.hbar .hl{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text-2)}
.hbar .ht{height:7px;border-radius:4px;background:var(--surface-2);overflow:hidden}
.hbar .ht i{display:block;height:100%;border-radius:4px}
.hbar b{text-align:right;font-weight:600;font-variant-numeric:tabular-nums}
.ring .ring-bg{fill:none;stroke:var(--surface-2);stroke-width:6}
.ring .ring-fg{fill:none;stroke-width:6;stroke-linecap:round}
table.t{width:100%;border-collapse:collapse;font-size:13px}
table.t th{font-weight:550;color:var(--text-3);text-align:left;padding:7px 9px;border-bottom:1px solid var(--line);white-space:nowrap}
table.t td{padding:8px 9px;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums}
table.t tr:last-child td{border-bottom:0}
table.t td.num,table.t th.num{text-align:right}
.degraded{display:flex;align-items:center;gap:10px;margin:18px 0 0;padding:12px 16px;border-radius:12px;background:var(--bad-soft);border:1px solid var(--bad-line);color:var(--bad);font-size:13.5px}
.needs{display:grid;grid-template-columns:minmax(0,1fr);gap:10px}
.need{display:flex;flex-wrap:wrap;align-items:center;gap:10px 14px;padding:14px 16px;border-radius:14px;background:var(--warn-soft);border:1px solid var(--warn-line)}
.need .ico{width:36px;height:36px;border-radius:10px;display:grid;place-items:center;background:var(--surface);color:var(--warn);flex:none}
.need .ico svg{width:18px;height:18px}
.need .txt{flex:1 1 300px;min-width:0}
.need .acts{margin-left:auto}
.need .txt b{display:block;font-size:14.5px}
.need .acts{display:flex;gap:6px;flex:none}
.sec-dot{width:8px;height:8px;border-radius:50%;background:var(--bad);box-shadow:0 0 0 3px var(--bad-soft)}
.now-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px}
.now-grid .thumb{aspect-ratio:2/1}
.now-grid.single{grid-template-columns:1fr}
.now-grid.single .thumb{aspect-ratio:16/8}
.now{padding:12px;border-radius:var(--r-lg);background:color-mix(in srgb,var(--accent-soft) 55%,var(--surface));border:1px solid color-mix(in srgb,var(--accent) 18%,var(--line))}
.now.wait{background:color-mix(in srgb,var(--warn-soft) 70%,var(--surface));border-color:var(--warn-line)}
.thumb{position:relative;display:block;width:100%;aspect-ratio:16/9;border-radius:10px;overflow:hidden;background:var(--surface-3);border:1px solid var(--line)}
.thumb img{width:100%;height:100%;object-fit:cover;object-position:top left;display:block}
.thumb .ph{position:absolute;inset:0;display:grid;place-items:center;color:var(--text-3)}
.thumb .pill{position:absolute;left:10px;top:10px;box-shadow:var(--shadow)}
.now .body{padding:12px 6px 4px}
.now .name{font-size:16.5px;font-weight:700;margin:0 0 6px;display:block}
.now .name:hover{text-decoration:underline}
.now .cur{display:flex;align-items:center;gap:8px;color:var(--text-2);font-size:13.5px;min-width:0}
.now .cur .ellipsis{flex:1}
.now .cur svg{color:var(--text-3)}
.now .cur .t{color:var(--text-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.now .meta{margin-top:8px}
.now .acts{display:flex;gap:8px;margin-top:14px}
.steps-ico{width:14px;height:14px;color:var(--text-3)}
.list{border-radius:var(--r-lg);overflow:hidden}
.row{display:flex;align-items:center;gap:16px;padding:12px 16px;border-top:1px solid var(--line);cursor:pointer;min-width:0}
.row:first-child{border-top:0}
.row:hover{background:var(--surface-2)}
.row .mini{position:relative;width:112px;height:63px;border-radius:8px;overflow:hidden;flex:none;background:var(--surface-3);border:1px solid var(--line)}
.row .mini img{width:100%;height:100%;object-fit:cover;object-position:top left}
.row .mini .cl-av{position:absolute;left:6px;bottom:6px;box-shadow:0 0 0 2px var(--surface)}
.row .mini .ph{position:absolute;inset:0;display:grid;place-items:center}
.row .txt{flex:1;min-width:0}
.row .txt b{display:block;font-size:15px;font-weight:650;margin-bottom:3px}
.row .side{display:flex;align-items:center;gap:10px;flex:none}
.empty{padding:36px 28px;text-align:center;color:var(--text-2)}
.empty .ill{width:52px;height:52px;margin:0 auto 14px;border-radius:16px;display:grid;place-items:center;background:var(--accent-soft);color:var(--accent-text)}
.empty .ill svg{width:24px;height:24px}
.empty b{display:block;color:var(--text);font-size:16px;margin-bottom:6px}
.empty p{margin:0 auto 16px;max-width:460px}
.onboard{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:6px;text-align:left}
.onboard div{padding:14px;border-radius:12px;background:var(--surface-2);border:1px solid var(--line);font-size:13px;color:var(--text-2)}
.onboard i{display:inline-grid;place-items:center;width:22px;height:22px;border-radius:50%;background:var(--accent);color:#fff;font-style:normal;font-weight:700;font-size:12px;margin-bottom:8px}

/* history */
.toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px}
.toolbar .search{flex:1;min-width:220px}
.day{font-size:13px;font-weight:650;color:var(--text-2);margin:26px 4px 10px}
.loadmore{display:flex;justify-content:center;margin-top:22px}
.skeleton{height:88px;border-radius:var(--r-lg);background:linear-gradient(90deg,var(--surface-2),var(--surface-3),var(--surface-2));background-size:200% 100%;animation:sk 1.2s linear infinite;margin-bottom:10px}
@keyframes sk{to{background-position:-200% 0}}

/* task detail */
.back{display:inline-flex;align-items:center;gap:6px;color:var(--text-2);font-size:13.5px;margin-bottom:16px}
.back:hover{color:var(--text)}
.detail-head{display:flex;gap:22px;align-items:flex-start}
.detail-head .thumb{width:280px;flex:none}
.detail-head .thumb-btn{position:relative;padding:0;cursor:zoom-in;text-align:left;border:1px solid var(--line)}
.detail-head .thumb-btn .zoom-tag{position:absolute;right:8px;bottom:8px;display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:8px;background:rgba(16,18,28,.74);color:#fff;font-size:12px;font-weight:550;backdrop-filter:blur(4px)}
.detail-head .thumb-btn .zoom-tag svg{width:13px;height:13px}
.detail-head .thumb-badge{width:76px;height:76px;aspect-ratio:1/1;display:grid;place-items:center;border-radius:16px;background:var(--surface-2);border:1px solid var(--line)}
.detail-head .info{flex:1;min-width:0}
.detail-head h1{font-size:26px;margin:6px 0 10px;line-height:1.25;font-weight:750;letter-spacing:-.3px;overflow-wrap:anywhere}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0}
.chip{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px 0 4px;border-radius:13px;background:var(--surface);border:1px solid var(--line);font-size:12.5px;color:var(--text-2)}
.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:20px 0 0}
.stat{padding:12px 14px;border-radius:12px;background:var(--surface);border:1px solid var(--line)}
.stat span{display:block;color:var(--text-3);font-size:12px}
.stat b{font-size:18px;font-weight:700;font-variant-numeric:tabular-nums}
.stat.bad b{color:var(--bad)}
.detail-acts{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
.banner{display:flex;align-items:center;gap:12px;padding:12px 16px;border-radius:12px;margin:18px 0 0;font-size:13.5px}
.banner.warn{background:var(--warn-soft);border:1px solid var(--warn-line);color:var(--warn)}
.banner.bad{background:var(--bad-soft);border:1px solid var(--bad-line);color:var(--bad)}
.banner .txt{flex:1;min-width:0}
.tabs-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(240px,100%),1fr));gap:10px}
.tabcard{display:flex;align-items:center;gap:10px;padding:12px 14px;border-radius:var(--r);background:var(--surface);border:1px solid var(--line);min-width:0;font-size:13px}
.tabcard .txt{flex:1;min-width:0}
.tabcard .txt .ellipsis{display:block}
.tabcard small{color:var(--text-3);font-size:12px}
.tabcard.err{border-color:var(--bad-line)}.tabcard.err .txt b{color:var(--bad)}
.tabcard.closed{opacity:.78}
.tl{position:relative;padding:8px 0}
.tl::before{content:"";position:absolute;left:35px;top:22px;bottom:22px;width:2px;background:var(--line)}
.step{position:relative;display:grid;grid-template-columns:36px minmax(0,1fr) auto;gap:12px 14px;padding:12px 18px;align-items:start}
.step+.step{border-top:1px solid color-mix(in srgb,var(--line) 55%,transparent)}
.step .ico{position:relative;z-index:1;width:36px;height:36px;border-radius:10px;display:grid;place-items:center;background:var(--surface);border:1px solid var(--line);color:var(--text-2)}
.step.failure .ico{background:var(--bad-soft);border-color:var(--bad-line);color:var(--bad)}
.step.started .ico{background:var(--accent-soft);color:var(--accent-text);border-color:transparent}
.step.started .ico svg{animation:pulse 1.2s ease-in-out infinite}
.step-body{min-width:0}
.step .what{font-weight:580;line-height:1.45;overflow-wrap:anywhere}
.step.failure .what{color:var(--bad)}
.step .err{margin-top:6px;padding:8px 10px;border-radius:8px;background:var(--bad-soft);color:var(--bad);font-size:12.5px;overflow-wrap:anywhere}
.step .url{font-size:12.5px;color:var(--text-3);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.step-aside{display:flex;align-items:flex-start;gap:12px;justify-content:flex-end}
.step .when-col{text-align:right;white-space:nowrap;padding-top:2px}
.step .when{display:block;font-size:12px;color:var(--text-3);font-variant-numeric:tabular-nums}
.step .dur{display:block;font-size:11px;color:var(--text-3);margin-top:2px;font-variant-numeric:tabular-nums}
.shot{display:block;width:132px;aspect-ratio:16/10;border-radius:8px;overflow:hidden;border:1px solid var(--line);cursor:zoom-in;padding:0;background:var(--surface-3);flex:none}
.shot img{width:100%;height:100%;object-fit:cover;object-position:top left;display:block}

/* skills */
.skills{display:grid;grid-template-columns:minmax(0,1fr);gap:14px}
.skill{padding:18px 20px}
.skill .top{display:flex;align-items:center;gap:10px;color:var(--text-3);font-size:13px}
.skill .top .icon-btn{margin-left:auto}
.skill h3{font-size:16.5px;font-weight:700;margin:12px 0 14px;line-height:1.4;overflow-wrap:anywhere}
.use{display:flex;align-items:center;gap:10px;padding:8px 8px 8px 16px;border-radius:12px;background:color-mix(in srgb,var(--accent-soft) 70%,var(--surface));border:1px solid color-mix(in srgb,var(--accent) 15%,var(--line))}
.use code{flex:1;min-width:0;font-size:13.5px;color:var(--text-2);overflow-wrap:anywhere}
.use code b{color:var(--accent-text);font-weight:600}
.skill .foot{display:flex;align-items:center;justify-content:space-between;margin-top:14px;color:var(--text-3);font-size:13px}
.tip{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin-top:20px;color:var(--text-2);font-size:13.5px}
.tip code{padding:4px 10px;border-radius:7px;background:var(--surface-3);color:var(--text-2)}

/* connected */
.mcp-card{padding:18px 20px;margin-bottom:22px}
.mcp-card .t{display:flex;align-items:center;gap:10px;font-weight:650;margin-bottom:12px}
.mcp-card .t .ico{width:32px;height:32px;border-radius:50%;display:grid;place-items:center;background:var(--accent-soft);color:var(--accent-text)}
.copyline{display:flex;gap:8px}
.copyline code{flex:1;min-width:0;display:flex;align-items:center;height:40px;padding:0 14px;border-radius:10px;background:color-mix(in srgb,var(--accent-soft) 70%,var(--surface));color:var(--text);font-size:13.5px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.copyline .btn{height:40px}
.client{display:flex;align-items:center;gap:14px;padding:14px 18px;border-top:1px solid var(--line)}
.client:first-child{border-top:0}
.client .logo-box{width:44px;height:44px;border-radius:12px;display:grid;place-items:center;background:var(--surface);border:1px solid var(--line);flex:none}
.client .txt{flex:1;min-width:0}
.client .txt b{display:block;font-size:15px}
.client .txt span{color:var(--text-3);font-size:13px}
.client .state{display:inline-flex;align-items:center;gap:6px;font-weight:600;font-size:13.5px;color:var(--ok);white-space:nowrap}
.client .state.off{color:var(--text-3);font-weight:500}
.count-head{display:flex;align-items:baseline;justify-content:space-between}
.count-head span{color:var(--text-3);font-size:13.5px}
.manual{display:flex;gap:16px;align-items:flex-start;padding:18px 20px;margin-top:22px}
.manual .ico{width:40px;height:40px;border-radius:50%;display:grid;place-items:center;background:var(--accent-soft);color:var(--accent-text);flex:none}
.manual .txt{flex:1;min-width:0}
.manual ol{margin:10px 0 0;padding-left:20px;color:var(--text-2);font-size:13.5px}
.manual li{margin:8px 0}
.manual pre{margin:8px 0 0;padding:10px 12px;border-radius:9px;background:var(--surface-2);border:1px solid var(--line);font:12.5px/1.5 "Cascadia Mono",Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--text)}

/* settings */
h2.set{font-size:19px;font-weight:700;margin:34px 0 12px}
h2.set:first-of-type{margin-top:22px}
.group{border-radius:var(--r-lg)}
.setting{display:flex;align-items:center;gap:20px;padding:18px 22px;border-top:1px solid var(--line)}
.setting:first-child{border-top:0}
.setting .txt{flex:1;min-width:0}
.setting .txt b{display:block;font-size:15px;font-weight:650;margin-bottom:3px}
.setting .txt p{margin:0;color:var(--text-2);font-size:13.5px;max-width:560px}
.setting .txt .after{margin-top:10px}
.setting.child{padding-left:44px;background:var(--surface-2)}
.setting.col{flex-direction:column;align-items:stretch;gap:12px}
.slots{display:grid;gap:14px}
.slot-title{font-weight:650;font-size:13.5px;margin-bottom:6px}
.slot-title small{color:var(--text-3);font-weight:400;margin-left:6px}
.models{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:8px}
.model{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border-radius:10px;border:1px solid var(--line);background:var(--surface);text-align:left;cursor:pointer}
.model:hover{background:var(--surface-2)}
.model.on{border-color:var(--accent);background:var(--accent-soft)}
.model .radio{width:15px;height:15px;margin-top:2px;border-radius:50%;border:1.5px solid var(--line-2);flex:none}
.model.on .radio{border:4.5px solid var(--accent)}
.model b{display:block;font-size:13px}
.model span{display:block;font-size:12px;color:var(--text-3)}
.profile{display:flex;align-items:center;gap:10px;padding:8px 0;border-top:1px solid var(--line);font-size:13.5px}
.profile:first-child{border-top:0}
.profile .sw{width:12px;height:12px;border-radius:4px;background:var(--c);flex:none}
.profile code{margin-left:auto;color:var(--text-3)}
.keys{display:grid;grid-template-columns:max-content 1fr;gap:8px 18px;margin:0;font-size:13px}
.keys dt{font-family:"Cascadia Mono",Consolas,monospace;font-size:12.5px}
.keys dd{margin:0;color:var(--text-2)}
.bar{display:flex;height:8px;border-radius:4px;overflow:hidden;background:var(--surface-3);margin-top:10px;max-width:420px}
.bar i{display:block;height:100%}
.legend{display:flex;flex-wrap:wrap;gap:14px;margin-top:8px;font-size:12px;color:var(--text-3)}
.legend i{display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:5px;vertical-align:0}

/* layers */
.layer{position:fixed;inset:0;z-index:20;display:grid;place-items:center;background:rgba(14,15,24,.45);padding:24px}
.dialog{width:min(560px,100%);max-height:calc(100vh - 48px);overflow:auto;background:var(--surface);border-radius:18px;box-shadow:var(--shadow-pop);padding:22px 24px}
.dialog h3{margin:0 0 8px;font-size:18px}
.dialog p{margin:0 0 14px;color:var(--text-2)}
.dialog .acts{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}
.dialog pre{margin:0;padding:12px 14px;border-radius:10px;background:var(--surface-2);border:1px solid var(--line);font:12.5px/1.6 "Cascadia Mono",Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:50vh;overflow:auto}
.dialog label.check{display:flex;align-items:center;gap:8px;color:var(--text-2);font-size:13.5px}
.dialog label.check input{accent-color:var(--accent);width:16px;height:16px}
.lightbox{max-width:min(1200px,100%);max-height:calc(100vh - 48px);border-radius:12px;box-shadow:var(--shadow-pop);background:var(--surface)}
.menu{position:fixed;z-index:30;min-width:200px;padding:6px;border-radius:12px;background:var(--surface);border:1px solid var(--line);box-shadow:var(--shadow-pop)}
.menu button{display:flex;align-items:center;gap:10px;width:100%;height:34px;padding:0 10px;border:0;border-radius:8px;background:transparent;text-align:left;cursor:pointer;font-size:13.5px}
.menu button:hover{background:var(--surface-2)}
.menu button.danger{color:var(--bad)}
.toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:40;max-width:min(520px,calc(100vw - 32px));padding:10px 16px;border-radius:10px;background:var(--text);color:var(--surface);font-size:13.5px;box-shadow:var(--shadow-pop)}
html[data-width=wide] .view{max-width:1380px}
html[data-density=compact] .view{padding:22px 26px 48px}
html[data-density=compact] h2.sec{margin:22px 0 10px}
.fleet-hud{display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px;margin-top:16px;padding:10px 16px;border-radius:12px;background:var(--surface);border:1px solid var(--line);font-size:13px;color:var(--text-2);box-shadow:var(--shadow)}
.fleet-hud .fh-item{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.fleet-hud b{color:var(--text);font-variant-numeric:tabular-nums}
.advisor-card{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:16px;padding:14px 18px;border-radius:14px;background:linear-gradient(135deg,var(--accent-soft),var(--surface));border:1px solid color-mix(in srgb,var(--accent) 28%,var(--line));box-shadow:var(--shadow)}
.advisor-card .adv-txt{min-width:0;flex:1}
.advisor-card .adv-tag{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:650;color:var(--accent-text);margin-bottom:3px}
.advisor-card .adv-txt b{display:block;font-size:14.5px;margin-bottom:2px}
.advisor-card .adv-txt p{margin:0;font-size:13px;color:var(--text-2)}
.advisor-card .acts{display:flex;gap:8px;flex:none}
.preset-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;width:100%;margin-top:6px}
.preset-card{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:12px 14px;border-radius:12px;border:1px solid var(--line-2);background:var(--surface);text-align:left;cursor:pointer}
.preset-card:hover{border-color:var(--accent)}
.preset-card.on{border-color:var(--accent);background:var(--accent-soft);box-shadow:0 0 0 1px var(--accent)}
.preset-card b{font-size:14px;color:var(--text)}
.preset-card span{font-size:12.5px;color:var(--text-2);line-height:1.4}
.mod-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;width:100%;margin-top:6px}
.mod-item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 12px;border-radius:10px;border:1px solid var(--line);background:var(--surface-2);font-size:13px}
@media(max-width:720px){.preset-grid,.mod-grid{grid-template-columns:1fr}.advisor-card{flex-direction:column;align-items:flex-start}}

/* narrow windows: the nav becomes a top bar */
@media(max-width:1060px){:root{--nav:204px}.view{padding:26px 24px 56px}}
@media(max-width:860px){
.app{grid-template-columns:1fr;background:none}
.nav{position:sticky;z-index:5;height:auto;flex-direction:row;align-items:center;gap:6px;padding:8px 12px;border-right:0;border-bottom:1px solid var(--line);overflow-x:auto}
.brand{padding:0 8px 0 0}.brand span:last-child{display:none}
.links{flex-direction:row}.links a{height:34px;padding:0 10px;font-size:13.5px;gap:8px;white-space:nowrap}
.nav-foot{margin:0 0 0 auto;padding:0;border:0}.connected{padding:6px 10px;white-space:nowrap}.connected .label{display:none}
.view{padding:28px 20px 56px}
.home-head{flex-direction:column;gap:12px}.home-head .search{width:100%}
.detail-head{flex-direction:column}.detail-head .thumb{width:100%;max-width:420px}.detail-head .thumb-badge{width:64px;height:64px}
.stats{grid-template-columns:repeat(2,minmax(0,1fr))}
.onboard{grid-template-columns:1fr}
.ins-hero,.ins-autos{grid-template-columns:repeat(2,minmax(0,1fr))}
.ins-grid2,.ins-grid3{grid-template-columns:1fr}
}
@media(max-width:560px){.ins-hero,.ins-autos{grid-template-columns:1fr}.row .mini{display:none}.links a span{display:none}.need{flex-wrap:wrap}.setting{flex-wrap:wrap}.tl::before{left:29px}.step{grid-template-columns:36px minmax(0,1fr);padding:10px 12px}.step-aside{grid-column:2;justify-content:space-between;flex-wrap:wrap}.step .when-col{text-align:left}.shot{width:100%;max-width:220px}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;
