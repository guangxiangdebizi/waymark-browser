import { below, windowBelow } from './tokensCss.js';

export const scheduleCss = `
.sc,.sc-log{overflow-wrap:anywhere}
.sc-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.sc-item .pill{max-width:100%;white-space:normal;height:auto;min-height:24px}
.sc-clock{color:var(--accent-text);font-variant-numeric:tabular-nums;display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 10px}
.sc-clock b{font-size:var(--fs-xl)}
.sc-clock span{color:var(--text-2);font-size:var(--fs-s)}
body:has(.sc-form,.sc-log) .toast{display:none}
.sc-item .sc-cohort{background:var(--accent-soft);color:var(--accent-text)}
.sc-next{min-width:0}
.sc-item .sub{margin:4px 0 10px}
.sc-item time.sub{margin:0}
.sc-waiting{margin:12px 0 0;padding:8px 12px;border-radius:var(--r);background:var(--accent-soft);color:var(--accent-text);font-size:var(--fs-s)}
.sc-look{margin:12px 0 0;padding:12px;border:1px solid var(--warn-line);border-radius:var(--r);background:var(--warn-soft);font-size:var(--fs-s);overflow-wrap:anywhere}
.sc-look h3{margin:0 0 4px}.sc-look p{margin:0 0 8px}
.sc-look dl{display:grid;gap:8px;margin:0 0 12px}.sc-look dt{font-weight:600}
.sc-look dd{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 8px;margin:2px 0 0}
.sc-look dd>div{max-height:9.5rem;overflow:auto;white-space:pre-wrap}.sc-look dd>div.was{color:var(--text-2);text-decoration:line-through}.sc-look dd>div .sub{display:inline-block}
.sc-look .wl-acts{flex-wrap:wrap}
.sc-waiting a{color:inherit;text-decoration:underline}
.sc-log .sc-recent{border-top:1px solid var(--line);margin:14px 0;padding-top:12px}
.sc-runs{border:1px solid var(--line);border-radius:var(--r);margin-bottom:10px}
.sc-runs>p{margin:0;padding:10px 12px}
.sc-runs>.sub{padding:6px 10px 0}
.sc-runs>svg{display:block;width:100%;height:44px;padding:2px 10px 6px;color:var(--accent);stroke:none}
.sc-runs>svg path{stroke:var(--bad);stroke-width:2px;vector-effect:non-scaling-stroke}
.sc-run{display:grid;grid-template-columns:fit-content(42%) minmax(0,1fr) auto auto;align-items:center;gap:10px;min-height:36px;padding:4px 12px;border-top:1px solid var(--line)}
.sc-run:first-child{border-top:0}
.sc-text{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:6px}.sc-text+.btn{margin-block:8px 4px}
.sc-analysis{background:var(--surface-2);border-radius:var(--r);padding:12px}
.sc-visits{list-style:none;margin:8px 0 0;padding:0;border-top:1px solid var(--line)}
.sc-visits li{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 0;border-bottom:1px solid var(--line)}
.sc-visits li>div{min-width:0}
.sc-visits b{display:block;overflow-wrap:anywhere;font-weight:600}
.sc-visits small{color:var(--text-2)}
.sc-visits .pill{flex:none;max-width:45%;overflow-wrap:anywhere;white-space:normal}
.sc-returned{max-height:20rem;overflow:auto;margin-top:8px;border:1px solid var(--line);border-radius:var(--r);font-size:var(--fs-s)}
pre.sc-returned{margin:8px 0 0;padding:10px;white-space:pre-wrap}
.sc-video{margin:10px 0;font-size:var(--fs-s);color:var(--text-2);overflow-wrap:anywhere}
.sc-video b{color:var(--text)}
.sc-video .sc-row{gap:4px 16px;margin-top:4px;font-size:var(--fs-m);font-variant-numeric:tabular-nums}
.sc-video small{font-size:var(--fs-xs)}
.sc-review{margin-top:10px}
.sc-review [role=status]{font-size:var(--fs-s);color:var(--text-2);margin-right:auto}
.sc-review [aria-pressed=true]{opacity:1;color:var(--accent-text);border-color:var(--accent)}
.sc-windows{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.sc-windows div{padding:8px 10px;border:1px solid var(--line);border-radius:var(--r);font-size:var(--fs-s);flex:1 1 145px}
.sc-item .sc-analysis{max-height:9rem;overflow:auto}
.sc-form [role=alert]{color:var(--bad);padding:10px;border-radius:var(--r);background:var(--bad-soft)}
.sc-form{display:grid;grid-template-columns:minmax(0,1fr);gap:16px}
.sc-time{display:grid;grid-template-columns:minmax(132px,1fr) minmax(0,2fr);gap:14px}
.sc-form label{display:grid;gap:6px;font-weight:600;min-width:0}
.sc-form small{color:var(--text-2);font-size:var(--fs-s);font-weight:400}
.sc-form .input,.sc-form .select{width:100%;min-width:0;font-weight:400;height:40px}
.sc-form textarea.input{height:auto;resize:vertical;min-height:72px;padding:9px 12px}
.sc-form fieldset{margin:0;padding:0;border:none;min-width:0}
.sc-frequency{display:grid;gap:14px;grid-template-columns:minmax(0,1fr)}
.sc-period{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.sc-form legend{font-weight:600;padding:0;margin-bottom:6px}
.sc-days{display:grid;gap:5px;grid-template-columns:repeat(7,minmax(0,1fr))}
.sc-days label{position:relative;cursor:pointer}
.sc-days input{position:absolute;opacity:0;cursor:pointer;width:100%;height:100%;margin:0}
.sc-days span{border:1px solid var(--line-2);border-radius:var(--r);display:grid;place-items:center;min-height:38px;color:var(--text-2);font-size:var(--fs-s)}
.sc-days input:checked+span{color:var(--accent-text);background:var(--accent-soft);border-color:var(--accent)}
.sc-days input:focus-visible+span{outline:2px solid var(--accent);outline-offset:2px}
/* When it runs: a sentence, and what writes it for whoever would rather press (console-when.js). */
.wh{border:0;margin:0;padding:0;min-width:0}
.wh-ways{display:flex;flex-wrap:wrap;gap:4px 20px}
.wh-ways:has([value=once]:checked)+.wh-time{display:none}
.wh-time{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;min-width:0}
.wh-time>.input{width:100%}
.wh-kinds,.wh-parts,.wh-try{display:flex;flex-wrap:wrap;gap:6px 8px}
.wh-kinds button{min-height:32px;padding:0 12px;border:1px solid var(--line-2);border-radius:var(--round);background:transparent;color:var(--text-2);font:inherit;font-size:var(--fs-s);cursor:pointer}
.wh-kinds button:hover{border-color:var(--accent)}
.wh-kinds [aria-pressed=true]{color:var(--accent-text);background:var(--accent-soft);border-color:var(--accent)}
.wh-parts[hidden]{display:none}
.wh-parts .input,.wh-parts .select{flex:0 1 auto;width:auto;max-width:100%}
.wh-parts [data-part=every]{width:6rem}
.wh-parts .sc-days{flex:1 1 17rem;max-width:26rem}
.wh-parts .wh-folder{flex:1 1 17rem}
.wh-unclear .wh-parts{opacity:.5}
.wh-read{min-height:2.9em;color:var(--text-2);font-size:var(--fs-s);font-weight:400;overflow-wrap:anywhere}
.wh-read b{color:var(--text)}
.wh-read p{margin:2px 0 0}
.wh-read .wh-wrong{color:var(--warn)}
.wh-try{margin-top:6px}
.sc-form .sc-check{display:flex;align-items:center;cursor:pointer}
.sc-check input{margin:0;width:18px;height:18px;accent-color:var(--accent)}
.sc-form footer{justify-content:flex-end}
.sc-form footer .btn{min-width:98px}
.layer:has(.sc-log,.sc-text){grid-template-columns:minmax(0,1fr);padding:14px}
.layer:has(.sc-log,.sc-text) .dialog{min-width:0;max-height:calc(100dvh - 32px)}
@media(pointer:coarse),(hover:none){
  .sc-waiting a{display:inline-flex;align-items:center;min-height:44px}
  .sc .btn,.sc-form .input,.sc-form .select,.sc-days span,.sc-check,.wh-kinds button,.wh-try .btn,.layer:has(.sc-log,.sc-text) .btn{min-height:44px}
  .sc .input,.sc .select{font-size:var(--fs-l)}
  .menu button,.ins-ctrls .btn,.ins-ctrls .select,.ins-ctrls .seg button{min-height:44px;min-width:44px}
}
${windowBelow('sheet')}{
  .sc input,.sc select,.sc textarea,.sc button{scroll-margin-block:74px}
  .sc-days{grid-template-columns:repeat(auto-fit,minmax(48px,1fr))}
  .sc-form footer .btn{flex:1;min-width:0}
}
${below('line', '')}{
  .sc-time{grid-template-columns:minmax(0,1fr)}
  .sc-days{grid-template-columns:repeat(4,minmax(0,1fr))}
}
`;
