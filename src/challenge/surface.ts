import type { Frame } from 'playwright-core';

// The functions up to `relatedField` are serialized into the pages they look at. None names a function inside itself (tsx
// would wrap that in a helper the page does not have, #30); `relatedField` needs `besideField` in scope under its name,
// and `checkPicture` needs `pictureName`.

/**
 * What a person could see of an element, now or after scrolling. Marks a page keeps out of sight say nothing about a
 * check: a closed <details>, a form far left of the page, a box cut down to nothing.
 */
export function visibleSurface(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  const frame = el.matches('iframe,frame');
  const minWidth = frame ? 32 : 3, minHeight = frame ? 24 : 3;
  // The browser's own word: display, visibility, and content that is skipped, as in a closed <details>.
  if (!el.checkVisibility({ visibilityProperty: true })) return false;
  let left = rect.left, top = rect.top, right = rect.right, bottom = rect.bottom;
  if (frame) {
    if (el.clientWidth < minWidth || el.clientHeight < minHeight) return false;
    left = Math.max(0, left); top = Math.max(0, top);
    right = Math.min(innerWidth, right); bottom = Math.min(innerHeight, bottom);
  } else {
    // No scrolling leads to what lies before the start of the document.
    const root = document.scrollingElement ?? document.documentElement;
    const start = getComputedStyle(root).direction === 'rtl' ? root.clientWidth - root.scrollWidth : 0;
    left = Math.max(left, start - scrollX); top = Math.max(top, -scrollY);
  }
  let opacity = 1;
  for (let p: Element | null = el; p; p = p.parentElement || (p.parentNode instanceof ShadowRoot ? p.parentNode.host : null)) {
    const style = getComputedStyle(p);
    opacity *= Number(style.opacity);
    if (opacity <= 0.05) return false;
    const box = p.getBoundingClientRect();
    // clip: rect(top, right, bottom, left), from the box's own corner; clip-path: inset(top right bottom left).
    const cut = /^(?:absolute|fixed)$/.test(style.position) ? /^rect\((.+)\)$/.exec(style.clip) : null;
    if (cut) {
      const [t, r, b, l] = cut[1]!.split(/[\s,]+/).map(parseFloat);
      if (r! >= 0) right = Math.min(right, box.left + r!);
      if (b! >= 0) bottom = Math.min(bottom, box.top + b!);
      if (l! >= 0) left = Math.max(left, box.left + l!);
      if (t! >= 0) top = Math.max(top, box.top + t!);
    }
    const inset = /^inset\(([^)]*?)(?: round .*)?\)$/.exec(style.clipPath);
    if (inset) {
      const sides = inset[1]!.trim().split(/\s+/);
      const [t, r, b, l] = [box.height, box.width, box.height, box.width].map((size, i) => {
        const side = sides[i] ?? sides[i - 2] ?? sides[0]!;
        return (parseFloat(side) || 0) * (side.endsWith('%') ? size / 100 : 1);
      });
      top = Math.max(top, box.top + t!); right = Math.min(right, box.right - r!);
      bottom = Math.min(bottom, box.bottom - b!); left = Math.max(left, box.left + l!);
    }
    if (p !== el) {
      if (style.overflowX !== 'visible') { left = Math.max(left, box.left); right = Math.min(right, box.right); }
      if (style.overflowY !== 'visible') { top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom); }
    }
    if (right - left < minWidth || bottom - top < minHeight) return false;
  }
  return true;
}

/** A picture that calls itself a check. */
export function pictureName(img: HTMLImageElement): boolean {
  // The body of a data URL is the picture itself: any five letters turn up in it sooner or later.
  const src = /^(?:data|blob):/i.test(img.src) ? '' : img.src;
  return /captcha|seccode|kaptcha|checkcode|vcode|\u9a8c\u8bc1\u7801/i.test([src, img.alt, img.id, img.getAttribute('class') ?? ''].join(' '));
}

/** The same with room for characters in a row; an icon beside a field is square. */
export function checkPicture(img: HTMLImageElement): boolean {
  const { width, height } = img.getBoundingClientRect();
  return width >= 30 && height >= 14 && (width >= 50 || width >= height * 1.25) && pictureName(img);
}

/** The picture is within three lines of the field, whichever way: that is where an answer to it is typed. */
export function besideField(input: Element, image: Element): boolean {
  const a = input.getBoundingClientRect(), b = image.getBoundingClientRect(), room = 3 * a.height;
  return b.left - a.right <= room && a.left - b.right <= room && b.top - a.bottom <= room && a.top - b.bottom <= room;
}

/** Only associate visual proof and an input in the same form, or, without one, beside each other or in one small group. */
export function relatedField(input: HTMLInputElement | HTMLTextAreaElement, image: Element): boolean {
  if (input.matches('input[type="password" i],[autocomplete~="one-time-code" i],[autocomplete~="username" i]')) return false;
  const form = image.closest('form');
  if (input.form || form) return input.form === form;
  const group = input.parentElement;
  return besideField(input, image) || (!!group && group !== document.body && group.contains(image));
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
