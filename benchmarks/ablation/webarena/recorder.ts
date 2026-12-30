import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { sha256 } from '../canonical.js';
import { createOnce } from '../claims.js';
import { minimalEnv } from '../isolation/launch.js';
import { compileWebArena, type Endpoints } from './compile.js';
import { liveHelpers } from './helpers.js';
import { OFFICIAL_PORT_VERSION, playwrightOfficialPage, scoreOfficial } from './official.js';
import { RecordingPage, type OfficialTrace } from './trace.js';

/**
 * Runs the official evaluator on the frozen copies of one attempt's end state and records what it asked and got
 * (trace.ts). Question: who may see the eval spec while the environment is still up? Invariant: only this process. The
 * session starts it with the task id, the copies' addresses and the page address at the end of the attempt; it reads
 * the pinned task list itself, and tells the session only whether a trace was written. The score it computes on the way
 * is not reported and not used: the verifier computes it again from the trace and the attempt's answer.
 */

export interface RecordRequest {
  task_id: string;
  /** The pinned task list on this machine. */
  manifest: string;
  endpoints: Endpoints;
  /** The attempt's last page address, already on the copies' addresses. */
  final_url: string;
  /** An installed browser ("chrome", "msedge"); null: Playwright's own Chromium. */
  channel: string | null;
  out: string;
}
export interface RecordReply { ok: boolean; reason: string | null; ops: number }

export type Recorder = (request: RecordRequest) => Promise<RecordReply>;

export async function record(request: RecordRequest): Promise<RecordReply> {
  const [task] = compileWebArena(readFileSync(request.manifest), request.endpoints, { select: t => String(t.task_id) === request.task_id }).privateEval;
  if (!task) throw new Error(`no task ${request.task_id} in the pinned list`);
  const browser = await chromium.launch({ headless: true, ...(request.channel ? { channel: request.channel } : {}) });
  try {
    const context = await browser.newContext(), page = await context.newPage(), official = playwrightOfficialPage(page);
    await official.goto(request.final_url);
    const recording = new RecordingPage(official), shop = request.endpoints.shopping;
    const score = await scoreOfficial(task.eval, { answer: '', final_url: request.final_url, adaptation: [] }, recording, { tokenizer: null, last_page: 'rebuilt', helpers: recording.helpers(liveHelpers(shop.origin)) });
    const trace: OfficialTrace = { schema: 'wm-official-trace/1', task_id: request.task_id, release: task.release, eval_sha256: sha256(JSON.stringify(task.eval)), port: OFFICIAL_PORT_VERSION, browser: `${request.channel ?? 'chromium'} ${browser.version()}`, ops: recording.ops };
    if (!createOnce(request.out, JSON.stringify(trace, null, 1) + '\n')) throw new Error('a trace of this attempt exists already; not overwritten');
    return { ok: true, reason: score.infrastructure ? 'the evaluation stopped at a page failure (kept in the trace)' : null, ops: recording.ops.length };
  } finally { await browser.close(); }
}

const TSX_IMPORT = import.meta.resolve('tsx');

/** The recorder as its own process with a minimal environment; one JSON request on stdin, one JSON reply on stdout. */
export const recordInChild: Recorder = request => new Promise(done => {
  const here = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, ['--import', TSX_IMPORT, here], { cwd: resolve(dirname(here), '..', '..', '..'), env: minimalEnv(process.env, tmpdir()), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '', stderr = '';
  const timer = setTimeout(() => child.kill(), 600_000);
  child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
  child.stderr.on('data', (c: Buffer) => { stderr = (stderr + c.toString('utf8')).slice(-2000); });
  child.once('error', err => { clearTimeout(timer); done({ ok: false, reason: `the recorder did not start: ${err.message}`, ops: 0 }); });
  child.once('close', code => {
    clearTimeout(timer);
    try { done(JSON.parse(stdout) as RecordReply); } catch { done({ ok: false, reason: `the recorder ended (${code}) without a reply: ${stderr.trim().split('\n').at(-1) ?? ''}`.slice(0, 300), ops: 0 }); }
  });
  child.stdin.end(JSON.stringify(request));
});

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const reply = await record(JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordRequest).catch((err: Error): RecordReply => ({ ok: false, reason: err.message.split('\n')[0].slice(0, 300), ops: 0 }));
  process.stdout.write(JSON.stringify(reply));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
