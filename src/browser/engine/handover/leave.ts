import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { BROWSER_RECORD, dropRecord, writeRecord, type BrowserRecord } from '../../../core/state/handoverRecord.js';
import type { KeeperAsk, KeeperOrder, KeeperReply } from './keeper.js';

/** Starting the keeper and bringing every page to a standstill. */
const READY_MS = 35_000;
/** How long a frame that is on its way may take to arrive. */
const FRAMES_MS = 5000;

export interface Keeper {
  port: number;
  /** The leaving Waymark is no longer connected to the browser. */
  gone(): void;
  /** Nothing is handed over after all: the keeper leaves, the browser stays with this process. */
  cancel(): Promise<void>;
}

/** The compiled entry beside this module, or the source one when Waymark itself runs from src/. */
function keeperEntry(): string[] {
  const here = dirname(fileURLToPath(import.meta.url)), compiled = join(here, 'keeperEntry.js');
  return existsSync(compiled) ? [compiled] : ['--import', 'tsx', join(here, 'keeperEntry.ts')];
}

export async function startKeeper(order: KeeperOrder): Promise<Keeper> {
  // Detached: it outlives this process. Electron's own binary runs it as Node. The folder is there for whoever reads a process list.
  const child: ChildProcess = spawn(process.execPath, [...keeperEntry(), dirname(order.record)], {
    stdio: ['pipe', 'pipe', 'ignore'], detached: true, windowsHide: true,
    env: { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }
  });
  child.stdin!.on('error', () => undefined);
  const tell = (line: KeeperOrder | KeeperAsk) => { child.stdin!.write(JSON.stringify(line) + '\n'); };
  const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); });
  let timer: NodeJS.Timeout | undefined;
  try {
    const reply = await new Promise<KeeperReply>((resolve, reject) => {
      child.once('error', reject);
      createInterface({ input: child.stdout! }).once('line', line => resolve(JSON.parse(line) as KeeperReply));
      void exited.then(() => reject(new Error('the process that keeps the browser open ended')));
      timer = setTimeout(() => reject(new Error('the browser did not stand still in time')), READY_MS);
      tell(order);
    });
    if ('failed' in reply) throw new Error(reply.failed);
    child.unref();
    for (const stream of [child.stdin, child.stdout]) (stream as unknown as { unref?: () => void }).unref?.();
    return {
      port: reply.port,
      gone: () => tell({ do: 'gone' }),
      cancel: async () => { tell({ do: 'cancel' }); await exited; }
    };
  } catch (error) {
    // Its watcher would take the browser with it: it is asked to leave first, and ended only if it does not.
    tell({ do: 'cancel' });
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000).unref())]);
    throw error;
  } finally { clearTimeout(timer); }
}

export interface LeavingBrowser {
  /** Its folder, where the record goes. */
  userDir: string;
  /** This process no longer ends the browser when it ends. */
  stopLifeline(): Promise<void>;
  /** Frames whose document was asked for and has not come. */
  framesUnderWay(): number;
  /** Closes this process's DevTools connections and nothing else. */
  disconnect(): Promise<void>;
}

/**
 * Gives a running browser to whoever starts next. At every step somebody ends the browser if things go wrong: this
 * process's own watcher until the record is written, the keeper from then on.
 */
export async function leaveBrowser(browser: LeavingBrowser, record: Omit<BrowserRecord, 'keeperPort' | 'token' | 'deadline'>, deadlineMs: number, pause?: KeeperOrder['pause']): Promise<void> {
  const token = randomBytes(32).toString('base64url'), { pid, started, port } = record;
  const keeper = await startKeeper({ pid, started, port, token, deadlineMs, record: join(browser.userDir, BROWSER_RECORD), ...(pause ? { pause } : {}) });
  try {
    // Chrome does not stop a frame of another site for a client that came after it was asked for: the next Waymark would be late.
    if (pause) for (const until = Date.now() + FRAMES_MS; browser.framesUnderWay(); await sleep(20)) if (Date.now() > until) throw new Error('one frame of a page was still loading');
    writeRecord(browser.userDir, BROWSER_RECORD, { ...record, keeperPort: keeper.port, token, deadline: new Date(Date.now() + deadlineMs).toISOString() } as BrowserRecord);
  } catch (error) { dropRecord(browser.userDir, BROWSER_RECORD); await keeper.cancel(); throw error; }
  await browser.stopLifeline();
  await browser.disconnect().catch(() => undefined);
  keeper.gone();
}
