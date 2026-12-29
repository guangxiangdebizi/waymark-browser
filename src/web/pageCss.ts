/**
 * How a page uses the room it has. `.main` is what the menu and the dock leave of the window. It is the size container
 * `page`, and its padding is both the edge of the page and what keeps one with a greatest width in the middle: so its
 * inside is exactly as wide as the page, and `@container page (…)` asks about nothing else.
 *
 * The kind of a page is in the table of places (console-places.js). A list uses everything. Cards and figures get as many
 * columns as fit (`--card`), up to 1680 px with the edges. What one reads or fills in keeps lines one can read, with
 * something that helps beside them. The setting "page width" can keep all but the lists in a calm column, or give them
 * everything.
 *
 * A list is no container: its pane and the bar of what is chosen are fixed to the window at some widths, and older
 * engines place such a thing by the container around it. Its head is one, and its rows measure themselves (console-list.js).
 */
export const pageCss = `
.main{min-width:0;container:page/inline-size;padding-inline:max(var(--edge),calc(50% - var(--page-most)/2));background:radial-gradient(900px 340px at 60% -120px,var(--glow),transparent 70%)}
.main:focus{outline:0}
.main{--page-most:1616px}
.main[data-kind=read]{--page-most:1240px}
html[data-width=normal] .main{--page-most:976px}
html[data-width=normal] .main[data-kind=board]{--page-most:1116px}
html[data-width=wide] .main,html .main[data-kind=list]{--page-most:99999px}
.main[data-kind=list]{container-type:normal}
.wl-head{container:page/inline-size}
.view{padding:var(--top) 0 var(--page-end)}
`;
