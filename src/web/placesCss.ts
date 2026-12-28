/** The frame of the console (#237): a side bar, on a phone a bar at the bottom, and the row of the title. */
export const placesCss = `
.nav{position:sticky;top:0;height:100vh;display:flex;flex-direction:column;padding:20px 14px 16px;background:var(--surface-2);border-right:1px solid var(--line);overflow-y:auto}
.links{display:flex;flex-direction:column;gap:2px}
.links a,.links button{display:flex;align-items:center;gap:12px;height:40px;padding:0 12px;border:0;border-radius:var(--r);background:none;color:var(--text-2);font-size:var(--fs-m);position:relative;cursor:pointer}
.links a:hover{background:var(--surface-3);color:var(--text)}
.links .on{background:var(--accent-soft);color:var(--accent-text);font-weight:600}
.links svg{flex:none;width:18px;height:18px}
.links a>span:first-of-type{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.links hr{width:calc(100% - 24px);margin:10px 12px;border:0;border-top:1px solid var(--line)}
.links small{margin-left:auto;padding-right:6px;color:var(--text-3);font-size:var(--fs-xs);font-weight:400;font-variant-numeric:tabular-nums}
.links .badge{margin-left:auto;min-width:20px;height:20px;padding:0 6px;border-radius:var(--round);background:var(--bad);color:var(--on-fill);font-size:var(--fs-xs);font-weight:600;display:grid;place-items:center}
.links .more{display:none}
h1.page{margin:0;font-size:var(--fs-xl);line-height:1.25;font-weight:700;letter-spacing:-.2px}
.lede{color:var(--text-2);font-size:var(--fs-m);margin:6px 0 calc(var(--under) + 2px);max-width:var(--read)}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.pg-top{display:flex;align-items:center;gap:8px;min-width:0;min-height:36px}
.pg-views{display:flex;align-items:baseline;gap:22px;min-width:0}
.pg-views a{padding:4px 0;color:var(--text-3);font-size:var(--fs-l);line-height:1.25;font-weight:600;white-space:nowrap}
.pg-views a:hover{color:var(--text)}
.pg-views [aria-current]{color:var(--text);font-size:var(--fs-xl);font-weight:700;letter-spacing:-.2px}
@media(max-width:860px){
  .nav{position:fixed;inset:auto 0 0;z-index:6;height:var(--bar);padding:0 4px env(safe-area-inset-bottom);border:0;border-top:1px solid var(--line);overflow:visible}
  .brand,.links hr,.links .late{display:none}
  .links{flex:1;flex-direction:row;gap:0}
  .links a,.links .more{display:flex;flex:1 1 0;min-width:0;height:55px;flex-direction:column;justify-content:center;gap:4px;padding:0 2px;border-radius:0;font-size:var(--fs-xs);line-height:1.2}
  .links .on{background:none}
  .links svg{width:20px;height:20px}
  .links a>span:first-of-type{max-width:100%}
  .links small{display:none}
  .links .badge{position:absolute;top:3px;left:calc(50% + 4px);margin:0;min-width:18px;height:18px;padding:0 5px;font-size:var(--fs-xs)}
  .view{padding-bottom:calc(var(--bar) + 28px)}
  .toast{bottom:calc(var(--bar) + 14px)}
  .lede{font-size:var(--fs-s);margin:4px 0 var(--under)}
  .pg-views{gap:14px;overflow-x:auto;scrollbar-width:none}.wl-top{flex-wrap:nowrap}.wl-top>.pg-top{flex:1 1 0}
  .pg-views a{font-size:var(--fs-m)}.pg-views [aria-current]{font-size:var(--fs-xl)}
}
@media(pointer:coarse){.pg-views a{min-height:44px;display:flex;align-items:center}.pg-views{align-items:center}}
`;
