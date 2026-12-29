import { below } from './tokensCss.js';

/** What runs returned (src/app/shell/console-results.js). A long address or remark never widens the page or stretches a row. */
export const resultCss = `
.sc-result{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;margin-top:10px}
.sc-result .sc-returned{margin:0}
.sc-block{min-width:0}
.sc-block>h3{margin:0 0 6px;font-size:var(--fs-m);font-weight:650;overflow-wrap:anywhere}
.sc-behind>summary{width:fit-content;font-size:var(--fs-s);font-weight:600;cursor:pointer}
.sc-behind>summary small{color:var(--text-2);font-weight:400}
.sc-behind[open]>summary{margin-bottom:6px}
.sc-link-in{overflow-wrap:anywhere}
.sc-summary,.dialog p.sc-summary{margin:8px 0 0;color:var(--text);font-size:var(--fs-m);font-weight:600;line-height:1.5;overflow-wrap:anywhere;white-space:pre-wrap}
.sc-item .sc-summary{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:5;overflow:hidden}
.sc-excerpt{margin-top:8px;overflow-wrap:anywhere}
.sc-excerpt b{display:block;font-size:var(--fs-m)}
.sc-excerpt p{margin:2px 0 0;color:var(--text-2);font-size:var(--fs-s);line-height:1.5;white-space:pre-line;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden}
.sc-item .sub.sc-counts{margin:6px 0 0;font-size:var(--fs-xs)}
.sc-rest{display:block;margin-top:6px;color:var(--text-2);font-size:var(--fs-xs)}
.sc-table{overflow:auto;max-height:26rem;border:1px solid var(--line);border-radius:var(--r);font-size:var(--fs-s)}
.sc-table:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.sc-table table{border-collapse:collapse;min-width:100%}
.sc-table th,.sc-table td{padding:7px 10px;text-align:left;vertical-align:top;border-bottom:1px solid var(--line);max-width:22rem}
.sc-table tr:last-child td{border-bottom:0}
.sc-table th{position:sticky;top:0;z-index:1;background:var(--surface-2);white-space:nowrap;font-weight:600;overflow:hidden;text-overflow:ellipsis}
.sc-table td.num,.sc-table th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.sc-table td.short{white-space:nowrap}
.sc-table td.text{min-width:11rem;overflow-wrap:anywhere}
.sc-table td.long{min-width:15rem;overflow-wrap:anywhere}
.sc-table td.url{min-width:11rem;max-width:16rem}
.sc-url{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sc-url b{font-weight:600}
.sc-result a{color:var(--accent-text)}
.sc-long{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;cursor:pointer;overflow-wrap:anywhere}
.sc-long[aria-expanded=true]{display:block;-webkit-line-clamp:none;white-space:pre-wrap}
.sc-long:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:var(--r-s)}
.sc-md{font-size:var(--fs-m);line-height:1.6;overflow-wrap:anywhere}
.sc-md>:first-child{margin-top:0}
.sc-md>:last-child{margin-bottom:0}
.sc-md h3,.sc-md h4,.sc-md h5,.sc-md h6{margin:14px 0 6px;font-size:var(--fs-m);font-weight:650}
.sc-md h3{font-size:var(--fs-l)}
.sc-md p,.sc-md ul,.sc-md ol,.sc-md blockquote,.sc-md .sc-table{margin:8px 0}
.sc-md ul,.sc-md ol{padding-left:22px}
.sc-md li{margin:2px 0}
.sc-md blockquote{padding:2px 0 2px 12px;border-left:3px solid var(--line-2);color:var(--text-2)}
.sc-md pre{margin:8px 0;padding:10px;border-radius:var(--r);background:var(--surface-2);font-size:var(--fs-xs);white-space:pre-wrap;overflow-wrap:anywhere;max-height:20rem;overflow:auto}
.sc-md code{font-size:var(--fs-s);background:var(--surface-2);border-radius:var(--r-s);padding:1px 4px}
.sc-md pre code{padding:0;background:none}
.sc-md hr{border:0;border-top:1px solid var(--line);margin:12px 0}
.sc-metrics{display:grid;grid-template-columns:repeat(auto-fill,minmax(132px,1fr));gap:8px;margin:0}
.sc-metrics>div{border:1px solid var(--line);border-radius:var(--r);padding:9px 12px;min-width:0;overflow-wrap:anywhere}
.sc-metrics dt{color:var(--text-2);font-size:var(--fs-xs)}
.sc-metrics dd{margin:2px 0 0;font-size:var(--fs-xl);font-weight:650;font-variant-numeric:tabular-nums;line-height:1.3}
.sc-metrics small{color:var(--text-2);font-size:var(--fs-xs);font-weight:400}
.sc-link{display:block;padding:9px 12px;border:1px solid var(--line);border-radius:var(--r);text-decoration:none;min-width:0}
.sc-link>b{display:block;overflow-wrap:anywhere}
.sc-link>span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--fs-s)}
.sc-link>b+span{color:var(--text-2)}
.sc-file{display:flex;align-items:center;gap:8px;padding:8px 8px 8px 12px;border:1px solid var(--line);border-radius:var(--r)}
.sc-file>div{flex:1;min-width:0;overflow-wrap:anywhere}
.sc-file small{display:block;color:var(--text-2);font-size:var(--fs-xs)}
.sc-result .sc-file .btn{flex:none;color:inherit}
.sc-picture{display:block;width:fit-content;max-width:100%}
.sc-picture img{display:block;max-width:100%;max-height:32rem;border:1px solid var(--line);border-radius:var(--r)}
.sc-short .sc-picture img{max-height:11rem}
.sc-missing,.dialog p.sc-missing{margin:0;color:var(--bad);font-size:var(--fs-s);overflow-wrap:anywhere}
.sc-short .sc-returned{max-height:7.5rem}
.sc-short .sc-md{max-height:8rem;overflow:auto}
.sc-short .sc-table{max-height:17rem}
.sc-log [data-export]{margin-top:12px}
.sc-before{margin-top:0}
.sc-before .sc-summary{font-weight:500}
${below('hand', '')}{
  .sc-table,.sc-short .sc-table{border:0;border-radius:0;overflow:visible;max-height:none;font-size:var(--fs-m)}
  .sc-table table,.sc-table tbody,.sc-table tr{display:block}
  .sc-table table,.sc-table tbody{display:grid;grid-template-columns:minmax(0,1fr);gap:8px}
  .sc-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
  .sc-table tr{display:block;border:1px solid var(--line);border-radius:var(--r);padding:6px 12px}
  .sc-table td,.sc-table td.num,.sc-table td.url,.sc-table td.long,.sc-table td.text,.sc-table td.short{display:grid;grid-template-columns:minmax(4.5rem,30%) minmax(0,1fr);gap:10px;padding:5px 0;border:0;text-align:left;min-width:0;max-width:none;white-space:normal;overflow-wrap:anywhere}
  .sc-table td::before{content:attr(data-label);color:var(--text-2);font-size:var(--fs-xs);line-height:1.7;overflow-wrap:anywhere}
  .sc-table td:empty{display:none}
  .sc-table td:first-child{font-weight:600}
  .sc-table td.lead{display:block}
  .sc-table td.lead::before{content:none}
  .sc-table td:empty{display:none}
  .sc-short .sc-table td:nth-child(n+6){display:none}
}
@media(pointer:coarse){
  .sc-behind>summary{min-height:44px;line-height:44px}
  .sc-url,.sc-link{min-height:44px;display:flex;align-items:center;gap:0}
  .sc-link{flex-direction:column;align-items:stretch;justify-content:center}
  .sc-url{display:block;line-height:44px}
  .sc-table td:has(>.sc-url)::before{line-height:44px}
}
`;
