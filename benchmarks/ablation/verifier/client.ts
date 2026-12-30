import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { minimalEnv } from '../isolation/launch.js';
import type { VerifierHello, VerifyReply, VerifyRequest } from './protocol.js';

/**
 * Executor side of the verifier: spawns verifier/main.ts as a separate Node process and exchanges one JSON line per
 * request (an attempt id). This module never reads the verifier's expected-state files; it only knows the protocol.
 *
 * Review r8 §4.2 item 1 (裁判不继承网关环境): the verifier process gets an explicit minimal environment (the executor's
 * allow-list, isolation/launch.minimalEnv: what Node needs to start, no credential-like or harness variable), never the
 * session's environment with the gateway endpoint, key and configuration variables.
 */

/** The verifier's environment (exported for tests). */
export const verifierEnv = (parent: NodeJS.ProcessEnv = process.env) => minimalEnv(parent, tmpdir());

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');

export class VerifierClient {
  private nextId = 1;
  private readonly waiting = new Map<number, (reply: VerifyReply) => void>();
  private exited: Error | undefined;

  private constructor(private readonly child: ChildProcessWithoutNullStreams, readonly version: string, readonly pid: number) {}

  /** entry: test seam only (a stand-in that reports its environment); the verifier is verifier/main.ts. */
  static async start(shardDir: string, options: { entry?: string; args?: string[] } = {}): Promise<VerifierClient> {
    const child = spawn(process.execPath, ['--import', 'tsx', options.entry ?? join(here, 'main.ts'), '--shard', shardDir, ...(options.args ?? [])], { cwd: repoRoot, env: verifierEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    const lines = createInterface({ input: child.stdout });
    const hello = await new Promise<VerifierHello>((resolveHello, reject) => {
      const onExit = (code: number | null) => reject(new Error(`verifier exited (${code}) before starting: ${stderr.trim()}`));
      child.once('exit', onExit);
      lines.once('line', line => { child.off('exit', onExit); try { resolveHello(JSON.parse(line) as VerifierHello); } catch { reject(new Error(`verifier said ${line}`)); } });
    });
    const client = new VerifierClient(child, hello.hello, child.pid ?? -1);
    lines.on('line', line => {
      try {
        const reply = JSON.parse(line) as VerifyReply;
        client.waiting.get(reply.id)?.(reply);
        client.waiting.delete(reply.id);
      } catch { /* not a reply */ }
    });
    child.on('exit', code => {
      client.exited = new Error(`verifier process exited (${code}): ${stderr.trim()}`);
      for (const done of client.waiting.values()) done({ id: -1, verdict_id: '', success: false, verifiable: false, business: 'not_judgeable', protocol: 'not_completed', error: client.exited.message });
      client.waiting.clear();
    });
    return client;
  }

  /** Asks for the verdict of one attempt record; the verifier reads the record and what it references itself. */
  verify(attempt_id: string, index_sha256: string): Promise<VerifyReply> {
    if (this.exited) return Promise.reject(this.exited);
    const id = this.nextId++;
    return new Promise(resolveReply => {
      this.waiting.set(id, resolveReply);
      this.child.stdin.write(JSON.stringify({ id, attempt_id, index_sha256 } satisfies VerifyRequest) + '\n');
    });
  }

  async close(): Promise<void> {
    if (this.exited) return;
    const gone = new Promise<void>(done => this.child.once('exit', () => done()));
    this.child.stdin.end();
    await gone;
  }
}
