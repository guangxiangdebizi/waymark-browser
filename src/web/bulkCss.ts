import { below, windowBelow, windowFrom } from './tokensCss.js';

/**
 * Several rows at once (#238, console-bulk.js): the boxes, the bar of what is chosen and what came of it. The bar takes the
 * place of the names of the columns, so no row moves under a pointer that is about to press the next one (#481). On a phone
 * it stands above the bottom bar, where notices and questions keep clear of it.
 */
export const bulkCss = `
:root{--pick-h:0px;--pick-row:40px}
.wl-pick{display:grid;place-items:center;overflow:visible;margin-inline:-6px}
.wl-pick label{display:grid;place-items:center;align-self:stretch;width:100%;min-height:32px;cursor:pointer}
.wl-pick input{width:16px;height:16px;margin:0;accent-color:var(--accent);cursor:pointer}
.wl-r:has([data-pick]:checked):not(.on){background:var(--accent-soft)}
.wl-picked{position:sticky;top:calc(var(--tool) + 2*var(--tool-pad));z-index:3;display:flex;align-items:center;gap:8px;min-height:44px;padding:4px 6px 8px 0;background:var(--bg)}
.wl-picked-n{padding:0 6px 0 2px;font-size:var(--fs-s);white-space:nowrap}
.wl-picked-n small{color:var(--text-3);font-size:inherit}
.wl-picked [data-bulk=none]{margin-left:auto}
${windowFrom('side')}{
  .wl[data-picking] .wl-h{min-height:var(--pick-row)}
  .wl:not([data-narrow]) .wl-picked{height:calc(var(--pick-row) - 1px);min-height:0;margin:1px 1px calc(-1*var(--pick-row)) calc(var(--cell) + 31px);padding:0 6px 0 var(--gap);border-radius:0 var(--r-l) 0 0;background:var(--surface-2)}
  .wl[data-picked]:not([data-narrow]) .wl-h>:not(.wl-pick){visibility:hidden}
  .wl[data-tight] .wl-picked{top:calc(2*var(--tool) + 10px + 2*var(--tool-pad))}
  .wl-bar[hidden]+.wl-picked{top:0}
}
.wl-result{margin:0 0 12px;padding:8px 8px 8px 14px;border:1px solid var(--line-2);border-radius:var(--r-l);background:var(--surface);font-size:var(--fs-s)}
.wl-result.kept{border-color:var(--warn-line)}
.wl-result>small{margin-left:10px;color:var(--text-3);font-size:inherit}
.wl-result-top{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-height:32px}
.wl-result-top b{flex:1 1 180px;min-width:0}
.wl-result dl{max-height:232px;overflow:auto;margin:2px 0 6px}
.wl-result dl div{display:grid;grid-template-columns:minmax(110px,220px) minmax(0,1fr);gap:4px 14px;padding:7px 8px 7px 0;border-top:1px solid var(--line)}
.wl-result dt{color:var(--warn)}
.wl-result dd{display:flex;flex-wrap:wrap;gap:4px 14px;margin:0;color:var(--text-2);overflow-wrap:anywhere}
.bk-list{max-height:min(38vh,320px);overflow:auto;margin:0 0 14px;padding:0;border:1px solid var(--line);border-radius:var(--r-l);list-style:none;font-size:var(--fs-s)}
.bk-list li{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 12px;padding:8px 14px;border-top:1px solid var(--line)}.bk-list li:first-child{border-top:0}
.bk-list b{font-weight:600}.bk-list span{color:var(--text-2);font-size:var(--fs-s)}.bk-list .warn{color:var(--warn)}
.dialog h4.bk-h{margin:0 0 6px;font-size:var(--fs-s);color:var(--text-2)}
.wl[data-narrow] .wl-c[data-slot=pick]{display:grid;grid-area:1/1/3/2}
.wl[data-picking][data-narrow] .wl-table{grid-template-columns:32px fit-content(54%) minmax(0,1fr)}
.wl[data-picking][data-narrow] .wl-c[data-slot=name]{grid-area:1/2/2/4}
.wl[data-picking][data-narrow] .wl-c[data-slot=side]{grid-area:2/2}
.wl[data-picking][data-narrow] .wl-c[data-slot=second]{grid-area:2/3}
.wl[data-picking][data-near][data-narrow] .wl-table{grid-template-columns:32px fit-content(46%) minmax(0,1fr) 44px}
.wl[data-picking][data-narrow] .wl-c[data-slot=act]{grid-area:1/4/3/5}
${windowBelow('side')}{
  .wl .wl-picked{position:fixed;inset:auto 10px calc(var(--bar) + 8px);z-index:7;min-height:56px;padding:5px 6px 5px 14px;border:1px solid var(--line-2);border-radius:var(--r-l);background:var(--surface);box-shadow:var(--shadow-pop)}
  .wl[data-picked]{padding-bottom:72px}
  .wl-picked-n{flex:1 1 auto;min-width:0;overflow:hidden;line-height:1.25;white-space:normal}.wl-picked-n b,.wl-picked-n small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .wl .wl-picked .btn{min-width:0;padding:0 12px}.wl-picked .btn svg{display:none}
  .wl .wl-picked [data-bulk=none]{margin-left:0}
  .toast{bottom:calc(var(--bar) + 14px + var(--pick-h))}
  .confirm-panel{bottom:var(--pick-h)}
}
${below('pair')}{
  .wl-result dl div{grid-template-columns:minmax(0,1fr)}
  .wl-result-top b{flex-basis:calc(100% - 60px)}.wl-result-top .btn{order:1}.wl-result dl{margin-top:10px}
}
${windowBelow('sheet')}{html:has(.wl[data-picked]) .confirm-panel{bottom:calc(var(--bar) + 8px + var(--pick-h));max-height:calc(86vh - var(--bar) - var(--pick-h))}}
@media(pointer:coarse){:root{--pick-row:52px}.wl-pick input{width:20px;height:20px}.wl .wl-picked .icon-btn{min-width:44px}}
`;
