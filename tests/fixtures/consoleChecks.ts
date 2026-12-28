import type { Page } from 'playwright-core';

/**
 * Text of the page as it is drawn (#240): words that stand out too little from what is behind them (less than 4.5:1),
 * and paragraphs that run wider than one can read (`--read`). Letters that fill a picture have their name beside them,
 * and what is switched off is meant to stand back.
 */
export async function reading(page: Page): Promise<{ faint: string[]; long: string[] }> {
  return await page.evaluate(() => {
    const ink = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!, known = new Map<string, number[]>();
    const rgba = (colour: string) => {
      const have = known.get(colour);
      if (have) return have;
      ink.clearRect(0, 0, 1, 1); ink.fillStyle = colour; ink.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ink.getImageData(0, 0, 1, 1).data, value = [r, g, b, a / 255];
      known.set(colour, value);
      return value;
    };
    const over = (top: number[], under: number[], see = 1) => { const a = top[3] * see; return [0, 1, 2].map(i => top[i] * a + under[i] * (1 - a)).concat(1); };
    const light = (c: number[]) => { const [r, g, b] = c.map(v => v / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const behind = (el: Element): number[] => {
      const up: Element[] = [];
      for (let at: Element | null = el; at; at = at.parentElement) up.push(at);
      return up.reverse().reduce((under, at) => over(rgba(getComputedStyle(at).backgroundColor), under), rgba(getComputedStyle(document.body).backgroundColor));
    };
    const faint = new Set<string>(), long = new Set<string>(), read = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--read'));
    const words = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = words.nextNode(); node; node = words.nextNode()) {
      const text = node.textContent!.trim(), el = node.parentElement!;
      if (!text || el.closest('script,style,.cl-av,.site-av,.ac-dot,.logo,.sr,:disabled,option,[data-elapsed]:empty') || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const style = getComputedStyle(el), size = parseFloat(style.fontSize), under = behind(el);
      let see = 1;
      for (let at: Element | null = el; at; at = at.parentElement) see *= Number(getComputedStyle(at).opacity);
      const drawn = over(rgba(el instanceof SVGElement ? style.fill : style.color), under, see), [a, b] = [light(drawn), light(under)].sort((x, y) => y - x), ratio = (a + 0.05) / (b + 0.05);
      if (ratio < (size >= 24 || size >= 18.6 && Number(style.fontWeight) >= 700 ? 3 : 4.5)) faint.add(`"${text.slice(0, 24)}" ${ratio.toFixed(2)}:1 at ${size}px in ${el.localName}.${el.getAttribute('class') ?? ''}`);
      const block = el.closest('p,li,dd'), box = block?.getBoundingClientRect();
      if (block && box && block.contains(node) && text.length > 60 && box.width > read + 1 && box.height > 2 * parseFloat(style.lineHeight)) long.add(`"${text.slice(0, 24)}" ${Math.round(box.width)} px`);
    }
    return { faint: [...faint].slice(0, 8), long: [...long].slice(0, 4) };
  });
}
