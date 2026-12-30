import { runAs } from '../../src/audit/Actor.js';
import type { PageFacts } from '../../src/challenge/settle.js';
import { FACTS } from '../../src/challenge/classifier.js';
import { CLASSES, classifierSet, type PageClass, type SetPage } from './classifierSet.js';
import { confusion, scores, share, type Matrix, type Score, type Share } from './metrics.js';
import { mine, WHOLE, type Part } from './part.js';
import { AGENT, startSite, startStand } from './stand.js';
import { WORDS } from './words.js';

export interface ClassifiedPage { id: string; label: PageClass; language: string; template: number; widget: string; framing: string; /** The runtime opened a challenge job. */ locked: boolean; kind?: string; /** The page's facts say that it asks for a one-time code. */ otpForm: boolean; /** One-time codes: the code was entered and reached the server. */ flow?: boolean; problem?: string }
export interface ClassifierReport {
  pages: number; templates: number; seed: string;
  matrix: Matrix;
  /** Whether a page is held up by a challenge: the one decision the runtime takes from its classifier. */
  decision: { classes: Record<string, Score>; macroF1: number };
  otpMisLock: Share; otpFlowBlocked: Share; plainMisLock: Share;
  missedByWidget: Record<string, Share>; misLockByLanguage: Record<string, Share>;
  rows: ClassifiedPage[];
}

const ANSWERS = ['challenge', 'otp form', 'nothing'] as const;
export const holdsChallenge = (label: PageClass) => label === 'challenge' || label === 'both';

export function reportOn(rows: ClassifiedPage[], seed: string): ClassifierReport {
  const of = (label: PageClass) => rows.filter(row => row.label === label), otp = of('otp'), by = (list: ClassifiedPage[], key: 'widget' | 'language', hit: (row: ClassifiedPage) => boolean) =>
    Object.fromEntries([...new Set(list.map(row => row[key]))].sort().map(name => { const group = list.filter(row => row[key] === name); return [name, share(group.filter(hit).length, group.length)]; }));
  return {
    pages: rows.length, templates: new Set(rows.map(row => row.template)).size, seed,
    matrix: confusion(rows.map(row => ({ truth: row.label, said: row.locked ? 'challenge' : row.otpForm ? 'otp form' : 'nothing' })), CLASSES, ANSWERS),
    decision: scores(rows.map(row => ({ truth: holdsChallenge(row.label) ? 'challenge' : 'no challenge', said: row.locked ? 'challenge' : 'no challenge' })), ['challenge', 'no challenge']),
    otpMisLock: share(otp.filter(row => row.locked).length, otp.length), otpFlowBlocked: share(otp.filter(row => row.flow === false).length, otp.length), plainMisLock: share(of('plain').filter(row => row.locked).length, of('plain').length),
    missedByWidget: by(of('challenge'), 'widget', row => !row.locked), misLockByLanguage: by(otp, 'language', row => row.locked), rows
  };
}

export async function runClassifierSet(opts: { seed: string; templates: number; part?: Part; headless: boolean; log(line: string): void }): Promise<ClassifierReport> {
  const pages = classifierSet(opts.seed, opts.templates).filter(page => mine(opts.part ?? WHOLE, page.template)), byId = new Map(pages.map(page => [page.id, page]));
  const site = await startSite(path => { const [, set, id, part = ''] = path.split('/'); return set === 'set' ? byId.get(id)?.documents[part] : undefined; }, () => '<!doctype html><title>Done</title><h1>Done</h1>');
  // Whether a challenge is solved is another question: here nothing is tried.
  const stand = await startStand(opts.headless, config => { config.challenge.maxOcrAttempts = 0; config.challenge.ocrPrewarm = 'off'; });
  const rows: ClassifiedPage[] = [];
  try {
    await runAs(AGENT, async () => {
      for (const page of pages) {
        rows.push(await classify(stand, site, page));
        if (rows.length % 50 === 0) opts.log(`${rows.length}/${pages.length} pages`);
      }
    });
  } finally { await stand.close(); await site.close(); }
  return reportOn(rows, opts.seed);
}

async function classify(stand: Awaited<ReturnType<typeof startStand>>, site: Awaited<ReturnType<typeof startSite>>, page: SetPage): Promise<ClassifiedPage> {
  const { runtime, challenges } = stand, { id } = await runtime.tabs('new', undefined, `${site.base}/set/${page.id}`) as { id: number };
  try {
    // The look an agent's first call takes; a frame may have come after the page itself.
    const { refs } = await runtime.snapshot(id), job = challenges.list().find(item => item.pageId === id && !['resolved_unverified', 'cancelled'].includes(item.status));
    const live = await runtime.getPage(id), facts = await Promise.all(live.frames().map(frame => frame.evaluate(FACTS).catch(() => undefined) as Promise<PageFacts | undefined>));
    const row: ClassifiedPage = { id: page.id, label: page.label, language: page.language, template: page.template, widget: page.widget, framing: page.framing, locked: Boolean(job), ...(job ? { kind: job.kind } : {}), otpForm: facts.some(item => item?.otpForm) };
    return page.label === 'otp' ? { ...row, ...await enterCode(stand, site, page, id, refs) } : row;
  } finally { await runtime.tabs('close', id).catch(() => undefined); }
}

/** What the person or agent came for: the code goes in and the server gets it. */
async function enterCode({ runtime }: Awaited<ReturnType<typeof startStand>>, site: Awaited<ReturnType<typeof startSite>>, page: SetPage, tab: number, refs: Record<string, { ref: string; name: string }>): Promise<Pick<ClassifiedPage, 'flow' | 'problem'>> {
  const w = WORDS[page.language], code = '402917', list = Object.values(refs), fields = page.widget === 'boxes' ? [...code].map((digit, i) => ({ name: `${w.code} ${i + 1}`, value: digit })) : [{ name: w.code, value: code }];
  try {
    await runtime.act({ page: tab, kind: 'fill', speed: 'instant', fields: fields.map(({ name, value }) => ({ ref: list.find(item => item.name === name)!.ref, value })) });
    await runtime.act({ page: tab, kind: 'click', ref: list.find(item => item.name === w.confirm)!.ref });
    for (let i = 0; i < 40 && !site.received.some(item => item.path.endsWith(page.id)); i++) await new Promise(done => setTimeout(done, 50));
    const got = site.received.find(item => item.path.endsWith(page.id));
    return got && [...new URLSearchParams(got.body).values()].join('') === code ? { flow: true } : { flow: false, problem: got ? `the server received ${got.body}` : 'nothing reached the server' };
  } catch (error) { return { flow: false, problem: (error as Error).message.split('\n')[0].slice(0, 160) }; }
}
