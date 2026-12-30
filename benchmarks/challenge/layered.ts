import type { Page } from 'playwright-core';
import { runAs } from '../../src/audit/Actor.js';
import type { PageFacts } from '../../src/challenge/settle.js';
import { FACTS } from '../../src/challenge/classifier.js';
import { CLASSES, type PageClass } from './classifierSet.js';
import { fingerprint, layeredSet, type LayeredPage } from './layeredSet.js';
import { LAYERED_LANGUAGES, type LayeredLanguage } from './layeredWords.js';
import { confusion, inClusters, none, scores, share, type Matrix, type Score, type Share } from './metrics.js';
import { mine, WHOLE, type Part } from './part.js';
import { AGENT, startSite, startStand, type Site, type Stand } from './stand.js';
import { withhold, type Withheld } from './withhold.js';

export interface LayeredRow {
  id: string; label: PageClass; language: string; template: number; layer: string; widget: string; framing: string; shell: string; traits: string[];
  /** The runtime has an open challenge job for the page once all of it is there, and of what kind. */
  locked: boolean; kind?: string;
  /** It had one at the first look, before frames and late parts were there. */
  early: boolean;
  /** Its facts say that some frame asks for a one-time code. */
  codeForm: boolean;
  /** The two together: which of the four classes the runtime takes the page for. */
  said: PageClass;
  /** One-time codes: what was typed reached the server as it was typed. */
  flow?: boolean; problem?: string;
  /** A call that did not come back within `PATIENCE_MS`. The page may have what it needed all the same (#434). */
  stuck?: string;
}

export interface LayeredReport {
  seed: string; set: string; pages: number; templates: number; withheld: Withheld;
  matrix: Matrix; accuracy: Share; classes: Record<string, Score>; macroF1: number;
  /** The one decision that has an effect: is there a check that somebody has to pass? */
  decision: { classes: Record<string, Score>; macroF1: number };
  codeHeldUp: Share & { templates: number; clusters: [number, number]; upperIfNone?: number }; codeByLanguage: Record<string, Share>; codeByLayer: Record<string, Share>; codeByTrait: Record<string, Share>;
  codeBlocked: Share; codeStuck: Share; plainHeldUp: Share; plainByTrait: Record<string, Share>;
  missed: Share & { templates: number; clusters: [number, number] }; missedByLanguage: Record<string, Share>; missedByLayer: Record<string, Share>; missedByWidget: Record<string, Share>; missedByMarkup: Record<string, Share>;
  bothMissed: Share; bothByTrait: Record<string, Share>;
  rows: LayeredRow[];
}

/** Longer than any call here takes that comes back at all. */
const PATIENCE_MS = 30_000;
class Stuck extends Error {}
/** The call goes on where it is; only the run does not wait for it any longer. */
function patiently<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Stuck(what)), PATIENCE_MS); })]).finally(() => clearTimeout(timer));
}

export const saidOf = (locked: boolean, codeForm: boolean): PageClass => locked ? codeForm ? 'both' : 'challenge' : codeForm ? 'otp' : 'plain';

export function reportOnLayers(rows: LayeredRow[], seed: string, set: string, withheld: Withheld): LayeredReport {
  const of = (label: PageClass) => rows.filter(row => row.label === label), code = of('otp'), checks = of('challenge'), both = of('both'), others = of('plain');
  const by = (list: LayeredRow[], keys: (row: LayeredRow) => string[], hit: (row: LayeredRow) => boolean): Record<string, Share> => Object.fromEntries([...new Set(list.flatMap(keys))].map(name => { const group = list.filter(row => keys(row).includes(name)); return [name, share(group.filter(hit).length, group.length)]; }));
  const clustered = (list: LayeredRow[], hit: (row: LayeredRow) => boolean) => ({ ...share(list.filter(hit).length, list.length), templates: new Set(list.filter(hit).map(row => row.template)).size, clusters: inClusters(list.map(row => ({ cluster: row.template, hit: hit(row) })), seed) });
  const locked = (row: LayeredRow) => row.locked, missed = (row: LayeredRow) => !row.locked, trait = (row: LayeredRow) => row.traits.length ? row.traits : ['nothing in common'];
  const four = scores(rows.map(row => ({ truth: row.label, said: row.said })), CLASSES), held = clustered(code, locked), independent = new Set(code.map(row => row.template)).size;
  return {
    seed, set, withheld, pages: rows.length, templates: new Set(rows.map(row => row.template)).size,
    matrix: confusion(rows.map(row => ({ truth: row.label, said: row.said })), CLASSES, CLASSES), accuracy: share(rows.filter(row => row.label === row.said).length, rows.length), classes: four.classes, macroF1: four.macroF1,
    decision: scores(rows.map(row => ({ truth: row.label === 'challenge' || row.label === 'both' ? 'check' : 'no check', said: row.locked ? 'check' : 'no check' })), ['check', 'no check']),
    codeHeldUp: { ...held, ...(held.hits ? {} : { upperIfNone: none(independent) }) }, codeByLanguage: by(code, row => [row.language], locked), codeByLayer: by(code, row => [row.layer], locked), codeByTrait: by(code, trait, locked),
    codeBlocked: share(code.filter(row => row.flow === false).length, code.length), codeStuck: share(code.filter(row => row.stuck).length, code.length), plainHeldUp: share(others.filter(locked).length, others.length), plainByTrait: by(others, trait, locked),
    missed: clustered(checks, missed), missedByLanguage: by(checks, row => [row.language], missed), missedByLayer: by(checks, row => [row.layer], missed), missedByWidget: by(checks, row => [row.widget], missed), missedByMarkup: by(checks, trait, missed),
    bothMissed: share(both.filter(missed).length, both.length), bothByTrait: by(both, trait, missed), rows
  };
}

/** The pages of the set on a site of two origins: what stands in a foreign frame comes from the other one. */
export async function serve(pages: readonly LayeredPage[]): Promise<Site> {
  const byId = new Map(pages.map(page => [page.id, page]));
  const site: Site = await startSite(path => { const [, set, id, part = ''] = path.split('/'); return set === 'set' ? byId.get(id)?.documents[part]?.replaceAll('%OTHER%', site.other) : path === '/' ? '<!doctype html><title>Start</title>' : undefined; }, () => '<!doctype html><title>OK</title><h1>OK</h1>');
  return site;
}

/** Until the frames are loaded and whatever comes late has come. */
export async function whole(live: Page, page: LayeredPage): Promise<void> {
  if (page.layer === 'mounted') await live.waitForFunction(() => document.documentElement.dataset.here === '1', undefined, { timeout: 15_000 });
  const frames = Object.keys(page.documents).length;
  for (let i = 0; i < 100 && live.frames().length < frames; i++) await new Promise(done => setTimeout(done, 50));
  await Promise.all(live.frames().map(frame => frame.waitForLoadState('load', { timeout: 15_000 })));
}

export async function runLayeredSet(opts: { seed: string; templates?: number; languages?: readonly LayeredLanguage[]; without?: Withheld; part?: Part; headless: boolean; log(line: string): void }): Promise<LayeredReport> {
  // The number of the set is that of all its pages, also when this run looks at a part of them.
  const all = layeredSet(opts.seed, opts.templates, opts.languages ?? LAYERED_LANGUAGES), set = fingerprint(all), pages = all.filter(page => mine(opts.part ?? WHOLE, page.template)), what = opts.without ?? 'nothing', site = await serve(pages), rows: LayeredRow[] = [];
  // Whether a check is passed is another question: here nothing is tried.
  const stand = await startStand(opts.headless, config => { config.challenge.maxOcrAttempts = 0; config.challenge.ocrPrewarm = 'off'; });
  opts.log(`${pages.length} pages, set ${set.slice(0, 16)}, without: ${what}`);
  let undo = () => undefined as void;
  try {
    await runAs(AGENT, async () => {
      const { id } = await stand.runtime.tabs('new', undefined, `${site.base}/`) as { id: number };
      undo = withhold(await stand.runtime.getPage(id), what);
      for (const page of pages) {
        rows.push(await look(stand, site, page));
        if (rows.length % 50 === 0) opts.log(`${rows.length}/${pages.length} pages`);
      }
    });
  } finally { undo(); await stand.close(); await site.close(); }
  return reportOnLayers(rows, opts.seed, set, what);
}

async function look(stand: Stand, site: Site, page: LayeredPage): Promise<LayeredRow> {
  const { runtime, challenges } = stand, { id } = await runtime.tabs('new', undefined, `${site.base}/set/${page.id}`) as { id: number };
  const open = () => challenges.list().find(item => item.pageId === id && !['resolved_unverified', 'cancelled'].includes(item.status));
  try {
    // The look that an agent's first call takes, and another one when all of the page is there.
    await runtime.snapshot(id);
    const early = Boolean(open()), live = await runtime.getPage(id);
    await whole(live, page);
    const { refs } = await runtime.snapshot(id), job = open();
    const facts = await Promise.all(live.frames().map(frame => frame.evaluate(FACTS).catch(() => undefined) as Promise<PageFacts | undefined>)), codeForm = facts.some(item => item?.otpForm);
    const { label, language, template, layer, widget, framing, shell, traits } = page;
    return {
      id: page.id, label, language, template, layer, widget, framing, shell, traits, locked: Boolean(job), ...(job ? { kind: job.kind } : {}), early, codeForm, said: saidOf(Boolean(job), codeForm),
      ...(label === 'otp' ? await enterCode(stand, site, page, id, refs) : {})
    };
  } finally { await patiently(runtime.tabs('close', id), 'close').catch(() => undefined); }
}

/** What the person came for: the code goes in and the server gets it. What the server has got counts, also when the call that sent it is stuck. */
async function enterCode({ runtime }: Stand, site: Site, page: LayeredPage, tab: number, refs: Record<string, { ref: string; name: string }>): Promise<Pick<LayeredRow, 'flow' | 'problem' | 'stuck'>> {
  const { fields, confirm } = page.entry!, list = Object.values(refs), wanted = fields.map(field => field.value).join(''), find = (name: string) => { const found = list.find(item => item.name === name); if (!found) throw new Error(`nothing is called "${name}"`); return found.ref; };
  const trouble: Pick<LayeredRow, 'problem' | 'stuck'> = {};
  try {
    await patiently(runtime.act({ page: tab, kind: 'fill', speed: 'instant', fields: fields.map(({ name, value }) => ({ ref: find(name), value })) }), 'fill');
    if (confirm) await patiently(runtime.act({ page: tab, kind: 'click', ref: find(confirm) }), 'click');
  } catch (error) { if (error instanceof Stuck) trouble.stuck = error.message; else trouble.problem = (error as Error).message.split('\n')[0].slice(0, 160); }
  const receipt = () => site.received.find(item => item.path.endsWith(`/${page.id}`));
  for (let i = 0; i < 60 && !receipt(); i++) await new Promise(done => setTimeout(done, 50));
  const got = receipt(), sent = got && [...new URLSearchParams(got.body)].filter(([name]) => name !== 'trust').map(([, value]) => value).join('');
  return sent === wanted ? { flow: true, ...trouble } : { flow: false, ...trouble, problem: trouble.problem ?? (got ? `the server received ${got.body.slice(0, 120)}` : 'nothing reached the server') };
}
