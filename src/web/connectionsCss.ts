import { below } from './tokensCss.js';

/** Search and connect AI clients from the desktop or a narrow console. */
export const connectionsCss = `
.cx-heading,.cx-tools,.cx-actions,.cx-ready{display:flex;align-items:center;gap:var(--gap)}
.cx-heading{justify-content:space-between}
.cx .mcp-card{margin:var(--gap) 0 var(--pad);padding:var(--pad);display:grid;grid-template-columns:auto 1fr;gap:4px var(--pad);align-items:center}
.cx .mcp-card .t{margin:0}
.cx .copyline{min-width:0}
.cx .copyline code{display:block;min-height:40px;height:auto;padding:10px 12px;white-space:normal;overflow-wrap:anywhere;user-select:all}
.cx .copyline .btn{height:auto;min-height:40px;flex:none}
.cx-note{grid-column:2;font-size:var(--fs-s);color:var(--text-3);margin:0}
.cx-tools .search{flex:1;min-width:0}
.cx-tools .input{width:100%}
.cx-tools .select{max-width:44%}
.cx-section{margin-top:var(--pad-x)}
.cx-section h2{display:flex;align-items:center;gap:8px;font-size:var(--fs-l);margin:0 0 10px}
.cx-section small{font-size:var(--fs-xs);padding:1px 7px;border-radius:var(--round);background:var(--surface-3);color:var(--text-2);font-weight:550}
.cx-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,var(--card)),1fr));gap:10px}
.cx .client{display:grid;grid-template-columns:auto minmax(0,1fr) auto auto;padding:12px 10px 12px var(--pad);gap:10px;min-width:0;border:1px solid var(--line)}
.cx .client:hover,.cx .client:focus-within{border-color:var(--accent)}
.cx .client .txt span{display:block;line-height:1.4;margin-top:2px}
.cx .client .txt .cx-problem,.cx-problem{color:var(--warn);overflow-wrap:anywhere}
.cx .client .txt .cx-live,.cx-ready{color:var(--ok)}
.cx .client .btn{height:auto;min-height:32px;max-width:145px;padding-block:6px;white-space:normal;margin:0;order:0;overflow-wrap:anywhere}
.cx-actions{flex-wrap:wrap;margin:var(--gap) 0}
.cx-path,.cx-actions,.cx-test{overflow-wrap:anywhere}
.cx-test{margin-top:var(--pad);border-top:1px solid var(--line)}
.cx-test .btn{margin-top:var(--gap)}
${below('hand')}{
 .cx .mcp-card{display:flex;flex-direction:column;align-items:stretch;gap:8px}
 .cx .manual{flex-wrap:wrap;gap:10px}
 .cx .manual .txt{flex:1 1 65%}
 .cx .copyline{flex-wrap:wrap}
 .cx .copyline code{flex-basis:170px}
 .cx .client{padding:10px;gap:7px}
 .cx .client .btn{max-width:min(28vw,130px)}
}
${below('line')}{.cx .client .txt span{font-size:var(--fs-xs)}.cx .client .btn{padding-inline:8px}.cx .client{padding-right:4px}}
@media(pointer:coarse){.cx .client .btn,.cx-actions .btn,.cx .copyline .btn{min-height:44px}}
`;
