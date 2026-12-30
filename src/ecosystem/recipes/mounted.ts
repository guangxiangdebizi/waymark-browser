import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicRenameSync, atomicWriteFileSync } from '../../core/atomicWrite.js';
import { compareVersions, parseManifest, requiredPermissions, type PackageManifest } from '../../core/plaza/manifest.js';
import { effectRank, highestEffect, isFullPath, type RecipeEffect } from '../../core/plaza/recipe.js';
import { WaymarkError } from '../../errors.js';
import type { ScheduleService } from '../../schedules/service.js';
import { revision } from '../../schedules/store.js';
import { describeScript, refuseShares, type ScriptSource } from '../programs/describe.js';
import type { MountDraft } from '../programs/draft.js';
import { interpreterFor } from '../programs/interpreter.js';
import type { InstallRequest } from '../plaza/registry.js';
import type { Plaza } from '../plaza/service.js';
import { LINE_FILE, MANIFEST_FILE } from '../plaza/sources.js';
import { draftOf, idOf, mountDraftSchema, mountedIn, recipeFromDraft, sameLine } from './fromProgram.js';

/**
 * Scripts people hang up as automations (docs/mounting.md). One step takes the place of nine: the script is read, a form
 * is made of it, and with a person's yes it is a recipe of their own, with runs, schedules and exports like every other.
 * A script given by its path stays where it is and runs as it is then, so changing it needs nothing here. One an agent
 * hangs up waits for a person, and runs only as it was when they said yes.
 */

interface By { person: boolean; label: string }
/** `was`: the version whose place it has taken. */
export type Added = { id: string; version: string; was?: string } | { id: string; pending: true; request: InstallRequest; next: string };
/** `program`: what would start it here. `script`: its text, if it still is what was proposed. `changes`: what the one is called whose place it would take. */
export interface Proposal { request: string; by: string; at: string; draft: MountDraft; program?: string; script?: string; changes?: string }
const sha256Of = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
/** What was thrown away comes back within this time; after it, it is gone. */
const REMOVED_DAYS = 30;

export class MountedScripts {
  private readonly own: string;
  private readonly removed: string;

  constructor(private readonly plaza: Plaza, root: string, private readonly schedules: () => ScheduleService | undefined) {
    this.own = join(root, 'local');
    this.removed = join(root, 'removed');
    plaza.registry.onDeclined = id => { if (id.startsWith('mine.')) this.takeBack(id); };
  }

  /** Reads a script and says what it would be. It is not run, and nothing is kept. Nor is a program started for it that only an agent has named. */
  async inspect(source: ScriptSource, { person }: Pick<By, 'person'> = { person: false }): Promise<MountDraft> {
    const draft = await describeScript(source, person), found = this.sameAs(draft);
    if (found) { const { id, name = id } = found.manifest; draft.notes.push({ code: 'THERE', about: { name, id }, text: `It is here already as "${name}" (${id}), and adding it changes that one.` }); }
    return draft;
  }

  /** What is installed under this id, if it is a mounted script of the person's own. */
  private there(id: string) {
    const entry = this.plaza.registry.entry(id);
    if (!entry?.source.own) return undefined;
    const found = this.plaza.registry.look(id, entry);
    return found.manifest.automation?.recipe && mountedIn(found.manifest.automation.recipe) ? found : undefined;
  }

  /** The same for one that waits for a person: whoever proposed it may correct it. */
  private proposed(id: string) {
    const { registry } = this.plaza, offered = registry.requests().some(({ packageId, status }) => packageId === id && status === 'pending') ? registry.find(id) : undefined;
    return offered?.manifest.automation?.recipe && mountedIn(offered.manifest.automation.recipe) ? offered : undefined;
  }

  /** The same line of the same file hung up again is the same automation, changed. */
  private sameAs(draft: Pick<MountDraft, 'source' | 'args' | 'inputs' | 'given'>) {
    if (!('path' in draft.source)) return undefined;
    const plain = (text: string) => process.platform === 'win32' ? text.replaceAll('/', '\\').toLowerCase() : text, { registry } = this.plaza, path = plain(draft.source.path);
    const known = (id: string) => { try { return this.there(id) ?? this.proposed(id); } catch { return undefined; } };
    for (const id of new Set([...registry.installed().map(({ id }) => id), ...registry.requests().map(({ packageId }) => packageId)])) {
      const found = known(id);
      if (found && plain(mountedIn(found.manifest.automation!.recipe!)!.run) === path && sameLine(found, draft)) return found;
    }
    return undefined;
  }

  draft(id: string): MountDraft {
    const found = this.there(id), draft = found && draftOf(found);
    if (!draft) throw new WaymarkError('USAGE', `${id} is no script that was added here.`, { reason: 'NOT_MOUNTED' });
    return draft;
  }

  /** What agents want to add, for the person who decides: each with the text of its script as it would run, and with what it takes the place of. */
  proposals(): Proposal[] {
    const { registry } = this.plaza;
    return registry.requests().filter(({ status, recipe }) => status === 'pending' && recipe).flatMap(({ id, packageId, requestedBy, at }) => {
      const offered = registry.find(packageId), draft = offered && draftOf(offered), step = offered && mountedIn(offered.manifest.automation!.recipe!);
      if (!draft || !step) return [];
      let script = 'content' in draft.source ? draft.source.content : undefined;
      if ('path' in draft.source) try { const bytes = readFileSync(draft.source.path); if (sha256Of(bytes) === step.sha256 && step.with !== 'command') script = bytes.toString('utf8'); } catch { /* it is gone, and its run says so */ }
      let program: string | undefined;
      try { program = interpreterFor(step.with, isFullPath(step.run) ? step.run : join(registry.folderOf(packageId, offered.hash), step.run), step.interpreter).program; } catch { /* there is none, and its run says so */ }
      const own = this.there(packageId)?.manifest;
      return [{ request: id, by: requestedBy, at, draft, ...(program ? { program } : {}), ...(script === undefined ? {} : { script }), ...(own ? { changes: own.name ?? own.id } : {}) }];
    });
  }

  /** Saves a draft as an automation. A person has it at once; what an agent brings waits for one. */
  async add(given: unknown, by: By): Promise<Added> {
    const draft = mountDraftSchema.parse(given), { registry } = this.plaza, { source } = draft;
    if (!by.person) refuseShares(['path' in source ? source.path : undefined, draft.interpreter]);
    if (draft.id && !this.there(draft.id) && !this.proposed(draft.id)) throw new WaymarkError('USAGE', `${draft.id} is no script that was added here, so it cannot be changed. Leave the id out to add a new one.`, { reason: 'NOT_MOUNTED' });
    if ('path' in source && !existsSync(source.path)) throw new WaymarkError('USAGE', `${source.path} is not there. Nothing was added.`, { reason: 'SCRIPT_GONE', path: source.path });
    const id = draft.id ?? this.sameAs(draft)?.manifest.id ?? idOf(draft, name => Boolean(registry.entry(name)) || existsSync(join(this.own, name)));
    const own = this.there(id), before = own?.manifest, sha256 = !by.person && 'path' in source ? sha256Of(readFileSync(source.path)) : undefined;
    const { manifest, files } = recipeFromDraft(draft, { id, version: before ? nextVersion(before, draft.effect) : '1.0.0', sha256 });
    const parsed = parseManifest(manifest, `automation ${draft.name}`, { own: true });
    if (by.person) this.settle(id, by);
    this.write(id, manifest, files, draft.given ?? own?.source.given ?? []);
    if (!by.person) return { id, pending: true, request: registry.propose(id, by), next: 'A person looks at it and allows it, in Waymark under Automations. Nothing runs until then.' };
    const item = registry.find(id)!;
    registry.install(id, { grant: requiredPermissions(parsed), trust: item.hash }, by);
    if (before) await this.follow(before, parsed);
    return { id, version: parsed.version, ...(before ? { was: before.version } : {}) };
  }

  /** Its schedules go on with the changed automation. One that does not fit any more, or has to be asked about again, stays as it is and says so at its next run. */
  private async follow(before: PackageManifest, after: PackageManifest): Promise<void> {
    const service = this.schedules(), [was, is] = [before, after].map(({ automation }) => Math.ceil(automation!.recipe!.phases[0].budgetMs / 60_000));
    for (const { id, plan } of service?.ofRecipe(after.id) ?? []) {
      if (plan.recipe!.effects !== after.automation!.effects) continue;
      // The time it had from the automation follows it; one somebody chose for this schedule is theirs.
      const changed = { ...plan, recipe: { ...plan.recipe!, version: after.version }, ...(plan.limitMinutes === was ? { limitMinutes: is } : {}) };
      await service!.save({ ...changed, revision: revision(plan) }, id).catch(() => undefined);
    }
  }

  private write(id: string, manifest: unknown, files: Record<string, string | Buffer>, given?: string[]): void {
    const folder = join(this.own, id);
    mkdirSync(folder, { recursive: true });
    for (const [name, content] of Object.entries(files)) { mkdirSync(dirname(join(folder, name)), { recursive: true }); writeFileSync(join(folder, name), content); }
    if (given) atomicWriteFileSync(join(folder, LINE_FILE), JSON.stringify(given)); else rmSync(join(folder, LINE_FILE), { force: true });
    atomicWriteFileSync(join(folder, MANIFEST_FILE), JSON.stringify(manifest, null, 2));
  }

  /** A person did not want it: what is offered is again what is installed, or nothing. */
  private takeBack(id: string): void {
    let found: ReturnType<MountedScripts['there']>;
    try { found = this.there(id); } catch { /* its copy is damaged */ }
    if (found) this.write(id, found.manifest, found.files, found.entry.source.given);
    else if (existsSync(join(this.own, id))) {
      // Vacate the name before another proposal can reuse it. Only the detached copy is disposable.
      mkdirSync(this.removed, { recursive: true });
      atomicRenameSync(join(this.own, id), join(this.removed, 'declined-' + randomUUID()));
      void this.clearOut();
    }
  }

  /** A person has decided about this automation themselves, so what agents want of it waits no longer. */
  private settle(id: string, by: By): void {
    for (const { id: request, packageId, status } of this.plaza.registry.requests()) if (packageId === id && status === 'pending') this.plaza.registry.decline(request, by, 'the person changed or removed it themselves');
  }

  /**
   * Takes an automation away: its schedules go to their trash, and a script of the person's own into a folder from where
   * `restore` brings it back, because for a pasted one it is the only copy. The record of its runs stays.
   */
  remove(id: string, by: By): { id: string; removed: string | null; schedules: string[] } {
    if (!by.person) throw new WaymarkError('ACTION_DENIED', 'A person removes an automation, in Waymark under Automations. An agent can turn its schedules off.', { reason: 'PERSON_REQUIRED' });
    const { registry } = this.plaza, service = this.schedules();
    if (!registry.entry(id)) throw new WaymarkError('USAGE', `${id} is not installed.`, { reason: 'NOT_INSTALLED' });
    const schedules = service?.removeRecipe(id) ?? [];
    // What an agent has proposed since lies in the place of what is taken away, and must not come back as the person's own.
    this.settle(id, by);
    const own = registry.entry(id)?.source.own && existsSync(join(this.own, id));
    const removed = own ? `${Date.now()}-${id}` : null;
    if (removed) {
      mkdirSync(this.removed, { recursive: true });
      atomicRenameSync(join(this.own, id), join(this.removed, removed));
      void this.clearOut();
    }
    registry.remove(id, by);
    return { id, removed, schedules };
  }

  /** Brings back what `remove` took away, with the schedules that went with it. */
  restore(removed: string, schedules: string[], by: By): { id: string } {
    if (!by.person) throw new WaymarkError('ACTION_DENIED', 'A person brings an automation back.', { reason: 'PERSON_REQUIRED' });
    const id = /^\d{13}-([a-z0-9][a-z0-9._-]*)$/.exec(removed)?.[1], from = join(this.removed, removed);
    if (!id || !existsSync(from)) throw new WaymarkError('USAGE', 'This automation is not here any more.', { reason: 'REMOVED_GONE' });
    if (existsSync(join(this.own, id))) throw new WaymarkError('CONFLICT', `There is an automation ${id} again. Nothing was changed.`, { reason: 'ID_TAKEN' });
    mkdirSync(this.own, { recursive: true });
    atomicRenameSync(from, join(this.own, id));
    const item = this.plaza.registry.find(id)!;
    this.plaza.registry.install(id, { grant: requiredPermissions(item.manifest), trust: item.hash }, by);
    for (const schedule of schedules) try { this.schedules()?.restore(schedule); } catch { /* it was restored or removed for good by itself */ }
    return { id };
  }

  private async clearOut(now = Date.now()): Promise<void> {
    try {
      for (const name of await readdir(this.removed)) {
        const expired = /^\d{13}-mine\./.test(name) && now - Number(name.slice(0, 13)) > REMOVED_DAYS * 86_400_000;
        if (expired || /^declined-[a-f0-9-]{36}$/.test(name)) await rm(join(this.removed, name), { recursive: true, force: true });
      }
    } catch (error) { console.warn('[waymark] Could not finish cleaning retired scripts:', error); }
  }

  /**
   * Whether a schedule made for one version goes on with another. One that only reads does within the same first number
   * (#329), and so does a script of the person's own: they have changed it themselves, and it is theirs to run.
   */
  fits({ id, version, automation }: PackageManifest, planned: string): boolean {
    return version === planned || (automation!.effects === 'read' || Boolean(this.plaza.registry.entry(id)?.source.own)) && version.split('.')[0] === planned.split('.')[0];
  }
}

/** Another first number says that it goes further than before, so a schedule asks again. */
function nextVersion({ version, automation }: PackageManifest, effect: RecipeEffect): string {
  const [major, minor] = version.split('.').map(Number), further = effectRank(effect) > effectRank(highestEffect(automation!.recipe!)), next = further ? `${major + 1}.0.0` : `${major}.${minor + 1}.0`;
  return compareVersions(next, version) > 0 ? next : `${major}.${minor + 1}.0`;
}
