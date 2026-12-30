/** What a browser opens by itself. Every other scheme belongs to a program of the computer. */
export const WEB_SCHEMES = /^(?:https?|wss?|about|blob|data|file|filesystem|javascript|chrome(?:-extension|-untrusted)?|devtools|view-source):/i;

/** The address when only a program could open it (`mailto:`, `tel:`, `intent:`), and undefined for one of the web. */
export function appAddress(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (!WEB_SCHEMES.test(parsed.protocol)) return parsed.href;
  } catch { /* Relative or invalid URLs cannot name a program. */ }
  return undefined;
}

/**
 * Tabs of the desktop window that an agent's input is on its way to. The window hears of every press in a tab and cannot
 * tell whose it is, and a link may start a program for a person only (#497).
 */
const pressed = new Map<number, number>();

/** `tab` is the window's own tab id. Returns the release. */
export function agentPresses(tab: number | undefined): () => void {
  if (tab === undefined) return () => undefined;
  pressed.set(tab, (pressed.get(tab) ?? 0) + 1);
  return () => {
    const left = pressed.get(tab)! - 1;
    if (left) pressed.set(tab, left); else pressed.delete(tab);
  };
}
export const agentPressing = (tab: number): boolean => pressed.has(tab);
