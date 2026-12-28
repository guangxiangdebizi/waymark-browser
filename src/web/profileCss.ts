/** What the dialogs of an account need (console-accounts.js, console.js): its fields, the row of colours, a folder in the text. */
export const profileCss = `
.prof-path{padding:2px 8px;border-radius:var(--r-s);background:var(--surface-2);border:1px solid var(--line);font-size:var(--fs-xs);color:var(--text);overflow-wrap:anywhere;word-break:break-word;max-width:100%}
.prof-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.prof-field label{font-size:var(--fs-xs);font-weight:600;color:var(--text-2)}
.prof-field input,.prof-field select{width:100%;min-width:0;max-width:100%;box-sizing:border-box;height:36px;padding:0 10px;border-radius:var(--r);border:1px solid var(--line-2);background:var(--surface);color:var(--text);font:inherit;font-size:var(--fs-s)}
.prof-field input:focus,.prof-field select:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-soft)}
.prof-color-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0}
.prof-swatches{display:flex;flex-wrap:wrap;gap:6px}
.prof-swatch{width:24px;height:24px;border-radius:50%;border:2px solid transparent;background:var(--c);cursor:pointer;padding:0;flex:none}
.prof-swatch.on{border-color:var(--text);box-shadow:0 0 0 2px var(--surface) inset}
.prof-color-input{width:112px!important;flex:0 1 112px;font-family:"Cascadia Mono",Consolas,monospace}
.prof-domains{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 12px}
.prof-domains code{padding:2px 8px;border-radius:var(--r-s);background:var(--surface-2);border:1px solid var(--line);font-size:var(--fs-xs)}
@media(pointer:coarse),(hover:none){
  .prof-field input,.prof-field select{min-height:40px;font-size:var(--fs-l)}
  .prof-swatch{width:32px;height:32px}
}
`;
