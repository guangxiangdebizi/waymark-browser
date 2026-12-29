import { from, windowBelow, windowFrom } from './tokensCss.js';

/**
 * The assistant in the dock beside a page (docs/assistant.md, src/app/shell/console-assistant*.js, dockCss.ts): a head, what
 * was said and done, which scrolls, and the field. It asks for the room it has itself, as the dock is as wide as the
 * person has drawn it and on a phone the whole screen.
 */
export const assistantCss = `
.as{container:dock/inline-size;position:relative;display:flex;flex-direction:column;height:100%}
.as .btn[aria-disabled]{opacity:.5;cursor:default}
/* The question of the safety policy lies over it there. */
html[data-dock=over] .as{padding-bottom:var(--confirm-h,0px)}
.as-grip{position:absolute;inset:0 auto 0 0;z-index:2;width:7px;cursor:col-resize;touch-action:none}
html:not([data-dock=beside]) .as-grip{display:none}
.as-grip::after{content:"";position:absolute;inset:0 auto 0 0;width:2px}
.as-grip:hover::after,.as-grip:focus-visible::after,.as-drawing .as-grip::after{background:var(--accent)}
.as-grip:focus-visible{outline:none}
.as-drawing,.as-drawing *{cursor:col-resize!important;user-select:none!important}
.as-head{flex:none;display:flex;align-items:center;gap:2px;min-height:56px;padding:8px 12px;border-bottom:1px solid var(--line)}
.as-head h2{flex:1;min-width:0;margin:0 6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--fs-l);font-weight:650}
.as-body{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;overflow-anchor:none;padding:18px}
.as h3{margin:0 0 6px;font-size:var(--fs-m);font-weight:650}
.as p{max-width:none}

/* what was said */
.as-log{display:flex;flex-direction:column;gap:14px}
.as-log>*{min-width:0;margin:0}
.as-mine{align-self:flex-end;max-width:88%}
.as-mine p{margin:0;padding:9px 14px;max-height:18rem;overflow:auto;border-radius:var(--r-l);background:var(--surface-3);white-space:pre-wrap;overflow-wrap:anywhere}
.as-mine small{display:flex;justify-content:flex-end;align-items:center;gap:5px;margin-top:4px;color:var(--text-3);font-size:var(--fs-xs)}
.as-mine small svg{width:13px;height:13px}
.as-mine small span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.as-said a{color:var(--accent-text);text-decoration:underline;text-underline-offset:2px}
.as-code{border:1px solid var(--line);border-radius:var(--r);overflow:hidden}
.as-code-head{display:flex;align-items:center;gap:2px;min-height:34px;padding:0 4px 0 12px;border-bottom:1px solid var(--line);background:var(--surface-2);color:var(--text-3);font-size:var(--fs-xs)}
.as-code-head span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.as-code pre,.sc-md .as-code pre{margin:0;padding:10px 12px;max-height:22rem;overflow:auto;border-radius:0;background:none;font:var(--fs-xs)/1.6 "Cascadia Mono",Consolas,monospace;white-space:pre}
.as-code code{font-size:inherit;background:none;padding:0}
.as-table{display:grid;justify-items:end;gap:4px;margin:8px 0}
.as-table>.sc-table{width:100%;margin:0}

/* what was done */
.as-steps{display:grid;grid-template-columns:minmax(0,1fr)}
.as-sum,.as-step>summary{display:flex;align-items:center;gap:9px;width:100%;min-height:28px;padding:2px 0;border:0;background:none;color:var(--text-2);font-size:var(--fs-s);text-align:left;list-style:none;cursor:pointer}
.as-step>summary::-webkit-details-marker{display:none}
.as-sum:hover,.as-step>summary:hover{color:var(--text)}
.as-steps svg{width:15px;height:15px;color:var(--text-3)}
.as-steps span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.as-steps small{flex:none;margin-left:auto;color:var(--text-3);font-size:var(--fs-xs);font-variant-numeric:tabular-nums}
.as-sum svg{transform:rotate(-90deg);transition:transform .12s}
.as-sum[aria-expanded=true] svg{transform:none}
.as-step.running svg,.as-step:has(>.as-thought) svg,.as-thinking svg{color:var(--accent)}
.as-step.running>summary svg,.as-thinking svg{animation:spin 1s linear infinite}
.as-step.failed>summary svg{color:var(--bad)}
.as-more{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;margin:2px 0 10px 24px;padding:10px 12px;border-radius:var(--r);background:var(--surface-2);font-size:var(--fs-s);overflow-wrap:anywhere}
.as-more p{margin:0}
.as-more pre{margin:0;max-height:14rem;overflow:auto;font:var(--fs-xs)/1.55 "Cascadia Mono",Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.as-more>pre{padding-top:8px;border-top:1px solid var(--line)}
.as-thought{color:var(--text-2);white-space:pre-wrap}
.as-given{display:grid;grid-template-columns:fit-content(36%) minmax(0,1fr);gap:4px 12px;margin:0;font-size:var(--fs-xs)}
.as-given dt{color:var(--text-3)}.as-given dd{margin:0;min-width:0}
.as-tools{display:flex;flex-wrap:wrap;align-items:center;gap:2px;margin:0 -8px -4px 0}
.as-tools code{margin-right:auto;color:var(--text-3)}
.as-link,.as-more a{padding:0;border:0;background:none;color:var(--accent-text);font:inherit;font-weight:550;cursor:pointer}
.as-link:hover,.as-more a:hover{text-decoration:underline}
.as-why{margin:0;color:var(--bad);font-size:var(--fs-s);overflow-wrap:anywhere}
.as-thinking,.as-decided{display:flex;align-items:center;gap:9px;color:var(--text-2);font-size:var(--fs-s)}
.as-thinking svg,.as-decided svg{width:15px;height:15px}
.as-thinking small{margin-left:auto;color:var(--text-3);font-size:var(--fs-xs);font-variant-numeric:tabular-nums}
.as-decided{align-items:flex-start}.as-decided svg{margin-top:3px;color:var(--text-3)}.as-decided.allowed svg{color:var(--ok)}
.as-note,.as-day{color:var(--text-3);font-size:var(--fs-xs);text-align:center}

/* what came of it */
.as-thing{border:1px solid var(--line);border-radius:var(--r-l);background:var(--surface);box-shadow:var(--shadow)}
.as-live,.as-thing.as-row{padding:12px 14px}
.as-live .skeleton{height:36px;margin:0}
.as-card+.as-card{margin-top:10px;padding-top:10px;border-top:1px solid var(--line)}
.as-thing.as-table{margin:0;border:0;box-shadow:none}
.as-row{display:flex;align-items:center;gap:10px}
.as-row .txt{flex:1;min-width:0;display:grid}
.as-row .txt b{overflow-wrap:anywhere;font-weight:600}
.as-row .txt small{color:var(--text-3);font-size:var(--fs-xs)}
.as-row .hm-ic{color:var(--accent-text)}
a.as-row:hover,a.txt:hover b{text-decoration:underline}
.as-told{margin:8px 0 0;overflow-wrap:anywhere;white-space:pre-wrap;font-size:var(--fs-s)}
.as-acts{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px;margin-top:10px}
.as-table .as-acts{margin-top:4px}
.as-row+.as-acts,.as-told+.as-acts{margin-top:6px}
.as-picture{display:block;width:fit-content;max-width:100%;padding:0;border:1px solid var(--line);border-radius:var(--r);overflow:hidden;background:var(--surface-3);cursor:zoom-in}
.as-picture img{display:block;max-width:100%;max-height:18rem}

/* what the person decides, and what went wrong */
.as-ask{border-color:var(--warn-line);overflow:hidden}
.as-ask .cf-body{padding-bottom:10px}
.as-fields{display:grid;grid-template-columns:fit-content(40%) minmax(0,1fr);gap:4px 12px;margin:6px 0 10px;overflow-wrap:anywhere;font-size:var(--fs-s)}
.as-fields dt{color:var(--text-2)}.as-fields dd{margin:0;white-space:pre-wrap;unicode-bidi:plaintext}
.as-ask .cf-acts{display:flex;padding-top:0}
.as-ask .cf-acts .primary{grid-column:auto}
.as-ask .rc-more summary{padding:4px 0}
.as-trouble{padding:12px 14px;border:1px solid var(--bad-line);border-radius:var(--r-l);background:var(--bad-soft);font-size:var(--fs-s);overflow-wrap:anywhere}
.as-trouble.calm{border-color:var(--line-2);background:var(--surface-2)}
.as-trouble p{margin:0;font-size:var(--fs-m)}
.as-trouble small{display:block;margin-top:4px;color:var(--text-2);font-size:var(--fs-xs)}
.as-trouble .as-acts{justify-content:flex-start}

/* where one writes */
.as-foot{position:relative;flex:none;padding:10px 12px max(12px,calc(6px + env(safe-area-inset-bottom) - var(--keys)))}
.as-down{position:absolute;left:50%;top:-40px;display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 14px 0 10px;transform:translateX(-50%);border:1px solid var(--line-2);border-radius:var(--round);background:var(--surface);color:var(--text-2);font-size:var(--fs-s);box-shadow:var(--shadow-pop);cursor:pointer}
.as-alert{margin:0 0 8px;color:var(--bad);font-size:var(--fs-s);overflow-wrap:anywhere}
.as-chip{display:inline-flex;align-items:center;gap:6px;max-width:100%;height:28px;margin-bottom:8px;padding:0 4px 0 9px;border-radius:var(--round);background:var(--accent-soft);color:var(--accent-text);font-size:var(--fs-xs)}
.as-chip span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.as-chip svg{width:13px;height:13px}
.as-chip button{display:grid;place-items:center;width:20px;height:20px;padding:0;border:0;border-radius:50%;background:none;color:inherit;cursor:pointer}
.as-chip button:hover{background:color-mix(in srgb,var(--accent) 18%,transparent)}
.as-write{border:1px solid var(--line-2);border-radius:var(--r-l);background:var(--surface)}
.as-write:focus-within{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.as-write textarea{display:block;width:100%;max-height:min(38vh,15rem);padding:11px 14px 4px;border:0;outline:0;resize:none;background:none;line-height:1.5}
.as-under{display:flex;align-items:center;gap:6px;padding:2px 6px 6px 8px}
.as-model{display:inline-flex;align-items:center;gap:3px;min-width:0;height:30px;margin-right:auto;padding:0 6px;border:0;border-radius:var(--r);background:none;color:var(--text-3);font-size:var(--fs-xs);cursor:pointer}
.as-model:hover{background:var(--surface-3);color:var(--text)}
.as-model span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.as-model svg{width:12px;height:12px}
.btn.as-send{flex:none;width:34px;padding:0}

/* before the first word, and the conversations there are */
.as-start{display:grid;gap:10px;color:var(--text-2)}
.as-start p{margin:0}
.as-start h3{margin:8px 0 0;color:var(--text)}
.as-start-rows{display:grid;border:1px solid var(--line);border-radius:var(--r-l);background:var(--surface);overflow:hidden;text-align:left}
.as-start-row{display:flex;align-items:center;gap:10px;min-height:44px;padding:9px 14px;border:0;border-top:1px solid var(--line);background:none;color:var(--text);text-align:left;line-height:1.45;cursor:pointer}
.as-start-row:first-child{border-top:0}
.as-start-row:hover{background:var(--surface-2)}
.as-start-row>span{flex:1;min-width:0;overflow-wrap:anywhere}
.as-start-row>small{flex:none;color:var(--text-3);font-size:var(--fs-xs)}
.as-start-row svg{color:var(--text-3)}
.as-since{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;font-size:var(--fs-s)}
.as-since a{color:var(--accent-text);font-weight:550}
.as-list,.as-connections,.as-providers{margin:0;padding:0;list-style:none}
.as-list li{display:flex;align-items:center;border-radius:var(--r)}
.as-list li:hover{background:var(--surface-2)}.as-list li.on{background:var(--accent-soft)}
.as-one{flex:1;min-width:0;display:flex;align-items:center;gap:10px;min-height:42px;padding:6px 4px 6px 10px;border:0;background:none;text-align:left;cursor:pointer}
.as-one span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.as-one small{flex:none;color:var(--text-3);font-size:var(--fs-xs)}
.as-one .wl-st{font-size:var(--fs-xs)}

/* instead of a conversation: the list of them, and connecting a model */
.as-page{display:grid;grid-template-columns:minmax(0,1fr);align-content:start;gap:12px;color:var(--text-2)}
.as-page[hidden]{display:none}
.as-page p{margin:0}
.as-page h3{margin:4px 0 -4px;color:var(--text);font-size:var(--fs-l)}
.as-page .as-mine{justify-self:end;color:var(--text)}
.as-page>.as-acts{margin:0}
.as-page .rc-field{color:var(--text)}
.as-paste{margin:0}
.as-said-of{margin-top:-4px!important;font-size:var(--fs-s)}
.as-found{display:flex;align-items:flex-start;gap:8px;padding:10px 12px;border-radius:var(--r);background:var(--ok-soft);color:var(--ok);overflow-wrap:anywhere}
.as-found svg{margin-top:3px}
.as-found.plain{background:var(--surface-2);color:var(--text)}
.site-av.as-sign{width:24px;height:24px;font-size:var(--fs-xs)}
.as-choices{display:flex;flex-wrap:wrap;gap:8px}
.as-providers li,.as-connections li,.as-local{display:flex;align-items:center;gap:10px;min-height:46px;padding:6px 0;border-top:1px solid var(--line);color:var(--text)}
.as-providers li:first-child,.as-connections li:first-child{border-top:0}
.as-providers b{flex:1;min-width:0;font-weight:600}
.as-providers .btn svg{width:13px;height:13px;color:var(--text-3)}
.as-connections .txt,.as-local .txt{flex:1;min-width:0;display:grid;overflow-wrap:anywhere}
.as-connections small,.as-local small{color:var(--text-3);font-size:var(--fs-xs)}
.as-local{flex-wrap:wrap;padding:10px 14px;border:1px solid var(--line);border-radius:var(--r-l)}
.as-local .select{max-width:11rem}
.as-private{display:flex;gap:8px;color:var(--text-3);font-size:var(--fs-xs)}
.as-private svg{width:14px;height:14px;margin-top:2px}
.as-models{display:grid;max-height:min(50vh,26rem);overflow:auto;border:1px solid var(--line);border-radius:var(--r-l);padding:4px;color:var(--text)}

/* the button among the pages, and the line on Home */
.links .as-open[aria-expanded=true]{color:var(--accent-text)}
.links .as-dot{flex:none;width:8px;height:8px;margin-left:auto;margin-right:6px;border-radius:50%;background:var(--ok)}
.links .as-dot.on{background:var(--accent);animation:pulse 1.2s ease-in-out infinite}
.hm-line{display:flex;align-items:center;gap:4px;margin:14px 0 var(--under);padding:6px 7px 6px 14px;border:1px solid var(--line-2);border-radius:var(--r-l);background:var(--surface);box-shadow:var(--shadow)}
.hm-line:focus-within{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.hm-line>svg{color:var(--accent-text)}
.hm-line .input{flex:1;height:34px;padding:0 8px;border:0;box-shadow:none;background:none;text-overflow:ellipsis}
.hm-first .as-start-rows{max-width:560px;margin:0 auto}
.hm-direct{margin:0 auto 24px;max-width:560px;padding-bottom:22px;border-bottom:1px solid var(--line)}
.hm-direct>div{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin-top:12px}
.hm-direct .btn{flex:1 1 auto;min-height:44px;white-space:normal;overflow-wrap:anywhere;max-width:100%}
.hm-own{margin-top:20px!important;font-size:var(--fs-s)}.hm-own a{color:var(--accent-text);font-weight:550}

/* In a conversation a table has few rows, so it stays one however little room there is, and is moved sideways. */
.as .sc-table{max-height:26rem;overflow:auto;border:1px solid var(--line);border-radius:var(--r);font-size:var(--fs-s)}
.as .sc-table table{display:table}.as .sc-table tbody{display:table-row-group}
.as .sc-table thead{display:table-header-group;position:static;width:auto;height:auto;overflow:visible;clip-path:none}
.as .sc-table tr{display:table-row;padding:0;border:0}
.as .sc-table :is(td,td.num,td.url,td.long,td.text,td.short,td:empty){display:table-cell;padding:7px 10px;border-bottom:1px solid var(--line);max-width:16rem}
.as .sc-table tr:last-child td{border-bottom:0}
.as .sc-table td.num{text-align:right}.as .sc-table td.short{white-space:nowrap}
.as .sc-table td::before{content:none}
.as .sc-table td:first-child{font-weight:400}

${from('hand', 'dock')}{.as-body{padding:20px 26px}.as-foot{padding-inline:20px}}
${windowBelow('side')}{.links .as-dot{position:absolute;top:8px;left:calc(50% + 8px);margin:0}}
${windowBelow('sheet')}{
  .as{padding-top:env(safe-area-inset-top)}
  html[data-dock] .toast{bottom:calc(128px + var(--keys))}
}
/* Over the page of a tablet it ends above the bar, which keeps clear of the edge itself. */
${windowFrom('sheet')}{html[data-dock=over] .as-foot{padding-bottom:12px}}
@media(pointer:coarse){
  .as-sum,.as-step>summary,.as .rc-more summary{min-height:44px}
  .as .rc-more summary{line-height:36px}
  .as-write textarea{font-size:var(--fs-l)}
  .as-model,.as-down{min-height:44px}
  .as-chip{height:34px}.as-chip button{width:44px;height:44px;margin:-6px}
  .as-link,.as-more a{display:inline-flex;align-items:center;min-height:44px}
  .as .btn.sm{min-height:44px}
  .btn.as-send{width:44px}
  .as-page .input,.as-page .select{min-height:44px;font-size:var(--fs-l)}
  .as .rc-check{min-height:44px}
}
`;
