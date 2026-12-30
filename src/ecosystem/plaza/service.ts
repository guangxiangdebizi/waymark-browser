import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { SYSTEM_ACTOR } from '../../audit/Actor.js';
import type { BrowserRuntime } from '../../browser/BrowserRuntime.js';
import { builtinOf } from '../../browser/session/activeSlots.js';
import type { ChallengeBroker } from '../../challenge/ChallengeBroker.js';
import { providerFromCommand, providersFromModule, type LoadedProvider } from '../../capabilities/plugins.js';
import { CAPABILITY_SLOTS, fitsSlot, type CapabilitySlot } from '../../capabilities/slots.js';
import { reportFailures, tryProvider, withFallback, type ProviderFailure, type TryResult } from '../../capabilities/tryout.js';
import { atomicWriteFileSync } from '../../core/atomicWrite.js';
import { fromRoot } from '../../core/paths.js';
import { BUILTIN_RECIPES, BUILTIN_SITE_PACKS } from '../../core/plaza/builtinPacks.js';
import { packageHash, type PackageManifest } from '../../core/plaza/manifest.js';
import type { PointerActor } from '../../core/options.js';
import { WaymarkError } from '../../errors.js';
import { pluginsOf } from '../PluginRuntime.js';
import { builtinSitePacks } from '../packTargets.js';
import { recipesFromPacks, useSitePackRecipes } from '../../browser/authRecipes.js';
import { siteName, type SitePackRef } from '../../core/plaza/sitePack.js';
import { useVisitRules } from '../../browser/session/siteVisits.js';
import type { WorkflowManifest } from '../workflowManifests.js';
import { SiteExtractions } from './extractions.js';
import { behind, PlazaRegistry, type Actor, type InstalledEntry } from './registry.js';
import { folderPackages, mergeSources, savedScripts, workflowPackages, type PlazaPackage } from './sources.js';

/**
 * The plaza as Waymark uses it (#125, #126): sources, the registry, the one runner for automations, and the capability
 * slots that installed providers fill without a restart. Slots the owner keeps (policy.safety, discriminator.risk) are
 * changed by a person only, as everywhere else (src/mcp/tools/plugins.ts).
 */

export const USER_OWNED_SLOTS = new Set<string>(['policy.safety', 'discriminator.risk']);

interface Loaded { packageId: string; hash: string; loaded: LoadedProvider }

/** What ships with Waymark cannot change while it runs, so it is hashed once. */
const BUILTIN: PlazaPackage[] = [...BUILTIN_SITE_PACKS, ...BUILTIN_RECIPES].map(manifest => ({ manifest, files: {}, hash: packageHash(manifest, {}), source: { kind: 'builtin', where: `${manifest.kind === 'site-pack' ? 'site-packs' : 'recipes'}/${manifest.id}` } }));

export class Plaza {
  readonly registry: PlazaRegistry;
  readonly extractions: SiteExtractions;
  private readonly loaded = new Map<string, Loaded>();
  /** What is wrong with installed site packs, as it was told last. */
  private readonly broken = new Map<string, string>();
  private readonly failures = new Map<string, ProviderFailure[]>();
  private readonly activeFile: string;

  constructor(private readonly runtime: BrowserRuntime, private readonly challenges: ChallengeBroker, root: string) {
    this.registry = new PlazaRegistry(root, () => this.sources().packages, runtime.audit);
    this.activeFile = join(root, 'active.json');
    this.extractions = new SiteExtractions(join(dirname(root), 'site-packs'), () => this.sitePacks(), runtime.audit);
    const { runner } = pluginsOf(runtime, challenges).runtime;
    runner.sitePacks = id => this.packForRun(id);
    runner.extractions = (url, name) => this.extractions.find(url, name);
    this.registry.onChange = () => this.useSitePacks();
  }

  /** A site pack in force: the installed version when there is one that loads and that ours does not take the place of (registry.ts behind), else ours (#129). */
  sitePack(packageId: string): SitePackRef | undefined { return this.inForce(packageId, this.registry.entry(packageId)); }

  private inForce(packageId: string, entry: InstalledEntry | undefined): SitePackRef | undefined {
    const shipped = builtinSitePacks(packageId);
    if (entry?.kind !== 'site-pack' || shipped && behind(entry, shipped.version)) return shipped;
    try {
      const { manifest: { id, version, sitePack } } = this.registry.look(packageId, entry);
      this.broken.delete(packageId);
      return { id, version, sitePack: sitePack! };
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      // The lists look at it all the time, and it is told once.
      if (this.broken.get(packageId) !== why) this.runtime.audit.record({ actor: SYSTEM_ACTOR, action: 'plaza.site_pack_failed', status: 'warning', detail: { id: packageId, error: why } });
      this.broken.set(packageId, why);
      return shipped;
    }
  }

  /** The same for a run, which says what is wrong with an installed pack where none of ours takes its place. Undefined: there is no such pack. */
  packForRun(packageId: string): SitePackRef | undefined {
    const pack = this.sitePack(packageId), why = pack ? undefined : this.broken.get(packageId);
    if (why && this.registry.entry(packageId)) throw new WaymarkError('USAGE', `The site pack ${packageId} is installed, but this Waymark cannot use it: ${why} Nothing was opened. Install a newer version of it in the plaza, or correct the package and install it again.`, { reason: 'PACK_UNUSABLE', pack: packageId });
    return pack;
  }

  /** All site packs in force. */
  sitePacks(): SitePackRef[] {
    const own = new Map(this.registry.installed().filter(({ kind }) => kind === 'site-pack').map(entry => [entry.id, entry]));
    return [...new Set([...BUILTIN_SITE_PACKS.map(({ id }) => id), ...own.keys()])].flatMap(id => this.inForce(id, own.get(id)) ?? []);
  }

  /** Puts what the site packs in force say to use: their sign-in probes into auth_status, their rules of a visit before each opening. */
  useSitePacks(): void {
    const packs = this.sitePacks();
    useSitePackRecipes(recipesFromPacks(packs));
    useVisitRules(packs.flatMap(pack => pack.sitePack.visit ? [{ ...pack.sitePack.visit, pack: pack.id, name: siteName(pack, 'en') }] : []));
  }

  /** Built in (site packs, example providers, example workflows), then saved scripts, then the owner's folders. */
  sources(): { packages: PlazaPackage[]; skipped: Array<{ where: string; reason: string }> } {
    const config = this.runtime.getConfig();
    return mergeSources([
      { packages: BUILTIN, skipped: [] },
      folderPackages(fromRoot('examples/plugins'), 'builtin'),
      workflowPackages([fromRoot('examples/workflows')]),
      savedScripts(join(this.runtime.audit.root, 'declarative-scripts.json')),
      // A person's own: recipes saved from a script (#94), and packages of others they have read and taken over (#220).
      folderPackages(join(dirname(this.registry.root), 'recipes', 'local'), 'folder', true),
      // What agents saved to read from sites (#186): offered like any package, so that a person can see it, keep it or pass it on.
      folderPackages(this.extractions.root, 'folder', true),
      ...(config.ecosystem?.plazaFolders ?? []).map(folder => folderPackages(resolve(fromRoot(folder)), 'folder'))
    ]);
  }

  /** Runs an installed automation through the one runner. Code runs only while its hash is trusted. */
  async runAutomation(packageId: string, opts: { dryRun?: boolean } = {}): Promise<unknown> {
    const { manifest, files } = this.registry.load(packageId);
    const automation = manifest.automation;
    if (!automation) throw new WaymarkError('USAGE', `${packageId} is a ${manifest.kind}, not an automation.`, { reason: 'NOT_AN_AUTOMATION' });
    const eco = pluginsOf(this.runtime, this.challenges);
    if (automation.module) {
      const workflow = { manifest: this.asWorkflow(manifest), module: { path: `${packageId}/${automation.module}`, code: files[automation.module], sha256: 'plaza' } };
      return eco.runtime.runModule(workflow, { dryRun: opts.dryRun, trusted: ['plaza'] });
    }
    if (automation.format === 'batch') return eco.runtime.runner.runBatch(packageId, { steps: automation.steps, tracks: automation.tracks as WorkflowManifest['tracks'], guardrails: automation.guardrails as WorkflowManifest['guardrails'], dryRun: opts.dryRun });
    return eco.runtime.runner.runWorkflow(this.asWorkflow(manifest), { dryRun: opts.dryRun });
  }

  private asWorkflow(manifest: PackageManifest): WorkflowManifest {
    const automation = manifest.automation!;
    return { id: manifest.id, version: manifest.version, description: manifest.description, tracks: automation.tracks as WorkflowManifest['tracks'], guardrails: automation.guardrails as WorkflowManifest['guardrails'], steps: automation.steps as unknown as WorkflowManifest['steps'], ...(automation.pack ? { pack: automation.pack } : {}) };
  }

  /** Loads an installed provider into the capability registry, in place of an older version of the same package. */
  async load(packageId: string): Promise<Loaded> {
    const { manifest, files, hash, entry } = this.registry.load(packageId);
    const capability = manifest.capability;
    if (!capability) throw new WaymarkError('USAGE', `${packageId} is a ${manifest.kind}, not a capability provider.`, { reason: 'NOT_A_CAPABILITY' });
    const current = this.loaded.get(packageId);
    if (current?.hash === hash) return current;
    const report = (failure: ProviderFailure) => {
      const list = [...(this.failures.get(packageId) ?? []), failure].slice(-10);
      this.failures.set(packageId, list);
      this.runtime.audit.record({ action: 'plaza.provider_failed', status: 'warning', detail: { id: packageId, provider: capability.provider, method: failure.method, error: failure.message } });
    };
    const fallbackPointer = this.runtime.capabilities.get(builtinOf('pointer')) as unknown as PointerActor;
    const slot = capability.slot as CapabilitySlot, builtin = () => this.runtime.capabilities.get(builtinOf(slot));
    let loaded: LoadedProvider;
    if (capability.module) {
      const module = await import(`data:text/javascript;base64,${files[capability.module].toString('base64')}`);
      const found = (await providersFromModule(module, fallbackPointer, this.runtime.getConfig(), item => reportFailures(item, report, builtin))).find(item => item.provider.manifest.id === capability.provider);
      if (!found) throw new WaymarkError('USAGE', `${packageId} does not export provider ${capability.provider}. Nothing was loaded.`, { reason: 'PROVIDER_MISSING' });
      loaded = found;
    } else {
      const folder = join(this.registry.root, 'packages', packageId, entry.copy);
      const command = capability.command!.map(part => manifest.files.includes(part) ? join(folder, part) : part);
      loaded = providerFromCommand({ id: capability.provider, command, kind: capability.slot === 'pointer' ? undefined : capability.slot as never, version: manifest.version, description: manifest.description, timeoutMs: capability.timeoutMs }, fallbackPointer, this.runtime.getConfig(), item => reportFailures(item, report, builtin));
    }
    loaded = { ...loaded, provider: withFallback(loaded.provider, builtin, report) };
    if (!fitsSlot(slot, loaded.provider)) throw new WaymarkError('USAGE', `${capability.provider} does not fit the ${slot} slot. Nothing was loaded.`, { reason: 'WRONG_SLOT' });
    const old = this.runtime.capabilities.unregister(capability.provider);
    this.runtime.capabilities.register(loaded.provider);
    if (old && old !== current?.loaded.provider) await old.close?.();
    else await current?.loaded.provider.close?.();
    const next = { packageId, hash, loaded };
    this.loaded.set(packageId, next);
    return next;
  }

  /** Calls the installed provider on a fixed local sample before anyone makes it active. */
  async tryOut(packageId: string): Promise<TryResult & { slot: string; provider: string }> {
    const { loaded } = await this.load(packageId);
    const slot = this.registry.load(packageId).manifest.capability!.slot as CapabilitySlot;
    return { ...(await tryProvider(slot, loaded.model)), slot, provider: loaded.provider.manifest.id };
  }

  /** Makes an installed provider the slot's active one, without a restart. A person decides; remote ones were granted at install. */
  async activate(packageId: string, by: Actor): Promise<{ slot: string; provider: string }> {
    if (!by.person) throw new WaymarkError('ACTION_DENIED', 'Only a person can change which provider a slot uses, in the Waymark console.', { reason: 'PERSON_REQUIRED' });
    const { loaded } = await this.load(packageId);
    const slot = this.registry.load(packageId).manifest.capability!.slot as CapabilitySlot;
    this.runtime.setSlot(slot, loaded.provider.manifest.id);
    this.writeActive({ ...this.readActive(), [slot]: packageId });
    return { slot, provider: loaded.provider.manifest.id };
  }

  /** The slot goes back to its built-in provider. */
  deactivate(slot: CapabilitySlot, by: Actor): void {
    if (!by.person) throw new WaymarkError('ACTION_DENIED', 'Only a person can change which provider a slot uses, in the Waymark console.', { reason: 'PERSON_REQUIRED' });
    this.runtime.setSlot(slot, builtinOf(slot));
    const active = this.readActive();
    delete active[slot];
    this.writeActive(active);
  }

  /** Rolls a package back; a provider that is loaded is replaced at once and keeps its slot. */
  async rollback(packageId: string, by: Actor) {
    const entry = this.registry.rollback(packageId, by);
    if (entry.kind === 'capability' && this.loaded.has(packageId)) await this.reload(packageId);
    return entry;
  }

  /** After an install, update or rollback: load the new bytes; if they fail, the slot goes back to built-in and says why. */
  async reload(packageId: string): Promise<void> {
    try { await this.load(packageId); } catch (error) {
      for (const [slot, id] of Object.entries(this.readActive())) if (id === packageId) this.runtime.setSlot(slot as CapabilitySlot, builtinOf(slot as CapabilitySlot));
      this.failures.set(packageId, [...(this.failures.get(packageId) ?? []), { at: new Date().toISOString(), method: 'load', message: error instanceof Error ? error.message : String(error) }]);
    }
  }

  /** At start: load the providers that were active, so the slots stay as they were. One that cannot load is reported. */
  async restore(): Promise<void> {
    this.useSitePacks();
    for (const [slot, packageId] of Object.entries(this.readActive())) {
      try {
        const { loaded } = await this.load(packageId);
        this.runtime.setSlot(slot as CapabilitySlot, loaded.provider.manifest.id);
      } catch (error) {
        this.failures.set(packageId, [{ at: new Date().toISOString(), method: 'load', message: error instanceof Error ? error.message : String(error) }]);
        this.runtime.audit.record({ action: 'plaza.provider_failed', status: 'warning', detail: { id: packageId, slot, error: error instanceof Error ? error.message : String(error) } });
      }
    }
  }

  /** The capability page's data: each slot with its active provider and the plaza providers for it. */
  slots(found = this.registry.search()) {
    const slots = this.runtime.slots(), active = this.readActive(), offered = found.filter(item => item.manifest.kind === 'capability');
    return CAPABILITY_SLOTS.map(slot => {
      const activeId = slots[slot].active, pkg = active[slot];
      const failures = pkg ? this.failures.get(pkg) ?? [] : [];
      return {
        slot, active: activeId, builtin: builtinOf(slot), userOwned: USER_OWNED_SLOTS.has(slot), providers: slots[slot].providers,
        ...(pkg && failures.length ? { fallback: { package: pkg, last: failures.at(-1) } } : {}),
        packages: offered.filter(item => item.manifest.capability!.slot === slot).map(item => {
          const entry = this.registry.entry(item.manifest.id);
          return {
            id: item.manifest.id, name: item.manifest.name ?? item.manifest.id, description: item.manifest.description, version: item.manifest.version,
            provider: item.manifest.capability!.provider, runtime: item.manifest.capability!.runtime, dataEgress: item.manifest.capability!.dataEgress,
            egressNote: item.manifest.capability!.egressNote, permissions: item.permissions, hash: item.hash, source: item.source.kind,
            installed: entry ? { version: entry.version, hash: entry.hash, previous: entry.previous?.version } : undefined, update: item.update,
            active: activeId === item.manifest.capability!.provider, failures: this.failures.get(item.manifest.id) ?? []
          };
        })
      };
    });
  }

  private readActive(): Record<string, string> {
    try { return existsSync(this.activeFile) ? JSON.parse(readFileSync(this.activeFile, 'utf8')) as Record<string, string> : {}; } catch { return {}; }
  }
  private writeActive(active: Record<string, string>): void { mkdirSync(dirname(this.activeFile), { recursive: true }); atomicWriteFileSync(this.activeFile, JSON.stringify(active, null, 2) + '\n'); }
}

const instances = new WeakMap<BrowserRuntime, Plaza>();
/** One plaza for each browser runtime, kept beside its records (plaza/). */
export function plazaOf(runtime: BrowserRuntime, challenges: ChallengeBroker): Plaza {
  let plaza = instances.get(runtime);
  if (!plaza) instances.set(runtime, plaza = new Plaza(runtime, challenges, join(dirname(runtime.audit.root), 'plaza')));
  return plaza;
}
