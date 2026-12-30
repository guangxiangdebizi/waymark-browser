import { below, from } from './tokensCss.js';

/** The automations page (src/app/shell/console-recipes.js, console-recipe-form.js), #94, #330: strategies, recipe cards, run history and the generated form. */
export const recipeCss = `
.rc-filters{display:flex;flex-wrap:wrap;gap:10px 16px;margin:4px 0 18px}
.rc-filters .rc-field{flex:0 1 220px}
.rc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,var(--card)),1fr));gap:var(--gap)}
.rc-card{padding:var(--pad) var(--pad-x);min-width:0;display:flex;flex-direction:column;gap:6px}
.rc-card p{margin:0;color:var(--text-2);font-size:var(--fs-s)}
.rc-card .pz-acts{margin-top:auto;padding-top:8px}
.rc-head{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:baseline;justify-content:space-between}
.rc-head h3{margin:0;font-size:var(--fs-l)}
.rc-note{font-size:var(--fs-xs)!important}
.rc-strategy .rc-head{flex-wrap:nowrap;align-items:center}
.rc-strategy .rc-head h3{min-width:0;overflow-wrap:anywhere}
.rc-strategy .rc-head .btn{flex:none}
.rc-card .rc-places{font-size:var(--fs-xs);overflow-wrap:anywhere}
.rc-setups{display:grid;gap:6px;margin-top:4px}
.rc-setup{display:grid;gap:2px;padding:8px 12px;border:1px solid var(--line);border-radius:var(--r);font-size:var(--fs-s);min-width:0;overflow-wrap:anywhere}
.rc-setup:hover{border-color:var(--line-2);background:var(--surface-2)}
.rc-setup b{font-weight:650}
.rc-setup .bad{color:var(--bad)}
.rc-said{color:var(--text);font-weight:600;overflow-wrap:anywhere}
.rc-run progress{display:block;width:100%;max-width:26rem;height:6px;margin-top:8px;accent-color:var(--accent)}
.rc-phases{display:flex;flex-wrap:wrap;gap:6px 18px;margin:4px 0 0;padding:0;list-style:none;counter-reset:ph;font-size:var(--fs-xs);color:var(--text-2)}
.rc-phases li{counter-increment:ph;display:inline-flex;align-items:center;gap:6px}
.rc-phases li::before{content:counter(ph) ".";font-variant-numeric:tabular-nums}
.rc-runs{padding:4px 20px;min-width:0}
.rc-run{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:flex-start;justify-content:space-between;padding:calc(var(--pad) - 4px) 0;border-top:1px solid var(--line)}
.rc-run:first-child{border-top:0}
.rc-run-main{flex:1 1 300px;min-width:0;overflow-wrap:anywhere}
.rc-run-main b{font-weight:650;margin-right:6px}
.rc-run-main p{margin:6px 0 0;font-size:var(--fs-s)}
.rc-steps{display:flex;flex-wrap:wrap;gap:4px 6px;margin-top:8px}
.rc-step{font-size:var(--fs-xs);padding:2px 8px;border-radius:var(--r-s);background:var(--surface-2);color:var(--text-2)}
.rc-step.done{color:var(--ok);background:var(--ok-soft)}
.rc-step.running{color:var(--accent-text);background:var(--accent-soft)}
.rc-step.gated{color:var(--warn);background:var(--warn-soft)}
.rc-step.failed{color:var(--bad);background:var(--bad-soft)}
.rc-now{font-weight:600;color:var(--accent-text)!important}
.rc-mine .rc-head{flex-wrap:nowrap;align-items:center}
.rc-mine .rc-head h3{min-width:0;overflow-wrap:anywhere}
.rc-mine-acts{display:flex;gap:6px;flex:none}
.rc-last{overflow-wrap:anywhere}
.rc-drop{display:grid;gap:6px;justify-items:start;padding:var(--pad-x);border:1.5px dashed var(--line-2);background:transparent;box-shadow:none;text-align:left;cursor:pointer;font:inherit;color:var(--text-2);font-size:var(--fs-s)}
.rc-drop b{color:var(--text);font-size:var(--fs-l);font-weight:650}
.rc-drop:hover,.rc-dropping .rc-drop{border-color:var(--accent);background:var(--accent-soft)}
.rc-dropping{outline:2px dashed var(--accent);outline-offset:8px;border-radius:var(--r-l)}
.rc-log,.rc-why pre,.rc-command code,.rc-form textarea.input.rc-code{font-family:ui-monospace,"Cascadia Mono",Consolas,Menlo,monospace}
.rc-log{margin:8px 0 0;padding:8px 12px;border-radius:var(--r);background:var(--surface-2);color:var(--text-2);font-size:var(--fs-xs);line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;max-height:12rem;overflow:auto}
.rc-log-all{max-height:min(60vh,34rem)}
.rc-why p{margin:0}
.rc-why pre{margin:6px 0 0;padding:0;background:none;color:inherit;font-size:var(--fs-xs);white-space:pre-wrap;overflow-wrap:anywhere}
.rc-command{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;margin-top:6px}
.rc-command code{min-width:0;padding:4px 8px;border-radius:var(--r-s);background:var(--surface-2);color:var(--text);overflow-wrap:anywhere}
.rc-source{display:grid;gap:10px;margin-top:6px}
.rc-source textarea.input{height:auto;padding:12px 14px;line-height:1.6;resize:vertical;font-size:var(--fs-s)}
.rc-source input[type=file]{position:absolute;width:1px;height:1px;opacity:0}
.rc-source-said{margin:0;font-size:var(--fs-s)}
.rc-source-acts,.rc-found{display:flex;flex-wrap:wrap;gap:8px}
.rc-source-acts .btn.primary{margin-left:auto}
.rc-notes{display:grid;gap:8px;margin:0;padding:0;list-style:none;font-size:var(--fs-s)}
.rc-notes li{padding:8px 12px;border:1px solid var(--warn-line);border-radius:var(--r);background:var(--warn-soft);overflow-wrap:anywhere}
.rc-notes li.calm{border-color:var(--line);background:var(--surface-2)}
.rc-from{margin:0;font-size:var(--fs-xs);overflow-wrap:anywhere}
.rc-group{display:grid;gap:12px;margin:0;padding:0;border:0;min-width:0}
.rc-group legend{font-weight:600;font-size:var(--fs-s);padding:0;margin-bottom:4px}
.rc-more[open]{display:grid;gap:12px}
.rc-form textarea.input.rc-about{min-height:3.6rem}
.rc-form textarea.input.rc-code{font-size:var(--fs-xs);white-space:pre;overflow:auto}
.rc-next{color:var(--text)!important}
.rc-form{display:flex;flex-direction:column;gap:12px;margin-top:6px}
.dialog:has(.rc-form)>.acts{margin-top:18px;padding-bottom:12px;border-top:1px solid var(--line)}
.rc-field{display:flex;flex-direction:column;gap:4px;font-size:var(--fs-s);min-width:0}
.rc-field>span{font-weight:600}
.rc-field small{font-size:var(--fs-xs)}
.rc-check{display:flex;align-items:center;gap:8px;font-size:var(--fs-s)}
.rc-grant{background:var(--warn-soft);border:1px solid var(--warn-line);border-radius:var(--r);padding:8px 10px}
.rc-covers{display:none;margin:0;padding:0 0 0 4px;border:0;min-width:0;gap:4px}
.rc-form:has([data-grant]:checked) .rc-covers{display:grid}
.rc-covers legend{font-weight:600;font-size:var(--fs-s);padding:0;margin-bottom:4px}
.rc-covers .rc-check{align-items:flex-start}.rc-covers input{flex:none;margin-top:3px}
@media(pointer:coarse){.rc-covers .rc-check{min-height:44px;align-items:center}.rc-covers input{margin-top:0}}
.rc-list{border:1px solid var(--line);border-radius:var(--r);padding:8px 12px;margin:0;min-width:0}
.rc-list legend{font-weight:600;font-size:var(--fs-s);padding:0 4px}
.rc-rows{display:flex;flex-direction:column;gap:8px;margin:6px 0}
.rc-row{display:flex;flex-wrap:wrap;gap:6px 8px;align-items:flex-end;padding-bottom:8px;border-bottom:1px dashed var(--line)}
.rc-row .rc-field{flex:1 1 140px}
.rc-often,.rc-choices{border:0;margin:0;padding:0;min-width:0;display:grid;gap:6px}
.rc-often legend,.rc-choices legend{font-weight:600;font-size:var(--fs-s);padding:0;margin-bottom:4px}
.rc-days{flex:1 1 100%}
.rc-form textarea.input{width:100%;height:auto;min-height:6.4rem;padding:8px 12px;line-height:1.5;resize:vertical}
.rc-days summary,.rc-older summary,.rc-more summary{width:fit-content;color:var(--text-2);font-size:var(--fs-s);cursor:pointer}
.rc-days summary::before,.rc-older summary::before,.rc-more summary::before,.sc-behind>summary::before,.ins-more>summary::before{content:"";display:inline-block;width:6px;height:6px;margin:0 9px 2px 2px;border:solid currentColor;border-width:0 1.6px 1.6px 0;transform:rotate(-45deg)}
.rc-days[open] summary::before,.rc-older[open] summary::before,.rc-more[open] summary::before,.sc-behind[open]>summary::before,.ins-more[open]>summary::before{transform:rotate(45deg)}
.rc-older{border-top:1px solid var(--line);padding:10px 0}
/* One automation on one page: what came of it last, when it runs, what was before. Where there is room for two columns the timers stand beside. */
.rc-card h3 a{color:inherit}
.rc-card h3 a:hover{color:var(--accent-text);text-decoration:underline}
.rc-card h3 a::after{content:"";display:inline-block;width:6px;height:6px;margin:0 4px 2px 7px;border:solid currentColor;border-width:1.6px 1.6px 0 0;transform:rotate(45deg);opacity:.45}
.rc-one h2.sec{margin-top:calc(var(--sec)*.7)}
.rc-one .page-head .rc-places{margin:0 0 4px;color:var(--text-2);font-size:var(--fs-s);overflow-wrap:anywhere}
.rc-one .page-head .rc-phases,.rc-one .page-head .rc-note{margin-top:8px}
.rc-one h1.page{min-width:0;overflow-wrap:anywhere;outline:0}
.rc-timers{display:grid;padding:4px 20px 14px}
.rc-timers>p{margin:12px 0 0;font-size:var(--fs-s)}
.rc-timer{display:grid;gap:4px;padding:12px 0;border-bottom:1px solid var(--line);min-width:0;font-size:var(--fs-s)}
.rc-timer:last-child{border-bottom:0;padding-bottom:0}
.rc-timer-head{display:flex;gap:10px;align-items:center;justify-content:space-between}
.rc-timer-head a{font-weight:650;min-width:0;overflow-wrap:anywhere;color:var(--text)}
.rc-timer-head a:hover{color:var(--accent-text);text-decoration:underline}
.rc-timer p{margin:0;overflow-wrap:anywhere}
.rc-timer .bad{color:var(--bad)}
.rc-timer .pz-acts{justify-content:flex-start;margin-top:4px}
.rc-timer-add{justify-self:start;margin-top:12px}
.rc-left{padding:4px 0 12px}
.rc-told>.pz-acts{padding-bottom:12px}
.rc-before{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;justify-content:space-between;padding:10px 0;border-top:1px solid var(--line);font-size:var(--fs-s)}
.rc-before p{margin:0;flex:1 1 260px;min-width:0;overflow-wrap:anywhere}
.rc-none{padding:var(--pad) 20px;margin:0}
${from('two')}{.rc-one{display:grid;grid-template-columns:minmax(0,1fr) minmax(280px,34%);grid-template-areas:"top top" "last side" "runs side";grid-template-rows:auto auto 1fr;column-gap:var(--gap);align-items:start}
.rc-one>.pz-alert,.rc-at-top{grid-column:1/-1}.rc-at-top{grid-area:top}.rc-at-last{grid-area:last}.rc-at-side{grid-area:side}.rc-at-runs{grid-area:runs}}
${from('three')}{.rc-one{grid-template-columns:minmax(0,1fr) 460px}}
.rc-days .sc-days{max-width:26rem;margin-top:6px}
.rc-choices>div{display:flex;flex-wrap:wrap;gap:6px}
.rc-choices label{position:relative;cursor:pointer}
.rc-choices input{position:absolute;opacity:0;cursor:pointer;width:100%;height:100%;margin:0}
.rc-choices span{display:inline-flex;align-items:center;min-height:34px;padding:0 12px;border:1px solid var(--line-2);border-radius:var(--round);color:var(--text-2);font-size:var(--fs-s)}
.rc-choices input:checked+span{color:var(--accent-text);background:var(--accent-soft);border-color:var(--accent)}
.rc-choices input:focus-visible+span{outline:2px solid var(--accent);outline-offset:2px}
.rc-kept{margin:0 0 12px;padding:8px 12px;border-radius:var(--r);background:var(--accent-soft);color:var(--text);font-size:var(--fs-s)}
.rc-kept button{min-height:24px;padding:0 4px;border:0;background:none;color:var(--accent-text);font:inherit;font-weight:600;text-decoration:underline;cursor:pointer}
@media(pointer:coarse){.rc-kept button{min-height:44px;min-width:44px;margin-block:-10px}}
.rc-warn{color:var(--warn)}
.rc-warn a{color:var(--accent-text);text-decoration:underline}
.rc-dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px;margin:6px 0;font-size:var(--fs-s)}
.rc-dl dt{color:var(--text-2)}.rc-dl dd{margin:0;overflow-wrap:anywhere}
.dialog h4{margin:14px 0 4px;font-size:var(--fs-s)}
${below('hand')}{.rc-runs{padding:4px 14px}.rc-card{padding:14px}.rc-filters .rc-field{flex:1 1 140px}}
@media(pointer:coarse),(hover:none){.rc .btn,.rc-form .btn,.rc-list .btn,.dialog:has(.rc-form) .btn,.dialog:has(.rc-dl) .btn{min-height:44px;min-width:44px}.rc-form .input,.rc-form .select,.rc-filters .select{min-height:44px;font-size:var(--fs-l)}.rc-check{min-height:44px}.rc-check input{width:24px;height:24px}.rc-choices span,.rc-days .sc-days span{min-height:44px}.rc-days summary,.rc-older summary,.rc-more summary{min-height:44px;line-height:44px}.rc-timer .switch input{top:-9px;height:44px}.rc-warn a{display:inline-block;min-height:44px;line-height:44px}.rc-dl a{display:inline-block;min-height:44px;line-height:44px}}
`;
