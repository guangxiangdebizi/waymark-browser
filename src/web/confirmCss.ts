import { windowBelow } from './tokensCss.js';

/** The question that waits for the person's yes: a card in the corner, a sheet at the bottom of a phone. Its time runs
 *  out by itself, so it stands above an open dialog and the search, which make room for it on a phone. */
export const confirmCss = `
.confirm-panel{position:fixed;right:calc(24px + var(--dock));bottom:24px;z-index:26;width:min(440px,calc(100vw - 48px));max-height:calc(100vh - 48px);display:flex;flex-direction:column;border-radius:var(--r-l);background:var(--surface);border:1px solid var(--warn-line);box-shadow:var(--shadow-pop);overflow:hidden}
.cf-head{display:flex;align-items:center;gap:8px;padding:12px 18px;background:var(--warn-soft);color:var(--warn);font-size:var(--fs-s);flex:none}
.cf-dot{width:8px;height:8px;border-radius:50%;background:var(--warn);flex:none}
.cf-more{color:var(--text-2)}
.cf-time{margin-left:auto;color:var(--text-2);font-variant-numeric:tabular-nums;white-space:nowrap}
.cf-body{padding:16px 18px 4px;overflow:auto;min-height:0;overflow-wrap:anywhere}
.cf-body h3{margin:0 0 4px;font-size:var(--fs-l);line-height:1.4}
.cf-where{margin:0 0 10px;color:var(--text-2);font-size:var(--fs-s)}
.cf-why{margin:0 0 8px;font-size:var(--fs-s)}
.cf-draft{display:block;margin:12px 0}
.cf-draft span{display:block;margin-bottom:6px;color:var(--text-2);font-size:var(--fs-xs)}
.cf-draft textarea{display:block;width:100%;min-height:96px;max-height:38vh;padding:10px 12px;border:1px solid var(--line-2);border-radius:var(--r);background:var(--surface-2);outline:0;resize:vertical;font-size:var(--fs-m);line-height:1.55}
.cf-draft textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.cf-fields{margin:12px 0;font-size:var(--fs-s)}
.cf-fields dt{color:var(--text-2)}.cf-fields dd{margin:0 0 8px;white-space:pre-wrap;max-height:120px;overflow:auto}
.cf-fields small{color:var(--text-3)}.cf-fields i{color:var(--text-3)}
.cf-acts{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;padding:12px 18px 16px;flex:none;transition:opacity .15s}.cf-acts[aria-disabled]{opacity:.4}
/* what tasks hold */
.holds{padding:4px 18px}
.hold{display:flex;align-items:center;gap:var(--gap);padding:var(--cell) 0;border-bottom:1px solid var(--line)}.hold:last-child{border-bottom:0}
.hold .txt{flex:1;min-width:0;display:grid}.hold .txt span{color:var(--text-2);font-size:var(--fs-s)}
@media(pointer:coarse){.hold .btn{height:44px}}
@media(pointer:coarse){.cf-acts .btn{height:auto;min-height:46px;padding-block:5px;white-space:normal;font-size:var(--fs-m)}.cf-draft textarea{font-size:var(--fs-l)}}
${windowBelow('sheet')}{
.cf-acts .btn{height:auto;min-height:46px;padding-block:5px;white-space:normal;font-size:var(--fs-m)}.cf-draft textarea{font-size:var(--fs-l)}
.confirm-panel{left:0;right:0;bottom:0;width:auto;max-height:86vh;border-radius:var(--r-l) var(--r-l) 0 0;border-width:1px 0 0;padding-bottom:env(safe-area-inset-bottom)}
.cf-acts{display:grid;grid-template-columns:1fr 1fr}.cf-acts .primary{grid-column:1/-1;grid-row:1}
.view{padding-bottom:calc(var(--bar) + 28px + var(--confirm-h,0px))}
.layer{padding-bottom:calc(24px + var(--confirm-h,0px))}.dialog{max-height:calc(100dvh - 48px - var(--confirm-h,0px))}}
`;
