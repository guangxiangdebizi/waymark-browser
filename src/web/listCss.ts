import { below, windowBelow } from './tokensCss.js';

/** How soon a column goes when it gets narrow: `data-fit` says up to which priority there is room (console-list.js). */
const LEVELS = [0, 1, 2, 3, 4, 5];
const hidden = LEVELS.flatMap(fit => LEVELS.filter(p => p > fit).map(p => `.wl:not([data-narrow]) .wl-table[data-fit="${fit}"] .wl-c[data-p="${p}"]`)).join(',');

/**
 * The list of the console (#232). Rows are laid out on the table's own columns (subgrid), so a column is as wide as its
 * longest word in any language.
 */
export const listCss = `
.wl-top{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.wl-top-acts{display:flex;gap:8px;margin-left:auto}
.wl-alert,.wl-note{margin:0 0 12px;padding:10px 14px;border-radius:var(--r);font-size:var(--fs-s)}
.wl-alert{color:var(--bad);background:var(--bad-soft);border:1px solid var(--bad-line)}
.wl-note{display:flex;gap:10px;color:var(--warn);background:var(--warn-soft);border:1px solid var(--warn-line)}
.wl-body{display:grid;grid-template-columns:minmax(0,1fr);align-items:start}
.wl-main{min-width:0}
.wl-bar{position:sticky;top:0;z-index:3;display:flex;align-items:center;gap:8px;padding:var(--tool-pad) 0;background:var(--bg)}
.wl-search{flex:0 1 280px;min-width:150px}
.wl-search .input{height:var(--tool);border-radius:var(--r)}
.wl-chips{display:flex;gap:6px;min-width:0;overflow-x:auto;scrollbar-width:none;padding:2px}
.wl-chip{flex:none;height:calc(var(--tool) - 2px);padding:0 12px;border-radius:var(--round);border:1px solid var(--line-2);background:var(--surface);color:var(--text-2);font-size:var(--fs-s);white-space:nowrap;cursor:pointer}
.wl-chip b{font-weight:600;font-variant-numeric:tabular-nums}
.wl-chip:hover{border-color:var(--text-3)}
.wl-chip.alarm{color:var(--bad)}
.wl-chip[aria-pressed=true]{border-color:var(--accent);background:var(--accent-soft);color:var(--accent-text);font-weight:600}
.wl-group{flex:none}
.wl .wl-arrange{display:none}
.wl-total{margin-left:auto;padding-left:6px;color:var(--text-3);font-size:var(--fs-s);white-space:nowrap;font-variant-numeric:tabular-nums}
.wl-table{display:grid;grid-template-columns:var(--wl-cols);column-gap:var(--gap);background:var(--surface);border:1px solid var(--line);border-radius:var(--r-l);font-size:var(--fs-s)}
.wl-table:empty{display:none}
.wl-r{display:grid;grid-column:1/-1;grid-template-columns:subgrid;align-items:center;min-height:var(--row);padding:0 var(--cell);border-top:1px solid var(--line);cursor:pointer}
.wl-r:not(.wl-h):hover{background:var(--surface-2)}
.wl-r.on{background:var(--accent-soft);box-shadow:inset 3px 0 var(--accent)}
.wl-h{position:sticky;top:calc(var(--tool) + 2*var(--tool-pad));z-index:2;min-height:32px;border-top:0;border-bottom:1px solid var(--line);border-radius:var(--r-l) var(--r-l) 0 0;background:var(--surface-2);color:var(--text-3);cursor:default}
.wl-h+.wl-r,.wl-h+.wl-g{border-top:0}
.wl[data-tight] .wl-h{top:calc(2*var(--tool) + 10px + 2*var(--tool-pad))}
.wl-bar[hidden]~.wl-table .wl-h{top:0}
.wl-h button{height:32px;min-width:26px;text-align:inherit;padding:0;border:0;background:none;color:inherit;font-size:var(--fs-xs);cursor:pointer}
.wl-h button:hover,.wl-h [aria-sort] button{color:var(--text)}
.wl-h i{font-style:normal;margin-left:3px}
.wl-c{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wl-c.num{text-align:right;font-variant-numeric:tabular-nums}
.wl-name a{display:flex;align-items:center;gap:10px;min-height:var(--row);font-size:var(--fs-m);font-weight:600}
.wl-name .ellipsis{flex:0 1 auto}
.wl-name a:focus-visible{outline-offset:-3px}
.wl-tag{flex:none;padding:1px 7px;border-radius:var(--r-s);background:var(--surface-3);color:var(--text-2);font-size:var(--fs-xs);font-weight:400}
.wl-act{overflow:visible}
.wl-act .icon-btn{color:var(--text-2)}
.wl-st{display:inline-flex;align-items:center;gap:7px;max-width:100%}
.wl-st::before{content:"";flex:none;width:8px;height:8px;border-radius:50%;background:var(--c,var(--text-3))}
.wl-st.done{--c:var(--ok)}.wl-st.working{--c:var(--accent)}.wl-st.waiting_human{--c:var(--warn)}
.wl-st.failed{--c:var(--bad);color:var(--bad);font-weight:600}
.wl-c .why{color:var(--bad)}.wl-c .soft{color:var(--accent-text)}
.wl-c .sub{color:var(--text-3)}
.wl-g{display:grid;grid-column:1/-1;border-top:1px solid var(--line);background:var(--surface-2)}
.wl-g button{display:flex;align-items:center;gap:8px;height:min(34px,var(--row));padding:0 var(--cell);border:0;background:none;color:var(--text-2);font-weight:600;font-size:var(--fs-s);text-align:left;cursor:pointer}
.wl-g small{color:var(--text-3);font-weight:400}
.wl-g svg{width:12px;height:12px;transition:transform .12s}.wl-g [aria-expanded=false] svg{transform:rotate(-90deg)}
.wl-more{width:100%;height:44px;margin-top:8px;border:1px solid var(--line);border-radius:var(--r-l);background:var(--surface);color:var(--accent-text);font-weight:600;font-size:var(--fs-s);cursor:pointer}
.wl-more small{color:var(--text-3);font-weight:400;margin-left:6px}
.wl-none{padding:28px;text-align:center;color:var(--text-2)}
${hidden}{display:none}

/* the pane: beside the list where the page has room for both (data-beside, set by the list), over it where it has not */
.wl-pane{container:pane/inline-size;min-width:0;background:var(--surface);overflow:auto;overscroll-behavior:contain;overflow-wrap:anywhere}
.wl-pane-head{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:8px;min-height:56px;padding:8px 12px 8px 20px;background:var(--surface);border-bottom:1px solid var(--line)}
.wl-pane-head h2{flex:1;min-width:0;margin:0;font-size:var(--fs-l);font-weight:650}
.wl-pane-body{padding:calc(var(--pad) - 4px) 20px 28px;font-size:var(--fs-s)}
.wl-pane .wl-pane-body>*+*{margin-top:14px}
.wl-pane h3{margin:22px 0 8px;font-size:var(--fs-s);font-weight:650;color:var(--text-2)}
.wl-acts{display:flex;flex-wrap:wrap;gap:8px}
.wl-note{max-width:none}.wl-note>span{max-width:var(--read)}
.wl-dl{display:grid;grid-template-columns:fit-content(38%) minmax(0,1fr);gap:8px 16px;margin:0}
.wl-dl dt{color:var(--text-3)}.wl-dl dd{margin:0}
.wl-links{display:grid;justify-items:start}.wl-links a,.wl-pane li a{padding-block:2px}
.wl[data-beside][data-open] .wl-body{grid-template-columns:minmax(0,1fr) clamp(380px,40%,520px);gap:20px}
.wl[data-beside] .wl-pane{position:sticky;top:12px;max-height:calc(100vh - 24px);border:1px solid var(--line);border-radius:var(--r-l)}
.wl:not([data-beside]) .wl-pane{position:fixed;inset:0 var(--dock) 0 auto;z-index:12;width:min(460px,100%);box-shadow:var(--shadow-pop)}
/* Where the pane covers everything, nothing lies behind it: a key or a screen reader would find what nobody sees. */
${windowBelow('sheet')}{.wl:not([data-beside]) .wl-pane{width:100%}.wl[data-open]:not([data-beside]) :is(.wl-head,.wl-main),body:has(.wl[data-open]:not([data-beside])) #nav{visibility:hidden}}
${below('hand')}{.wl-top{gap:8px}.btn.slim{width:44px;padding:0;justify-content:center}.btn.slim span{display:none}}
.wl[data-narrow] .wl-bar .btn.slim{width:44px;padding:0;justify-content:center}.wl[data-narrow] .wl-bar .btn.slim span{display:none}

/* two lines to a row: a phone, or a list that shares the window with the pane */
.wl[data-narrow] .wl-table{grid-template-columns:fit-content(58%) minmax(0,1fr);column-gap:10px}
.wl[data-narrow] .wl-h,.wl[data-narrow] .wl-c{display:none}
.wl[data-narrow] .wl-r{grid-template-rows:auto auto;align-content:center;row-gap:1px;min-height:var(--row-2);padding:2px var(--cell);line-height:1.4}
.wl[data-narrow] .wl-c[data-slot]{display:block}
.wl[data-narrow] .wl-c[data-slot=name]{grid-area:1/1/2/3}
.wl[data-narrow] .wl-c[data-slot=side]{grid-area:2/1}
.wl[data-narrow] .wl-c[data-slot=second]{grid-area:2/2;color:var(--text-2)}
.wl[data-narrow] .wl-name a{min-height:22px}
.wl[data-near][data-narrow] .wl-table{grid-template-columns:fit-content(52%) minmax(0,1fr) 44px}
.wl[data-narrow] .wl-c[data-slot=act]{grid-area:1/3/3/4;margin-right:calc(-1*var(--cell))}
.wl[data-tight] .wl-bar{flex-wrap:wrap}
.wl[data-tight] .wl-chips{order:-1;flex:1 0 100%}
.wl[data-tight] .wl-search{flex:1 1 120px;min-width:120px}
.wl[data-tight] .wl-group{display:none}
.wl[data-tight] .wl-arrange{display:inline-flex}
@media(pointer:coarse){
  .wl-chip,.wl-g button,.wl-h button{min-height:44px;min-width:44px}
  .wl-acts{gap:6px}.wl-acts .btn{padding:0 10px}
  .wl-dl dd a,.wl-pane li a{display:inline-block;padding:12px 0;margin:-12px 0}
  .wl-links{gap:0}.wl-dl .wl-links{margin:-12px 0}.wl-dl .wl-links a{margin:0}
}
`;
