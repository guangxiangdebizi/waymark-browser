import { below, from } from './tokensCss.js';

/**
 * Home (#234, console-home.js): a line for each thing, what waits first. Its parts stand below each other, or in two or
 * three columns, each with parts of its own so that nothing jumps from one to the next when a part gets longer: what
 * waits with what goes on, and what comes next with what was done. A line looks at the width of its own column.
 */
export const homeCss = `
.hm .wl-top{gap:6px 14px}
.hm-lede{color:var(--text-2)}
.hm-ask{display:flex;align-items:center;gap:14px;margin-left:auto}
.hm #go{min-width:0;width:280px}
.hm #go .input{height:36px;text-overflow:ellipsis;border-radius:var(--round)}
.hm .quick{margin:12px 0 0}
.hm-parts{column-gap:20px}
.hm-parts>*{break-inside:avoid}
.hm-part{container:part/inline-size}
.hm-quiet{column-span:all}
${from('two')}{.hm-parts:has(>:nth-child(2)){columns:2}.hm-parts>[data-key=next]{break-before:column}.hm-quiet~[data-key=done]{break-before:column}}
${from('three')}{.hm-parts:has(>:nth-child(3)){columns:3}.hm-parts>[data-key=live],.hm-parts:not(:has(>[data-key=needs]))>[data-key=done]{break-before:column}}
.hm-part h2{display:flex;align-items:baseline;gap:8px;margin:calc(var(--sec)*.6) 0 calc(var(--under)*.6);font-size:var(--fs-l);font-weight:650}
.hm-part h2 small{color:var(--text-3);font-size:var(--fs-s);font-weight:400;font-variant-numeric:tabular-nums}
.hm-part h2 a,.hm-part h2 button{margin-left:auto;padding:3px 0;margin-block:-3px;border:0;background:none;color:var(--accent-text);font-size:var(--fs-s);font-weight:550;cursor:pointer}
.hm-part h2 a:hover,.hm-part h2 button:hover{text-decoration:underline}
.hm-rows{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-l);overflow:hidden}
.need .hm-rows{border-color:var(--warn-line)}
.hm-row{display:flex;align-items:center;gap:12px;min-height:calc(var(--row) + 5px);padding:calc(var(--cell) - 7px) var(--cell);border-top:1px solid var(--line)}
.hm-row:first-child{border-top:0}
.hm-row[data-href]{cursor:pointer}.hm-row[data-href]:hover{background:var(--surface-2)}
.hm-t{flex:1;min-width:0;line-height:1.35}
.hm-t b,.hm-t span,.hm-t a{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hm-t b{font-size:var(--fs-m);font-weight:600}
.hm-t span{color:var(--text-3);font-size:var(--fs-xs)}
.hm-row .wl-st{font-size:var(--fs-s)}
.hm-t i{display:none;font-style:normal}.hm-t i time{font-size:inherit}
.hm-row time{flex:none;color:var(--text-3);font-size:var(--fs-xs);white-space:nowrap;font-variant-numeric:tabular-nums}
.hm-row .btn,.hm-row .icon-btn{flex:none}
.hm-wide{display:contents}
.hm-ic{flex:none;display:grid;place-items:center;width:24px;color:var(--warn)}.hm-ic.bad{color:var(--bad)}.hm-ic.calm{color:var(--text-3)}
.hm-at{flex:none;font-size:var(--fs-s);font-variant-numeric:tabular-nums}
.hm-shot{position:relative;flex:none;width:64px;height:36px;border-radius:var(--r-s);overflow:hidden;background:var(--surface-3);border:1px solid var(--line)}
.hm-shot img{width:100%;height:100%;object-fit:cover;object-position:top left;display:block}
.hm-shot .ph{position:absolute;inset:0;display:grid;place-items:center}
.tk-at{display:none;font-style:normal;color:var(--text-3)}.wl[data-narrow] .tk-at{display:inline}
.tk-shot{display:block;width:100%;padding:0;border:1px solid var(--line);border-radius:var(--r);overflow:hidden;background:var(--surface-3);cursor:zoom-in}.tk-shot img{display:block;width:100%;max-height:260px;object-fit:cover;object-position:top left}
.hm-quiet{max-width:none;display:flex;align-items:center;gap:10px;margin:20px 0 0;padding:14px 16px;border:1px solid var(--line);border-radius:var(--r-l);background:var(--surface);color:var(--text-2)}
${below('pair')}{
  .hm .wl-top{gap:2px 8px}
  .hm h1.page{font-size:var(--fs-xl)}
  /* Keep room for the field beside the 44px search button. If the greeting still needs its own line,
     it has no controls to reserve height for. */
  .hm .wl-top>.pg-top{flex:none;max-width:100%;min-height:0}
  .hm-part.need:first-child h2{margin-top:max(12px,var(--gap))}
  .hm-ask{flex:1 1 170px;gap:8px}.hm #go{flex:1;width:auto}
  .hm-lede{order:3;flex-basis:100%;font-size:var(--fs-s)}
  .hm-row{min-height:var(--row-2);gap:10px;padding:calc(var(--cell) - 7px) 10px}
}
${below('line', 'part')}{
  .hm-wide,.hm-shot,.hm-row>time{display:none}
  .hm-t i{display:inline}
  .hm-row{gap:8px}
  .need .hm-t b{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
}
@media(pointer:coarse){.hm-part h2 button,.hm-part h2 a{min-height:44px;min-width:44px;margin-block:-12px;display:inline-flex;align-items:center;justify-content:flex-end}}
.hm-part h2 button[hidden]{display:none}
`;
