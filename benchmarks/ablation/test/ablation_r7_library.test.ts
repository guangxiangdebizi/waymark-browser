import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadRunConfig } from '../config.js';
import { libraryFromRun } from '../libraryFreeze.js';
import { writePlan } from '../plan.js';
import { runWorker } from '../session.js';

/**
 * Review r7 §2.5 (封库通过了没执行过的参数): a library is frozen only from what was executed. The reviewer changed the
 * last digit of a captured fill value (431 -> 432) after the capture, kept intent, tool order, index and verdict, and
 * d437292 froze the changed value (only tool names were compared). Here every call row commits to its full
 * normalised parameters (a digest, the values stay out of the ledger), and the freeze rebuilds each script from the
 * capture only when every parameter, the step order and the task match what ran. Changing one digit, swapping two
 * steps or naming another task freezes nothing. Red on d437292 (the first case froze 432).
 */

const prices = join(import.meta.dirname, '..', 'prices', 'scripted-test.json');

test('review r7 §2.5 frozen values: a capture whose parameters differ from what was executed is never frozen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-abl-r7-library-'));
  writePlan(join(dir, 'capture'), { study: 'r7-library', release: 'fixture-1', benchmark: 'fixture', tasks: [{ id: 'form-onboarding' }, { id: 'contact-edit' }], arms: ['L2'], reps: 1, models: ['scripted'], seed: 'capture' });
  writeFileSync(join(dir, 'capture.json'), JSON.stringify({ executor: 'browser', adapter: 'fixture', providers: { scripted: { kind: 'scripted' } }, prices, capture: true }));
  assert.equal((await runWorker(join(dir, 'capture'), loadRunConfig(join(dir, 'capture.json')), { worker: 0, workers: 1 })).sealed, 2);
  const honest = libraryFromRun(join(dir, 'capture'), join(dir, 'honest.json'));
  assert.deepEqual([honest.library.file.entries.length, honest.checks.map(c => c.reason)], [2, [null, null]], 'the unchanged captures freeze');

  const variant = (name: string, change: (text: string) => string) => {
    const copy = join(dir, name);
    cpSync(join(dir, 'capture'), copy, { recursive: true });
    const path = join(copy, 'captures', 'w0.jsonl'), text = readFileSync(path, 'utf8'), changed = change(text);
    assert.notEqual(changed, text, `${name}: the change applies`);
    writeFileSync(path, changed);
    return libraryFromRun(copy, join(dir, `${name}.json`));
  };
  // The fill value only (the intent text names the same number and stays as it is).
  const digit = variant('digit', text => text.replace('"value":"+351 912 000 431"', '"value":"+351 912 000 432"'));
  assert.equal(digit.library.file.entries.filter(e => e.sources[0].task_id === 'contact-edit').length, 0, 'd437292: the library holds 432, a value the attempt never typed');
  assert.match(String(digit.checks.find(c => c.cell.includes('contact-edit'))?.reason), /parameters/);
  // Two fills of the onboarding batch swap places: same tools, same values, another order.
  const swap = variant('swap', text => text.replace(/("args":\{"steps":\[)(\{[^{}]*\}),(\{[^{}]*\})/, '$1$3,$2'));
  assert.equal(swap.library.file.entries.filter(e => e.sources[0].task_id === 'form-onboarding').length, 0, 'swapped steps were frozen');
  const task = variant('task', text => text.replace('"task_id":"contact-edit"', '"task_id":"order-lookup"'));
  assert.equal(task.library.file.entries.filter(e => e.sources[0].cell.includes('contact-edit')).length, 0, 'a capture naming another task was frozen');
});
