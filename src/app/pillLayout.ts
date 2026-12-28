export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PillLayoutInput {
  /** Page viewport bounds in screen coordinates. */
  viewport: Rect;
  /** Target element bounds in page-local CSS coordinates (optional). */
  targetLocal?: Rect;
  /** Desired pill size in CSS pixels. */
  pill: { width: number; height: number };
  /** Display work area in screen coordinates. */
  workArea: Rect;
  /** Minimum clearance around the target box (default 12 px). */
  margin?: number;
}

export interface PillPlacement {
  x: number;
  y: number;
  width: number;
  height: number;
  mode: 'below' | 'above' | 'right' | 'left' | 'dock-bottom' | 'dock-top';
  targetScreen?: Rect;
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function clamp(v: number, lo: number, hi: number): number {
  return hi < lo ? lo : Math.min(hi, Math.max(lo, v));
}

function inside(r: Rect, bounds: Rect): boolean {
  return r.x >= bounds.x && r.y >= bounds.y && r.x + r.width <= bounds.x + bounds.width && r.y + r.height <= bounds.y + bounds.height;
}

/**
 * Pure geometry solver for Confirm Pill placement:
 * 1. Narrow viewports (<760px) or missing targets dock cleanly at bottom (or top if target sits near bottom).
 * 2. Wide viewports try 4-way avoidance (below -> above -> right -> left) clamped inside workArea with zero target overlap.
 */
export function computePillPlacement(input: PillLayoutInput): PillPlacement {
  const margin = input.margin ?? 12;
  const maxW = Math.max(240, Math.min(input.pill.width, input.viewport.width - 24, input.workArea.width - 24));
  const h = Math.min(input.pill.height, input.workArea.height - 24);
  const w = Math.round(maxW);
  const targetScreen: Rect | undefined = input.targetLocal && input.targetLocal.width > 0 && input.targetLocal.height > 0
    ? {
        x: Math.round(input.viewport.x + input.targetLocal.x),
        y: Math.round(input.viewport.y + input.targetLocal.y),
        width: Math.round(input.targetLocal.width),
        height: Math.round(input.targetLocal.height)
      }
    : undefined;

  const dock = (preferTop = false): PillPlacement => {
    const x = Math.round(clamp(input.viewport.x + (input.viewport.width - w) / 2, input.workArea.x + 8, input.workArea.x + input.workArea.width - w - 8));
    const bottomY = Math.round(clamp(input.viewport.y + input.viewport.height - h - 14, input.workArea.y + 8, input.workArea.y + input.workArea.height - h - 8));
    const topY = Math.round(clamp(input.viewport.y + 14, input.workArea.y + 8, input.workArea.y + input.workArea.height - h - 8));
    const bottomRect = { x, y: bottomY, width: w, height: h };
    if (!preferTop && (!targetScreen || !rectsIntersect(bottomRect, targetScreen))) {
      return { x, y: bottomY, width: w, height: h, mode: 'dock-bottom', targetScreen };
    }
    return { x, y: topY, width: w, height: h, mode: 'dock-top', targetScreen };
  };

  if (!targetScreen || input.viewport.width < 760) {
    const nearBottom = Boolean(targetScreen && targetScreen.y + targetScreen.height > input.viewport.y + input.viewport.height - h - 28);
    return dock(nearBottom);
  }

  const keepOut: Rect = {
    x: targetScreen.x - margin,
    y: targetScreen.y - margin,
    width: targetScreen.width + margin * 2,
    height: targetScreen.height + margin * 2
  };
  const cx = clamp(targetScreen.x + targetScreen.width / 2 - w / 2, input.workArea.x + 8, input.workArea.x + input.workArea.width - w - 8);
  const cy = clamp(targetScreen.y + targetScreen.height / 2 - h / 2, input.workArea.y + 8, input.workArea.y + input.workArea.height - h - 8);
  const candidates: Array<{ mode: PillPlacement['mode']; rect: Rect }> = [
    { mode: 'below', rect: { x: Math.round(cx), y: Math.round(keepOut.y + keepOut.height), width: w, height: h } },
    { mode: 'above', rect: { x: Math.round(cx), y: Math.round(keepOut.y - h), width: w, height: h } },
    { mode: 'right', rect: { x: Math.round(keepOut.x + keepOut.width), y: Math.round(cy), width: w, height: h } },
    { mode: 'left', rect: { x: Math.round(keepOut.x - w), y: Math.round(cy), width: w, height: h } }
  ];
  for (const c of candidates) {
    if (inside(c.rect, input.workArea) && !rectsIntersect(c.rect, targetScreen)) {
      return { ...c.rect, mode: c.mode, targetScreen };
    }
  }
  const nearBottom = targetScreen.y + targetScreen.height > input.viewport.y + input.viewport.height - h - 28;
  return dock(nearBottom);
}
