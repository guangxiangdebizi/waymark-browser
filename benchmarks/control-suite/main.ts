import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { cpus, platform, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { runAs, type Actor } from '../../src/audit/Actor.js';
import { AuditLog } from '../../src/audit/AuditLog.js';
import { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../../src/capabilities/local.js';
import { ChallengeBroker } from '../../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../../src/config.js';
import { measure } from './biometrics.js';
import { record, tappingPage, type Arm } from './collect.js';
import { startFixture } from './fixture.js';
import { controlIsBlind, judgeArm, markdown, type ArmResult, type ScenarioResult, type SuiteResult } from './report.js';
import { SCENARIOS, type Hands } from './scenarios.js';
import { StageClock } from './stages.js';

const root = resolve(import.meta.dirname, '../..');
export interface Options { repeat: number; rounds: number; headless: boolean; only?: string[]; out: string; biometrics: boolean }

export function options(argv: readonly string[]): Options {
  const value = (name: string) => { const at = argv.indexOf(`--${name}`); return at < 0 ? undefined : argv[at + 1]; };
  return {
    repeat: Number(value('repeat') ?? 3), rounds: Number(value('rounds') ?? 2), headless: !argv.includes('--headed'), biometrics: !argv.includes('--no-biometrics'),
    only: value('only')?.split(','), out: resolve(value('out') ?? join(root, 'benchmarks/control-suite/results/latest'))
  };
}

const git = (...args: string[]) => { try { return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim(); } catch { return 'unknown'; } };
const actor: Actor = { agent: 'control-suite', session: 'control-suite', source: 'declared', transport: 'mcp-session' };

/**
 * The runtime as a new installation has it: only its folders and the window are set here, and that the pages of the
 * suite are sites like any other. Waymark takes the short way on pages of this computer, and that is not measured here.
 */
async function startRuntime(dir: string, headless: boolean, { base, other }: Fixture) {
  const config = loadConfig('server', { quiet: true });
  Object.assign(config.browser, { headless, userDataDir: join(dir, 'profile'), inputRules: [base, other].map(origin => ({ origin, tier: 'standard_web' })) });
  config.settingsFile = join(dir, 'settings.json');
  config.audit.directory = join(dir, 'audit');
  config.downloads = { ...config.downloads, directory: join(dir, 'downloads') };
  config.uploads = { ...config.uploads, allowedRoots: [dir] };
  config.challenge.ocrPrewarm = 'off';
  const capabilities = await createCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  new ChallengeBroker(runtime, config, capabilities);
  await runtime.launch();
  return { runtime, clock: new StageClock(runtime), executable: config.browser.executablePath };
}

type Started = Awaited<ReturnType<typeof startRuntime>>;
type Fixture = Awaited<ReturnType<typeof startFixture>>;

async function hardPages({ runtime, clock }: Started, fixture: Fixture, folder: string, opts: Options): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  for (const scenario of SCENARIOS.filter(item => !opts.only || opts.only.includes(item.id))) {
    const result: ScenarioResult = { id: scenario.id, title: scenario.title, runs: 0, passed: 0, ms: [], problems: [] };
    for (let i = 0; i < opts.repeat; i++) {
      const opened: number[] = [], from = performance.now();
      const hands: Hands = {
        runtime, fixture, folder,
        open: async path => { const { id } = await runtime.tabs('new', undefined, fixture.base + path) as { id: number }; opened.push(id); return id; },
        refs: async page => (await runtime.snapshot(page)).refs,
        act: input => clock.time(() => runtime.act(input) as Promise<Record<string, unknown>>),
        done: async page => await (await runtime.getPage(page)).evaluate(() => (window as unknown as { done: unknown[] }).done)
      };
      const outcome = await runAs(actor, () => scenario.run(hands)).catch(error => (error as Error).message.split('\n')[0]);
      result.runs++; result.ms.push(performance.now() - from);
      if (outcome === true) result.passed++; else result.problems.push(outcome);
      fixture.received.length = 0;
      for (const id of opened) await runtime.tabs('close', id).catch(() => undefined);
    }
    console.error(`${result.passed}/${result.runs}  ${scenario.id}${result.problems[0] ? `: ${result.problems[0]}` : ''}`);
    results.push(result);
  }
  return results;
}

async function waymarkArm({ runtime }: Started, url: string, rounds: number): Promise<ArmResult> {
  return await runAs(actor, async () => {
    const { id } = await runtime.tabs('new', undefined, url) as { id: number }, page = await runtime.getPage(id), { refs } = await runtime.snapshot(id);
    const ref = (name: string) => Object.values(refs).find(item => item.name === name)!.ref, title = 'Waymark, default settings';
    const arm: Arm = {
      id: 'waymark', title, page,
      click: async target => { await runtime.act({ page: id, kind: 'click', ref: ref(`Target ${target + 1}`), changes: false }); },
      type: async text => { await runtime.act({ page: id, kind: 'type', ref: ref('Notes'), value: text }); },
      scroll: async dy => { await runtime.act({ page: id, kind: 'scroll', dy }); }
    };
    return judgeArm('waymark', title, measure(await record(arm, rounds)));
  });
}

/** Playwright by itself, each function with its defaults: what an agent script does without Waymark. */
async function bareArm(url: string, rounds: number, headless: boolean, executablePath: string): Promise<{ arm: ArmResult; version: string }> {
  const browser = await chromium.launch({ headless, executablePath });
  try {
    const page = await browser.newPage(), title = 'Playwright alone';
    await page.goto(url);
    const arm: Arm = {
      id: 'playwright', title, page,
      click: target => page.getByRole('button', { name: `Target ${target + 1}`, exact: true }).click(),
      type: text => page.getByRole('textbox', { name: 'Notes' }).pressSequentially(text),
      scroll: dy => page.mouse.wheel(0, dy)
    };
    return { arm: judgeArm('playwright', title, measure(await record(arm, rounds))), version: browser.version() };
  } finally { await browser.close(); }
}

export async function runSuite(opts: Options): Promise<SuiteResult> {
  const dir = mkdtempSync(join(tmpdir(), 'wm-control-suite-')), fixture = await startFixture({ '/tapping': tappingPage }), startedAt = new Date().toISOString();
  const started = await startRuntime(dir, opts.headless, fixture);
  try {
    const scenarios = await hardPages(started, fixture, dir, opts), arms: ArmResult[] = [], url = `${fixture.base}/tapping`;
    const executable = (started.runtime as unknown as { s: { resolveExecutable(): string } }).s.resolveExecutable();
    let browser = '';
    if (opts.biometrics) {
      arms.push(await waymarkArm(started, url, opts.rounds));
      const bare = await bareArm(url, opts.rounds, opts.headless, executable);
      arms.push(bare.arm); browser = bare.version;
    }
    const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
    return {
      schema: 'wm-control-suite/1',
      manifest: { version, commit: git('rev-parse', '--short', 'HEAD'), dirty: git('status', '--porcelain', '--', 'src') !== '', browser: `Chromium ${browser}`.trim(), executable, headless: opts.headless, os: `${platform()} ${release()}`, cpu: cpus()[0]?.model.trim(), node: process.version, repeat: opts.repeat, rounds: opts.rounds, startedAt, finishedAt: new Date().toISOString() },
      scenarios, stages: started.clock.report(), arms
    };
  } finally {
    await started.runtime.close().catch(() => undefined);
    await fixture.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => undefined);
  }
}

/** A scenario that fails, or a control that looks like a person, means that the suite or the runtime needs a look. */
export async function main(argv: readonly string[]): Promise<number> {
  const opts = options(argv), result = await runSuite(opts);
  mkdirSync(opts.out, { recursive: true });
  writeFileSync(join(opts.out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  writeFileSync(join(opts.out, 'report.md'), markdown(result));
  for (const arm of result.arms) console.error(`${arm.title}: ${arm.judged - arm.outside.length}/${arm.judged} inside published human ranges${arm.outside.length ? ` (outside: ${arm.outside.join(', ')})` : ''}`);
  console.error(`Wrote ${join(opts.out, 'report.md')}`);
  const blind = controlIsBlind(result.arms);
  if (blind) console.error('Waymark is inside no more ranges than Playwright alone: either its input has changed, or the page did not get the input of an ordinary site.');
  return blind || result.scenarios.some(item => item.passed < item.runs) ? 1 : 0;
}
