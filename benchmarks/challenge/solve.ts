import { execFileSync } from 'node:child_process';
import { runAs } from '../../src/audit/Actor.js';
import { percentile } from '../control-suite/biometrics.js';
import { share, type Share } from './metrics.js';
import { mine, WHOLE, type Part } from './part.js';
import { sample, SOLVER_KINDS, type Sample, type SolverKind } from './solverSets.js';
import { AGENT, startSite, startStand } from './stand.js';

export interface SolvedSample { kind: SolverKind; index: number; level: string; /** The first answer the server got was right. */ right: boolean; answered: boolean; /** Left to the AI step or a person. */ handedOff: boolean; ms: number; /** Sliders: pixels between the answer and the gap. */ missPx?: number; status?: string; detail?: string }
export interface SolverReport { seed: string; perKind: number; library: string; kinds: Record<string, { firstTry: Share; handedOff: Share; notRecognised: number; ms: { p50?: number; p90?: number }; byLevel: Record<string, Share> }>; rows: SolvedSample[] }

export function reportOnSolvers(rows: SolvedSample[], seed: string, perKind: number, library: string): SolverReport {
  return {
    seed, perKind, library, rows, kinds: Object.fromEntries([...new Set(rows.map(row => row.kind))].map(kind => {
      const own = rows.filter(row => row.kind === kind), times = own.map(row => row.ms);
      return [kind, {
        firstTry: share(own.filter(row => row.right).length, own.length), handedOff: share(own.filter(row => row.handedOff).length, own.length), notRecognised: own.filter(row => !row.status).length,
        ms: { p50: percentile(times, 0.5), p90: percentile(times, 0.9) },
        byLevel: Object.fromEntries([...new Set(own.map(row => row.level))].map(level => { const list = own.filter(row => row.level === level); return [level, share(list.filter(row => row.right).length, list.length)]; }))
      }];
    }))
  };
}

const VERSIONS = `import importlib.metadata as m
for name in ("ddddocr", "opencv-python", "onnxruntime"):
    try: print(name, m.version(name), end="; ")
    except m.PackageNotFoundError: pass`;
/** What the numbers of a solver belong to: another version of the picture library may answer in another way (#418). */
function libraryOf({ pythonCommand, pythonFallback }: { pythonCommand: string; pythonFallback: string }): string {
  for (const command of [pythonCommand, pythonFallback]) try { return execFileSync(command, ['-c', VERSIONS], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim().replace(/;$/, '') || 'no picture library'; } catch { /* the next one */ }
  return 'no Python';
}

export async function runSolverSets(opts: { seed: string; perKind: number; part?: Part; headless: boolean; python?: string; kinds?: readonly SolverKind[]; log(line: string): void }): Promise<SolverReport> {
  const made = new Map<string, Sample>(), verdicts = new Map<string, boolean>(), misses = new Map<string, number>();
  const site = await startSite(path => made.get(path)?.html, (path, body) => {
    // Only the first answer counts; a solver that tries again after a no has not solved it at first try.
    const item = made.get(path)!, answer = String(JSON.parse(body)), right = item.judge(answer);
    if (!verdicts.has(path)) { verdicts.set(path, right); if (item.miss) misses.set(path, item.miss(answer)); }
    return right ? 'Passed' : 'That was not right';
  });
  const stand = await startStand(opts.headless, config => { if (opts.python) config.challenge.pythonCommand = opts.python; });
  const rows: SolvedSample[] = [];
  try {
    await runAs(AGENT, async () => {
      for (const kind of opts.kinds ?? SOLVER_KINDS) {
        for (let index = 0; index < opts.perKind; index++) {
          if (!mine(opts.part ?? WHOLE, index)) continue;
          const path = `/${kind}/${index}`, item = sample(opts.seed, kind, index), from = Date.now();
          made.set(path, item);
          const { id } = await stand.runtime.tabs('new') as { id: number };
          await stand.runtime.navigateAction(id, 'url', site.base + path);
          // Opening waits for the local attempt; its answer may still be on its way to the server.
          for (let i = 0; i < 20 && !verdicts.has(path); i++) await new Promise(done => setTimeout(done, 50));
          const job = stand.challenges.list().find(entry => entry.pageId === id);
          rows.push({ kind, index, level: item.level, right: verdicts.get(path) === true, answered: verdicts.has(path), handedOff: Boolean(job && ['ai_recovery_required', 'human_required'].includes(job.status)), ms: Date.now() - from, ...(misses.has(path) ? { missPx: misses.get(path) } : {}), ...(job ? { status: job.status, detail: job.detail } : {}) });
          await stand.runtime.tabs('close', id).catch(() => undefined);
          made.delete(path);
          if (rows.length % 25 === 0) opts.log(`${kind}: ${index + 1}/${opts.perKind}`);
        }
      }
    });
  } finally { await stand.close(); await site.close(); }
  return reportOnSolvers(rows, opts.seed, opts.perKind, libraryOf(stand.config.challenge));
}
