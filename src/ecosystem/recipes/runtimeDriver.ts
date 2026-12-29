import { readFileSync } from 'node:fs';
import type { Page, Response } from 'playwright-core';
import type { BrowserRuntime } from '../../browser/BrowserRuntime.js';
import { exitsOf } from '../../browser/network/exits.js';
import { stillStands } from '../../browser/perception/readOutcome.js';
import { holdProfile } from '../../browser/hygiene/runHolds.js';
import { whileAnswering } from '../../browser/session/answering.js';
import { callSignal } from '../../core/callSignal.js';
import type { TargetWay } from '../../core/plaza/sitePack.js';
import { WaymarkError } from '../../errors.js';
import { openedIn } from '../../schedules/browser.js';
import { oneCountry } from '../../schedules/context.js';
import type { AutomationRunner } from '../runner.js';
import type { ActKind, ElementState, RecipeDriver, RecipePage, RowsRead, RowsSpec } from './driver.js';

/**
 * The recipe driver on the real browser. Every action goes through the runtime's act, upload and navigate, so the
 * humanised input, the safety gate, evidence screenshots, the upload allowlist and redaction apply to a recipe as they
 * do to an agent. Only looking (whether an element is there, enabled or checked, and the rows of a list) reads the page
 * directly, and that changes nothing. Each act also passes the one runner's guardrails (src/ecosystem/runner.ts): the
 * profile's breaker and hourly write cap before it, the content check for a text that the recipe calls one, and the risk
 * check after it and after each page.
 */

/** The part of the one runner a recipe's steps go through. */
export type RecipeGuard = Pick<AutomationRunner, 'guardWrite' | 'guardAfter'>;

const STATE_PATH = /^[A-Za-z_$][\w$]*(?:\.[\w$]+)*$/;
/** A page has this long for a look at it where the step does not say, and for a picture, which is only evidence. */
const LOOK_MS = 15_000, PICTURE_MS = 5000;

/** A pack's way to find something, as the act primitive's query; a label is the accessible name. */
const query = (way: TargetWay) => ({ ...(way.selector ? { selector: way.selector } : {}), ...(way.text ? { text: way.text } : {}), ...(way.role ? { role: way.role } : {}),
  ...(way.name ?? way.label ? { name: way.name ?? way.label } : {}), ...(way.exact !== undefined ? { exact: way.exact } : {}) });

function locate(page: Page, way: TargetWay) {
  const exact = way.exact ?? true;
  if (way.selector) return page.locator(way.selector).first();
  if (way.role) return page.getByRole(way.role as Parameters<Page['getByRole']>[0], way.name ?? way.label ? { name: way.name ?? way.label, exact } : {}).first();
  if (way.label) return page.getByLabel(way.label, { exact }).first();
  if (way.name) return page.getByLabel(way.name, { exact }).first();
  return page.getByText(way.text!, { exact }).first();
}

const quietly = async <T>(work: () => Promise<T>): Promise<T | undefined> => { try { return await work(); } catch { return undefined; } };

class RuntimePage implements RecipePage {
  constructor(private readonly runtime: BrowserRuntime, readonly id: number, private readonly profile: string, private readonly guard?: RecipeGuard) {}

  private page(): Promise<Page> { return this.runtime.getPage(this.id); }

  /**
   * Work on the page that has no limit of its own: Playwright waits for ever for a page that is busy, or that goes on to an
   * address which does not answer (#284). It ends with the time of its step, and when the run is stopped.
   */
  private async within<T>(timeoutMs: number, work: (page: Page) => Promise<T>): Promise<T> {
    const page = await this.page(), left = Math.max(1000, timeoutMs), until = Date.now() + left;
    return await whileAnswering(page, { signal: callSignal(), documentBy: () => until, silentMs: left }, () => work(page));
  }

  async url(): Promise<string> { return (await this.page()).url(); }

  navigate(url: string, timeoutMs: number) { return this.go(url, timeoutMs, true); }

  /** A list read leaves refusals to the site's pacer and the pack's refusal rules, so it skips the risk check. */
  private async go(url: string, timeoutMs: number, guarded: boolean) {
    const until = Date.now() + timeoutMs;
    const reached = await this.runtime.navigateAction(this.id, 'url', url, { deadlineMs: timeoutMs }) as { url?: string; final?: string; httpStatus?: number; challenge?: unknown; outcome?: string };
    if (reached.outcome === 'download') throw new WaymarkError('NAVIGATION_FAILED', `${url} is a file, not a page. The run stopped here.`, { reason: 'NAVIGATED_TO_DOWNLOAD' });
    // A challenge is the runner's to report to the site's pacer (it ends the visit); the risk check sees the rest. One that was solved on the way is none (#327).
    const challenge = stillStands(reached.challenge);
    if (guarded && !challenge) await this.guard?.guardAfter(this.profile, { url: reached.final ?? reached.url ?? url, title: await quietly(() => this.within(until - Date.now(), page => page.title())) });
    return { url: reached.final ?? reached.url ?? url, status: reached.httpStatus, challenge };
  }

  async act(kind: ActKind, way: TargetWay | undefined, value: string | undefined, timeoutMs: number, content = false) {
    if (kind === 'check') {
      if ((await this.probe(way!, timeoutMs)).checked) return;
      kind = 'click';
    }
    const writes = kind !== 'hover', url = await this.url();
    if (writes) await this.guard?.guardWrite(this.profile, { kind, url, ...(content && value ? { content: { text: value, field: way!.name ?? way!.label ?? way!.text ?? way!.selector ?? '' } } : {}) });
    if (kind === 'press') await this.runtime.act({ page: this.id, kind: 'press', key: value, ...(way ? { find: query(way) } : {}), deadlineMs: timeoutMs } as never);
    else await this.runtime.act({ page: this.id, kind, find: query(way!), ...(value !== undefined ? { value } : {}), deadlineMs: timeoutMs } as never);
    await this.guard?.guardAfter(this.profile, { url: await this.url() });
  }

  async upload(way: TargetWay, files: string[], timeoutMs: number) {
    await this.guard?.guardWrite(this.profile, { kind: 'upload', url: await this.url() });
    await this.within(timeoutMs, () => this.runtime.upload(this.id, undefined, files, { find: query(way) }));
  }

  async probe(way: TargetWay, timeoutMs = LOOK_MS): Promise<ElementState> {
    return await this.within(timeoutMs, async page => {
      const element = locate(page, way);
      if (!await quietly(() => element.count()).then(count => (count ?? 0) > 0)) return { found: false };
      const [visible, enabled, checked, text, value] = await Promise.all([quietly(() => element.isVisible()), quietly(() => element.isEnabled()),
        quietly(() => element.isChecked({ timeout: 500 })), quietly(() => element.innerText({ timeout: 1000 })), quietly(() => element.inputValue({ timeout: 500 }))]);
      return { found: true, visible, enabled, checked, text: text?.trim(), value };
    });
  }

  async readRows(url: string, spec: RowsSpec, { timeoutMs, max, selectors = [] }: { timeoutMs: number; max: number; selectors?: string[] }): Promise<RowsRead> {
    const page = await this.page(), until = Date.now() + timeoutMs;
    let captured: { json?: unknown; status?: number } | undefined;
    // The page's own answer while it loads. Waymark listens; it never asks the address itself.
    const listen = async (response: Response) => {
      if (captured || !spec.response || !new URL(response.url()).pathname.startsWith(spec.response)) return;
      captured = { status: response.status() };
      captured.json = await quietly(() => response.json());
    };
    if (spec.response) page.on('response', listen);
    try {
      const reached = await this.go(url, timeoutMs, false);
      return await this.within(until - Date.now(), async () => {
        const rows = spec.response ? await this.fromResponse(() => captured, spec.path, until) : spec.state ? await this.fromState(page, spec.state, until, max + 1) : { rows: [] as unknown[] };
        const matched = (await Promise.all(selectors.map(async selector => (await quietly(() => page.locator(selector).count()) ?? 0) > 0 ? selector : ''))).filter(Boolean);
        return { rows: rows.rows.slice(0, max), ...(rows.rows.length > max ? { more: true as const } : {}), url: reached.url, status: captured?.status ?? reached.status, challenge: reached.challenge, title: await quietly(() => page.title()), matched, ...('code' in rows && typeof rows.code === 'number' ? { code: rows.code } : {}) };
      });
    } finally { if (spec.response) page.off('response', listen); }
  }

  private async fromResponse(seen: () => { json?: unknown } | undefined, path: string | undefined, until: number): Promise<{ rows: unknown[]; code?: number }> {
    while (!seen() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 200));
    const json = seen()?.json as Record<string, unknown> | undefined;
    const found = path ? path.split('.').reduce<unknown>((item, key) => item && typeof item === 'object' ? (item as Record<string, unknown>)[key] : undefined, json) : json;
    return { rows: Array.isArray(found) ? found : [], ...(typeof json?.code === 'number' ? { code: json.code } : {}) };
  }

  /** Rows of the rendered page's state, by a dotted path from window. Only a path is evaluated, never code the recipe wrote. */
  private async fromState(page: Page, path: string, until: number, max: number): Promise<{ rows: unknown[] }> {
    if (!STATE_PATH.test(path)) throw new WaymarkError('USAGE', `"${path}" is no path into the page's state.`, { reason: 'STATE_PATH' });
    for (;;) {
      const rows = await quietly(() => page.evaluate(({ path, max }) => {
        const found = path.split('.').reduce<unknown>((item, key) => item && typeof item === 'object' ? (item as Record<string, unknown>)[key] : undefined, globalThis as unknown);
        return Array.isArray(found) ? JSON.parse(JSON.stringify(found.slice(0, max))) as unknown[] : undefined;
      }, { path, max }));
      if (rows || Date.now() >= until) return { rows: rows ?? [] };
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }

  async screenshot(): Promise<Buffer | undefined> {
    const shot = await quietly(() => this.within(PICTURE_MS, () => this.runtime.screenshot(this.id, { format: 'png' }))) as { path?: string } | undefined;
    return shot?.path ? readFileSync(shot.path) : undefined;
  }
}

export function runtimeDriver(runtime: BrowserRuntime, guard?: RecipeGuard): RecipeDriver {
  /** By run: two runs in one profile would otherwise read and type in each other's page (#332). */
  const tabs = new Map<string, number>();
  return {
    hold: (profile, run) => holdProfile(profile, run),
    async open(profile, run) {
      const known = tabs.get(run);
      if (known !== undefined && await runtime.profileOf(known).then(actual => actual === profile, () => false)) return new RuntimePage(runtime, known, profile, guard);
      const { id } = await runtime.tabs('new', undefined, undefined, { profile }) as { id: number };
      tabs.set(run, id);
      return new RuntimePage(runtime, id, profile, guard);
    },
    madeWith(profile, origins) {
      const book = exitsOf(runtime.getConfig()), exit = oneCountry(origins.map(origin => book?.countryOf(book.keyOf(profile, origin))));
      return { ...openedIn(profile), ...(exit ? { exit } : {}) };
    },
    async close(run, keep) {
      const id = tabs.get(run);
      if (id === undefined || keep) return id;
      tabs.delete(run);
      await runtime.tabs('close', id).catch(() => undefined);
      return undefined;
    }
  };
}
