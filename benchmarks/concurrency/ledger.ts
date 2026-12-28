import { randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DAY = 86_400_000;
/** Real bytes on disk, also of a ledger in several files. */
export const ledgerBytes = (dir: string): number => { try { return readdirSync(dir).filter(name => /^events.*\.jsonl$/.test(name)).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0); } catch { return 0; } };

/** A ledger of at least `mib` MiB and 500 finished tasks, as after days of work. */
export async function seedLedger(auditDir: string, taskDir: string, mib: number): Promise<number> {
  if (!mib) return 0;
  mkdirSync(auditDir, { recursive: true }); mkdirSync(taskDir, { recursive: true });
  const out = createWriteStream(join(auditDir, 'events.jsonl')), wanted = mib * 1024 ** 2, end = Date.now() - DAY / 24, span = 2.5 * DAY;
  const actions = [['mcp.call', 'info'], ['navigate', 'success'], ['read', 'success'], ['tabs.list', 'info']] as const;
  for (let i = 0, written = 0; written < wanted; i++) {
    const [action, status] = actions[i % 4], line = JSON.stringify({
      id: randomUUID(), sequence: i + 1, timestamp: new Date(end - span + span * Math.min(1, written / wanted)).toISOString(), pageId: i % 49 + 1, profile: `reader-${i % 49}`, action, status, durationMs: 900,
      before: { url: `https://example.test/a/${i}`, title: 'Article before' }, after: { url: `https://example.test/a/${i + 1}`, title: 'Article after' },
      detail: action === 'mcp.call' ? { tool: 'read', ok: true, durationMs: 900, requestChars: 120, responseChars: 4000, args: { page: 3, format: 'text' } } : { textLength: 4000, sourceLength: 9000, note: 'x'.repeat(260) },
      session: 'seed', run: 'seed', actor: { agent: 'codex', source: 'mcp-client', session: `s${i % 49}`, transport: 'mcp-session', taskId: 'seed0000', client: { name: 'codex', version: '1.0.0' } }
    }) + '\n';
    written += Buffer.byteLength(line);
    if (!out.write(line)) await new Promise<void>(done => out.once('drain', () => done()));
  }
  await new Promise<void>(done => out.end(() => done()));
  for (let i = 0; i < 500; i++) {
    const id = (0x10000000 + i).toString(16), at = new Date(end - i * 400_000).toISOString();
    writeFileSync(join(taskDir, `${id}.json`), JSON.stringify({ named: false, task: { id, name: `Browsing example.test ${i}`, client: { kind: 'codex', label: 'Codex' }, groupId: randomUUID(), profile: 'default', status: 'done', startedAt: at, lastActivityAt: at, endedAt: at, sites: ['https://example.test'], stats: { actions: 40, failed: 1, tokensEst: 20000, secondsSaved: 300 }, thumbnails: [] } }));
  }
  return ledgerBytes(auditDir);
}
