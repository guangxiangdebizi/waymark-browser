import { join } from 'node:path';
import { netlogSettings, type NetlogSettings } from '../../core/netlogOptions.js';
import { fromRoot } from '../../core/paths.js';
import { isAnonymousProfile } from '../../profiles.js';
import type { AppConfig } from '../../types.js';
import { KeepRules } from './keepRules.js';
import { NetStore } from './NetStore.js';

/** The network record of one instance (docs/network-record.md): one store and one set of rules, whoever writes or reads. */
export class NetLog {
  readonly root: string;
  readonly store: NetStore;
  readonly rules: KeepRules;
  /** The number and the task of the tab that shows a DevTools target. */
  tabOf: (target: string) => { tab: number; task?: string } | undefined = () => undefined;

  /** Those who record hear that a tab has its first owner. A page is often there before anybody can say whose tab it is in. */
  readonly ownerKnown = new Set<(target: string) => void>();

  /** A visit is over and some of its answers were kept or had to be left out. */
  onKept?: (visit: { profile: string; tab?: number; visit?: string; answers: number; bytes: number; notKept: number }) => void;

  constructor(private readonly config: AppConfig) {
    this.root = join(fromRoot(config.audit.directory), 'netlog');
    this.store = new NetStore(this.root, () => this.settings);
    this.rules = new KeepRules(join(this.root, 'keep.json'));
  }

  get settings(): NetlogSettings { return netlogSettings(this.config.netlog); }
  get enabled(): boolean { return this.settings.enabled && Boolean(this.config.audit.directory); }
  isAnonymous(profile: string): boolean { return isAnonymousProfile(this.config, profile); }
  /** Whether answers of this profile may be kept: it is signed in to nothing, or the owner named it. */
  mayKeep(profile: string): boolean { return this.isAnonymous(profile) || this.settings.keepSignedIn.includes(profile); }
}

const logs = new WeakMap<AppConfig, NetLog>();
export function netLogOf(config: AppConfig): NetLog | undefined {
  if (!config.audit?.directory) return undefined;
  let log = logs.get(config);
  if (!log) logs.set(config, log = new NetLog(config));
  return log;
}
