import type { Frame } from 'playwright-core';

// Serialized into both the top-document probe and the frame owner's own document.
export function visibleSurface(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  const frame = el.matches('iframe,frame');
  const minWidth = frame ? 32 : 3, minHeight = frame ? 24 : 3;
  let left = rect.left, top = rect.top, right = rect.right, bottom = rect.bottom;
  if (frame) {
    if (el.clientWidth < minWidth || el.clientHeight < minHeight) return false;
    left = Math.max(0, left); top = Math.max(0, top);
    right = Math.min(innerWidth, right); bottom = Math.min(innerHeight, bottom);
  }
  if (right - left < minWidth || bottom - top < minHeight) return false;
  if (getComputedStyle(el).visibility !== 'visible') return false;
  let opacity = 1;
  for (let p: Element | null = el; p; p = p.parentElement) {
    const style = getComputedStyle(p);
    opacity *= Number(style.opacity);
    if (opacity <= 0.05 || style.display === 'none' || style.contentVisibility === 'hidden') return false;
    if (p === el || (style.overflowX === 'visible' && style.overflowY === 'visible')) continue;
    const box = p.getBoundingClientRect();
    if (style.overflowX !== 'visible') { left = Math.max(left, box.left); right = Math.min(right, box.right); }
    if (style.overflowY !== 'visible') { top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom); }
    if (right - left < minWidth || bottom - top < minHeight) return false;
  }
  return true;
}

// Only associate visual proof and an input in the same form or local unowned group.
export function relatedField(input: HTMLInputElement | HTMLTextAreaElement, image: Element): boolean {
  if (input.matches('input[type="password" i],[autocomplete~="one-time-code" i],[autocomplete~="username" i]')) return false;
  const form = image.closest('form');
  if (input.form || form) return input.form === form;
  return !!input.parentElement?.contains(image);
}

export function frameVisibility(main: Frame) {
  const checks = new Map<Frame, Promise<boolean>>();
  async function check(frame: Frame): Promise<boolean> {
    if (frame === main) return true;
    const parent = frame.parentFrame();
    if (!parent || frame.isDetached() || !await visible(parent)) return false;
    const owner = await frame.frameElement();
    try { return await owner.evaluate(visibleSurface); }
    finally { await owner.dispose(); }
  }
  function visible(frame: Frame): Promise<boolean> {
    if (!checks.has(frame)) checks.set(frame, check(frame));
    return checks.get(frame)!;
  }
  return visible;
}
