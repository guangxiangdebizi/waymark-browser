/** The accounts and the proxies as lists (#235): what they need beyond the list itself (listCss.ts). */
export const accountsCss = `
.ac-dot{display:grid;place-items:center;flex:none;width:26px;height:26px;border-radius:var(--r);background:var(--c);color:#fff;font-size:var(--fs-xs);font-weight:700;font-style:normal}
.ac-exit{display:inline-flex;align-items:center;gap:8px;max-width:100%;min-width:0}
.ac-exit .name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
button.ac-exit{height:30px;margin-left:-9px;padding:0 9px;border:1px solid transparent;border-radius:var(--r);background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.wl-r:hover button.ac-exit{border-color:var(--line-2);background:var(--surface)}
button.ac-exit:hover{border-color:var(--accent)!important}
.ac-stop>span{flex:1;min-width:0}.ac-stop b,.ac-stop small{display:block}.ac-stop small{margin-bottom:8px;color:var(--text-2)}
.ac-list{margin:0;padding:0;list-style:none}
.ac-list li{display:flex;align-items:baseline;gap:12px;padding:7px 0;border-top:1px solid var(--line)}.ac-list li:first-child{border-top:0}
.ac-list a{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:550}
.ac-list span{color:var(--text-3)}.ac-list li>span:last-child{margin-left:auto;text-align:right}
.ac-list .bad,.si-state .bad{color:var(--bad)}.ac-list .warn,.si-state .warn{color:var(--warn)}
.ac-list li>span:not(:last-child){flex:none}.ac-said{flex:1 1 auto;min-width:0}.ac-said b,.ac-said>span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ac-list li>.btn{flex:none;align-self:center}
.wl-dl .sub{display:block;color:var(--text-3)}.wl-dl .ac-exit+.sub{margin-top:2px}
.wl-dl a,.ac-list a,.wl-note a{color:var(--accent-text)}
.wl-c em.wl-tag{font-style:normal}
.nw-feeds{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:0 0 8px}
.px-wait{display:flex;align-items:center;gap:8px;margin:0 0 10px;color:var(--text-2);font-size:var(--fs-s)}
.px-exits{flex:1 1 240px;min-width:0;color:var(--text-2);font-size:var(--fs-s)}
.si-link{display:flex;flex-direction:column;gap:2px;margin-top:16px;padding:16px 18px;font-size:var(--fs-m)}.si-link span{color:var(--text-2);font-size:var(--fs-s)}.si-link:hover{border-color:var(--line-2)}
@media(pointer:coarse){.ac-list li{align-items:center;min-height:44px;padding:4px 0}}
`;
