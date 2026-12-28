/** Containment and hit testing the way an event travels: through slots and open shadow roots. */
export const HIT_SOURCE = `
    const within = (outer, node) => { for (let n = node; n; n = n.assignedSlot || n.parentNode || (n instanceof ShadowRoot ? n.host : null)) if (n === outer) return true; return false; };
    const hitAt = (x, y) => {
      let hit = document.elementFromPoint(x, y);
      while (hit && hit.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      return hit;
    };`;
