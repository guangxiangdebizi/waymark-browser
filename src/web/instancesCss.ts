/** The other Waymark instances of this computer (#242, console-instances.js). With one instance none of it is drawn. */
export const instancesCss = `
button.brand{width:100%;margin:-6px 0 10px;padding:8px 10px;border:0;border-radius:var(--r);background:none;color:inherit;text-align:left;cursor:pointer}
button.brand:hover{background:var(--surface-3)}
button.brand>svg{flex:none;width:16px;height:16px;color:var(--text-3)}
button.brand .badge{min-width:20px;height:20px;padding:0 6px;border-radius:var(--r);background:var(--bad);color:#fff;font-size:var(--fs-xs);font-weight:600;display:grid;place-items:center}
.in-t{flex:1 1 auto;min-width:0;display:grid;line-height:1.3}
.in-t b,.in-t small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.in-t b{font-weight:600}.in-t small{color:var(--text-3);font-size:var(--fs-xs);font-weight:400;letter-spacing:0;font-variant-numeric:tabular-nums}
.in-menu{width:min(340px,calc(100vw - 16px));max-height:calc(100vh - 90px);overflow:auto}
.menu .in-row{height:auto;min-height:48px;padding:6px 10px}
.in-row .in-n{flex:none;color:var(--text-2);font-size:var(--fs-xs)}
.in-row .in-n b{color:var(--bad);font-weight:600}
.in-row.off .in-t b,.in-row.off .in-n{color:var(--text-3)}
.in-row svg{flex:none;color:var(--accent-text)}
.in-row+button:not(.in-row){border-top:1px solid var(--line);border-radius:0 0 var(--r) var(--r);color:var(--text-2)}
.in-dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--ok)}
.in-dot.stopped{background:none;box-shadow:inset 0 0 0 1.5px var(--text-3)}.in-dot.locked,.in-dot.silent,.in-dot.starting{background:var(--warn)}
.in-line{display:flex;align-items:center;gap:10px;margin:12px 0;padding:8px 8px 8px 14px;border:1px solid var(--line-2);border-radius:var(--r-l);background:var(--surface);font-size:var(--fs-s)}
.in-line>svg{flex:none;width:16px;height:16px;color:var(--accent-text)}.in-line span{flex:1 1 auto;min-width:0}.in-line .btn{flex:none}
.in-ask{flex-wrap:wrap}.in-ask span{flex:1 1 260px}
.in-names{display:grid;gap:10px;margin:0 0 14px}
.in-names label{display:grid;grid-template-columns:110px minmax(0,1fr);align-items:center;gap:10px;color:var(--text-2);font-size:var(--fs-s);font-variant-numeric:tabular-nums}
.in-names small{color:var(--text-3)}
`;
