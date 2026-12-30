import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isLockHolderAlive, readUserDataLock } from '../core/userDataLock.js';

type Reply = { status: number; body: Record<string, any> };
type Ask = (path: string, body?: object) => Promise<Reply>;
type Options = { force?: boolean; returns?: boolean; ask?: Ask };
const refused = { code: 12 };
const legacy = { code: 10 };
const clear = { code: 0 };
/** How long the browsers wait for the new version: it starts for the first time, from files that nobody has read yet. */
const BROWSERS_WAIT_SECONDS = 300;

/** Same wait as a second start (claim.ts). Timeout never authorizes forced shutdown. */
function patience() {
  const seconds = Number(process.env.WAYMARK_START_WAIT_SECONDS);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000;
}

function local(port: number): Ask {
  return async (path, body) => {
    const reply = await fetch('http://127.0.0.1:' + port + path, {
      redirect: 'error', signal: AbortSignal.timeout(patience()), method: body ? 'POST' : 'GET',
      headers: { 'X-Waymark-Local-Settings': '1', 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body)
    });
    return { status: reply.status, body: await reply.json().catch(() => ({})) as Reply['body'] };
  };
}

const busy = (entries: Array<{ count: number }>) => ({ code: 11, count: entries.reduce((n, item) => n + item.count, 0) });

/** Run from the staged release under ELECTRON_RUN_AS_NODE. NSIS switches shortcuts only after code 0. */
export async function installerRestart(data: string, options: Options = {}): Promise<{ code: number; count?: number }> {
  const file = join(data, 'config.json');
  if (!existsSync(file)) return clear;
  const config = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const folder = config.browser?.userDataDir;
  if (!folder || !isAbsolute(folder)) return refused;
  const lock = readUserDataLock(folder);
  if (!lock || !isLockHolderAlive(lock)) return clear;
  const port = lock.port ?? config.server?.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return refused;
  const ask = options.ask ?? local(port);
  const health = await ask('/health');
  if (health.status !== 200 || !health.body.ok || health.body.pid !== lock.pid) return refused;
  const { status, body } = await ask('/api/restart');
  if (status === 404) return legacy;
  if (status !== 200 || !body.ok || !body.userDataDir || resolve(body.userDataDir) !== resolve(folder)) return refused;
  if (!body.canQuit) return legacy;
  const returns = options.returns !== false, handover = Boolean(returns && body.handover);
  const blockers = (handover ? body.handover : body).blockers;
  if (!Array.isArray(blockers)) return refused;
  if (blockers.length && !options.force) return busy(blockers);
  if (readUserDataLock(folder)?.pid !== lock.pid) return refused;
  const quit = await ask('/api/restart/quit', { returns, handover, ...(handover ? { seconds: BROWSERS_WAIT_SECONDS } : {}), force: options.force === true });
  if (quit.status === 409) return busy(quit.body.blockers);
  if (quit.status !== 200 || !quit.body.ok) return refused;
  // It closes from here on, and only this setup starts a Waymark again. Giving up early left a computer on which none ran.
  const until = Date.now() + 10 * patience();
  while (Date.now() < until) {
    const current = readUserDataLock(folder);
    if (!current || !isLockHolderAlive(current)) return clear;
    if (current.pid !== lock.pid) return refused;
    await sleep(250);
  }
  return refused;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = await installerRestart(process.argv[2], { returns: !process.argv.includes('--no-run'), force: process.argv.includes('--force') });
    if (result.count) process.stdout.write(String(result.count));
    process.exitCode = result.code;
  } catch { process.exitCode = refused.code; }
}
