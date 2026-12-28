import { join } from 'node:path';
import type { Page } from 'playwright-core';

/**
 * Looks at a page of the console as a person has it: a picture, and what is wrong with it. Nothing runs out of the window,
 * nothing a finger hits is too small, and in English no Chinese is left.
 */
export function consoleLook(out: string, problems: string[]) {
  return async (page: Page, name: string, english: boolean, phone: boolean, fullPage = true): Promise<void> => {
    await page.screenshot({ path: join(out, `${name}.png`), fullPage });
    const seen = await page.evaluate(({ phone }) => {
      const shown = (el: Element) => (el as HTMLElement).checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      const outside = [...document.querySelectorAll('body *')].filter(el => {
        if (!shown(el) || el.closest('pre,.sr-only,svg')) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.right <= innerWidth + 1) return false;
        for (let up = el.parentElement; up; up = up.parentElement) if (/auto|scroll|hidden|clip/.test(getComputedStyle(up).overflowX) && up !== document.body && up !== document.documentElement) return false;
        return true;
      }).map(el => `${el.localName}.${el.className}`);
      const small = !phone ? [] : [...document.querySelectorAll('button,select,input:not([type=checkbox]):not([type=radio]),a.btn,summary,.rc-dl a')].filter(shown).map(el => ({ el, r: el.getBoundingClientRect() })).filter(({ r }) => r.width && (r.height < 43.5 || r.width < 43.5)).map(({ el, r }) => `${el.localName}.${el.className} "${(el.textContent ?? '').trim().slice(0, 24)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
      // What a site or a person wrote (names, titles) is data, marked translate="no": only Waymark's own words count.
      const data = [...document.querySelectorAll('[translate=no]')].map(el => (el as HTMLElement).innerText);
      return { wide: document.documentElement.scrollWidth > innerWidth + 1, outside: [...new Set(outside)].slice(0, 5), small: [...new Set(small)].slice(0, 12), text: data.reduce((text, part) => text.replace(part, ''), document.body.innerText) };
    }, { phone });
    if (seen.wide || seen.outside.length) problems.push(`${name}: runs out of the window: ${seen.outside.join(', ')}`);
    if (seen.small.length) problems.push(`${name}: too small for a finger: ${seen.small.join('; ')}`);
    if (english && /[\u4e00-\u9fff]/.test(seen.text)) problems.push(`${name}: Chinese in English: ${seen.text.split('\n').filter(line => /[\u4e00-\u9fff]/.test(line)).slice(0, 4).join(' | ')}`);
  };
}
