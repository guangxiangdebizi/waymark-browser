/** The requests of a step on the page of a task (src/app/shell/console-requests.js). */
export const requestsCss = `
.rq-open{display:inline-flex;align-items:center;gap:6px;min-height:28px;margin:6px 0 0 -8px;padding:2px 8px;border:0;border-radius:var(--r);background:none;color:var(--accent-text);font:inherit;font-size:var(--fs-s);cursor:pointer}
.rq-open:hover{background:var(--surface-2)}
.rq-open svg{width:14px;height:14px;transform:rotate(-90deg);transition:transform .15s}.rq-open[aria-expanded=true] svg{transform:none}
.rq-open b{color:var(--bad);font-weight:600}
.rq{grid-column:2/-1;min-width:0;padding:4px 14px 12px;border:1px solid var(--line);border-radius:var(--r);background:var(--surface-2);font-size:var(--fs-s)}
.rq p{margin:8px 0 0}
.rq-one{padding:10px 0;border-bottom:1px solid var(--line)}
.rq-one>summary,.rq-apart>summary{position:relative;padding-right:24px;cursor:pointer;list-style:none}
.rq-one>summary::-webkit-details-marker,.rq-apart>summary::-webkit-details-marker{display:none}
.rq-one>summary::after,.rq-apart>summary::after{content:"";position:absolute;right:6px;top:5px;width:7px;height:7px;border:solid var(--text-3);border-width:0 1.5px 1.5px 0;transform:rotate(45deg)}
.rq details[open]>summary::after{top:9px;transform:rotate(-135deg)}
.rq-one,.rq-one>summary>*{overflow-wrap:anywhere}
.rq-top{display:inline-flex;flex-wrap:wrap;align-items:center;gap:4px 10px;vertical-align:top}
.rq-method{font:var(--fs-xs)/1.5 "Cascadia Mono",Consolas,monospace;font-weight:600}
.rq-state{color:var(--text-2);font-variant-numeric:tabular-nums}.rq-state.bad{color:var(--bad);font-weight:600}
.rq-first{padding:1px 8px;border-radius:var(--r-s);background:var(--bad-soft);color:var(--bad);font-size:var(--fs-xs)}
.rq-url{display:block;margin-top:2px;color:var(--text-2)}.rq-url b{color:var(--text);font-weight:600}
.rq small{color:var(--text-3);font-size:var(--fs-xs)}.rq-one>small,.rq-one>summary>small{display:block;margin-top:2px}
.rq-more{padding-top:6px}
.rq-more pre{margin:4px 0 0;padding:8px 10px;max-height:14rem;overflow:auto;border-radius:var(--r);background:var(--surface);font:var(--fs-xs)/1.5 "Cascadia Mono",Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.rq-fields{margin:0}
.rq-fields>div{display:grid;grid-template-columns:clamp(90px,28%,200px) minmax(0,1fr);gap:2px 12px;padding:4px 0}
.rq-fields dt{color:var(--text);overflow-wrap:anywhere}.rq-fields dd{margin:0;overflow-wrap:anywhere}
.rq-apart{padding-top:10px}.rq-apart>summary{color:var(--text-2)}
.rq-apart .rq-one:last-child{border-bottom:0}
.rq-acts{margin-top:12px}
@media(max-width:860px){.rq{grid-column:1/-1;padding-inline:12px}}
@media(pointer:coarse){.rq-open{min-height:44px}.rq-apart>summary,.rq-one>summary{min-height:44px}}
`;
