import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { AuditLog } from '../src/audit/AuditLog.js';
import { removeDir } from './fixtures/removeDir.js';

// #186: the share of hand-written page scripts, counted from a ledger. The ledger here is made up.
const SCRIPT = fileURLToPath(new URL('../scripts/count-page-scripts.mjs', import.meta.url));
const count = async (...args: string[]) => (await promisify(execFile)(process.execPath, [SCRIPT, ...args])).stdout;

test('#186: calls, scripts and their classes are counted over all files of a ledger, and nothing private is printed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-count-'));
  t.after(() => removeDir(dir));
  mkdirSync(join(dir, 'one'));
  const at = (day: string) => `2026-12-${day}T10:00:00.000Z`;
  const call = (day: string, tool: string, args: object = {}) => ({ timestamp: at(day), action: 'mcp.call', status: 'info', actor: { session: 'private-session' }, detail: { tool, args } });
  const script = (day: string, hash: string, scriptClass?: string[], status = 'success') => ({ timestamp: at(day), action: 'evaluate', status, after: { url: 'https://private.example/', title: 'Private' }, detail: { scriptHash: hash, scriptLength: 10, ...(scriptClass ? { scriptClass } : {}) } });
  const lines = (...events: object[]) => events.map(event => JSON.stringify(event)).join('\n') + '\n';
  writeFileSync(join(dir, 'one', 'events.seg-1-001.jsonl'), lines(call('20', 'evaluate'), script('20', 'a'), call('20', 'evaluate'), script('20', 'a'), call('20', 'click')));
  writeFileSync(join(dir, 'one', 'events.jsonl'), lines(
    call('24', 'evaluate'), script('24', 'a', ['reads']), call('24', 'evaluate'), script('24', 'b', ['reads', 'scrolls']), call('24', 'evaluate'), script('24', 'c', ['reads'], 'failure'),
    call('25', 'read'), call('25', 'read', { fields: 3, options: ['each', 'whole'] }), call('25', 'read', { options: ['as'] }), call('25', 'act'), { timestamp: at('25'), action: 'click', status: 'success', detail: { note: '"evaluate"' } }) + '{"action":"mcp.call", broken\n');
  writeFileSync(join(dir, 'one', 'snapshots.jsonl'), lines(call('24', 'evaluate')));

  const all = JSON.parse(await count(dir, '--json'));
  assert.deepEqual([all.files, all.from, all.to, all.unreadableLines, all.calls], [2, '2026-12-20', '2026-12-25', 1, 10]);
  assert.deepEqual([all.evaluate, all.read], [{ calls: 5, percentOfCalls: 50 }, { calls: 3, withFields: 1, whole: 1, byName: 1, percentOfCalls: 30 }]);
  assert.deepEqual(all.scripts, { runs: 5, failed: 1, different: 3, repeats: 2, top20: 5, withClass: 3, onlyRead: 2, percentOnlyRead: 66.7, classes: { reads: 3, scrolls: 1 } });
  const since = JSON.parse(await count(join(dir, 'one'), '--since', '2026-12-24', '--until', '2026-12-24', '--json'));
  assert.deepEqual([since.calls, since.evaluate.percentOfCalls, since.scripts.runs], [3, 100, 3]);
  const said = await count(dir);
  assert.match(said, /10 tool calls: evaluate 5 \(50%\), read 3 \(30%\)/);
  assert.doesNotMatch(said + JSON.stringify(all), /private/i);
  await assert.rejects(count(), (error: { code: number }) => error.code === 2);
});

test('#186: it reads what the ledger writes today', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-count-'));
  t.after(() => removeDir(dir));
  const audit = new AuditLog(dir);
  audit.record({ action: 'mcp.call', status: 'info', detail: { tool: 'evaluate', ok: true, args: {} } } as never);
  audit.record({ action: 'evaluate', status: 'success', detail: { scriptHash: 'x', scriptLength: 3, scriptClass: ['reads'] } } as never);
  await audit.flush();
  const { calls, evaluate, scripts } = JSON.parse(await count(dir, '--json'));
  assert.deepEqual([calls, evaluate.calls, scripts.percentOnlyRead], [1, 1, 100]);
});
