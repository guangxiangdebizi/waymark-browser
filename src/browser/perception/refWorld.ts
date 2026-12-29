import { selectors, type BrowserContext, type Frame, type Locator, type Page } from 'playwright-core';
import { framePool } from '../protocol/framePool.js';
import { CAPTURE_SOURCE, type Captured, type Clip } from './captureScript.js';
import { REFS, REGISTRY_SOURCE } from './refRegistrySource.js';
export { HEARD_EVENT, REF_SOURCE, REGISTRY_SOURCE } from './refRegistrySource.js';

/**
 * Where refs live (#103): an isolated world of each document, the one Playwright's own locators work in. The page can
 * see neither the names nor the numbers: no attribute is written and no global added. The world goes with its
 * document, so a ref can never mean an element of another one (#74).
 *
 * Playwright offers one public way into that world, a selector engine that is a content script. This engine answers
 * three kinds of question: `ref:e12` is the element, `capture:` runs the installed snapshot program with just its
 * arguments, and `run:<script>` runs another script. The last two return
 * its result as the text of an element that never enters the page. It works the same in every engine and frame.
 */
const ENGINE = `{
  queryAll(root, body) {
    if (body === 'prepare') return [];
    const at = body.indexOf(':'), rest = body.slice(at + 1);
    if (body.slice(0, at) === 'ref') {
      const el = ${REFS} && ${REFS}.at.get(rest)?.deref();
      return el && el.isConnected ? [el] : [];
    }
    const note = document.createElement('i');
    let answer;
    try {
      const decoded = decodeURIComponent(rest);
      answer = { value: body.startsWith('capture:') ? (${CAPTURE_SOURCE})(...JSON.parse(decoded)) : (0, eval)(decoded) };
    } catch (error) { answer = { error: String(error) }; }
    note.textContent = JSON.stringify(answer);
    return [note];
  },
  query(root, body) { return this.queryAll(root, body)[0]; }
}`;

/**
 * A browser context learns an engine only while it is connected, and a name can be given once, so each context has its
 * own. This has to happen before anything locates an element in its pages: a document keeps the engines it was given.
 */
const engines = new WeakMap<BrowserContext, Promise<string>>(), names = new WeakMap<BrowserContext, string>();
let made = 0;

export function openRefWorld(context: BrowserContext): Promise<string> {
  let engine = engines.get(context);
  if (!engine) {
    engine = register();
    engines.set(context, engine);
    engine.then(name => names.set(context, name), () => engines.delete(context));
  }
  return engine;
}

async function register(): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const name = `waymark${++made}`;
    // Every connected context is told, and one that is just closing refuses for all of them.
    try { await selectors.register(name, ENGINE, { contentScript: true }); return name; }
    catch (error) { if (attempt === 2) throw error; }
  }
}

const contextOf = (where: Page | Frame) => ('page' in where ? where.page() : where).context();

/** A locator installs Playwright's selector engines once per document. Do no DOM walk or capture here. */
export async function prepareRefWorld(page: Page): Promise<void> {
  const name = names.get(page.context());
  if (!name || !/^https?:/i.test(page.url())) return;
  let replaced = false;
  const moved = (frame: Frame) => { if (frame === page.mainFrame()) replaced = true; };
  page.on('framenavigated', moved);
  try {
    // DOMContentLoaded can precede the first async script. Only this optional work waits for load.
    await page.waitForLoadState('load', { timeout: 5000 });
    await new Promise<void>(resolve => setImmediate(resolve));
  } finally { page.off('framenavigated', moved); }
  if (replaced || page.isClosed()) return;
  await Promise.all([page.locator(`${name}=prepare`).count(), framePool.prepareMainFrame(page)]);
}

/** The element a ref was given to: that node or none. The context is known, because a snapshot has given out the ref. */
export function refLocator(where: Page | Frame, ref: string): Locator {
  const name = names.get(contextOf(where));
  if (!name) throw new Error('No snapshot has been taken in this browser yet.');
  return where.locator(`${name}=ref:${ref}`);
}

/** The refs whose elements are still in the document. */
export const LIVE_REFS_SOURCE = `(() => {${REGISTRY_SOURCE}
    return Array.from(registry.at).filter(([, held]) => held.deref()?.isConnected).map(([ref]) => ref);
  })()`;

/** One script (an expression) in the world the refs live in. It must be synchronous. */
export async function evalInRefWorld<T>(where: Page | Frame, expression: string, timeoutMs = 5000): Promise<T> {
  return run<T>(where, 'run', expression, timeoutMs);
}

export function captureInRefWorld(where: Page | Frame, after: number, clip: Clip | undefined, timeoutMs: number, fresh = false) {
  return run<Captured>(where, 'capture', JSON.stringify([after, clip, fresh]), timeoutMs);
}

async function run<T>(where: Page | Frame, operation: 'run' | 'capture', expression: string, timeoutMs: number): Promise<T> {
  const name = await openRefWorld(contextOf(where));
  let text: string | null;
  try { text = await where.locator(`${name}=${operation}:${encodeURIComponent(expression)}`).textContent({ timeout: timeoutMs }); }
  catch (error) {
    // Playwright quotes the selector, and that is the whole script.
    const said = (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 200);
    throw Object.assign(new Error(`The page did not answer a look at its elements: ${said}`), { name: error instanceof Error ? error.name : 'Error' });
  }
  const answer = JSON.parse(text ?? '{}') as { value?: T; error?: string };
  if (answer.error) throw new Error(answer.error);
  return answer.value as T;
}
