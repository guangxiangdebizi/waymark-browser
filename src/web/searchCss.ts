import { windowBelow } from './tokensCss.js';

/** The search over everything (#241, console-search.js): in the middle of a window, the whole screen of a phone. */
export const searchCss = `
.find{display:flex;align-items:center;gap:10px;width:100%;height:36px;margin:0 0 12px;padding:0 12px;border:1px solid var(--line-2);border-radius:var(--r);background:var(--surface);color:var(--text-3);text-align:left;cursor:pointer}
.find:hover{border-color:var(--text-3);color:var(--text)}
.find span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.find kbd{flex:none;font:inherit;font-size:var(--fs-xs)}
.hm-find{display:none}
.fd{position:fixed;inset:0;z-index:25;display:flex;justify-content:center;align-items:flex-start;padding:min(12vh,110px) 24px 24px;background:rgba(14,15,24,.45)}
.fd-box{display:flex;flex-direction:column;width:min(680px,100%);max-height:min(640px,calc(100vh - 140px));background:var(--surface);border-radius:var(--r-l);box-shadow:var(--shadow-pop);overflow:hidden}
.fd-top{flex:none;display:flex;align-items:center;gap:4px;padding:8px;border-bottom:1px solid var(--line)}
.fd-top .search{flex:1}
.fd-top .search .input{height:40px;border:0;box-shadow:none;background:none;font-size:var(--fs-l)}
.fd-list{flex:1;overflow:auto;overscroll-behavior:contain;padding:4px 8px 10px}
.fd-kind h3{margin:0;padding:10px 10px 4px;color:var(--text-3);font-size:var(--fs-xs);font-weight:600}
.fd-row{display:flex;align-items:center;gap:10px;width:100%;min-height:38px;padding:0 10px;border:0;border-radius:var(--r);background:none;text-align:left;cursor:pointer;scroll-margin:36px 0}
.fd-row svg{color:var(--text-3)}
.fd-row[aria-selected=true]{background:var(--accent-soft)}
.fd-row[aria-selected=true] svg{color:var(--accent-text)}
.fd-name{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:550}
.fd-hint{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text-3);font-size:var(--fs-s);text-align:right}
.fd-none{margin:0;padding:28px;text-align:center;color:var(--text-2)}
${windowBelow('side')}{
  .find{display:none}
  .hm-find{display:inline-grid;color:var(--text-2)}
  .fd{padding:0;background:var(--surface)}
  .fd-box{width:100%;height:100dvh;max-height:none;border-radius:0;box-shadow:none}
}
${windowBelow('sheet')}{
  .fd-row{flex-wrap:wrap;align-content:center;gap:0 10px;min-height:52px;padding:6px 10px}
  .fd-name{flex:1 1 calc(100% - 30px)}
  .fd-hint{flex:1 1 100%;padding-left:26px;text-align:left}.fd-hint:empty{display:none}
}
@media(pointer:coarse){.fd-row{min-height:48px}.find{height:44px}}
`;
