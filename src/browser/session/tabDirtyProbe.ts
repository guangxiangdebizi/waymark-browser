import type { Frame, Page } from 'playwright-core';
import type { TaskStorePort } from '../../core/taskPorts.js';

export interface DirtyCheckState {
  pinnedPages: ReadonlyMap<number, string>; shellIds: ReadonlyMap<number, number>; activePage: number; pages: ReadonlyMap<number, Page>;
  driver?: { activeShellTab?(): number | undefined; windowState?(): Promise<{ shown: boolean }> };
}

export const DIRTY_PROBE_TIMEOUT_MS = 400;

/** Renew a task's activity timestamp when another task legitimately reads or writes its tab (#93). */
export function touchTask(tasks: TaskStorePort | undefined, taskId: string | undefined): void {
  if (!taskId || !tasks) return;
  (tasks as TaskStorePort & { touch?: (id: string, step?: string) => void }).touch?.(taskId);
}

/** In-page read-only probe for unsaved draft state (file inputs, dirty form fields, non-empty editors, beforeunload). */
function probeDomDirty({ strict, budget }: { strict: boolean; budget: number }): boolean {
  if (typeof window.onbeforeunload === 'function') return true;
  const roots: Array<Document | ShadowRoot> = [document];
  const deadline = performance.now() + budget;
  while (roots.length) {
    // An unfinished tree is unknown, not clean. Stop the in-page work as well as timing out the caller.
    if (performance.now() >= deadline) return strict;
    const root = roots.pop()!;
    for (const el of root.querySelectorAll('input,textarea,select,[contenteditable]')) {
      if (el instanceof HTMLInputElement) {
        const type = (el.type || 'text').toLowerCase();
        if (type === 'file') { if (el.files && el.files.length > 0) return true; }
        else if (type === 'checkbox' || type === 'radio') { if (el.checked !== el.defaultChecked) return true; }
        else if (type !== 'hidden' && type !== 'button' && type !== 'submit' && type !== 'reset' && type !== 'image') {
          if (el.value === el.defaultValue) continue;
          if (!strict) {
            if (el.value.trim().length > 0) return true;
            continue;
          }
          // Clearing a field is an edit. Compare against the browser's initial value, not a raw
          // attribute. Set type last so a range starts at the midpoint of its actual bounds.
          const initial = document.createElement('input');
          for (const key of ['min', 'max', 'step', 'multiple', 'value', 'type']) {
            const value = el.getAttribute(key);
            if (value !== null) initial.setAttribute(key, value);
          }
          if (el.value !== initial.value) return true;
        }
      } else if (el instanceof HTMLTextAreaElement) {
        if (el.value !== el.defaultValue && (strict || el.value.trim().length > 0)) return true;
      } else if (el instanceof HTMLSelectElement) {
        // Where the page marks no option, a list that shows one stands on its first usable one: nobody chose that (#395).
        const options = [...el.options], marked = options.some(option => option.defaultSelected);
        const first = marked || el.multiple || el.size > 1 ? undefined : options.find(option => !option.disabled && !(option.parentElement instanceof HTMLOptGroupElement && option.parentElement.disabled));
        // Of several marked ones such a list takes the last.
        const last = marked && !el.multiple ? options.findLast(option => option.defaultSelected) : undefined;
        for (const option of options) if (option.selected !== (marked ? el.multiple ? option.defaultSelected : option === last : option === first)) return true;
      } else if (el instanceof HTMLElement && el.isContentEditable && !el.parentElement?.isContentEditable) {
        if ((el.textContent ?? '').trim().length > 0) return true;
      }
    }
    for (const host of root.querySelectorAll('*')) {
      const sr = (host as HTMLElement).shadowRoot;
      if (sr) roots.push(sr);
    }
  }
  return false;
}

/**
 * Bounded (400 ms, or what the caller can wait) read-only dirty probe across the page and up to 5 live child frames (#75, #93). With `unknown`
 * true every frame is asked, and one that fails or does not answer in time counts as dirty (#100).
 */
export async function probePageDirty(page: Page, timeoutMs = DIRTY_PROBE_TIMEOUT_MS, unknown = false): Promise<boolean> {
  if (page.isClosed()) return false;
  if (typeof page.evaluate !== 'function') return unknown;
  const budget = Math.max(10, timeoutMs);
  const targets: Array<{ evaluate: Frame['evaluate'] }> = typeof page.frames === 'function'
    ? page.frames().filter(frame => !frame.isDetached()).slice(0, unknown ? undefined : 5)
    : [page];
  if (!targets.length) targets.push(page);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(unknown), budget); timer.unref?.(); });
  const probe = Promise.all(targets.map(target => target.evaluate(probeDomDirty, { strict: unknown, budget }).catch(() => unknown))).then(flags => flags.some(Boolean));
  try { return await Promise.race([probe, timeout]); }
  finally { if (timer) clearTimeout(timer); }
}

/** Open tabs holding input the site has not saved: closing the browser would lose it. */
export async function dirtyTabs(s: Pick<DirtyCheckState, 'pages'>, unknown = false): Promise<number[]> {
  const checks = await Promise.all([...s.pages].map(async ([id, page]) => !page.isClosed() && await probePageDirty(page, DIRTY_PROBE_TIMEOUT_MS, unknown) ? id : 0));
  return checks.filter(Boolean);
}

/** True when a tab must be spared from automatic tidy closing (pinned, foreground-viewed, or holding unsaved drafts). */
export async function isTabProtectedFromTidy(s: DirtyCheckState, id: number, timeoutMs = DIRTY_PROBE_TIMEOUT_MS): Promise<boolean> {
  if (s.pinnedPages.has(id)) return true;
  if (s.driver) {
    const shownShell = s.driver.activeShellTab?.();
    const isActive = shownShell !== undefined
      ? s.shellIds.get(id) === shownShell
      : Boolean(s.driver.windowState && id === s.activePage);
    if (isActive) {
      const win = await s.driver.windowState?.().catch(() => undefined);
      if (!win || win.shown) return true;
    }
  }
  const page = s.pages.get(id);
  return page && !page.isClosed() ? await probePageDirty(page, timeoutMs) : false;
}
