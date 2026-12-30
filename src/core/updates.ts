import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeBuildInfo } from './buildInfo.js';
import { waymarkHome } from './instances.js';
import { compareVersions } from './plaza/manifest.js';
import { isWebAddress, UPDATE_SETTINGS, type UpdateOptions } from './updateOptions.js';

/** What `waymark update` keeps (cli/src/waymark_browser/auto_update.py), as far as a person or an AI asks for it. */
export interface AutomaticUpdates { enabled: boolean; hours?: number; state?: string; at?: string; latest?: string; /** Those that were busy at every check since. */ waiting: Array<{ port: number; since: string }> }
function kept(home: string, name: string): Record<string, unknown> | undefined {
  try { const data = JSON.parse(readFileSync(join(home, 'updates', name), 'utf8')) as Record<string, unknown> | null; return data?.schema === 1 ? data : undefined; } catch { return undefined; }
}
export function automaticUpdates(home = waymarkHome()): AutomaticUpdates {
  const policy = kept(home, 'policy.json'), last = kept(home, 'status.json'), text = (value: unknown) => typeof value === 'string' ? value : undefined;
  const waiting = Object.entries(last?.waiting ?? {}).flatMap(([port, since]) => typeof since === 'string' ? [{ port: Number(port), since }] : []);
  return { enabled: policy?.enabled === true, ...(typeof policy?.hours === 'number' ? { hours: policy.hours } : {}), state: text(last?.state), at: text(last?.at), latest: text(last?.latest), waiting };
}
/** Until a person decides: a checkout follows its branch, and `waymark update disable` means that nobody is asked. */
const asksByItself = (home: string) => !existsSync(join(runtimeBuildInfo().appDir, '.git')) && kept(home, 'policy.json')?.enabled !== false;
export const updateSettings = (config: { updates?: UpdateOptions }, home = waymarkHome()): Required<UpdateOptions> => ({ ...UPDATE_SETTINGS.of(config.updates), check: UPDATE_SETTINGS.options(config.updates).check ?? asksByItself(home) });

const DAY_MS = 86_400_000, HOUR_MS = 3_600_000, PATIENCE_MS = 10_000;
interface Published { latest: string; page?: string }
function published(answer: unknown): Published {
  const { tag_name: tag, html_url: page, draft, prerelease } = (answer ?? {}) as Record<string, unknown>, latest = typeof tag === 'string' && /^v?(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
  if (!latest || draft === true || prerelease === true) throw new Error('The answer names no published version.');
  return { latest, ...(isWebAddress(page) ? { page } : {}) };
}

type Fetch = (address: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;
/**
 * The newest published version (#293). There is no clock: it is asked for when somebody looks and the last answer is a day
 * old, or an hour after none came. The request says nothing about this computer, not even its version.
 */
export class NewestVersion {
  private said: Partial<Published> & { askedAt?: string; problem?: string } = {};
  private asked?: { feed: string; again: number };
  private running?: Promise<void>;

  constructor(private readonly feed: () => string, private readonly fetch: Fetch) {}

  async look(may: boolean, now = Date.now()): Promise<NewestVersion['said']> {
    if (may && (this.asked?.feed !== this.feed() || now >= this.asked.again)) await this.ask(now);
    return this.said;
  }
  async ask(now = Date.now()): Promise<NewestVersion['said']> {
    await (this.running ??= this.request(this.feed(), now).finally(() => { this.running = undefined; }));
    return this.said;
  }
  private async request(feed: string, now: number): Promise<void> {
    const askedAt = new Date(now).toISOString();
    try {
      const answer = await this.fetch(feed, { headers: { accept: 'application/json', 'user-agent': 'Waymark' }, signal: AbortSignal.timeout(PATIENCE_MS) });
      if (!answer.ok) { void answer.body?.cancel(); throw new Error(`HTTP ${answer.status}`); }
      this.said = { ...published(await answer.json()), askedAt };
    } catch (error) { this.said = { ...this.said, askedAt, problem: error instanceof Error ? error.message : String(error) }; }
    this.asked = { feed, again: now + (this.said.problem ? HOUR_MS : DAY_MS) };
  }
}

export const newer = (latest: string | undefined, own = runtimeBuildInfo().version) => latest !== undefined && compareVersions(latest, own) > 0;
