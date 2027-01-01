import { createHash } from 'node:crypto';
import { normalizeLanguage } from '../i18n.js';
import { bulkCss } from './bulkCss.js';
import { instancesCss } from './instancesCss.js';
import { confirmCss } from './confirmCss.js';
import { dockCss } from './dockCss.js';
import { homeCss } from './homeCss.js';
import { assistantCss } from './assistantCss.js';
import { listCss } from './listCss.js';
import { placesCss } from './placesCss.js';
import { accountsCss } from './accountsCss.js';
import { networkCss } from './networkCss.js';
import { rulesCss } from './rulesCss.js';
import { signInsCss } from './signInsCss.js';
import { syncCss } from './syncCss.js';
import { notificationCss } from './notificationCss.js';
import { pageCss } from './pageCss.js';
import { resultCss } from './resultCss.js';
import { requestsCss } from './requestsCss.js';
import { scheduleCss } from './scheduleCss.js';
import { searchCss } from './searchCss.js';
import { connectionsCss } from './connectionsCss.js';
import { settingsCss } from './settingsCss.js';
import { plazaCss } from './plazaCss.js';
import { recipeCss } from './recipeCss.js';
import { tabsCss } from './tabsCss.js';
import { downloadsCss } from './downloadsCss.js';
import { below, tokensCss, windowBelow } from './tokensCss.js';
import { profileCss } from './profileCss.js';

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
  /** The zone every time on the pages is written in (#384); without it that of the browser. A checked IANA name. */
  timezone?: string;
  /** The release that serves the page, to be read in it without copying anything (#490). */
  version?: string;
}

/** What the page is made of, in the order it is read. consoleRoutes.ts serves each. */
export const CONSOLE_SCRIPTS = ['i18n.cjs', 'console-frame.js', 'labels.js', 'clients.js', 'console-clients.js', 'charts.js', 'menu-keys.js', 'console-pace.js', 'console-insights.js', 'console-places.js', 'instance-rows.js', 'console-instances.js', 'patch.js', 'console-list.js', 'console-bulk.js', 'console-home.js', 'console-tasks.js', 'console-requests.js', 'console-results.js', 'console-drafts.js', 'console-when.js', 'console-schedules.js', 'console-network.js', 'console-accounts.js', 'console-proxies.js', 'console-rules.js', 'console-slots.js', 'console-plaza.js', 'console-recipe-form.js', 'console-mounted.js', 'console-automation.js', 'console-recipes.js', 'console-state.js', 'console-updates.js', 'console-export.js', 'console-notifications.js', 'console-memory.js', 'console-sync.js', 'console-signins.js', 'console-tabs.js', 'console-downloads.js', 'console-browser-mode.js', 'console-settings-registry.js', 'console-settings.js', 'console-search.js', 'console-confirm.js', 'console-assistant-words.js', 'console-assistant-parts.js', 'console-assistant-setup.js', 'console-assistant.js', 'console.js'];
/** i18n/<locale>.js is the one language's catalog, written by consoleRoutes.ts from src/app/shell/i18n/<locale>.json. */
const SCRIPTS = (locale: string) => [`i18n/${locale}.js`, ...CONSOLE_SCRIPTS];
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));

/** Before anything is drawn: the theme and the width of the menu, or the page would show another one for a moment. */
const FIRST_SCRIPT = `try{var d=document.documentElement.dataset,t=JSON.parse(localStorage.getItem('wm.theme')||'"system"'),m=localStorage.getItem('waymark.menu');if(t==='light'||t==='dark')d.theme=t;if(m==='full'||m==='rail')d.menu=m}catch(e){}`;
/** Whatever a page of Waymark shows or asks for is this server's or made in the page. A site would be asked past the proxy of the account it belongs to (#508, #510). */
export const OWN_PARTS = "img-src 'self' data: blob:; connect-src 'self'; media-src 'self' data: blob:; font-src 'self' data:; frame-src 'self'";
/** Only the files of this page and that one line run here, whatever ends up in the HTML (#477). */
export const CONSOLE_POLICY = `frame-ancestors 'none'; script-src 'self' 'sha256-${createHash('sha256').update(FIRST_SCRIPT).digest('base64')}'; object-src 'none'; base-uri 'none'; ${OWN_PARTS}`;

export function consoleHtml(language: string | undefined, options: ConsoleOptions = {}): string {
  const locale = normalizeLanguage(language);
  const script = options.script ?? ((name: string) => `<script src="/assets/${name}"></script>`);
  const links = (options.quickLinks ?? []).filter(link => /^(https?:\/\/|\/)/i.test(link.url)).slice(0, 10);
  const name = escapeHtml(options.version ? `Waymark ${options.version}` : 'Waymark');
  return `<!doctype html><html lang="${locale}"${options.timezone ? ` data-timezone="${options.timezone}"` : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Waymark</title><link rel="icon" href="data:,">
<script>${FIRST_SCRIPT}</script>
<style>${CONSOLE_CSS}</style></head>
<body>
<div class="app" id="app">
  <aside class="nav" id="nav">
    <a class="brand" href="#/" title="${name}"><span class="logo">W</span><span>Waymark</span></a>
    <nav class="links" id="nav-links"></nav>
    <p class="lost" id="lost" role="status"></p>
  </aside>
  <main class="main" id="main" tabindex="-1"><div class="view" id="view"></div></main>
  <aside class="dock" id="dock" hidden></aside>
</div>
<div class="layer" id="layer" hidden></div>
<div class="toast" id="toast" role="status" aria-live="polite" hidden></div>
<script type="application/json" id="boot">${JSON.stringify({ mcp: options.mcp ?? '', quickLinks: links, version: options.version }).replace(/</g, '\\u003c')}</script>
${SCRIPTS(locale).map(script).join('\n')}
</body></html>`;
}

export const CONSOLE_CSS = `
${tokensCss}*{box-sizing:border-box}
html,body{margin:0;min-height:100%}
body{background:var(--bg);color:var(--text);font:var(--fs-m)/1.55 "Segoe UI Variable Text","Segoe UI","Microsoft YaHei UI","PingFang SC",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round;flex:none}
button,input,select,textarea{font:inherit;color:inherit}
a{color:inherit;text-decoration:none}
[hidden]{display:none!important}
code,.mono{font-family:"Cascadia Mono","SF Mono",Consolas,monospace;font-size:var(--fs-xs)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
::-webkit-scrollbar{width:10px;height:10px}::-webkit-scrollbar-thumb{background:var(--line-2);border-radius:var(--r-s);border:3px solid var(--bg)}

/* frame */
.app{display:grid;grid-template-columns:var(--nav) minmax(0,1fr) var(--dock);min-height:100vh;background:linear-gradient(90deg,var(--surface-2) calc(var(--nav) - 1px),var(--line) calc(var(--nav) - 1px),var(--line) var(--nav),transparent var(--nav))}
.brand{display:flex;align-items:center;gap:10px;padding:4px 10px 22px;font-weight:650;font-size:var(--fs-l);letter-spacing:.1px}
.logo{width:28px;height:28px;border-radius:var(--r);display:grid;place-items:center;color:#fff;font-weight:700;font-size:var(--fs-m);background:linear-gradient(135deg,#7c6cf0,#4f8df5);box-shadow:0 2px 6px rgba(80,90,200,.3)}
.stack{display:flex}.stack .cl-av{margin-left:-6px;box-shadow:0 0 0 2px var(--surface)}.stack .cl-av:first-child{margin-left:0}
:where(.view,.dialog) :where(p,li){max-width:var(--read)}
::placeholder{color:var(--text-3);opacity:1}

/* avatars */
.cl-av,.site-av{display:inline-grid;place-items:center;border-radius:50%;flex:none;font-weight:700;letter-spacing:-.3px;color:#fff;background:var(--c);line-height:1}
.site-av{border-radius:var(--r-s)}

/* type */
h2.sec{font-size:var(--fs-l);font-weight:700;letter-spacing:-.1px;margin:var(--sec) 0 var(--under);display:flex;align-items:center;gap:10px}
h2.sec .more{margin-left:auto;font-size:var(--fs-s);font-weight:500;color:var(--accent-text);display:inline-flex;align-items:center;gap:4px}
h2.sec .more:hover{text-decoration:underline}
h2.sec small{color:var(--text-3);font-size:var(--fs-s);font-weight:500}
.muted{color:var(--text-3)}
.sub{color:var(--text-2)}

/* controls */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;height:34px;padding:0 14px;border-radius:var(--r);border:1px solid var(--line-2);background:var(--surface);color:var(--text);font-weight:550;font-size:var(--fs-s);cursor:pointer;white-space:nowrap}
.btn:hover{background:var(--surface-2);border-color:var(--text-3)}
.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--on-fill)}
.btn.primary:hover{background:var(--accent-hover)}
.btn.soft{background:var(--accent-soft);border-color:transparent;color:var(--accent-text)}
.btn.soft:hover{filter:brightness(.97)}
.btn.ghost{background:transparent;border-color:transparent;color:var(--text-2)}
.btn.ghost:hover{background:var(--surface-3);color:var(--text)}
.btn.danger{color:var(--bad)}
.btn.sm{height:28px;padding:0 10px;font-size:var(--fs-xs);border-radius:var(--r)}
.btn svg{width:15px;height:15px}
.btn:disabled{opacity:.5;cursor:default}
.icon-btn{width:32px;height:32px;display:inline-grid;place-items:center;border:0;border-radius:var(--r);background:transparent;color:var(--text-3);cursor:pointer}
.icon-btn:hover{background:var(--surface-3);color:var(--text)}
.input{height:38px;border:1px solid var(--line-2);border-radius:var(--r);background:var(--surface);padding:0 12px;outline:0;min-width:0}
.input:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.search{position:relative;display:flex;align-items:center}
.search svg{position:absolute;left:12px;color:var(--text-3);pointer-events:none}
.search .input{padding-left:36px;width:100%}
.select{max-width:100%;height:34px;border:1px solid var(--line-2);border-radius:var(--r);background:var(--surface);padding:0 30px 0 12px;appearance:none;cursor:pointer;
background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='m4 6 4 4 4-4' fill='none' stroke='%23737790' stroke-width='1.6' stroke-linecap='round'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 9px center;background-size:14px}
.seg{display:inline-flex;flex-wrap:wrap;max-width:100%;gap:2px;padding:3px;border-radius:var(--r);background:var(--surface-3)}
.seg button{height:30px;padding:0 14px;border:0;border-radius:var(--r);background:transparent;color:var(--text-2);font-weight:550;cursor:pointer;display:inline-flex;align-items:center;gap:6px}
.seg button:hover{color:var(--text)}
.seg button.on{background:var(--surface);color:var(--text);box-shadow:var(--shadow)}
.seg button.on.accent{background:var(--accent);color:var(--on-fill)}
.switch{position:relative;width:44px;height:26px;flex:none;cursor:pointer}
.switch input{position:absolute;opacity:0;width:100%;height:100%;margin:0;cursor:pointer}
.switch span{position:absolute;inset:0;border-radius:var(--round);background:var(--line-2);transition:background .15s;pointer-events:none}
.switch span::after{content:"";position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25);transition:transform .15s}
.switch input:checked+span{background:var(--accent)}
.switch input:checked+span::after{transform:translateX(18px)}
.switch input:focus-visible+span{outline:2px solid var(--accent);outline-offset:2px}
.switch input:disabled+span{opacity:.45}
.pill{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border-radius:var(--round);font-size:var(--fs-xs);font-weight:600;white-space:nowrap;background:var(--surface-3);color:var(--text-2);border:1px solid transparent}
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
.card{min-width:0;max-width:100%;background:var(--surface);border:1px solid var(--line);border-radius:var(--r-l);box-shadow:var(--shadow)}
.meta{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;color:var(--text-3);font-size:var(--fs-xs);min-width:0}
.meta .sep::before{content:"·"}
.meta .who{display:inline-flex;align-items:center;gap:6px;color:var(--text-2)}
.ellipsis{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}

/* home */
.quick{display:flex;flex-wrap:wrap;gap:8px;margin:-8px 0 20px}
.quick a{display:inline-flex;align-items:center;gap:8px;height:30px;padding:0 12px 0 6px;border-radius:var(--round);background:var(--surface);border:1px solid var(--line);font-size:var(--fs-xs);color:var(--text-2)}
.quick a:hover{border-color:var(--line-2);color:var(--text)}
.saved{display:flex;align-items:baseline;flex-wrap:wrap;gap:6px 12px;margin:-10px 0 18px;font-size:var(--fs-m)}
.saved b{font-size:var(--fs-xl);font-weight:700}
.saved span{color:var(--text-2)}
.saved .tok-pill{display:inline-flex;align-items:center;gap:6px;padding:4px 11px;border-radius:var(--round);background:var(--accent-soft);color:var(--accent-text);font-size:var(--fs-s);font-weight:600}

/* insights */
.ins-head{display:flex;align-items:flex-end;justify-content:space-between;flex-wrap:wrap;gap:14px;margin-bottom:22px}
.ins-period{margin:2px 0 0;font-size:var(--fs-s);color:var(--text-3)}
.ins-ctrls{display:flex;align-items:center;flex-wrap:wrap;gap:8px;max-width:100%}
.ins-ctrls .select{width:165px;text-overflow:ellipsis}
.ins-ctrls a.btn.sm{gap:4px}
.ins-kpi.accent{cursor:pointer;text-align:left}
.ins-kpi.accent .n{display:inline-flex;align-items:center;gap:6px;color:var(--accent-text)}
.ins-kpi.accent:hover .n{text-decoration:underline}
#ins-savings{scroll-margin-top:16px}
.ins-ctrls .btn.sm,.ins-ctrls .select{height:36px;font-size:var(--fs-s)}
.ins-ctrls .seg button{padding:0 10px}
.ins-box .ins-sub{margin-top:14px}
.ins-more{margin-top:var(--gap)}
.ins-more summary{cursor:pointer;min-height:44px;line-height:1.4;padding:12px 0;font-weight:600;color:var(--text-2)}
.ins-event{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:52px;padding:6px 0;border-top:1px solid var(--line);font-size:var(--fs-s);color:var(--text-2)}
.ins-event b,.ins-event:hover{color:var(--accent-text)}
.ins-event span{min-width:0}
.ins-event small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text-3);font-size:var(--fs-xs)}
.ins-kpi,.ins-auto{overflow-wrap:anywhere}
.ins-ring .v{white-space:nowrap}
.ins-kpi.ins-ring svg.ring{flex:0 1 64px;min-width:36px}
.ins-hero{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--gap);margin-bottom:20px}
.ins-kpi{padding:var(--pad) var(--pad-x);display:flex;flex-direction:column;gap:4px;min-height:118px}
.ins-kpi.accent{background:color-mix(in srgb,var(--accent-soft) 55%,var(--surface));border-color:color-mix(in srgb,var(--accent) 22%,var(--line))}
.ins-kpi.ins-ring{flex-direction:row;align-items:center;gap:14px}
.ins-kpi.ins-ring>div{display:flex;flex-direction:column;gap:4px;flex:1;min-width:min-content}
.ins-kpi .k{font-size:var(--fs-xs);color:var(--text-3)}
.ins-kpi .v{font-size:var(--fs-fig);font-weight:700;letter-spacing:-.5px;line-height:1.15;font-variant-numeric:tabular-nums}
.ins-kpi .n{font-size:var(--fs-xs);color:var(--text-3);margin-top:auto}
.ins-autos{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.ins-auto{padding:14px 16px}
.ins-auto .ic{width:30px;height:30px;border-radius:var(--r);display:grid;place-items:center;margin-bottom:8px;background:var(--accent-soft);color:var(--accent-text)}
.ins-auto .v{font-size:var(--fs-xl);font-weight:700;font-variant-numeric:tabular-nums}
.ins-auto .k{font-size:var(--fs-xs);color:var(--text-2);margin-top:2px}
.ins-auto .n{font-size:var(--fs-xs);color:var(--text-3);margin-top:2px}
.ins-grid2{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);gap:var(--gap);margin-top:20px}
.ins-grid3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--gap);margin-top:20px}
.ins-box{padding:var(--pad) var(--pad-x);min-width:0}
.ins-box h3{margin:0 0 10px;font-size:var(--fs-m);font-weight:650}
.ins-legend{display:flex;flex-wrap:wrap;gap:4px 8px;margin-top:8px;font-size:var(--fs-xs);color:var(--text-2)}
.ins-legend>*,.ins-who>*{display:inline-flex;align-items:center;gap:6px;overflow-wrap:anywhere}
#ins-report [data-agent]{border:0;background:var(--surface-2);color:var(--accent-text);cursor:pointer;min-height:30px;padding:4px 8px;border-radius:var(--r-s);text-align:left}
#ins-report [data-agent]:hover{background:var(--accent-soft);text-decoration:underline}
#ins-report .ins-who>*{white-space:nowrap}
#ins-report .heat{gap:3px clamp(1px,.2vw,3px)}#ins-report .heat .hc{min-height:5px;align-self:center}
@media(pointer:coarse){#ins-report [data-agent]{min-height:44px;min-width:44px}}
${below('two')}{
  .ins-hero,.ins-autos{grid-template-columns:repeat(2,minmax(0,1fr))}
  .ins-grid3{grid-template-columns:repeat(2,minmax(0,1fr))}.ins-grid3>:last-child{grid-column:1/-1}
}
${below('pair')}{.ins-grid2,.ins-grid3{grid-template-columns:minmax(0,1fr)}}
${below('hand')}{
  .ins-head{margin-bottom:14px;gap:10px}
  .ins-ctrls{display:grid;grid-template-columns:minmax(0,1fr) auto auto auto;gap:6px;width:100%}
  .ins-ctrls .select{width:100%;min-width:0;grid-column:1/3}
  .ins-ctrls .seg{grid-column:1/4}
  .ins-ctrls .seg button{padding:0 6px;flex:1}
  .ins-ctrls .btn.sm{padding:0 8px;min-width:44px}
  .ins-ctrls .btn.sm span{display:none}
  .ins-ctrls:has(#ins-clear) .select{grid-column:1/2}
  #ins-refresh{grid-column:4;grid-row:1}
  .ins-hero{gap:8px;margin-bottom:12px}
  .ins-autos{grid-template-columns:minmax(0,1fr)}
  .ins-kpi{padding:12px;min-height:108px}
  .ins-kpi.ins-ring svg.ring{display:none}
  .ins-box{padding:14px}
  .ins-grid2,.ins-grid3{margin-top:12px}
}
.ins-chart-wrap{overflow-x:auto;max-width:100%}
.ins-save{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 0;border-bottom:1px solid var(--line);font-size:var(--fs-s)}
.ins-save:last-child{border-bottom:0}
.ins-save b{font-variant-numeric:tabular-nums}
.est{display:inline-block;font-size:var(--fs-xs);font-weight:600;padding:1px 6px;border-radius:var(--r-s);background:var(--warn-soft);color:var(--warn);margin-left:5px}
.swatch{display:inline-block;width:10px;height:10px;border-radius:var(--r-s);flex:none}
.viz{display:block;overflow:visible;width:auto;height:auto;stroke:none;fill:none}
.viz text{stroke:none}
svg.ring{width:64px;height:64px;stroke:none;flex:none}
.viz .grid{stroke:var(--line);stroke-width:1;stroke-dasharray:2 4}
.viz .axis{stroke:var(--line-2);stroke-width:1}
.viz .tick{fill:var(--text-3);font-size:var(--fs-xs)}
.viz .hit{fill:transparent;cursor:default}
.viz-empty{color:var(--text-3);text-align:center;margin-top:-120px;height:120px}
.viz-tip{position:fixed;left:0;top:0;z-index:100;pointer-events:none;min-width:150px;max-width:320px;padding:10px 12px;border-radius:var(--r-l);background:var(--surface);color:var(--text);box-shadow:var(--shadow-pop);border:1px solid var(--line);font-size:var(--fs-xs)}
.viz-tip{max-width:min(320px,calc(100vw - 16px));overflow-wrap:anywhere}
.viz-tip .row{display:flex;align-items:center;gap:8px;margin-top:4px;padding:0;border:0}
.viz-tip .row i{width:9px;height:9px;border-radius:var(--r-s)}
.viz-tip .row span{flex:1;color:var(--text-2)}
.heat{display:grid;grid-template-columns:30px repeat(24,minmax(0,1fr));gap:3px;font-size:var(--fs-xs);color:var(--text-3)}
.heat .hc{aspect-ratio:1/1;border-radius:var(--r-s);min-height:8px}
.heat .hy{align-self:center}
.hbar{display:grid;grid-template-columns:minmax(72px,40%) 1fr 48px;align-items:center;gap:8px;padding:5px 0;font-size:var(--fs-xs)}
.hbar .hl{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text-2)}
.hbar .ht{height:7px;border-radius:var(--r-s);background:var(--surface-2);overflow:hidden}
.hbar .ht i{display:block;height:100%;border-radius:var(--r-s)}
.hbar b{text-align:right;font-weight:600;font-variant-numeric:tabular-nums}
.ring .ring-bg{fill:none;stroke:var(--surface-2);stroke-width:6}
.ring .ring-fg{fill:none;stroke-width:6;stroke-linecap:round}
table.t{width:100%;border-collapse:collapse;font-size:var(--fs-s)}
table.t th{font-weight:550;color:var(--text-3);text-align:left;padding:7px 9px;border-bottom:1px solid var(--line);white-space:nowrap}
table.t td{padding:calc(var(--cell) - 4px) 9px;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums}
table.t tr:last-child td{border-bottom:0}
table.t td.num,table.t th.num{text-align:right}
.degraded{display:flex;align-items:center;gap:10px;margin:18px 0 0;padding:12px 16px;border-radius:var(--r-l);background:var(--bad-soft);border:1px solid var(--bad-line);color:var(--bad);font-size:var(--fs-s)}
.thumb{position:relative;display:block;width:100%;aspect-ratio:16/9;border-radius:var(--r);overflow:hidden;background:var(--surface-3);border:1px solid var(--line)}
.thumb img{width:100%;height:100%;object-fit:cover;object-position:top left;display:block}
.thumb .ph{position:absolute;inset:0;display:grid;place-items:center;color:var(--text-3)}
.thumb .pill{position:absolute;left:10px;top:10px;box-shadow:var(--shadow)}
.steps-ico{width:14px;height:14px;color:var(--text-3)}
.list{border-radius:var(--r-l);overflow:hidden}
.empty{padding:36px 28px;text-align:center;color:var(--text-2)}
.empty .ill{width:52px;height:52px;margin:0 auto 14px;border-radius:var(--r-l);display:grid;place-items:center;background:var(--accent-soft);color:var(--accent-text)}
.empty .ill svg{width:24px;height:24px}
.empty b{display:block;color:var(--text);font-size:var(--fs-l);margin-bottom:6px}
.empty p{margin:0 auto 16px;max-width:460px}
.onboard{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:6px;text-align:left}
.onboard div{padding:14px;border-radius:var(--r-l);background:var(--surface-2);border:1px solid var(--line);font-size:var(--fs-s);color:var(--text-2)}
.onboard i{display:inline-grid;place-items:center;width:22px;height:22px;border-radius:50%;background:var(--accent);color:var(--on-fill);font-style:normal;font-weight:700;font-size:var(--fs-xs);margin-bottom:8px}

/* history */
.skeleton{height:88px;border-radius:var(--r-l);background:linear-gradient(90deg,var(--surface-2),var(--surface-3),var(--surface-2));background-size:200% 100%;animation:sk 1.2s linear infinite;margin-bottom:10px}
@keyframes sk{to{background-position:-200% 0}}

/* task detail */
.back{display:inline-flex;align-items:center;gap:6px;color:var(--text-2);font-size:var(--fs-s);margin-bottom:16px}
.back:hover{color:var(--text)}
@media(pointer:coarse),(hover:none){.back{min-height:44px;margin-bottom:0}}
.detail-head{display:flex;gap:22px;align-items:flex-start}
.detail-head .thumb{width:280px;flex:none}
.detail-head .thumb-btn{position:relative;padding:0;cursor:zoom-in;text-align:left;border:1px solid var(--line)}
.detail-head .thumb-btn .zoom-tag{position:absolute;right:8px;bottom:8px;display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:var(--r);background:rgba(16,18,28,.74);color:#fff;font-size:var(--fs-xs);font-weight:550;backdrop-filter:blur(4px)}
.detail-head .thumb-btn .zoom-tag svg{width:13px;height:13px}
.detail-head .thumb-badge{width:76px;height:76px;aspect-ratio:1/1;display:grid;place-items:center;border-radius:var(--r-l);background:var(--surface-2);border:1px solid var(--line)}
.detail-head .info{flex:1;min-width:0}
.detail-head h1{font-size:var(--fs-xl);margin:6px 0 10px;line-height:1.25;font-weight:750;letter-spacing:-.3px;overflow-wrap:anywhere}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0}
.chip{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px 0 4px;border-radius:var(--round);background:var(--surface);border:1px solid var(--line);font-size:var(--fs-xs);color:var(--text-2)}
.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:20px 0 0}
.stat{padding:12px 14px;border-radius:var(--r-l);background:var(--surface);border:1px solid var(--line)}
.stat span{display:block;color:var(--text-3);font-size:var(--fs-xs)}
.stat b{font-size:var(--fs-xl);font-weight:700;font-variant-numeric:tabular-nums}
.stat.bad b{color:var(--bad)}
.detail-acts{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
.banner{display:flex;align-items:center;gap:12px;padding:12px 16px;border-radius:var(--r-l);margin:18px 0 0;font-size:var(--fs-s)}
.banner.warn{background:var(--warn-soft);border:1px solid var(--warn-line);color:var(--warn)}
.banner.bad{background:var(--bad-soft);border:1px solid var(--bad-line);color:var(--bad)}
.banner .txt{flex:1;min-width:0}
.tabs-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(240px,100%),1fr));gap:10px}
.tabcard{display:flex;align-items:center;gap:10px;padding:12px 14px;border-radius:var(--r);background:var(--surface);border:1px solid var(--line);min-width:0;font-size:var(--fs-s)}
.tabcard .txt{flex:1;min-width:0}
.tabcard .txt .ellipsis{display:block}
.tabcard small{color:var(--text-3);font-size:var(--fs-xs)}
.tabcard.err{border-color:var(--bad-line)}.tabcard.err .txt b{color:var(--bad)}
.tabcard.closed{opacity:.78}
.tl{position:relative;padding:8px 0}
.tl::before{content:"";position:absolute;left:35px;top:22px;bottom:22px;width:2px;background:var(--line)}
.step{position:relative;display:grid;grid-template-columns:36px minmax(0,1fr) auto;gap:12px 14px;padding:calc(var(--pad) - 6px) 18px;align-items:start}
.step+.step{border-top:1px solid color-mix(in srgb,var(--line) 55%,transparent)}
.step .ico{position:relative;z-index:1;width:36px;height:36px;border-radius:var(--r);display:grid;place-items:center;background:var(--surface);border:1px solid var(--line);color:var(--text-2)}
.step.failure .ico{background:var(--bad-soft);border-color:var(--bad-line);color:var(--bad)}
.step.started .ico{background:var(--accent-soft);color:var(--accent-text);border-color:transparent}
.step.started .ico svg{animation:pulse 1.2s ease-in-out infinite}
.step-body{min-width:0}
.step .what{font-weight:580;line-height:1.45;overflow-wrap:anywhere}
.step.failure .what{color:var(--bad)}
.step .err{margin-top:6px;padding:8px 10px;border-radius:var(--r);background:var(--bad-soft);color:var(--bad);font-size:var(--fs-xs);overflow-wrap:anywhere}
.step .url{font-size:var(--fs-xs);color:var(--text-3);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.step-aside{display:flex;align-items:flex-start;gap:12px;justify-content:flex-end}
.step .when-col{text-align:right;white-space:nowrap;padding-top:2px}
.step .when{display:block;font-size:var(--fs-xs);color:var(--text-3);font-variant-numeric:tabular-nums}
.step .dur{display:block;font-size:var(--fs-xs);color:var(--text-3);margin-top:2px;font-variant-numeric:tabular-nums}
.shot{display:block;width:132px;aspect-ratio:16/10;border-radius:var(--r);overflow:hidden;border:1px solid var(--line);cursor:zoom-in;padding:0;background:var(--surface-3);flex:none}
.shot img{width:100%;height:100%;object-fit:cover;object-position:top left;display:block}

/* skills */
.skills{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,var(--card)),1fr));gap:var(--gap)}
.skill{padding:var(--pad) var(--pad-x)}
.skill .top{display:flex;align-items:center;gap:10px;color:var(--text-3);font-size:var(--fs-s)}
.skill .top .icon-btn{margin-left:auto}
.skill h3{font-size:var(--fs-l);font-weight:700;margin:12px 0 14px;line-height:1.4;overflow-wrap:anywhere}
.use{display:flex;align-items:center;gap:10px;padding:8px 8px 8px 16px;border-radius:var(--r-l);background:color-mix(in srgb,var(--accent-soft) 70%,var(--surface));border:1px solid color-mix(in srgb,var(--accent) 15%,var(--line))}
.use code{flex:1;min-width:0;font-size:var(--fs-s);color:var(--text-2);overflow-wrap:anywhere}
.use code b{color:var(--accent-text);font-weight:600}
.skill .foot{display:flex;align-items:center;justify-content:space-between;margin-top:14px;color:var(--text-3);font-size:var(--fs-s)}
.tip{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin-top:20px;color:var(--text-2);font-size:var(--fs-s)}
.tip code{padding:4px 10px;border-radius:var(--r-s);background:var(--surface-3);color:var(--text-2)}

/* connected */
.mcp-card{padding:var(--pad) var(--pad-x);margin-bottom:22px}
.mcp-card .t{display:flex;align-items:center;gap:10px;font-weight:650;margin-bottom:12px}
.mcp-card .t .ico{width:32px;height:32px;border-radius:50%;display:grid;place-items:center;background:var(--accent-soft);color:var(--accent-text)}
.copyline{display:flex;gap:8px}
.copyline code{flex:1;min-width:0;display:flex;align-items:center;height:40px;padding:0 14px;border-radius:var(--r);background:color-mix(in srgb,var(--accent-soft) 70%,var(--surface));color:var(--text);font-size:var(--fs-s);overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.copyline .btn{height:40px}
.client{display:flex;align-items:center;gap:var(--gap);padding:calc(var(--pad) - 4px) var(--pad-x);border-top:1px solid var(--line)}
.client:first-child{border-top:0}
.client .logo-box{width:44px;height:44px;border-radius:var(--r-l);display:grid;place-items:center;background:var(--surface);border:1px solid var(--line);flex:none}
.client .txt{flex:1;min-width:0;overflow-wrap:anywhere}
.client .txt b{display:block;font-size:var(--fs-m)}
.client .txt span{color:var(--text-3);font-size:var(--fs-s)}
.client .state{display:inline-flex;align-items:center;gap:6px;font-weight:600;font-size:var(--fs-s);color:var(--ok);white-space:nowrap}
.client .state.off{color:var(--text-3);font-weight:500}
.count-head{display:flex;align-items:baseline;justify-content:space-between}
.count-head span{color:var(--text-3);font-size:var(--fs-s)}
.manual{display:flex;gap:16px;align-items:flex-start;padding:var(--pad) var(--pad-x);margin-top:22px}
.manual .ico{width:40px;height:40px;border-radius:50%;display:grid;place-items:center;background:var(--accent-soft);color:var(--accent-text);flex:none}
.manual .txt{flex:1;min-width:0}.manual .sub{max-width:var(--read);font-size:var(--fs-s)}
.manual ol{margin:10px 0 0;padding-left:20px;color:var(--text-2);font-size:var(--fs-s)}
.manual li{margin:8px 0}
.manual pre{margin:8px 0 0;padding:10px 12px;border-radius:var(--r);background:var(--surface-2);border:1px solid var(--line);font:var(--fs-xs)/1.5 "Cascadia Mono",Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--text)}

/* layers */
.layer{position:fixed;inset:0;z-index:20;display:grid;place-items:center;background:rgba(14,15,24,.45);padding:24px}
.dialog{container:dialog/inline-size;width:min(560px,100%);max-height:calc(100vh - 48px);overflow:auto;scroll-padding-bottom:80px;background:var(--surface);border-radius:var(--r-l);box-shadow:var(--shadow-pop);padding:22px 24px}
.dialog:focus{outline:none}
.dialog h3{margin:0 0 8px;font-size:var(--fs-xl)}
.dialog p{margin:0 0 14px;color:var(--text-2)}
.dialog .acts{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}
/* In a low window the answers stay in sight and the rest scrolls under them; what gets the focus stops above them (scroll-padding). */
.dialog>.acts{position:sticky;bottom:-22px;z-index:1;margin:6px -24px -22px;padding:12px 24px 22px;background:var(--surface)}
.dialog pre{margin:0;padding:12px 14px;border-radius:var(--r);background:var(--surface-2);border:1px solid var(--line);font:var(--fs-xs)/1.6 "Cascadia Mono",Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:50vh;overflow:auto}
.dialog label.check{display:flex;align-items:center;gap:8px;color:var(--text-2);font-size:var(--fs-s)}
.dialog label.check input{accent-color:var(--accent);width:16px;height:16px}
.lightbox{max-width:min(1200px,100%);max-height:calc(100vh - 48px);border-radius:var(--r-l);box-shadow:var(--shadow-pop);background:var(--surface)}
.menu{position:fixed;z-index:30;min-width:200px;max-height:calc(100dvh - 16px);overflow-y:auto;overscroll-behavior:contain;padding:6px;border-radius:var(--r-l);background:var(--surface);border:1px solid var(--line);box-shadow:var(--shadow-pop)}
.menu button{display:flex;align-items:center;gap:10px;width:100%;height:34px;padding:0 10px;border:0;border-radius:var(--r);background:transparent;text-align:left;cursor:pointer;font-size:var(--fs-s)}
.menu button:hover{background:var(--surface-2)}
.menu button.danger{color:var(--bad)}
.menu-note{max-width:min(300px,calc(100vw - 40px));margin:0 0 4px;padding:6px 10px 8px;border-bottom:1px solid var(--line);color:var(--text-2);font-size:var(--fs-xs);line-height:1.45;overflow-wrap:anywhere}
.toast{position:fixed;left:calc(50% - var(--dock)/2);bottom:28px;transform:translateX(-50%);z-index:40;max-width:min(520px,calc(100vw - 32px));padding:10px 16px;border-radius:var(--r);background:var(--text);color:var(--surface);font-size:var(--fs-s);box-shadow:var(--shadow-pop)}
.fleet-hud{display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px;margin-top:16px;padding:10px 16px;border-radius:var(--r-l);background:var(--surface);border:1px solid var(--line);font-size:var(--fs-s);color:var(--text-2);box-shadow:var(--shadow)}
.fleet-hud .fh-item{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.fleet-hud b{color:var(--text);font-variant-numeric:tabular-nums}
.advisor-card{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:16px;padding:14px 18px;border-radius:var(--r-l);background:linear-gradient(135deg,var(--accent-soft),var(--surface));border:1px solid color-mix(in srgb,var(--accent) 28%,var(--line));box-shadow:var(--shadow)}
.advisor-card .adv-txt{min-width:0;flex:1}
.advisor-card .adv-tag{display:inline-flex;align-items:center;gap:5px;font-size:var(--fs-xs);font-weight:650;color:var(--accent-text);margin-bottom:3px}
.advisor-card .adv-txt b{display:block;font-size:var(--fs-m);margin-bottom:2px}
.advisor-card .adv-txt p{margin:0;font-size:var(--fs-s);color:var(--text-2)}
.advisor-card .acts{display:flex;gap:8px;flex:none}

${windowBelow('side')}{.app{grid-template-columns:minmax(0,1fr);background:none}}
${below('pair')}{.onboard{grid-template-columns:1fr}}
${below('hand')}{
.advisor-card{flex-direction:column;align-items:flex-start}
.detail-head{flex-direction:column}.detail-head .thumb{width:100%;max-width:420px}.detail-head .thumb-badge{width:64px;height:64px}
.stats{grid-template-columns:repeat(2,minmax(0,1fr))}
.client{flex-wrap:wrap;row-gap:8px}.client .txt{flex-basis:calc(100% - 120px)}.client .btn,.client .state{order:1;margin-left:58px}
.tl::before{left:29px}.step{grid-template-columns:36px minmax(0,1fr);padding:10px 12px}.step-aside{grid-column:2;justify-content:space-between;flex-wrap:wrap}.step .when-col{text-align:left}.shot{width:100%;max-width:220px}
}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
/* A finger needs 44 px, and a phone zooms into a field whose text is smaller than 16 px. */
@media(pointer:coarse){.btn,.btn.sm,.copyline .btn,.icon-btn,.seg button{min-height:44px;min-width:44px}.input,.select,.search .input,.home-head .search .input{min-height:44px;font-size:var(--fs-l)}.home-head .search .input{border-radius:var(--round)}.setting .seg{flex-wrap:wrap}}
${pageCss}${dockCss}${connectionsCss}${placesCss}${listCss}${homeCss}${requestsCss}${scheduleCss}${resultCss}${networkCss}${accountsCss}${rulesCss}${notificationCss}${syncCss}${signInsCss}${confirmCss}${plazaCss}${recipeCss}${tabsCss}${downloadsCss}${bulkCss}${instancesCss}${profileCss}${settingsCss}${searchCss}${assistantCss}
`;
