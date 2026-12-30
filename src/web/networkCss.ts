export const networkCss = `
.nw-cc{flex:none;min-width:28px;padding:1px 6px;border-radius:var(--r-s);background:var(--surface-3);color:var(--text-2);font-size:var(--fs-xs);font-weight:650;text-align:center}
.nw-ms{flex:none;font-size:var(--fs-xs);font-variant-numeric:tabular-nums;color:var(--text-3)}
.nw-ms.fast{color:var(--ok)}.nw-ms.slow{color:var(--warn)}.nw-ms.dead{color:var(--bad)}
.nw-feed{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;min-height:30px;padding:0 4px 0 12px;border-radius:var(--r);background:var(--surface-2);border:1px solid var(--line);font-size:var(--fs-xs);color:var(--text-2)}
.nw-feed>span{min-width:0;overflow-wrap:anywhere}.nw-feed .icon-btn{flex:none;width:24px;height:24px}
.nw-pick{display:flex;flex-direction:column;gap:6px;max-height:min(56vh,460px);overflow:auto;margin:12px 0;padding:2px}
.nw-pick h4{margin:10px 0 2px;font-size:var(--fs-xs);font-weight:650;color:var(--text-3)}
.nw-opt{display:flex;align-items:center;gap:10px;width:100%;min-height:42px;padding:6px 12px;border:1px solid var(--line);border-radius:var(--r);background:var(--surface);text-align:left;cursor:pointer;min-width:0;flex:none}
.nw-opt:hover{border-color:var(--accent)}
.nw-opt.on{border-color:var(--accent);background:var(--accent-soft)}
.nw-opt .name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nw-opt small{color:var(--text-3)}
.nw-own{display:flex;gap:8px}.nw-own .input{flex:1}
.dialog .nw-err{margin:8px 0 0;color:var(--bad);font-size:var(--fs-s);white-space:pre-line;overflow-wrap:anywhere}
.nw-form{display:flex;flex-direction:column;gap:12px;margin:14px 0}
.nw-form textarea{width:100%;min-height:128px;height:auto;padding:10px 12px;resize:vertical;font-family:"Cascadia Mono",Consolas,monospace;font-size:var(--fs-xs);line-height:1.5}
.nw-form details summary{cursor:pointer;color:var(--text-2);font-size:var(--fs-s);margin-bottom:10px}
.nw-busy,.dialog:has(form.nw-busy)>.acts [form]{opacity:.6;pointer-events:none}
.nw-busy .btn svg,.spinning svg,.px-wait svg{animation:spin 1s linear infinite}
.prof-field .nw-check{font-size:var(--fs-s);color:var(--text)}.nw-check{display:flex;align-items:center;gap:8px;min-height:32px;cursor:pointer}.nw-check input[type=checkbox]{width:18px;height:18px;min-height:0;padding:0;flex:none;margin:0;accent-color:var(--accent)}
.nw-form>.seg{align-self:flex-start}.nw-form>p{margin:0}
#prof-model-row[hidden]{display:none}
#prof-layout-note{color:var(--text-2);line-height:1.5}
@media (pointer:coarse){
.dialog:has(#profile-create-form) button,#profile-create-form :is(input,select,summary){min-height:44px;min-width:44px}
#profile-create-form summary{line-height:44px;margin:0}
#profile-create-form .nw-check{min-height:44px}#profile-create-form .nw-check input{min-width:22px;min-height:22px;width:22px;height:22px}
#profile-create-form .prof-swatch{width:44px;height:44px}
#profile-create-form :is(input,select){font-size:var(--fs-l)}
}
@media(pointer:coarse){.nw-form textarea{min-height:144px}.nw-form .btn,.nw-own .btn{min-height:44px}.nw-own .input,.nw-form .input{height:44px}.nw-opt{min-height:48px}.nw-feed{min-height:44px}.nw-feed .icon-btn{width:44px;height:44px}.dialog:has(.nw-pick,.nw-form) .btn{min-height:44px}.nw-form .input,.nw-own .input,.nw-form textarea{font-size:var(--fs-l)}}
`;
