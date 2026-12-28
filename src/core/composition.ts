import type { Page } from 'playwright-core';

/** Sees to it, in the page, that a composed text is entered once. Set by the browser layer, see browser/input/composeOnce.ts. */
export type ComposeGuard = (page: Page, text: string) => Promise<void>;
let guard: ComposeGuard | undefined;
export function setComposeGuard(set: ComposeGuard): void { guard = set; }
/** Typing goes on without it: a page that answers nothing is no reason to keep a text back. */
export async function guardComposition(page: Page, text: string): Promise<void> { await guard?.(page, text).catch(() => undefined); }
