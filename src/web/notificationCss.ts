import { below } from './tokensCss.js';

/** The channels in the settings with the dialog that adds one, the memory of an account, and the skill for agents. */
export const notificationCss = `
.nt-row{display:flex;align-items:center;gap:10px;padding:calc(var(--pad) - 4px) var(--pad-x);border-top:1px solid var(--line)}
.nt-who{flex:1;min-width:0}.nt-who b{display:block;font-size:var(--fs-m);font-weight:650;overflow-wrap:anywhere}
.nt-who span{display:block;font-size:var(--fs-xs);color:var(--text-2);overflow-wrap:anywhere}.nt-who .ok{color:var(--ok)}.nt-who .bad{color:var(--bad)}
.nt-events{margin:0;padding:var(--pad) var(--pad-x);border:0;border-top:1px solid var(--line);display:grid;grid-template-columns:1fr 1fr;gap:4px 20px}
.nt-events legend{float:left;grid-column:1/-1;padding:0;margin-bottom:4px;font-size:var(--fs-m);font-weight:650}
.nt-events label{display:flex;gap:10px;align-items:flex-start;padding:7px 0;cursor:pointer}.nt-events input{width:17px;height:17px;margin:2px 0 0;accent-color:var(--accent);flex:none}
.nt-events b{display:block;font-weight:500;font-size:var(--fs-m)}.nt-events small{color:var(--text-2);font-size:var(--fs-xs)}
.nw-form .nt-kind{margin:-4px 0 0;min-height:18px;font-size:var(--fs-s);color:var(--text-2)}
#nt-add>.input{width:100%}#nt-add [hidden]{display:none}#nt-own{display:flex;flex-direction:column;gap:8px}
.nt-check{display:flex;align-items:center;gap:10px;font-size:var(--fs-s);cursor:pointer}.nt-check input{width:17px;height:17px;accent-color:var(--accent)}
#mm-form textarea.input{min-height:76px;font-family:inherit;font-size:var(--fs-s)}#mm-form #mm-sop{min-height:110px}.mm-acts{display:flex;gap:10px;flex-wrap:wrap}.mm-acts .primary{flex:1}
.nt-skills{display:block;margin:10px 0 0}.nt-skills div{padding:10px 0;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;gap:4px 12px}.nt-skills b{font-size:var(--fs-m);color:var(--text)}.nt-skills dt{flex:1}.nt-skills dd{margin:0;font-size:var(--fs-s);font-weight:500}.nt-skills .prof-path{flex-basis:100%;overflow-wrap:anywhere}
${below('hand', '')}{.manual{flex-wrap:wrap}.manual .txt{flex-basis:calc(100% - 56px)}.manual>.btn{width:100%;justify-content:center}.nt-events{grid-template-columns:1fr}.nt-row,.nt-events{padding-left:16px;padding-right:16px}}
@media(pointer:coarse){.manual>.btn,.dialog .acts .btn{min-height:44px}#notify-channels .btn{min-height:44px}#notify-channels .icon-btn{width:44px;height:44px}.nt-events label,.nt-check{min-height:44px}#nt-add .btn,#mm-form .btn{min-height:44px}#mm-form .input,#mm-form textarea.input{font-size:var(--fs-l)}#mm-form #mm-url{height:44px}#nt-add .input,#nt-add .prof-field input,#nt-add .prof-field select{height:44px;font-size:var(--fs-l)}}
`;
