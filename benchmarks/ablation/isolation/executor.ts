import './stdoutGuard.js';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExecutorContext, Issue } from './child.js';
import { FrameChannel } from './frames.js';
import { startForwarder } from './remote.js';
import { BACKENDS, type Message } from './schema.js';
import { runSimTask } from './simTask.js';

/**
 * The executor (review r7 §4): the agent loop and the browser, in a process (or container) of its own. It knows the
 * public issue only, reaches the site through its loopback forwarder (tunnelled to the coordinator), asks the
 * coordinator for every model turn and hands it every ledger row. Started as
 *   node --import tsx benchmarks/ablation/isolation/executor.ts --backend browser|http-sim
 * with the channel on stdin/stdout and diagnostics on stderr. It exits when the coordinator ends stdin.
 */

async function main(): Promise<void> {
  const at = process.argv.indexOf('--backend'), backend = process.argv[at + 1];
  if (at < 0 || !(BACKENDS as readonly string[]).includes(backend)) throw new Error('usage: executor.ts --backend browser|http-sim');
  let issueArrived!: (m: Message) => void;
  const issueP = new Promise<Message>(r => { issueArrived = r; });
  const channel: FrameChannel = new FrameChannel(process.stdin, process.stdout, 'c2e', {
    message: m => { if (m.type === 'attempt.issue') issueArrived(m); else if (m.type === 'error') { process.stderr.write(`coordinator error: ${String(m.code)} ${String(m.message)}\n`); process.exitCode = 3; channel.close(); } },
    violation: err => { process.stderr.write(`protocol violation from the coordinator: ${err.message}\n`); process.exitCode = 4; }
  });
  channel.send({ type: 'hello', version: 'wm-executor/1', pid: process.pid, env_keys: Object.keys(process.env).sort(), backend });
  const issue = (await issueP) as unknown as Issue;
  const forwarder = await startForwarder(channel);
  const x: ExecutorContext = { channel, issue, forwarder };
  try {
    if (backend === 'browser') {
      // Imported here so the no-browser executor never loads the browser runtime.
      const { runBrowserAttempt } = await import('./browserTask.js');
      await runBrowserAttempt(x);
    } else await runSimTask(x);
  } finally { await forwarder.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => { process.stderr.write(`${(err as Error).stack ?? err}\n`); process.exitCode = 1; process.stdin.destroy(); });
}
