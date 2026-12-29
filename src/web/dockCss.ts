import { windowBelow } from './tokensCss.js';

/**
 * The dock (src/app/shell/console-frame.js): a place at the right of every page for something that stays while one walks
 * through them. Beside the page, `--dock` is the width it takes; over it, `--dock` is 0 and it lies on the page's right
 * side, above the bar at the bottom, or on a phone over everything. `--keys` is what a keyboard on the screen covers.
 *
 * Over the page it ends above a safety question, whose time runs out by itself, and on a phone above the bar as long as
 * that says that Waymark does not answer. `--asked` is the height of a question with the space around it, or nothing.
 */
export const dockCss = `
.dock{position:sticky;top:0;z-index:5;min-width:0;height:100vh;height:100dvh;overflow:auto;overscroll-behavior:contain;background:var(--surface);border-left:1px solid var(--line)}
html[data-dock=over] .dock{--asked:min(var(--confirm-h,0px)*99,var(--confirm-h,0px) + 36px);position:fixed;inset:0 0 var(--asked) auto;z-index:14;width:min(var(--dock-w),100%);height:auto;box-shadow:var(--shadow-pop)}
${windowBelow('side')}{html[data-dock=over] .dock{bottom:max(var(--bar),var(--asked))}}
${windowBelow('sheet')}{
html[data-dock=over] .dock{bottom:max(var(--keys),var(--confirm-h,0px));width:100%;border:0}
html[data-dock=over][data-lost] .dock{bottom:max(var(--keys),var(--confirm-h,0px),var(--bar))}
html[data-dock=over]{overflow:hidden}
}
`;
