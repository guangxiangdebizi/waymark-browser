/**
 * Browser-side: where an element is seen. Needs DEEP_DOM_SOURCE.
 * - `boxesOf(el)`: its boxes, or those of what it holds when it has none itself (display: contents, or only floated or
 *   positioned parts), as many a card that is one link.
 * - `boundsOf(el)`: what they cover together.
 */
export const BOX_SOURCE = `
      const boxesOfText = text => { if (!text.data.trim()) return []; const range = document.createRange(); range.selectNode(text); return Array.from(range.getClientRects()); };
      const boxesOf = el => {
        const own = Array.from(el.getClientRects()).filter(r => r.width > 0 && r.height > 0);
        return own.length ? own : flatChildren(el).flatMap(child => child.nodeType === 1 ? boxesOf(child) : child.nodeType === 3 ? boxesOfText(child) : []);
      };
      const boundsOf = el => {
        const own = el.getBoundingClientRect(), held = own.width > 0 && own.height > 0 ? [] : boxesOf(el);
        if (!held.length) return own;
        const left = Math.min(...held.map(r => r.left)), top = Math.min(...held.map(r => r.top));
        return new DOMRect(left, top, Math.max(...held.map(r => r.right)) - left, Math.max(...held.map(r => r.bottom)) - top);
      };`;

/**
 * Browser-side `visible(el)`, the one test of whether a person can see an element: it has size, nothing around it is
 * transparent or hidden, and what it is laid out in does not clip it away. `standing(look)` runs a look at many elements
 * of a page that does not change meanwhile, and asks for each element around them only once. Needs DEEP_DOM_SOURCE.
 */
export const VISIBLE_SOURCE = `${BOX_SOURCE}
      const topmost = el => el === document.fullscreenElement || (el.localName === 'dialog' ? el.matches(':modal') : el.hasAttribute('popover') && CSS.supports('selector(:popover-open)') && el.matches(':popover-open'));
      const holdsPinned = style => ['transform', 'translate', 'rotate', 'scale', 'perspective', 'filter', 'backdropFilter'].some(name => style[name] && style[name] !== 'none') || /transform|translate|rotate|scale|perspective|filter/.test(style.willChange) || /paint|layout|strict|content/.test(style.contain) || style.contentVisibility === 'auto';
      // Not the parent for a box that is positioned, and nothing for one in the top layer: a menu that is fixed leaves the bar it stands in.
      const laidIn = (el, style) => {
        if (topmost(el)) return null;
        let around = composedParent(el);
        if (style.position !== 'fixed' && style.position !== 'absolute') return around;
        for (; around; around = composedParent(around)) { const own = getComputedStyle(around); if (style.position === 'absolute' && own.position !== 'static' || holdsPinned(own)) break; }
        return around;
      };
      const seenIn = (r, clip) => !clip || Math.min(r.right, clip.right) - Math.max(r.left, clip.left) > 1 && Math.min(r.bottom, clip.bottom) - Math.max(r.top, clip.top) > 1;
      let clips = null;
      const standing = look => { clips = new Map(); try { return look(); } finally { clips = null; } };
      // What an element and everything around it leave to see of what is laid out in it; null: all of it.
      const clipOf = el => {
        if (!el || el === document.body || el === document.documentElement) return null;
        if (clips && clips.has(el)) return clips.get(el);
        const style = getComputedStyle(el), outer = clipOf(laidIn(el, style)), r = el.getBoundingClientRect(), flow = style.overflow + style.overflowX + style.overflowY;
        let clip = outer;
        if (style.display !== 'contents' && /auto|scroll|hidden|clip/.test(flow)) {
          // What can be scrolled to counts as seen, whatever frames the part of it that is in view (#6).
          const scrolls = /auto|scroll/.test(flow) && (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1);
          if (scrolls && seenIn(r, outer)) clip = null;
          else if (scrolls || /hidden|clip/.test(flow)) clip = outer ? { left: Math.max(r.left, outer.left), top: Math.max(r.top, outer.top), right: Math.min(r.right, outer.right), bottom: Math.min(r.bottom, outer.bottom) } : r;
        }
        if (clips) clips.set(el, clip);
        return clip;
      };
      const visible = el => {
        const r = el.getBoundingClientRect(), roomy = r.width > 1 && r.height > 1;
        if (!roomy && !el.firstChild && !el.shadowRoot) return false;
        const style = getComputedStyle(el), boxed = style.display !== 'contents';
        if (style.display === 'none') return false;
        if (boxed && (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || style.visibility === 'hidden' || Number(style.opacity) <= 0.05)) return false;
        if (roomy) return seenIn(r, clipOf(laidIn(el, style)));
        const clip = clipOf(el);
        return flatChildren(el).some(child => child.nodeType === 1 ? visible(child) : child.nodeType === 3 && boxesOfText(child).some(box => seenIn(box, clip)));
      };`;
