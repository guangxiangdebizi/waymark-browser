/** The automations page (src/app/shell/console-recipes.js, console-recipe-form.js), #94, #330: strategies, recipe cards, run history and the generated form. */
export const recipeCss = `
.rc-filters{display:flex;flex-wrap:wrap;gap:10px 16px;margin:4px 0 18px}
.rc-filters .rc-field{flex:0 1 220px}
.rc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,420px),1fr));gap:var(--gap)}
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
.rc-next{color:var(--text)!important}
.rc-form{display:flex;flex-direction:column;gap:12px;margin-top:6px}
.dialog:has(.rc-form)>.acts{position:sticky;bottom:-22px;z-index:1;margin:18px -24px -22px;padding:12px 24px;background:var(--surface);border-top:1px solid var(--line)}
.rc-field{display:flex;flex-direction:column;gap:4px;font-size:var(--fs-s);min-width:0}
.rc-field>span{font-weight:600}
.rc-field small{font-size:var(--fs-xs)}
.rc-check{display:flex;align-items:center;gap:8px;font-size:var(--fs-s)}
.rc-grant{background:var(--warn-soft);border:1px solid var(--warn-line);border-radius:var(--r);padding:8px 10px}
.rc-list{border:1px solid var(--line);border-radius:var(--r);padding:8px 12px;margin:0;min-width:0}
.rc-list legend{font-weight:600;font-size:var(--fs-s);padding:0 4px}
.rc-rows{display:flex;flex-direction:column;gap:8px;margin:6px 0}
.rc-row{display:flex;flex-wrap:wrap;gap:6px 8px;align-items:flex-end;padding-bottom:8px;border-bottom:1px dashed var(--line)}
.rc-row .rc-field{flex:1 1 140px}
.rc-often,.rc-choices{border:0;margin:0;padding:0;min-width:0;display:grid;gap:6px}
.rc-often legend,.rc-choices legend{font-weight:600;font-size:var(--fs-s);padding:0;margin-bottom:4px}
.rc-way{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px}
.rc-way>.rc-check{min-width:8.5rem}
.rc-way>.input{width:8rem}
.rc-days{flex:1 1 100%}
.rc-form textarea.input{height:auto;min-height:6.4rem;padding:8px 12px;line-height:1.5;resize:vertical}
.rc-days summary,.rc-older summary{width:fit-content;color:var(--text-2);font-size:var(--fs-s);cursor:pointer}
.rc-days summary::before,.rc-older summary::before,.sc-behind>summary::before,.ins-more>summary::before{content:"";display:inline-block;width:6px;height:6px;margin:0 9px 2px 2px;border:solid currentColor;border-width:0 1.6px 1.6px 0;transform:rotate(-45deg)}
.rc-days[open] summary::before,.rc-older[open] summary::before,.sc-behind[open]>summary::before,.ins-more[open]>summary::before{transform:rotate(45deg)}
.rc-older{border-top:1px solid var(--line);padding:10px 0}
.rc-days .sc-days{max-width:26rem;margin-top:6px}
.rc-choices>div{display:flex;flex-wrap:wrap;gap:6px}
.rc-choices label{position:relative;cursor:pointer}
.rc-choices input{position:absolute;opacity:0;cursor:pointer;width:100%;height:100%;margin:0}
.rc-choices span{display:inline-flex;align-items:center;min-height:34px;padding:0 12px;border:1px solid var(--line-2);border-radius:var(--round);color:var(--text-2);font-size:var(--fs-s)}
.rc-choices input:checked+span{color:var(--accent-text);background:var(--accent-soft);border-color:var(--accent)}
.rc-choices input:focus-visible+span{outline:2px solid var(--accent);outline-offset:2px}
.rc-warn{color:var(--warn)}
.rc-warn a{color:var(--accent-text);text-decoration:underline}
.rc-dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px;margin:6px 0;font-size:var(--fs-s)}
.rc-dl dt{color:var(--text-2)}.rc-dl dd{margin:0;overflow-wrap:anywhere}
.dialog h4{margin:14px 0 4px;font-size:var(--fs-s)}
@media(max-width:720px){.rc-runs{padding:4px 14px}.rc-card{padding:14px}.rc-filters .rc-field{flex:1 1 140px}}
@media(pointer:coarse),(hover:none){.rc .btn,.rc-form .btn,.rc-list .btn,.dialog:has(.rc-form) .btn,.dialog:has(.rc-dl) .btn{min-height:44px;min-width:44px}.rc-form .input,.rc-form .select,.rc-filters .select{min-height:44px;font-size:var(--fs-l)}.rc-check{min-height:44px}.rc-check input{width:24px;height:24px}.rc-choices span,.rc-days .sc-days span{min-height:44px}.rc-days summary,.rc-older summary{min-height:44px;line-height:44px}.rc-warn a{display:inline-block;min-height:44px;line-height:44px}.rc-dl a{display:inline-block;min-height:44px;line-height:44px}}
`;
