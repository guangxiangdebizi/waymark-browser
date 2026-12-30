import type { DevicePersona } from './PersonaCatalog.js';
import { placeOverrides } from './PersonaInjector.js';

export const LOCALE_METHOD = 'Emulation.setLocaleOverride';
/** The locale a persona says it with; undefined where it leaves the computer's. */
export const localeOf = (persona: DevicePersona | undefined): string | undefined => persona && placeOverrides(persona).find(([method]) => method === LOCALE_METHOD)?.[1].locale as string | undefined;

/**
 * Chrome has one locale for all pages of a renderer process. It keeps it for the page whose session said it first, takes it
 * along when that page goes to another process, and refuses it to the others ("Another locale override is already in
 * effect"), which show the same as long as that page is there. A tab that a page opens and can still reach begins in the
 * process of that page and was one of the others: gone on to another site, its first scripts and its workers saw the
 * computer's locale (#509). So the page in use holds it, a new one before its first address, and whoever held it lets go in
 * the same moment. For that moment, a few milliseconds, the other page shows the computer's.
 */
export class LocaleHolder<Page> {
  private readonly holding = new Set<Page>();

  constructor(private readonly tell: (page: Page, locale: string | undefined) => Promise<unknown>) {}

  /** The browser took what the session of a page has said. */
  took(page: Page, locale: unknown): void { if (locale) this.holding.add(page); else this.holding.delete(page); }
  gone(page: Page): void { this.holding.delete(page); }

  /** Whoever holds it among those `beside` lets go. True: `page` can take it now. */
  freeFor(page: Page, beside: Iterable<Page>): boolean {
    const others = this.holding.has(page) ? [] : [...beside].filter(other => other !== page && this.holding.has(other));
    for (const other of others) { this.holding.delete(other); void this.tell(other, undefined).catch(() => undefined); }
    return others.length > 0;
  }

  /** `page` is in use: it holds the locale from now on. */
  give(page: Page, locale: string | undefined, beside: Iterable<Page>): void {
    if (locale && this.freeFor(page, beside)) void this.tell(page, locale).catch(() => undefined);
  }
}
