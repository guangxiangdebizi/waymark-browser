import type { CDPSession, Page } from 'playwright-core';
import { limitMs } from '../../core/deadline.js';
import { noteAppLink } from '../session/appLinks.js';

/**
 * The windows a page opens, known before they are tabs (#182). A tab is reported only once its site has answered, which
 * can take longer than an act looks for one. Chromium announces a window while the click is still being handled, and has
 * a target for it from then on. A window that it blocks is announced too and gets no target, so targets are looked at.
 * An earlier request to open an external app can leave a target that never becomes a tab (#518).
 */
interface Watch { announced: number; children: () => Promise<string[] | undefined> }
const watches = new WeakMap<Page, Promise<Watch | undefined>>();

const fileWindows = new WeakSet<Page>();
/** What an agent is told of a page that asked the system for a file, or a place for one, without a file input. */
const FILE_WINDOW = { answered: 'cancelled', note: 'The page asked for a file window of the File System Access API (showSaveFilePicker, showOpenFilePicker or showDirectoryPicker). No program can fill that in, so it was answered as cancelled: no file was saved or opened. To get data out, look for another export on the page or read it; to give the page a file, use a control with a file input.' } as const;
/** Whether the page has asked for one since a reply last said so. */
export const fileWindowNotice = (page: Page | undefined): { fileWindow?: typeof FILE_WINDOW } => page && fileWindows.delete(page) ? { fileWindow: FILE_WINDOW } : {};

/** Only these can open a window; the others do not pay for the question. */
const OPENS = new Set(['click', 'press']);
/** A page that shows a dialog answers late. The act does not wait for that; later ones have the answer. */
const ANSWER_MS = 1000;
/** How long the site of a new tab may take to answer. */
const OPENING_MS = 3000;

/** The desktop window makes the tabs its pages open itself, so Chromium knows no opener for them; the window does. */
export interface WindowTabs {
  /** How many tabs this one has opened; undefined when it is not one of the window's own. */
  childrenOf(page: Page): Promise<number | undefined>;
  isChild(tab: Page, of: Page): Promise<boolean>;
}

export interface WindowWatch {
  /** The desktop counts all its children. External browsers need target IDs only for tabs new to this action. */
  arrived(tabs: () => Iterable<Page>, targetOf: (tab: Page, onlyNew: boolean) => Promise<string | undefined>, own?: WindowTabs): Promise<void>;
}

/** Call it before the input. undefined: this act opens no window, or the browser does not say. */
export async function watchWindows(page: Page, kind: string): Promise<WindowWatch | undefined> {
  if (!OPENS.has(kind)) return undefined;
  let pending = watches.get(page);
  if (!pending) watches.set(page, pending = watch(page));
  const seen = await soon(pending);
  if (!seen) return undefined;
  const baseline = await soon(seen.children());
  const earlier = new Set(baseline), before = seen.announced;
  return {
    async arrived(tabs, targetOf, own) {
      if (seen.announced === before) return;
      const each = async <T>(ask: (tab: Page) => Promise<T>) => await Promise.all([...tabs()].map(tab => ask(tab).catch(() => undefined)));
      const ownTab = await own?.childrenOf(page).catch(() => undefined) !== undefined;
      // Asked again each time: a tab that was opened for a file closes by itself and is not waited for.
      const coming = async () => {
        if (ownTab) {
          const here = await each(tab => own!.isChild(tab, page));
          return here.filter(Boolean).length < (await own!.childrenOf(page).catch(() => 0) ?? 0);
        }
        const targets = await soon(seen.children());
        if (!targets?.some(id => !earlier.has(id))) return false;
        // Without an initial snapshot we must also account for tabs that were already open.
        const here = new Set(await soon(each(tab => targetOf(tab, baseline !== undefined))));
        return targets.some(id => !earlier.has(id) && !here.has(id));
      };
      for (const end = Date.now() + limitMs(OPENING_MS); Date.now() < end && await coming();) await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
}

async function watch(page: Page): Promise<Watch | undefined> {
  try {
    const session = await page.context().newCDPSession(page);
    const seen: Watch = { announced: 0, children: () => childrenOf(session) };
    session.on('Page.windowOpen', ({ url }) => { if (!noteAppLink(page, url)) seen.announced++; });
    // A file input is named in the event; Playwright hands that window over.
    session.on('Page.fileChooserOpened', ({ backendNodeId }) => { if (!backendNodeId) fileWindows.add(page); });
    session.on('close', () => { watches.delete(page); });
    await session.send('Page.enable', { enableFileChooserOpenedEvent: true });
    return seen;
  } catch { return undefined; } // not Chromium, or the page is gone
}

/** The targets of the tabs that this one opened, those that wait for their site included. */
async function childrenOf(session: CDPSession): Promise<string[] | undefined> {
  try {
    const [{ targetInfo }, { targetInfos }] = await Promise.all([session.send('Target.getTargetInfo'), session.send('Target.getTargets')]);
    return targetInfos.filter(target => target.type === 'page' && target.openerId === targetInfo.targetId).map(target => target.targetId);
  } catch { return undefined; }
}

async function soon<T>(work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), limitMs(ANSWER_MS)); })]); }
  finally { clearTimeout(timer); }
}
