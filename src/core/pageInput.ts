import type { Page } from 'playwright-core';
import { WaymarkError } from '../errors.js';

/** What a page is operated with, from the device of its profile (#181). Planners plan for it, and executors refuse another. */
export type PageInput = 'mouse' | 'touch';
const inputs = new WeakMap<Page, PageInput>();
export function setPageInput(page: Page, input: PageInput): void { inputs.set(page, input); }
export function pageInput(page: Page): PageInput { return inputs.get(page) ?? 'mouse'; }

/** A mouse on a phone, or a finger on a computer without a touchscreen, is what no device does. */
export function assertInput(page: Page, wanted: PageInput): void {
  if (pageInput(page) === wanted) return;
  throw new WaymarkError('UNSUPPORTED', wanted === 'mouse' ? 'This page is a phone and takes a finger, not a mouse. Tap, swipe or type instead.' : 'This page is a computer with a mouse and takes no finger.', { input: pageInput(page) });
}
