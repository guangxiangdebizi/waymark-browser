import type { Page } from 'playwright-core';

/** Enough lines for the menus of any site, and no more than that of a page whose whole text stands in a header. */
const LINES = 1500;
/**
 * What belongs to the frame of a page and not to what it says, by the page's own landmarks, so in any language (#233).
 * The heading of an article is what it says; the same element around the whole page is not.
 */
const FRAME = 'nav,header,footer,[role=navigation],[role=banner],[role=contentinfo],[role=search],[role=dialog],dialog', SAID = 'article,main,[role=main]', MENU = 'nav,[role=navigation]';

/** Browser-side `furniture(el)`: it is part of that frame. */
export const FURNITURE_SOURCE = `
    const furniture = el => el.matches('${FRAME}') && (!el.closest('${SAID}') || el.matches('${MENU}'));`;

/** The lines of text of that frame: navigation, header, footer, search, a banner over it and the "skip to content" links before it. */
export async function readFurniture(page: Page): Promise<string[]> {
  return await page.evaluate(({ most, frame, said, menu }) => {
    const own = [...document.querySelectorAll<HTMLElement>(frame)].filter(el => !el.closest(said) || el.matches(menu));
    const skips = [...document.querySelectorAll<HTMLElement>('a[href^="#"]')].slice(0, 3);
    const lines = new Set<string>();
    for (const el of [...own, ...skips]) for (const line of String(el.innerText || '').split('\n')) {
      const text = line.replace(/\s+/g, ' ').trim();
      if (text && lines.size < most) lines.add(text.slice(0, 300));
    }
    return [...lines];
  }, { most: LINES, frame: FRAME, said: SAID, menu: MENU });
}
