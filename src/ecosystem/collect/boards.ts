import { targetOf, waysTo, type Target } from '../../core/plaza/addresses.js';
import type { PackageManifest } from '../../core/plaza/manifest.js';
import { collectStepOf } from '../../core/plaza/recipe.js';
import { createTranslator } from '../../i18n.js';
import type { SitePackRef } from '../../core/plaza/sitePack.js';
import type { Collected } from './collector.js';
import type { Row } from './store.js';

export const UNVERIFIED = 'unverified scope';
export const DUPLICATE = 'duplicate board';

/** Derive the form and its validation together. Never mutate the signed manifest. The packs are asked for only by a list that can have boards. */
export function boardForm(manifest: PackageManifest, sitePacks: () => SitePackRef[]): PackageManifest {
  const recipe = manifest.automation?.recipe, step = recipe && collectStepOf(recipe);
  if (!recipe || step?.view !== 'lists' || !step.purposes.includes('hot.list') || recipe.inputs.properties.boards) return manifest;
  const packs = sitePacks(), options = packs.flatMap(pack => Object.entries(pack.sitePack.boards ?? {}).flatMap(([key, board]) => {
    if (!('proof' in board) || !pack.sitePack.purposes?.['hot.list']) return [];
    const targets = variants(pack, key);
    if (board.compareCity && (targets.length !== 3 || board.compareCity === key)) return [];
    if (!targets.every(target => waysTo(pack, target).length)) return [];
    return [[`${targets[0].site}:${key}`, board.title] as const];
  }));
  if (!options.length) return manifest;
  const copy = structuredClone(manifest), form = copy.automation!.recipe!;
  form.inputs.properties.boards = { type: 'array', title: 'Extra boards', items: { type: 'string', enum: options.map(([key]) => key) }, default: [] };
  form.inputs.order = [...form.inputs.order ?? Object.keys(recipe.inputs.properties), 'boards'];
  collectStepOf(form)!.boards = '{{inputs.boards}}';
  for (const language of ['en', ...Object.keys(copy.words ?? {})]) {
    copy.words ??= {};
    copy.words[language] = { ...copy.words[language], 'Extra boards': createTranslator(language).t('其他榜单'), ...Object.fromEntries(options) };
  }
  return copy;
}

export function boardLine(target: Target, visit: Row & { at: string; kind: string }, raw?: Row) {
  const src = [target.site, target.inputs.board].filter(Boolean).join(':');
  const base = { ...visit, src, t: Math.floor(Date.parse(visit.at) / 1000) };
  if (!raw || visit.kind !== 'read') return { ...base, error: visit.why ?? visit.kind };
  return { ...base, data: raw };
}

export function variants(pack: SitePackRef, name: string): Target[] {
  const board = pack.sitePack.boards?.[name];
  if (!board) return [];
  const control = 'compareCity' in board && board.compareCity;
  const keys = control ? [name, control] : [name];
  const targets = keys.flatMap(key => {
    const item = pack.sitePack.boards?.[key];
    if (!item) return [];
    return [targetOf(pack, 'hot.list', { ...('inputs' in item ? item.inputs : {}), board: key }, item.title)];
  });
  if (control) targets.push(targetOf(pack, 'hot.list', {}, pack.sitePack.purposes?.['hot.list']?.title ?? pack.id));
  return targets;
}

const signature = (result: Collected) => [...new Set(result.rows.map(row => String(row.title ?? '').normalize('NFKC').trim().toLowerCase()).filter(Boolean))].sort().join('\n');

/** Compare in one batch, before storing any local success. A missing control cannot prove a city. */
export function verifiedBoards(pack: SitePackRef, group: Collected[]): Collected[] {
  const proofs = group.map(result => {
    const key = result.target.inputs.board, board = pack.sitePack.boards?.[key];
    const returned = result.about?.returned;
    const proved = result.kind === 'read' && (!key || board && 'proof' in board && result.about?.selected === board.proof.label
      && Array.isArray(returned) && returned.length === 1 && returned[0] === board.proof.value);
    return { result, key, board, proved, titles: signature(result) };
  });
  return proofs.map(({ result, key, board, proved, titles }) => {
    if (!key) return result;
    const gap = (why: string): Collected => ({ ...result, kind: 'unread', rows: [], why });
    if (board && 'unavailable' in board) return gap(UNVERIFIED + ': ' + board.unavailable);
    if (result.kind !== 'read') return result;
    if (!proved || !titles) return gap(UNVERIFIED);
    if (board && 'compareCity' in board && board.compareCity) {
      const national = proofs.find(other => !other.key), second = proofs.find(other => other.key === board.compareCity);
      if (!national?.proved || !national.titles || !second?.proved || !second.titles || second.key === key) return gap(UNVERIFIED);
      if (new Set([national.titles, second.titles, titles]).size !== 3) return gap(DUPLICATE);
    }
    if (proofs.some(other => other.key !== key && other.proved && other.titles === titles)) return gap(DUPLICATE);
    return result;
  });
}
