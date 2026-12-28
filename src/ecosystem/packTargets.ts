import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { BUILTIN_SITE_PACKS } from '../core/plaza/builtinPacks.js';
import { targetQueries, type SitePackRef } from '../core/plaza/sitePack.js';
import { WaymarkError } from '../errors.js';
import type { WorkflowManifest, WorkflowStepSpec } from './workflowManifests.js';

// #129: a workflow step can name a target of a site pack ("publish button") instead of a selector. The pack lists
// ordered ways to find it; the first that matches is used. A redesign is repaired by a new pack version, and a target no
// way finds fails at once with the pack's id, version and the target's name, never by waiting.

export type SitePackLookup = (id: string) => SitePackRef | undefined;

/** The site packs that ship with Waymark; the plaza puts installed versions in front of them. */
export const builtinSitePacks: SitePackLookup = id => {
  const manifest = BUILTIN_SITE_PACKS.find(item => item.id === id);
  return manifest?.sitePack ? { id: manifest.id, version: manifest.version, sitePack: manifest.sitePack } : undefined;
};

/** The pack each step's target comes from, checked before the first step runs. */
export function packsForSteps(manifest: Pick<WorkflowManifest, 'pack' | 'steps'>, lookup: SitePackLookup): Map<number, SitePackRef> {
  const found = new Map<number, SitePackRef>();
  (manifest.steps ?? []).forEach((step, index) => {
    if (!step.target) return;
    const id = step.pack ?? manifest.pack;
    if (step.kind !== 'act') throw new WaymarkError('USAGE', `Step ${index} names a target but is a ${step.kind} step; only act steps take one. Nothing ran.`, { reason: 'TARGET_ON_NON_ACT', step: index });
    if (!id) throw new WaymarkError('USAGE', `Step ${index} names the target "${step.target}" but no site pack: give "pack" on the step or the workflow. Nothing ran.`, { reason: 'TARGET_WITHOUT_PACK', step: index });
    const pack = lookup(id);
    if (!pack) throw new WaymarkError('USAGE', `Step ${index} uses the site pack ${id}, which is neither built in nor installed. Nothing ran; install it from the plaza first.`, { reason: 'PACK_NOT_INSTALLED', step: index, pack: id });
    targetQueries(pack, step.target);
    found.set(index, pack);
  });
  return found;
}

/** Acts on a pack target, trying its ways in order. Only "not found" moves on; any other failure stops the step. */
export async function actOnPackTarget(runtime: BrowserRuntime, page: number, step: WorkflowStepSpec, pack: SitePackRef): Promise<Record<string, unknown>> {
  const ways = targetQueries(pack, step.target!);
  for (const [index, find] of ways.entries()) {
    try {
      const outcome = await runtime.act({ page, kind: step.actKind ?? 'click', find, value: step.value } as never) as Record<string, unknown>;
      return { ...outcome, target: { pack: pack.id, version: pack.version, name: step.target, way: index } };
    } catch (error) {
      if (!(error instanceof WaymarkError) || error.code !== 'TARGET_NOT_FOUND') throw error;
    }
  }
  const tried = ways.map(way => Object.entries(way).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(' ')).join('; ');
  throw new WaymarkError('TARGET_NOT_FOUND',
    `Target "${step.target}" of site pack ${pack.id} ${pack.version} is not on this page: none of its ${ways.length} ways matched (${tried}). Nothing was done on the page. Update the site pack, or check that the recipe opened the page it expects.`,
    { reason: 'PACK_TARGET_NOT_FOUND', pack: pack.id, version: pack.version, target: step.target, tried: ways });
}
