import { below, windowBelow } from './tokensCss.js';

/** An icon with its word below it, and what waits at its corner: in the rail and in the bar. */
const STACKED = `
.links a,.links .more{flex-direction:column;justify-content:center;gap:4px;padding:0 2px;font-size:var(--fs-xs);line-height:1.3;text-align:center}
.links svg{width:20px;height:20px}
.links a>span:first-of-type{max-width:100%}
.links small{display:none}
.links .badge{position:absolute;top:3px;left:calc(50% + 4px);margin:0;min-width:18px;height:18px;padding:0 5px}`;

/**
 * The menu (#237) in three forms, and the row of the title. A list of lines where the window has room for it, a rail of
 * icons with a word below each where it has less or the person wants it so, on a phone a bar at the bottom. Between the
 * first two it asks itself how wide it is.
 */
export const placesCss = `
.nav{container:menu/inline-size;position:sticky;top:0;height:100vh;height:100dvh;display:flex;flex-direction:column;padding:20px clamp(2px,calc((var(--nav) - var(--at-word))*9),14px) 16px;background:var(--surface-2);border-right:1px solid var(--line);overflow-y:auto}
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
.lost{margin:auto 0 0;padding:10px 12px;border-radius:var(--r);background:var(--bad-soft);color:var(--bad);font-size:var(--fs-s)}.lost:empty{display:none}
.lost b,.lost span{display:block}.lost span{color:var(--text-2);font-size:var(--fs-xs)}
.menu-fold{display:flex;align-items:center;gap:12px;flex:none;height:36px;margin-top:auto;padding:0 12px;border:0;border-radius:var(--r);background:none;color:var(--text-3);font-size:var(--fs-s);cursor:pointer}
.menu-fold:hover{background:var(--surface-3);color:var(--text)}
.menu-fold svg{width:18px;height:18px}
.lost:not(:empty)+.menu-fold{margin-top:8px}
${below('word', 'menu')}{
  .brand{justify-content:center;padding-inline:0}.brand>:not(.logo,.badge){display:none}
  button.brand{position:relative;padding-inline:0}button.brand .badge{position:absolute;top:2px;right:14px}
  .nav .find{justify-content:center;width:44px;margin-inline:auto;padding:0}.find span,.find kbd{display:none}
  ${STACKED}
  /* Wide enough for the longest names there are: "Automatisations", "Programaciones". Bold would make them wider. */
  .links a{height:auto;min-height:54px;padding:7px 0 6px;letter-spacing:-.02em}.links .on{font-weight:500}
  .links a>span:first-of-type{white-space:normal;overflow-wrap:break-word;hyphens:auto;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2}
  .links hr{width:32px;margin:8px auto}
  .lost{padding:6px 4px;font-size:var(--fs-xs);line-height:1.3;text-align:center;overflow-wrap:anywhere;hyphens:auto}
  .menu-fold{justify-content:center;width:44px;margin-inline:auto;padding:0}.menu-fold span{display:none}
}
h1.page{margin:0;font-size:var(--fs-xl);line-height:1.25;font-weight:700;letter-spacing:-.2px}
.lede{color:var(--text-2);font-size:var(--fs-m);margin:6px 0 calc(var(--under) + 2px);max-width:var(--read)}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.pg-top{display:flex;align-items:center;gap:8px;min-width:0;min-height:36px}
.pg-views{display:flex;align-items:baseline;gap:22px;min-width:0}
.pg-views a{padding:4px 0;color:var(--text-3);font-size:var(--fs-l);line-height:1.25;font-weight:600;white-space:nowrap}
.pg-views a:hover{color:var(--text)}
.pg-views [aria-current]{color:var(--text);font-size:var(--fs-xl);font-weight:700;letter-spacing:-.2px}
${windowBelow('side')}{
  .nav{position:fixed;inset:auto 0 0;z-index:6;height:var(--bar);padding:0 4px env(safe-area-inset-bottom);border:0;border-top:1px solid var(--line);overflow:visible}
  .brand,.menu-fold,.links hr,.links .late{display:none}
  .links{flex:1;flex-direction:row;gap:0}${STACKED}
  .links a,.links .more{display:flex;flex:1 1 0;min-width:0;height:55px;border-radius:0}
  .links .on{background:none}
  html[data-lost]{--bar:calc(84px + env(safe-area-inset-bottom))}
  .lost{order:-1;margin:0 -4px;padding:0 12px;border-radius:0;line-height:28px;text-align:center;white-space:nowrap}
  .lost b{overflow:hidden;text-overflow:ellipsis}.lost span{display:none}
  .view{padding-bottom:calc(var(--bar) + 28px)}
  .toast{bottom:calc(var(--bar) + 14px)}
}
${below('two')}{.pg-views{overflow-x:auto;scrollbar-width:none}.wl-top{flex-wrap:nowrap}.wl-top>.pg-top{flex:1 1 0}}
${below('pair')}{
  .lede{font-size:var(--fs-s);margin:4px 0 var(--under)}
  .pg-views{gap:14px}.pg-views a{font-size:var(--fs-m)}.pg-views [aria-current]{font-size:var(--fs-xl)}
}
@media(pointer:coarse){.menu-fold{height:44px}.pg-views a{min-height:44px;display:flex;align-items:center;padding-inline:8px;margin-inline:-8px}.pg-views{align-items:center}}
`;
