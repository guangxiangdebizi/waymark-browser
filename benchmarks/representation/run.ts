/**
 * E1 / Table 1: what an agent is shown for a page under six representations, measured on the released runtime.
 *
 *   npm run bench:representation                      capture 6 pages x 3 loads, then analyse
 *   npm run bench:representation -- --analyze-only <results dir>   recompute every table from the saved captures
 *
 * Options: --loads N (default 3), --pages 01,04 (fixture prefixes), --out <dir>, --allow-dirty, --python <exe>.
 * Results go to benchmarks/representation/results/<UTC date>-<short commit>/ unless --out is given.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, release, totalmem, version as osVersion } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { analyze } from './lib/analyze.js';
import { AX_RULES_VERSION, CLEANED, serializeFrames } from './lib/axSerialize.js';
import { browserProduct, captureLoad, CONFIG_OVERRIDES, sha256, startFixtureServer, startHarness, type BrowserProduct } from './lib/capture.js';
import { tokenizerProvenance } from './lib/tokens.js';
import { TRUTH_RULES_VERSION, type GroundTruth } from './lib/truth.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');

function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const git = (...args: string[]) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8' }).trim();
const pkgVersion = (name: string) => JSON.parse(readFileSync(join(REPO, 'node_modules', name, 'package.json'), 'utf8')).version as string;

export function loadFixtures(): Map<string, Buffer> {
  const sums = new Map(readFileSync(join(HERE, 'fixtures', 'SHA256SUMS'), 'utf8').trim().split(/\r?\n/).map(line => {
    const [hash, name] = line.split(/\s+\*?/);
    return [name, hash] as const;
  }));
  const files = new Map<string, Buffer>();
  for (const [name, hash] of sums) {
    const bytes = readFileSync(join(HERE, 'fixtures', name));
    if (sha256(bytes) !== hash) throw new Error(`fixture ${name} does not match SHA256SUMS (${sha256(bytes)} != ${hash}); refusing to measure`);
    files.set(name, bytes);
  }
  return files;
}

export function loadTruths(): GroundTruth[] {
  return readdirSync(join(HERE, 'ground_truth')).filter(f => f.endsWith('.json')).sort()
    .map(f => JSON.parse(readFileSync(join(HERE, 'ground_truth', f), 'utf8')) as GroundTruth);
}

function provenance() {
  const status = git('status', '--porcelain', '--untracked-files=all');
  return {
    commit: git('rev-parse', 'HEAD'),
    shortCommit: git('rev-parse', '--short=7', 'HEAD'),
    branch: git('rev-parse', '--abbrev-ref', 'HEAD'),
    dirty: status.length > 0,
    dirtyFiles: status ? status.split('\n') : [],
    waymarkVersion: JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version as string,
    node: process.version,
    os: { platform: platform(), release: release(), version: osVersion(), arch: arch(), cpu: cpus()[0]?.model, cpus: cpus().length, totalMemGiB: +(totalmem() / 2 ** 30).toFixed(1) },
    dependencies: { 'playwright-core': pkgVersion('playwright-core'), '@modelcontextprotocol/sdk': pkgVersion('@modelcontextprotocol/sdk'), 'js-tiktoken': pkgVersion('js-tiktoken') },
    waymarkEnv: Object.keys(process.env).filter(k => k.startsWith('WAYMARK_')).sort(),
  };
}

function runHistorical(outDir: string) {
  const python = option('python') ?? process.env.REPR_BENCH_PYTHON ?? [join(HERE, 'historical/.venv/Scripts/python.exe'), join(HERE, 'historical/.venv/bin/python')].find(existsSync) ?? 'python';
  const result = spawnSync(python, ['-I', join(HERE, 'historical/py_serialize.py'), join(HERE, 'fixtures')], { maxBuffer: 64 * 2 ** 20 });
  const shown = relative(HERE, python).startsWith('..') ? python : relative(HERE, python).replace(/\\/g, '/');
  const dir = join(outDir, 'raw', 'historical');
  mkdirSync(dir, { recursive: true });
  if (result.status !== 0 || result.error) {
    const reason = `python historical serialiser failed (${python}): ${result.error?.message ?? result.stderr.toString().trim().split('\n').pop()}`;
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ ok: false, python: shown, reason }, null, 2));
    return { ok: false, python: shown, reason };
  }
  const out = JSON.parse(result.stdout.toString('utf8'));
  for (const [file, sc] of Object.entries(out.scenarios as Record<string, { cleaned_a11y_tree: string; waymark_snapshot: string }>)) {
    writeFileSync(join(dir, `${file}.cleaned_a11y_tree.txt`), sc.cleaned_a11y_tree);
    writeFileSync(join(dir, `${file}.waymark_snapshot.txt`), sc.waymark_snapshot);
  }
  const meta = { ok: true, python: shown, pythonVersion: out.python, beautifulsoup4: out.beautifulsoup4, lxml: out.lxml, script: out.script, scriptSha256: out.script_sha256, scenarios: Object.fromEntries(Object.entries(out.scenarios as Record<string, { scenario_id: string; url: string; interactive_refs: number; headings: number }>).map(([k, v]) => [k, { scenario_id: v.scenario_id, url: v.url, interactive_refs: v.interactive_refs, headings: v.headings }])) };
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  return meta;
}

async function capture() {
  const prov = provenance();
  if (prov.dirty && !flag('allow-dirty')) throw new Error(`working tree is not clean; commit first or pass --allow-dirty:\n${prov.dirtyFiles.join('\n')}`);
  const fixtures = loadFixtures();
  const only = option('pages')?.split(',');
  const truths = loadTruths().filter(t => !only || only.some(prefix => t.fixture.startsWith(prefix)));
  const loads = Number(option('loads') ?? 3);
  const startedAt = new Date().toISOString();
  const outDir = resolve(option('out') ?? join(HERE, 'results', `${startedAt.slice(0, 10)}-${prov.shortCommit}`));
  if (existsSync(outDir) && readdirSync(outDir).length) throw new Error(`${outDir} is not empty; choose another --out`);
  mkdirSync(join(outDir, 'raw'), { recursive: true });
  const historical = runHistorical(outDir);
  const server = await startFixtureServer(fixtures);
  let product: BrowserProduct | undefined;
  const rounds: Array<{ load: number; order: string[]; startedAt: string; endedAt?: string; product?: string; error?: string }> = [];
  try {
    for (let load = 1; load <= loads; load++) {
      // Each load is a fresh runtime (fresh browser profile) and a fresh tab; the page order rotates per round.
      const order = truths.map((_, i) => truths[(i + load - 1) % truths.length]);
      const round: (typeof rounds)[number] = { load, order: order.map(t => t.page), startedAt: new Date().toISOString() };
      rounds.push(round);
      const harness = await startHarness(REPO);
      try {
        // Warm-up tab (a 404 page) before the measured pages: the first tab of a fresh browser can get a shorter
        // viewport; it also yields the browser product string, recorded per round.
        const seen = await warmUp(harness, server.origin);
        round.product = seen.product;
        product ??= seen;
        for (const truth of order) {
          const url = `${server.origin}/fixtures/${truth.fixture}`;
          const failedAttempts: FailedAttempt[] = [];
          for (let attempt = 1; ; attempt++) {
            const logFrom = server.log.length;
            const cap = await captureLoad(harness, url, truth.reads);
            const served = server.log.slice(logFrom).filter(entry => entry.path === `/fixtures/${truth.fixture}`);
            // Retry policy: only an attempt whose page was never requested from the fixture server (the tab did not
            // even start loading) is infrastructure, retried in a fresh tab of the same round, at most twice. It stays
            // in the ledger. Any failure after the page was served is recorded as missing, not retried.
            if (cap.errors.navigate && !served.length && attempt < MAX_ATTEMPTS) {
              failedAttempts.push({ attempt, at: new Date().toISOString(), errors: cap.errors, timingsMs: cap.timingsMs, requests: server.log.slice(logFrom) });
              process.stdout.write(`load ${load} ${truth.page}: attempt ${attempt} failed before the page was requested (${cap.errors.navigate}); retrying in a new tab\n`);
              await closeStray(harness, url);
              continue;
            }
            writeLoad(outDir, truth, load, cap, served, server.log.slice(logFrom), failedAttempts);
            process.stdout.write(`load ${load} ${truth.page}: ${Object.keys(cap.errors).length ? 'errors ' + JSON.stringify(cap.errors) : 'ok'}${failedAttempts.length ? ` (after ${failedAttempts.length} failed attempt(s))` : ''}\n`);
            break;
          }
        }
      } catch (error) {
        round.error = error instanceof Error ? error.stack ?? error.message : String(error);
        throw error;
      } finally {
        round.endedAt = new Date().toISOString();
        await harness.close();
      }
    }
  } finally {
    await server.close();
    writeFileSync(join(outDir, 'run.json'), JSON.stringify({
      startedAt, endedAt: new Date().toISOString(), provenance: prov, loads, pages: truths.map(t => ({ page: t.page, fixture: t.fixture })),
      fixtureServer: { origin: server.origin, urlPattern: `${server.origin}/fixtures/<fixture>`, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
      fixturesSha256: Object.fromEntries([...fixtures].map(([name, bytes]) => [name, sha256(bytes)])),
      browser: product, configOverrides: CONFIG_OVERRIDES, configOtherwise: 'release defaults from config/default.json + config/development.json; no config/local.json, no settings file',
      readiness: 'per round, one warm-up tab (a 404 page) is opened and closed first; then per page: MCP navigate {url, newTab:true} (runtime default readiness and settleMs), load event + document.fonts.ready + two requestAnimationFrame; no scrolling; viewport and scroll position recorded per load',
      captureOrder: ['env', 'dom_rendered (outerHTML)', 'Accessibility.getFullAXTree per frame', 'MCP snapshot {page}', 'MCP read per declared read {page, ...args}', 'outerHTML again (state check)', 'platform fonts used by the first h1, p, a, button, label'],
      retryPolicy: 'an attempt whose page was never requested from the fixture server (navigate failed before loading started) is retried in a new tab of the same round, at most 3 attempts per load; failed attempts are kept in capture.json failedAttempts and counted in integrity.csv; failures after the page was served are recorded as missing and not retried',
      frameScope: 'all frames from Page.getFrameTree (depth-first); a frame whose AX call fails makes ax_full_cleaned missing for that load',
      networkStubs: 'none needed: the fixtures load no subresources; the fixture server answers only /fixtures/<name> (404 otherwise) and its log is kept per load',
      mcp: 'createMcpServer(runtime, ChallengeBroker) from src/mcp/server.ts, connected to the MCP SDK Client over InMemoryTransport; the counted text is result.content[*].text exactly',
      serialisation: { ax: AX_RULES_VERSION, truth: TRUTH_RULES_VERSION },
      tokenizers: tokenizerProvenance(), historical, rounds,
    }, null, 2));
  }
  return outDir;
}

const MAX_ATTEMPTS = 3;
interface FailedAttempt { attempt: number; at: string; errors: Record<string, string>; timingsMs: Record<string, number>; requests: unknown[] }

/** A navigate that timed out may still open its tab later; close any tab showing the URL before retrying. */
async function closeStray(harness: Awaited<ReturnType<typeof startHarness>>, url: string) {
  const listed = await harness.runtime.tabs('list').catch(() => []) as Array<{ id: number; url?: string }> | { tabs?: Array<{ id: number; url?: string }> };
  const tabs = Array.isArray(listed) ? listed : listed.tabs ?? [];
  for (const tab of tabs) if (tab.url === url) await harness.runtime.tabs('close', tab.id).catch(() => undefined);
}

async function warmUp(harness: Awaited<ReturnType<typeof startHarness>>, origin: string): Promise<BrowserProduct> {
  const tab = await harness.runtime.tabs('new', undefined, `${origin}/fixtures/none`) as { id: number };
  try { return await browserProduct(harness.runtime, await harness.runtime.getPage(tab.id)); }
  finally { await harness.runtime.tabs('close', tab.id).catch(() => undefined); }
}

function writeLoad(outDir: string, truth: GroundTruth, load: number, cap: Awaited<ReturnType<typeof captureLoad>>, served: unknown[], requests: unknown[], failedAttempts: FailedAttempt[]) {
  const dir = join(outDir, 'raw', truth.page, `load${load}`);
  mkdirSync(dir, { recursive: true });
  if (cap.dom_rendered !== undefined) writeFileSync(join(dir, 'dom_rendered.html'), cap.dom_rendered);
  if (cap.ax) {
    writeFileSync(join(dir, 'ax_nodes.json.gz'), gzipSync(JSON.stringify(cap.ax)));
    if (cap.ax.every(frame => frame.nodes)) writeFileSync(join(dir, 'ax_full_cleaned.txt'), serializeFrames(cap.ax.map(f => ({ frameId: f.frameId, url: f.url, nodes: f.nodes! })), CLEANED).text);
  }
  if (cap.l0) writeFileSync(join(dir, 'l0_snapshot.txt'), cap.l0.text);
  cap.reads.forEach((read, index) => { if (read.result) writeFileSync(join(dir, `read_${index + 1}.txt`), read.result.text); });
  writeFileSync(join(dir, 'capture.json'), JSON.stringify({
    url: cap.url, pageId: cap.pageId, failedAttempts, navigate: { isError: cap.navigate.isError }, served, requests, env: cap.env, state: cap.state,
    axFrames: cap.ax?.map(f => ({ frameId: f.frameId, url: f.url, nodes: f.nodes?.length, error: f.error })),
    l0: cap.l0 ? { isError: cap.l0.isError, contentItems: cap.l0.contentItems } : undefined,
    reads: cap.reads.map(r => ({ args: r.args, isError: r.result?.isError, contentItems: r.result?.contentItems, error: r.error })),
    platformFonts: cap.platformFonts, errors: cap.errors, timingsMs: cap.timingsMs,
  }, null, 2));
}

const analyzeOnly = option('analyze-only');
const dir = analyzeOnly ? resolve(analyzeOnly) : await capture();
const summary = analyze(dir, { here: HERE, truths: loadTruths(), fixtures: loadFixtures() });
process.stdout.write(summary + '\n');
process.exit(0);
