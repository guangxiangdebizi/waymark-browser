import { below } from './tokensCss.js';

/** Sync of accounts between computers (#123): the line on an account, its window, and the card in the settings. */
export const syncCss = `
.wl-pane .sy-line,.nt-who .sy-line,.sy-now .sy-line{display:flex;align-items:flex-start;gap:7px;font-size:var(--fs-xs);line-height:1.5;color:var(--text-2);white-space:normal;overflow-wrap:anywhere}
.sy-line>i{flex:none;width:8px;height:8px;margin-top:5px;border-radius:50%;background:var(--ok)}.sy-line.warn>i{background:var(--warn)}.sy-line.busy>i{background:var(--accent)}
.sy-line>span{flex:0 1 auto;min-width:0;color:inherit}.sy-line.warn>span{color:var(--text);font-weight:550}
.sy-do{border:0;background:none;padding:0 4px;color:var(--accent-text);font-size:var(--fs-xs);font-weight:650;cursor:pointer;text-decoration:underline;text-underline-offset:3px;vertical-align:baseline}
.sy-now{margin:10px 0}.sy-now .sy-line{font-size:var(--fs-m)}.sy-now .sy-line>i{margin-top:7px}
.sy-box{display:flex;flex-direction:column;gap:12px;margin:8px 0}.sy-box>p{margin:0}.sy-box>.btn{align-self:flex-start}
.sy-pick{display:flex;gap:10px;flex-wrap:wrap}.sy-pick .btn{flex:1 1 200px;justify-content:center}
.sy-version{display:flex;align-items:center;gap:12px;padding:10px 0;border-top:1px solid var(--line)}.sy-version>div{flex:1;min-width:0}
.sy-version b{display:block;font-size:var(--fs-m);overflow-wrap:anywhere}.sy-version span{font-size:var(--fs-xs);color:var(--text-2);overflow-wrap:anywhere}
.sy-facts{margin:0;font-size:var(--fs-s)}.sy-facts div{display:flex;gap:10px}.sy-facts dt{flex:none;color:var(--text-3)}.sy-facts dd{margin:0;min-width:0;overflow-wrap:anywhere}
.sy-box details summary{cursor:pointer;font-size:var(--fs-s);color:var(--text-2);min-height:28px;line-height:28px}
.sy-places{margin:0;max-height:none}.sy-places .nw-opt{gap:10px}.sy-places input{width:17px;height:17px;accent-color:var(--accent);flex:none;margin:0}.sy-places .name{white-space:normal;overflow-wrap:anywhere}
#sy-new,#sy-new [data-kind]{display:flex;flex-direction:column;gap:12px}#sy-new[hidden],#sy-new [data-kind][hidden],#sy-again-row[hidden]{display:none}
#sy-new .input{width:100%}#sy-new small{color:var(--text-2);font-size:var(--fs-xs);line-height:1.5}#sy-choose{align-self:flex-start}
${below('hand', '')}{#sync-card .setting,#sync-card .nt-row{flex-wrap:wrap}#sync-card .setting .btn{width:100%;justify-content:center}#sync-card .nt-row .btn{margin-left:auto}.sy-box>.btn{align-self:stretch;justify-content:center}}
@media(pointer:coarse){.sy-box .btn,.sy-version .btn,#sync-card .btn,#sy-on .btn,#sy-get .btn{min-height:44px}.sy-do{min-height:44px;min-width:44px;margin:-12px 0}.sy-box details summary{min-height:44px;line-height:44px}#sy-new :is(input,select){height:44px;font-size:var(--fs-l)}.sy-places .nw-opt{min-height:44px}}
`;
