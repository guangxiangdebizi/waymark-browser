import { below } from './tokensCss.js';

/** The capability plaza in the settings (src/app/shell/console-plaza.js) and plugin cards (console-slots.js), #126 and #122. */
export const plazaCss = `
.pz-requests{padding:var(--pad) var(--pad-x);min-width:0}
.pz-requests h3{margin:0;font-size:var(--fs-l)}
.pz-current{font-size:var(--fs-xs);color:var(--accent-text);background:var(--accent-soft);border-radius:var(--round);padding:3px 10px;max-width:100%}
.pz-owned{font-size:var(--fs-xs);margin:0 0 6px}
.pz-list{display:flex;flex-direction:column}
.pz-row{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:flex-start;justify-content:space-between;padding:var(--cell) 0;border-top:1px solid var(--line)}
.pz-main{flex:1 1 260px;min-width:0}
.pz-main b{font-weight:650;margin-right:6px}
.pz-main p{margin:4px 0 0;color:var(--text-2);font-size:var(--fs-s)}
.pz-badges{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.pz-badge{display:inline-flex;align-items:center;font-size:var(--fs-xs);padding:2px 8px;border-radius:var(--round);background:var(--surface-2);color:var(--text-2);border:1px solid var(--line)}
.pz-badge.on{background:var(--accent-soft);color:var(--accent-text);border-color:transparent}
.pz-badge.ok{background:var(--ok-soft);color:var(--ok);border-color:transparent}
.pz-badge.bad{background:var(--bad-soft);color:var(--bad);border-color:var(--bad-line)}
.pz-badge.warn{background:var(--warn-soft);color:var(--warn);border-color:var(--warn-line)}
.pz-egress{background:var(--warn-soft);border:1px solid var(--warn-line);border-radius:var(--r);padding:8px 10px;color:var(--text)!important}
.pz-fail,.pz-alert{background:var(--bad-soft);border:1px solid var(--bad-line);border-radius:var(--r);padding:8px 10px;color:var(--text)!important;font-size:var(--fs-s)}
.pz-try{font-size:var(--fs-s)}.pz-try.ok{color:var(--ok)!important}.pz-try.bad{color:var(--bad)!important}
.pz-acts{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end;max-width:100%}
.pz-perms{margin:6px 0 0;padding-left:20px;font-size:var(--fs-s);color:var(--text-2)}
.pz-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,var(--card)),1fr));gap:12px}
.ps-group{grid-column:1/-1;margin:8px 0 0;font-size:var(--fs-m)}
.ps-card{padding:14px 16px;min-width:0}
.ps-head{display:flex;flex-wrap:wrap;gap:4px 8px;align-items:baseline;justify-content:space-between}
.ps-head b,.ps-value{overflow-wrap:anywhere}
.ps-value{display:block;font-size:var(--fs-xl);margin-top:6px;font-variant-numeric:tabular-nums}
.ps-form{display:flex;flex-direction:column;gap:8px;margin-top:8px}
.ps-field{display:flex;flex-direction:column;gap:4px;font-size:var(--fs-s)}
.ps-note{font-size:var(--fs-xs)}
${below('hand', '')}{.pz-acts{justify-content:flex-start;width:100%}.pz-requests{padding:14px}}
@media(pointer:coarse),(hover:none){.ps-form .btn,.ps-form .input,.ps-form .select{min-height:44px}.ps-field input[type=checkbox]{width:24px;height:24px}}
`;
