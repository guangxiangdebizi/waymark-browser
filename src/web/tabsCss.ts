/** The list of tabs and its tidy-up (#209). */
export const tabsCss = `
.tb-tidy{display:flex;align-items:center;gap:14px;margin:0 0 8px;padding:8px 10px 8px 14px;border:1px solid var(--line);border-radius:var(--r);background:var(--surface);color:var(--text-2);font-size:var(--fs-s)}
.tb-tidy span{flex:1;min-width:0}.tb-tidy b{color:var(--text)}.tb-tidy .btn{flex:none}
.tb-who{display:flex;align-items:center;gap:7px;min-width:0}
.toast button{margin:-4px -6px -4px 14px;padding:4px 8px;border:0;border-radius:var(--r-s);background:none;color:inherit;font-weight:650;text-decoration:underline;text-underline-offset:3px;cursor:pointer}
.tb-pick{max-height:min(44vh,420px);overflow:auto;border:1px solid var(--line);border-radius:var(--r-l)}
.dialog .tb-pick label.check{gap:12px;padding:8px 14px;min-height:44px;border-top:1px solid var(--line);cursor:pointer}.dialog .tb-pick label.check:first-child{border-top:0}.tb-pick label:hover{background:var(--surface-2)}
.tb-pick input{flex:none}.tb-pick .txt{flex:1;min-width:0}.tb-pick .txt b,.tb-pick .txt small{display:block}.tb-pick b{color:var(--text)}.tb-pick small{color:var(--text-3);font-size:var(--fs-xs)}.tb-pick em{font-style:normal;font-weight:600;color:var(--text-2)}.tb-pick em.suspend{color:var(--accent-text)}
.setting .txt p a[href='#/tabs']{color:var(--accent-text);white-space:nowrap}
.dialog .tb-kept{margin:12px 0 0;font-size:var(--fs-s)}
`;
