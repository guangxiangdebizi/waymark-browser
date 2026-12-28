import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AuditEvent } from '../src/audit/AuditLog.js';
import { ALIVE_FILE, downtimeText, Presence, type DowntimeReport } from '../src/core/downtime.js';
import { attachDowntime } from '../src/http/downtimeApi.js';
import { createTranslator } from '../src/i18n.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #221: after a blue screen six Waymarks and their schedules stood still, and nobody knew.
const MINUTE = 60_000, START = Date.parse('2026-12-24T05:37:00Z');

function folder(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-downtime-'));
  t.after(() => removeDir(dir));
  return dir;
}
/** One run: begins at a minute, on a computer that came up at a minute, and ends in good order or not at all. */
function run(t: test.TestContext, dir: string, begin: number, booted: number, end?: number) {
  let now = START + begin * MINUTE;
  const presence = new Presence(dir, () => now, () => START + booted * MINUTE), found = presence.begin();
  t.after(() => presence.end());
  if (end !== undefined) { now = START + end * MINUTE; presence.end(); }
  return found;
}

test('how the last run ended, and for how long nothing ran', t => {
  const dir = folder(t);
  assert.equal(run(t, dir, 0, -100, 30), undefined, 'the first start of all');
  assert.deepEqual(run(t, dir, 40, -100), { cause: 'closed', from: '2026-12-24T06:07:00.000Z', to: '2026-12-24T06:17:00.000Z', minutes: 10 });
  assert.equal(run(t, dir, 50, -100)?.cause, 'died', 'no word of a close, and the computer went on');
  assert.deepEqual([run(t, dir, 230, 60)].map(gap => [gap?.cause, gap?.minutes]), [['restart', 180]]);
  run(t, dir, 240, 60, 250);
  assert.equal(run(t, dir, 300, 290)?.cause, 'restart', 'closed in good order because the computer went down');
});

test('a note that is cut off, or from a clock that was ahead, is no gap', t => {
  const dir = folder(t);
  writeFileSync(join(dir, ALIVE_FILE), '{"at": 17');
  assert.equal(run(t, dir, 0, -1), undefined);
  assert.equal(run(t, dir, -60, -100), undefined);
  assert.ok(JSON.parse(readFileSync(join(dir, ALIVE_FILE), 'utf8')).at);
});

function start(t: test.TestContext, gap: Pick<DowntimeReport, 'cause' | 'minutes'> | undefined, due: string[]) {
  const events: AuditEvent[] = [], toasts: string[][] = [], told: DowntimeReport[] = [];
  let answer: (req: unknown, res: { json(body: unknown): void }) => void = () => undefined;
  const from = new Date(START).toISOString();
  const downtime = attachDowntime({ get: (_path: string, handler: typeof answer) => { answer = handler; } } as never, {
    config: { uiLanguage: 'en', browser: { userDataDir: folder(t) } } as AppConfig,
    runtime: { audit: { record: (event: AuditEvent) => { events.push(event); } } } as never,
    hooks: { notification: (...given: unknown[]) => { toasts.push(given.slice(0, 2) as string[]); return true; } },
    store: { due: () => due, get: (id: string) => ({ name: `job ${id}` }) } as never,
    presence: { begin: () => gap && { ...gap, from, to: from }, end: () => undefined } as unknown as Presence, told: report => { told.push(report); }
  });
  downtime.begin();
  let shown: unknown;
  answer(undefined, { json: body => { shown = body; } });
  return { events, toasts, told, shown };
}

test('a person hears of what nobody asked for, and the ledger of every gap', t => {
  const crash = start(t, { cause: 'died', minutes: 3 }, []);
  assert.deepEqual(crash.toasts, [['Waymark was interrupted', 'It ended unexpectedly; down for 3 min']]);
  const restart = start(t, { cause: 'restart', minutes: 171 }, ['1', '2']);
  assert.deepEqual(restart.told[0].missed, ['job 1', 'job 2']);
  assert.equal(restart.toasts[0][1], 'The computer restarted; down for 2 h 51 min; schedules that missed their time: 2');
  assert.deepEqual((restart.shown as { last: DowntimeReport }).last.missed, ['job 1', 'job 2']);
  for (const quiet of [start(t, { cause: 'closed', minutes: 600 }, ['1']), start(t, { cause: 'restart', minutes: 5 }, [])]) {
    assert.deepEqual([quiet.toasts, quiet.told, quiet.events.map(({ action, detail }) => [action, detail?.tell])], [[], [], [['instance.resumed', false]]]);
  }
  assert.deepEqual(start(t, undefined, ['1']).events, []);
});

test('the sentence exists in every language', () => {
  for (const language of ['zh-CN', 'zh-TW', 'en', 'de', 'es', 'fr', 'ja', 'ko', 'pt']) {
    const text = downtimeText(createTranslator(language).t, { cause: 'restart', minutes: 61, missed: ['a'] });
    assert.doesNotMatch(text, /\{\d\}/);
    if (!['zh-CN', 'zh-TW'].includes(language)) assert.doesNotMatch(text, /电脑|错过/);
  }
});
