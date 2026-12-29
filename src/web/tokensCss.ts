/**
 * The sizes and colours of the console (#240). This is the one place where a font size, a corner radius, a row height
 * or a colour of text is written as a number; every other style names a token, and tests/console_tokens.test.ts refuses
 * a literal elsewhere.
 *
 * Six sizes of type: 12 what stands beside (times, counts, states), 13 lists and hints, 14 text, 16 headings and what
 * is typed on a phone, 20 the title of a page and small figures, 28 figures. Three radii: 4 marks, 8 controls, 12
 * surfaces; `--round` is for what is round at any size. `--read` is the widest line one reads, `--card` the least a card
 * needs: as many stand side by side as fit.
 *
 * Text is read against each surface it stands on with at least 4.5:1, measured by the same test. `--on-fill` is the ink
 * on a surface in the accent colour or in red.
 */
const TYPE = '--fs-xs:12px;--fs-s:13px;--fs-m:14px;--fs-l:16px;--fs-xl:20px;--fs-fig:28px;--r-s:4px;--r:8px;--r-l:12px;--round:999px;--read:720px;--card:340px;';

/**
 * How much room something needs, once and by name. What stands in a page, a pane or a dialog asks for the room it has
 * there (`from`, `below`), whatever takes the rest of the window: the menu, the dock, the width chosen in the settings.
 * Only the frame itself goes by the window (`windowFrom`, `windowBelow`). Scripts read the same numbers as `--at-<name>`
 * (window.WaymarkRoom), and tests/console_tokens.test.ts refuses a width of its own elsewhere.
 */
export const WIDTHS = {
  /** Two short fields beside each other, a word beside its field. */
  line: 440,
  /** More than a phone has: buttons beside their text, a table that is one. The least a page keeps beside the dock. */
  hand: 560,
  /** A list of parts beside the part that is open, a chart beside its figures. */
  pair: 720,
  /** Two columns of a page, and the pane beside its list: what a window of 1024 px leaves beside the rail. */
  two: 860,
  /** Three columns. */
  three: 1400,
  /** Of the window. Below it a dialog is a sheet and the dock the whole screen; */
  sheet: 561,
  /** the menu is a bar at the bottom; */
  side: 861,
  /** the menu is a rail of icons with a word below each, and from here on a list of lines. Less the dock, if one is open. */
  names: 1200,
  /** Of the menu: a word stands beside its icon. */
  word: 160
} as const;
type Width = keyof typeof WIDTHS;
/** What is a size container. Nothing in it may be `position:fixed`: older engines would place that by the container. */
type Place = 'page' | 'part' | 'pane' | 'dialog' | 'menu' | 'dock' | '';
/** `place` is the nearest container of that name; without one the nearest of any, for what stands in all of them. */
export const from = (width: Width, place: Place = 'page'): string => `@container ${place} (width>=${WIDTHS[width]}px)`;
export const below = (width: Width, place: Place = 'page'): string => `@container ${place} (width<${WIDTHS[width]}px)`;
export const windowFrom = (width: Width): string => `@media(width>=${WIDTHS[width]}px)`;
export const windowBelow = (width: Width): string => `@media(width<${WIDTHS[width]}px)`;

const LIGHT = `--bg:#f6f7fb;--glow:#eceeff;--surface:#fff;--surface-2:#f4f5f9;--surface-3:#eceef4;--line:#e6e8ef;--line-2:#d6d9e3;
--text:#1b1d2a;--text-2:#4a4e62;--text-3:#63677a;--accent:#5b5bd6;--accent-hover:#4c4bc8;--accent-soft:#eeedff;--accent-text:#4a48c4;--on-fill:#fff;
--ok:#177a41;--ok-soft:#e3f6ea;--warn:#955a00;--warn-soft:#fdf3dc;--warn-line:#f3d69a;--bad:#c03636;--bad-soft:#fde8e8;--bad-line:#f5c2c2;
--shadow:0 1px 2px rgba(22,24,44,.05),0 2px 10px rgba(22,24,44,.04);--shadow-pop:0 12px 32px rgba(22,24,44,.16),0 2px 6px rgba(22,24,44,.08);
--series-1:#2a78d6;--series-2:#eb6834;--series-3:#1baf7a;--series-4:#eda100;--series-5:#e87ba4;--series-6:#008300;--series-7:#6250d6;--series-8:#e34948;
--seq-0:#f1f3f8;--seq-1:#cde2fb;--seq-2:#9ec5f4;--seq-3:#5598e7;--seq-4:#256abf;--seq-5:#104281;color-scheme:light`;
const DARK = `--bg:#15161c;--glow:#1f2033;--surface:#20212a;--surface-2:#1a1b22;--surface-3:#2a2b36;--line:#2d2e39;--line-2:#3b3c4a;
--text:#e8e9f0;--text-2:#b4b6c5;--text-3:#9698aa;--accent:#8b8bff;--accent-hover:#9d9dff;--accent-soft:#2c2c4f;--accent-text:#b4b4ff;--on-fill:#15161c;
--ok:#4cc38a;--ok-soft:#1d3729;--warn:#f0b429;--warn-soft:#3a3019;--warn-line:#5c4a1e;--bad:#f87171;--bad-soft:#432528;--bad-line:#6b3337;
--series-1:#3987e5;--series-2:#d95926;--series-3:#199e70;--series-4:#c98500;--series-5:#d55181;--series-6:#0ca30c;--series-7:#9085e9;--series-8:#e66767;
--seq-0:#26272f;--seq-1:#184f95;--seq-2:#1c5cab;--seq-3:#2a78d6;--seq-4:#5598e7;--seq-5:#9ec5f4;
--shadow:0 1px 2px rgba(0,0,0,.3);--shadow-pop:0 12px 32px rgba(0,0,0,.5);color-scheme:dark`;

/**
 * How close things stand. `--row` is a line of a list, `--row-2` one of two lines (a phone, or beside the open pane);
 * `--cell` and `--gap` are the space inside and between its cells; `--pad` and `--pad-x` the space inside a card;
 * `--page` and `--page-x` around the page where it has room, `--sec` above a heading; `--tool` the height of what one presses above a
 * list and `--tool-pad` the space around that. Compact changes these and nothing else. A finger gets its 44 px in both.
 */
const COMFORTABLE = '--row:44px;--row-2:60px;--cell:12px;--gap:14px;--pad:18px;--pad-x:22px;--page:32px;--page-x:32px;--page-end:64px;--sec:34px;--under:14px;--tool:34px;--tool-pad:8px;';
const COMPACT = '--row:36px;--row-2:48px;--cell:10px;--gap:10px;--pad:10px;--pad-x:16px;--page:16px;--page-x:22px;--page-end:40px;--sec:20px;--under:8px;--tool:32px;--tool-pad:4px;';

/**
 * What the frame takes of the window. `--nav` is the menu: nothing (a bar at the bottom), a rail, a list; `data-menu` is
 * what the person has chosen, `data-tight` says that the dock has taken the room. `--room` is what is left for the page,
 * and `--edge` and `--top` the space around it: half of it where the room is small.
 */
const FRAME = '--nav:0px;--dock:0px;--keys:0px;--room:calc(100vw - var(--nav) - var(--dock));';
const roomy = (low: string, high: string) => `clamp(${low},calc((var(--room) - var(--at-pair))*999),${high})`;

export const tokensCss = `
/* tokens */
:root{${LIGHT};${FRAME}
${Object.entries(WIDTHS).map(([name, width]) => `--at-${name}:${width}px;`).join('')}
${TYPE}
${COMFORTABLE}
--edge:max(14px,${roomy('calc(var(--page-x)/2)', 'var(--page-x)')});--top:${roomy('calc(var(--page)/2)', 'var(--page)')}}
@media(prefers-color-scheme:dark){html:not([data-theme=light]){
${DARK}}}
html[data-theme=dark]{
${DARK}}
html[data-density=compact]{${COMPACT}}
${windowBelow('side')}{:root{--bar:calc(56px + env(safe-area-inset-bottom))}}
${windowFrom('side')}{:root{--nav:96px}html[data-menu=full]{--nav:240px}}
${windowFrom('names')}{html:not([data-menu=rail],[data-tight]){--nav:240px}}
@media(pointer:coarse){:root{--row:48px;--tool:44px}html[data-density=compact]{--row:44px;--tool:44px}}
/* tokens end */
`;
