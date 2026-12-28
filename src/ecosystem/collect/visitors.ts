import type { BrowserRuntime } from '../../browser/BrowserRuntime.js';
import { holdProfile } from '../../browser/hygiene/runHolds.js';
import { exitsOf } from '../../browser/network/exits.js';
import type { PoolExit } from '../../browser/network/Pool.js';
import { createProfile, readProfileStore } from '../../browser/session/ProfileLifecycle.js';
import { hasActiveTabs } from '../../browser/session/ProfileSettingsFile.js';
import { parkNamedProfile, updateProfile } from '../../browser/session/ProfileUpdate.js';
import { runtimeStateOf } from '../../browser/session/profileCookieJar.js';
import type { RuntimeState } from '../../browser/session/RuntimeState.js';
import type { ChallengeBroker } from '../../challenge/ChallengeBroker.js';
import { VISITOR_PREFIX } from '../../core/collectOptions.js';
import { WaymarkError } from '../../errors.js';
import { createTranslator } from '../../i18n.js';
import { isAnonymousProfile } from '../../profiles.js';
import { NO_EXIT, RESTING, type Exit, type Visitor, type Worth } from './collector.js';
import { RuntimeCollectPage } from './page.js';
import type { CollectPage } from './read.js';

/** What a pool route is called in the ledger of visits (browser/network/EgressHealthLedger.ts). */
const exitOf = ({ node, country }: PoolExit): Exit => ({ id: `pool:${node}`, ...(country ? { country } : {}) });

class ProfileVisitor implements Visitor {
  private tab?: { id: number; page: RuntimeCollectPage };

  constructor(private readonly runtime: BrowserRuntime, private readonly s: RuntimeState, private readonly broker: ChallengeBroker, readonly name: string, private readonly left: (gone: boolean) => void) {}

  /** The pool, where this profile leaves through it. Without one it has the computer's own line, and there is no other. */
  private get pool() { return this.s.pool?.routeOf(this.name) === undefined ? undefined : this.s.pool; }

  exit(): Exit | undefined {
    const node = this.pool?.selected(this.name);
    if (this.pool) return node && node !== 'REJECT' ? exitOf({ node, country: this.pool.region(this.name) }) : undefined;
    const id = exitsOf(this.s.config)?.keyOf(this.name, 'https://www.example.com/');
    return id ? { id } : undefined;
  }

  async settle(worth: Worth, leave: boolean, language = this.s.config.uiLanguage): ReturnType<Visitor['settle']> {
    if (language) await this.speak(language);
    const { pool } = this;
    if (!pool) { const exit = this.exit(); return !leave && (!exit || worth(exit) !== undefined) || RESTING; }
    // No node answers at all: that is no error of the run, which says so for each target.
    if (!await pool.endpoint(this.name).then(() => true, () => false)) return NO_EXIT;
    const here = this.exit(), rank = !leave && here ? worth(here) : undefined;
    // Where it is will do, unless another exit is better by more than the luck of the last days.
    const moved = await pool.move(this.name, exit => { const other = worth(exitOf(exit)); return other !== undefined && (rank === undefined || other >= rank + 1) ? other : undefined; });
    if (moved) await this.renew();
    return moved || rank !== undefined ? true : pool.nodes().some(({ delay }) => typeof delay === 'number') ? RESTING : NO_EXIT;
  }

  /** What the browser says it reads. Sites translate by it, titles too, so that a text would be another one from exit to exit. */
  private async speak(language: string): Promise<void> {
    const base = language.split('-')[0], wanted = base === 'en' ? ['en-US', 'en'] : language === base ? [base] : [language, base];
    if (this.s.config.profiles?.[this.name]?.languages?.join() === wanted.join()) return;
    await this.renew();
    await updateProfile(this.s, this.name, { languages: wanted }, { force: true });
  }

  async page(): Promise<CollectPage> {
    if (!this.tab) {
      const { id } = await this.runtime.tabs('new', undefined, undefined, { profile: this.name }) as { id: number };
      this.tab = { id, page: new RuntimeCollectPage(this.runtime, this.broker, id, true) };
    }
    return this.tab.page;
  }

  /** Its browser closes, and the next one is of a new device (device.change "exit"). */
  async renew(): Promise<void> {
    this.left(false);
    const { tab } = this;
    this.tab = undefined;
    if (tab) await this.runtime.tabs('close', tab.id).catch(() => undefined);
    await parkNamedProfile(this.s, this.name, { force: true }).catch(() => undefined);
  }

  /** Until somebody needs it again its exit is there for others, and a pool that nobody needs asks no node anything. */
  async leave(): Promise<void> {
    try {
      await this.renew();
      await this.pool?.rest(this.name);
    } finally { this.left(true); }
  }
}

/**
 * The visitors of the collector (#330): the profiles `collect-1`, `collect-2` and so on. They keep no sign-ins, leave
 * through an exit that no account has, and are another device with empty storage as soon as they leave through another
 * one. They are made when they are needed, as many as are at work at the same time, and used again.
 */
export class CollectVisitors {
  private readonly inUse = new Set<string>();
  private preparing: Promise<unknown> = Promise.resolve();

  constructor(private readonly runtime: BrowserRuntime, private readonly broker: ChallengeBroker) {}

  /** `onLeave`: the sites this one was on are free for others, because it goes elsewhere or is through. */
  async take(run: string, onLeave: (profile: string) => void = () => undefined): Promise<Visitor> {
    const s = runtimeStateOf<RuntimeState>(this.runtime);
    if (!s) throw new WaymarkError('BROWSER_DEGRADED', 'The browser is not there now. Nothing was opened.');
    const name = this.free(s);
    this.inUse.add(name);
    try { await this.inTurn(() => this.prepare(s, name)); } catch (error) { this.inUse.delete(name); throw error; }
    const letGo = holdProfile(name, run);
    return new ProfileVisitor(this.runtime, s, this.broker, name, gone => { onLeave(name); if (gone) { letGo(); this.inUse.delete(name); } });
  }

  /** The first that nobody has: no run, and no person who has a tab open in it, uses the name for an account or threw it away. */
  private free(s: RuntimeState): string {
    for (let n = 1; ; n++) {
      const name = `${VISITOR_PREFIX}${n}`, known = Object.hasOwn(s.config.profiles ?? {}, name);
      if (this.inUse.has(name) || known && (!isAnonymousProfile(s.config, name) || hasActiveTabs(s, name)) || readProfileStore(s.config, store => store.trashedProfile(name))) continue;
      return name;
    }
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.preparing.then(work);
    this.preparing = next.catch(() => undefined);
    return next;
  }

  /** Makes the profile where it is missing, and gives it the way out that the settings have now. A proxy a person gave it stays. */
  private async prepare(s: RuntimeState, name: string): Promise<void> {
    if (!Object.hasOwn(s.config.profiles ?? {}, name)) {
      const { t } = createTranslator(s.config.uiLanguage);
      await createProfile(s, name, { group: t('采集'), options: { label: t('采集 {0}', [name.slice(VISITOR_PREFIX.length)]), cookies: { anonymous: true }, device: { change: 'exit' } } });
    }
    const { subscriptions = [], publicLists = [], nodes = [] } = s.config.network ?? {}, has = s.config.profiles?.[name]?.proxy;
    if (has && !has.startsWith('pool:')) return;
    // Lists for everybody first: the exits of a subscription are what the accounts live on.
    const wanted = publicLists.length ? 'pool:public' : subscriptions.length || nodes.length ? 'pool:auto' : '';
    if ((has ?? '') !== wanted) await updateProfile(s, name, { proxy: wanted }, { force: true });
  }
}
