import { below } from './tokensCss.js';

/** The settings (#239, console-settings.js): the groups at the side, on a phone one after the other, and the rows. */
export const settingsCss = `
.set-page{display:grid;grid-template-columns:212px minmax(0,1fr);gap:var(--under) 28px;align-items:start;margin-top:var(--under)}
.set-search{grid-column:1/-1;max-width:440px}
.set-nav{position:sticky;top:var(--page);display:flex;flex-direction:column;gap:2px}
.set-nav a{display:flex;align-items:center;gap:10px;min-height:var(--row);padding:0 12px;border-radius:var(--r);color:var(--text-2)}
.set-nav a:hover{background:var(--surface-3);color:var(--text)}
.set-nav a.on{background:var(--accent-soft);color:var(--accent-text)}
.set-nav a.on b{font-weight:600}
.set-nav span{flex:1;min-width:0}
.set-nav b{display:block;font-weight:500}
.set-nav i{display:none;color:var(--text-3);font-size:var(--fs-s);font-style:normal}
.set-nav small{color:var(--accent-text);font-size:var(--fs-xs);font-weight:600;font-variant-numeric:tabular-nums}
.set-nav a[data-none]{color:var(--text-3)}.set-nav a[data-none] svg{opacity:.5}
#set-up{margin-inline:-10px -4px;color:var(--text-2)}
.set-body{container:part/inline-size;min-width:0;overflow-wrap:anywhere}
.set-body>*:first-child,.set-body>*:first-child .set{margin-top:0}
h2.set,h3.set{display:flex;align-items:center;gap:10px;font-weight:700;margin:var(--sec) 0 var(--under)}
h2.set{font-size:var(--fs-l)}h3.set{font-size:var(--fs-m);margin-top:calc(var(--sec)*.7)}
h2.set a:hover{color:var(--accent-text);text-decoration:underline}
.set-body>h2.set+*,.set-body>h2.set+* .set{margin-top:0}
.set-body p a,.set-gone a{color:var(--accent-text)}
.set-gone{color:var(--text-2);font-size:var(--fs-s);margin:var(--under) 0 0}.set-gone a{margin-inline-end:4px}
.set-how p,.set-former p{margin:0 0 var(--under);color:var(--text-2);font-size:var(--fs-s)}
.set-how h3.set{margin-bottom:4px}.set-former h2{margin:0 0 4px;font-size:var(--fs-l)}
.set-body .set-when{margin:4px 0 0;color:var(--text-2);font-size:var(--fs-s)}
.set-wait{margin:0;padding:var(--pad) var(--pad-x);color:var(--text-2);font-size:var(--fs-s)}
.legend span b{font-weight:600;font-variant-numeric:tabular-nums}
.old-age{display:flex;align-items:center;gap:10px;margin:0 0 14px}
.old-parts{display:grid;gap:2px}
.old-parts label{display:flex;align-items:center;gap:10px;min-height:var(--row);cursor:pointer}
.old-parts label:has(:disabled){color:var(--text-3);cursor:default}
.old-parts label span,.old-list li span{flex:1;min-width:0;overflow-wrap:anywhere}
.old-parts i,.old-list i{color:var(--text-2);font-size:var(--fs-s);font-style:normal;font-variant-numeric:tabular-nums;white-space:nowrap}
.dialog .old-sum{margin:12px 0 0;min-height:1.5em}
.old-list{margin:12px 0 0;padding:0;list-style:none;max-height:42vh;overflow:auto}
.old-list li{display:flex;gap:14px;padding:7px 0;border-top:1px solid var(--line);font-size:var(--fs-s)}
.group{overflow:hidden}
.setting{display:flex;align-items:center;gap:20px;min-width:0;padding:var(--pad) var(--pad-x);border-top:1px solid var(--line)}
.setting:first-child{border-top:0}
.setting .txt{flex:1;min-width:0;max-width:var(--read)}
.setting .txt b{display:block;font-size:var(--fs-m);font-weight:650}
.setting .txt p{margin:3px 0 0;color:var(--text-2);font-size:var(--fs-s);max-width:560px}
.setting .txt .after{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.setting .prof-path{width:fit-content;font-family:"Cascadia Mono",Consolas,monospace}
.setting.child{padding-left:calc(2*var(--pad-x));background:var(--surface-2)}
.setting.col{flex-direction:column;align-items:stretch;gap:12px}
.setting.col>.select{align-self:flex-start}
.setting>.btn,.setting>.select{flex:none}
.set-name{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 10px}
.set-back{display:inline-flex;align-items:center;gap:6px;min-height:24px;padding:0;border:0;background:none;color:var(--accent-text);font-size:var(--fs-xs);font-weight:500;cursor:pointer}
.set-back:hover{text-decoration:underline}
.set-dot{width:7px;height:7px;border-radius:50%;background:var(--accent)}
.set-number{width:88px}
.set-lines{width:100%;height:auto;padding:8px 12px;resize:vertical;font-family:"Cascadia Mono",Consolas,monospace;font-size:var(--fs-s)}
.set-found{animation:set-found 2.4s ease-out;outline:2px solid transparent;outline-offset:-2px;border-radius:var(--r-l)}.set-part.set-found{outline-offset:2px}
@keyframes set-found{0%,60%{outline-color:var(--accent)}100%{outline-color:transparent}}
.preset-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;width:100%}
.preset-card{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:12px 14px;border-radius:var(--r);border:1px solid var(--line-2);background:var(--surface);text-align:left;cursor:pointer}
.preset-card:hover{border-color:var(--accent)}
.preset-card.on{border-color:var(--accent);background:var(--accent-soft);box-shadow:0 0 0 1px var(--accent)}
.preset-card b{font-size:var(--fs-m);color:var(--text)}
.preset-card span{font-size:var(--fs-xs);color:var(--text-2);line-height:1.4}
#browser-mode-card{margin-block:var(--gap);border:1px solid var(--line)}
#browser-mode-card h3{margin:0;font-size:var(--fs-m)}
#browser-mode-card p{margin:0;font-size:var(--fs-s);color:var(--text-2)}
#browser-mode-card .bm-head,#browser-mode-card .bm-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
#browser-mode-card .bm-head{justify-content:space-between}
#browser-mode-scope{min-width:0;max-width:100%;text-overflow:ellipsis}
#browser-mode-card .preset-card{display:grid;grid-template-columns:auto minmax(0,1fr);align-content:start;align-items:center;gap:6px 8px;min-width:0}
#browser-mode-card .preset-card span{grid-column:1/-1}
#browser-mode-card .preset-card input{margin:0;accent-color:var(--accent)}
#browser-mode-card .preset-card:has(:disabled){cursor:default}
#browser-mode-card .preset-card:not(.on):has(:disabled){background:var(--surface-2);border-color:var(--line)}
#browser-mode-card .preset-card:not(.on):has(:disabled) b{color:var(--text-3)}
#browser-mode-card .preset-card:has(:focus-visible){outline:2px solid var(--accent);outline-offset:3px}
#browser-mode-status{flex:1 1 7em}
#browser-mode-card #browser-mode-status.bad{color:var(--bad)}
@media(pointer:coarse),(hover:none){#browser-mode-card .btn,#browser-mode-scope{min-height:44px}#browser-mode-scope{font-size:var(--fs-l)}}
.mod-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;width:100%}
.mod-item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;border-radius:var(--r);border:1px solid var(--line);background:var(--surface-2);font-size:var(--fs-s);cursor:pointer}
.stored{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:14px 20px;margin:0;width:100%}
.stored dt{color:var(--text-2);font-size:var(--fs-s)}.stored dd{margin:2px 0 0;font-size:var(--fs-l);font-weight:650;font-variant-numeric:tabular-nums}
.keys{display:grid;grid-template-columns:max-content 1fr;gap:8px 18px;margin:0;font-size:var(--fs-s)}
.keys dt{font-family:"Cascadia Mono",Consolas,monospace;font-size:var(--fs-xs)}
.keys dd{margin:0;color:var(--text-2)}
.bar{display:flex;height:8px;border-radius:var(--r-s);overflow:hidden;background:var(--surface-3);margin-top:10px;max-width:420px}
.bar i{display:block;height:100%}
.legend{display:flex;flex-wrap:wrap;gap:14px;margin-top:8px;font-size:var(--fs-xs);color:var(--text-3)}
.legend i{display:inline-block;width:8px;height:8px;border-radius:var(--r-s);margin-right:5px;vertical-align:0}
summary{list-style:none}summary::-webkit-details-marker{display:none}
.set-alone,.set-part>div>.pz-slot{margin-top:8px;padding:0 var(--pad-x)}
.set-alone summary,.pz-slot summary{min-height:calc(var(--row) + 8px);display:flex;align-items:center;gap:10px;margin:0;padding:6px 0;cursor:pointer}
.set-alone summary{color:var(--text-2);font-size:var(--fs-s)}
.pz-slot summary{flex-wrap:wrap;gap:2px 10px}
.pz-title{flex:1 1 55%;min-width:0;display:flex;flex-wrap:wrap;align-items:baseline;gap:0 10px}
.set-alone[open],.pz-slot[open]{padding-bottom:var(--under)}
.set-alone summary::before,.pz-slot summary::before{flex:none;content:"";width:7px;height:7px;border:solid currentColor;border-width:0 1.6px 1.6px 0;transform:rotate(-45deg);transition:transform .12s}
.set-alone[open] summary::before,.pz-slot[open] summary::before{transform:rotate(45deg)}
.set-part+.set-part:not(:has(>div>.pz-slot)){margin-top:var(--gap)}.set-part+.set-part:empty{margin:0}
${below('pair')}{
  .set-page{display:block;margin-top:0}
  .set-search{max-width:none;margin:var(--under) 0}
  .set-page[data-at=group] .set-search,.set-page[data-at=group] .set-nav,.set-page[data-at=found] .set-nav,.set-page[data-at=former] .set-nav,.set-page[data-at=start] .set-body,h2.set-own{display:none}
  .set-page[data-at=group] .set-body{margin-top:var(--under)}
  .set-nav{position:static;gap:0;background:var(--surface);border:1px solid var(--line);border-radius:var(--r-l);overflow:hidden}
  .set-nav a,.set-nav a.on{min-height:var(--row-2);padding:6px var(--cell);border-top:1px solid var(--line);border-radius:0;background:none;color:var(--text)}
  .set-nav a:first-child{border-top:0}
  .set-nav svg{color:var(--text-2)}
  .set-nav b{font-weight:600}
  .set-nav i{display:block;line-height:1.4}
}
${below('hand', 'part')}{
  .preset-grid,.mod-grid{grid-template-columns:1fr}
  #browser-mode-scope{width:100%}
  #browser-mode-card .preset-card span{grid-column:2}
  #browser-mode-card .bm-actions{justify-content:flex-end}
  #browser-mode-status:not(:empty){flex-basis:100%}
  .setting{gap:12px;padding-inline:16px}
  .setting.child{padding-left:28px}
  .setting:not(.col):has(>.seg,>.select,>.btn,>.input){flex-wrap:wrap}.setting:not(.col):has(>.seg,>.select,>.btn,>.input) .txt{flex-basis:100%}
  .setting>.seg{width:100%}.setting>.seg button{flex:1 1 auto;justify-content:center}
  .pz-slot .pz-current{margin-left:17px}
  .keys{grid-template-columns:minmax(0,1fr);gap:2px}.keys dd{margin-bottom:8px}
}
@media(pointer:coarse){.set-nav a,.set-back{min-height:44px}.set-back{margin-block:-10px}.mod-item{min-height:44px}}
`;
