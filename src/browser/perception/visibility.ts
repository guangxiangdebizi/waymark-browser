/**
 * Browser-side `visible(el)`, the one test of whether a person can see an element, for snapshots, upload boxes and frames.
 * Needs DEEP_DOM_SOURCE.
 */
export const VISIBLE_SOURCE = `
      // Visible to a person: has size, no transparent/hidden ancestor, not clipped away by an overflow:hidden|clip ancestor.
      // Scroll containers (overflow:auto|scroll) do not count as clipping: their content is reachable by scrolling.
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 1 || rect.height <= 1) return false;
        if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        const style = getComputedStyle(el);
        if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) <= 0.05) return false;
        let pastScrollport = false;
        for (let p = composedParent(el); p && p !== document.body && p !== document.documentElement; p = composedParent(p)) {
          const ps = getComputedStyle(p);
          const flow = ps.overflow + ps.overflowX + ps.overflowY;
          // A real scroll container reaches its content by scrolling, so it never clips; note we are now inside its scrollport.
          if (/auto|scroll/.test(flow) && (p.scrollHeight > p.clientHeight + 1 || p.scrollWidth > p.clientWidth + 1)) { pastScrollport = true; continue; }
          if (!/hidden|clip/.test(flow)) continue;
          // A rounded overflow:hidden wrapper around that scrollport only frames it; the scrollport already governs
          // what is in view, so don't let the wrapper falsely clip options scrolled within a listbox popup (#6).
          if (pastScrollport) continue;
          const pr = p.getBoundingClientRect();
          if (Math.min(rect.right, pr.right) - Math.max(rect.left, pr.left) <= 1 || Math.min(rect.bottom, pr.bottom) - Math.max(rect.top, pr.top) <= 1) return false;
        }
        return true;
      };`;
