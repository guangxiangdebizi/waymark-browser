import { below } from './tokensCss.js';

/** The network rules (#388, console-rules.js): the road of now, the presets, the rules as steps, and their form. */
export const rulesCss = `
.nr{margin-top:var(--under)}
.nr h2.sec{margin-top:calc(var(--sec)*.8)}
.nr-now{padding:var(--pad) var(--pad-x)}
.nr-now p{display:flex;gap:10px;margin:0;max-width:var(--read)}.nr-now p+p{margin-top:8px}
.nr-now p>svg{flex:none;margin-top:3px;color:var(--text-3)}.nr-now p.warn>svg,.nr-now p.warn b{color:var(--warn)}
.nr-now a,.nr-try a{color:var(--accent-text);text-decoration:underline;text-underline-offset:3px}
.nr-now h2{margin:14px 0 4px;font-size:var(--fs-s);font-weight:650}
.nr-used{margin:0;padding:0;list-style:none;max-width:var(--read)}.nr-used+.warn{margin-top:12px}
.nr-used li{display:grid;grid-template-columns:minmax(120px,1fr) minmax(60px,2fr) minmax(72px,max-content);align-items:center;gap:12px;padding:4px 0;font-size:var(--fs-s)}
.nr-used span{min-width:0;overflow-wrap:anywhere}.nr-used i{height:8px;border-radius:var(--r-s);background:var(--surface-3);overflow:hidden}
.nr-used i b{display:block;height:100%;border-radius:var(--r-s);background:var(--series-1)}.nr-used i b.warn{background:var(--series-4)}
.nr-used strong{font-variant-numeric:tabular-nums}
.nr-presets{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px}
.nr-add{margin-left:auto}
.nr-how{margin:0 0 var(--under);color:var(--text-2);font-size:var(--fs-s);max-width:var(--read)}
.nr-rules,.nr-roads{margin:0;padding:0;list-style:none}
.nr-rules li{max-width:none;display:flex;align-items:center;gap:10px;min-height:var(--row-2);padding:6px 10px 6px var(--cell);border-top:1px solid var(--line)}
.nr-rules li:first-child{border-top:0}
.nr-no{flex:none;width:22px;color:var(--text-3);font-variant-numeric:tabular-nums;text-align:center}
.nr-body{display:flex;flex-direction:column;align-items:flex-start;gap:4px;flex:1;min-width:0;padding:6px 8px;border:0;border-radius:var(--r);background:none;text-align:left}
button.nr-body{cursor:pointer}button.nr-body:hover{background:var(--surface-2)}
.nr-body .sub{font-size:var(--fs-s)}
.off .nr-flow,.off .nr-body>b,.off .nr-body .sub{text-decoration:line-through;color:var(--text-3)}
.nr-flow{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}
.nr-flow>svg{flex:none;width:13px;height:13px;color:var(--text-3)}
.nr-step{display:inline-flex;align-items:baseline;gap:6px;min-width:0;max-width:100%;padding:3px 9px;border-radius:var(--r);background:var(--surface-3);font-size:var(--fs-s);overflow-wrap:anywhere}
.nr-step.road{background:var(--accent-soft);color:var(--accent-text);font-weight:550}
.nr-step small{flex:none;color:var(--text-3);font-size:var(--fs-xs);font-weight:400}.nr-step.road small{color:inherit}
.nr-rules .select{flex:0 1 auto;min-width:0}
.nr-try{padding:var(--pad) var(--pad-x)}
.nr-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px 14px}
.nr-fields .wide{grid-column:1/-1}
.nr-fields label,.nr-road label,.nr-name{display:flex;flex-direction:column;gap:5px;min-width:0;font-size:var(--fs-s)}
.nr-fields label>span:first-child,.nr-road label>span:first-child,.nr-name>span{color:var(--text-2)}
.nr-fields :is(.input,.select),.nr-road :is(.input,.select),.nr-name .input{width:100%;height:38px}
.nr-fields textarea.input{height:auto;min-height:62px;padding:9px 12px;resize:vertical;line-height:1.5}
.nr-form small,.nr-form legend+small{color:var(--text-2);font-size:var(--fs-xs);line-height:1.5}
.nr-form{display:flex;flex-direction:column;gap:18px;margin:14px 0}
.nr-form fieldset{display:flex;flex-direction:column;gap:10px;min-width:0;margin:0;padding:0;border:0}
.nr-form legend{margin-bottom:8px;padding:0;font-size:var(--fs-m);font-weight:650}
.nr-form>.btn{align-self:flex-start}.nr-form>p{margin:0}
#nr-roads{display:flex;flex-direction:column;gap:12px}
.nr-road{display:flex;flex-direction:column;gap:10px}
.nr-new{display:grid;grid-template-columns:1fr 1fr;gap:12px;padding-left:14px;border-left:2px solid var(--line-2)}.nr-new .wide{grid-column:1/-1}
.nr-size{display:flex;gap:8px}.nr-size .input{flex:1}.nr-fields .nr-size .select{width:82px;flex:none}
.nr-acts{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
#nr-said:not(:empty){margin-top:16px;padding-top:14px;border-top:1px solid var(--line)}
#nr-said p{display:flex;gap:8px;margin:0 0 8px;max-width:var(--read)}#nr-said p>svg{flex:none;margin-top:3px;color:var(--ok)}
.nr-roads li{display:flex;align-items:center;gap:10px;min-height:34px}.nr-roads li>span:first-of-type{flex:1;min-width:0;overflow-wrap:anywhere}
.nr-roads svg{color:var(--ok)}.nr-roads li:has(.bad) svg,.nr-roads .bad{color:var(--bad)}
.px-run{flex:1 1 260px;min-width:0}.px-run i{display:block;height:6px;margin-top:6px;border-radius:var(--r-s);background:var(--surface-3);overflow:hidden}
.px-run i b{display:block;height:100%;background:var(--accent)}
${below('hand', '')}{
  .nr-rules li{flex-wrap:wrap;gap:4px 8px;padding:8px 8px 8px 10px}
  .nr-rules li:not(.rest) .nr-body{flex-basis:calc(100% - 40px)}.nr-rules li:not(.rest) .switch{margin-left:auto}
  .nr-rules .rest .select{flex-basis:100%}
  .nr-acts .btn{flex:1 1 auto}
  .nr-form>.btn{align-self:stretch}
  .nr-used li{grid-template-columns:1fr max-content}.nr-used i{grid-row:2;grid-column:1/-1}
}
@media(pointer:coarse){.nr-form .btn{min-height:44px}.nr-fields :is(.input,.select),.nr-road :is(.input,.select),.nr-name .input{height:46px;font-size:var(--fs-l)}.nr-rules .switch{margin:9px 4px}button.nr-body{min-height:44px;justify-content:center}}
`;
