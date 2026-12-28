import { systemMemoryReader } from '../browser/hygiene/processMemory.js';
import { MODULES_AT_ONCE } from '../core/modulesAtOnce.js';
import type { SitePacer } from './pacing.js';
import type { ModuleJob } from './plan.js';
import type { ScheduleStore } from './store.js';

/**
 * Free memory below which a second module is not started beside another. One browser with a few pages took 530 to 790 MB
 * (docs/scheduled-workflows.zh-CN.md), and the script a module starts comes on top. A module that is alone always runs.
 */
export const SPARE_MB = 1024;
/** After a module started, the next one waits this long: what the last one needs shows only once it is at work. */
const SETTLE_MS = 5000;
/** A measurement of the memory is good for this long. */
const FRESH_MS = 2000;

/** Why a due module has not started yet, for whoever wonders. */
export type ModuleWait = { code: 'SAME_MODULE'; schedule: string } | { code: 'MODULES_FULL'; limit: number } | { code: 'SITE_IN_USE'; site: string } | { code: 'LOW_MEMORY'; freeMb: number };

export interface ModuleRules {
  /** Asked at every start, so that a change needs no restart. Runs in progress are never stopped for it. */
  atOnce(): number;
  freeMb(): Promise<number>;
  settleMs: number;
}
const RULES: ModuleRules = { atOnce: () => MODULES_AT_ONCE, freeMb: async () => (await systemMemoryReader().host()).availableMb, settleMs: SETTLE_MS };

/** The places for workflow modules (#218): which run, and whether one more may start. Pages and rounds have places of their own. */
export class ModuleLane {
  private readonly rules: ModuleRules;
  /** By schedule. */
  private readonly running = new Map<string, { module: string; name: string }>();
  private startedAt = -Infinity;
  private memory?: { at: number; freeMb: number };
  private measuring = false;
  /** Schedules whose time has come and that wait, from the last look on. */
  readonly waiting = new Map<string, ModuleWait>();

  /** `look`: looks at the due schedules again, now that the memory is known. */
  constructor(private readonly store: ScheduleStore, private readonly pacer: SitePacer, rules: Partial<ModuleRules>, private readonly now: () => number, private readonly look: () => void) {
    this.rules = { ...RULES, ...rules };
  }

  begin({ id, module, name }: ModuleJob) {
    this.running.set(id, { module, name });
    this.startedAt = this.now();
    this.memory = undefined;
    this.waiting.delete(id);
  }
  end(id: string) { this.running.delete(id); }

  /** What keeps a module from starting whoever asks: its own code may write the same files, and there are only so many places. */
  private full(module: string): ModuleWait | undefined {
    const twin = [...this.running.values()].find(run => run.module === module), limit = this.rules.atOnce();
    return twin ? { code: 'SAME_MODULE', schedule: twin.name } : this.running.size >= limit ? { code: 'MODULES_FULL', limit } : undefined;
  }

  /** The same in words, for somebody who starts one by hand. */
  refusal({ module }: ModuleJob): string | undefined {
    const wait = this.full(module);
    if (wait?.code === 'SAME_MODULE') return `Workflow module "${module}" is already running, for the schedule "${wait.schedule}". Two runs of one module could write the same files. Try again when it has finished.`;
    if (wait?.code === 'MODULES_FULL') return `${this.running.size} workflow module${this.running.size === 1 ? ' is' : 's are'} running (${[...this.running.values()].map(({ name }) => name).join(', ')}), and ecosystem.modulesAtOnce is ${wait.limit}. Try again when one has finished, or raise the number in the settings.`;
    return undefined;
  }

  /** Forgets why schedules waited whose time is not now: they ran, were skipped or were paused. */
  onlyDue(due: string[]) { for (const id of this.waiting.keys()) if (!due.includes(id)) this.waiting.delete(id); }

  /** Whether a due module starts now: `true`, or when to look again if that is known. */
  mayStart(job: ModuleJob): true | { at?: number } {
    const now = this.now();
    const wait = this.full(job.module) ?? this.siteInUse(job.id);
    if (wait) { this.waiting.set(job.id, wait); return {}; }
    // Short of memory at the last look, it is taken to be so until it has been measured again.
    if (this.waiting.get(job.id)?.code !== 'LOW_MEMORY') this.waiting.delete(job.id);
    if (!this.running.size) return true;
    if (now < this.startedAt + this.rules.settleMs) return { at: this.startedAt + this.rules.settleMs };
    if (!this.memory || now - this.memory.at > FRESH_MS) { void this.measure(); return {}; }
    if (this.memory.freeMb >= SPARE_MB) return true;
    this.waiting.set(job.id, { code: 'LOW_MEMORY', freeMb: this.memory.freeMb });
    return {};
  }

  /** Somebody stays where the module went last time. It would wait there with its time limit running. */
  private siteInUse(id: string): ModuleWait | undefined {
    const place = this.store.lastPlaces(id).find(item => this.pacer.isBusy(item));
    return place && { code: 'SITE_IN_USE', site: place.site };
  }

  private async measure() {
    if (this.measuring) return;
    this.measuring = true;
    // Memory that cannot be measured is not known to be short; the number of places still holds.
    const freeMb = await this.rules.freeMb().catch(() => Infinity);
    this.measuring = false;
    this.memory = { at: this.now(), freeMb };
    this.look();
  }
}
