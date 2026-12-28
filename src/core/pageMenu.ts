/**
 * The desktop window answers a right click that a page leaves alone with its own native menu. That menu is for a
 * person: an agent cannot see or use it, and it would open in front of whoever is at the screen. While an agent's
 * secondary click is under way in a tab, and for a moment after it, the window keeps the menu closed there (#157).
 */
const AFTER_CLICK_MS = 500;
const held = new Map<number, number>();

/** `tab` is the window's own tab id. Returns the release, which lets the menu open again shortly afterwards. */
export function holdPageMenu(tab: number | undefined): () => void {
  if (tab === undefined) return () => undefined;
  held.set(tab, Infinity);
  return () => { held.set(tab, Date.now() + AFTER_CLICK_MS); };
}

export function pageMenuHeld(tab: number): boolean {
  const until = held.get(tab);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  held.delete(tab);
  return false;
}
