import assert from 'node:assert/strict';
import test from 'node:test';
import { stillStands } from '../src/browser/perception/readOutcome.js';
import type { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { loadConfig } from '../src/config.js';
import { mentions } from '../src/ecosystem/collect/report.js';
import { runtimeDriver } from '../src/ecosystem/recipes/runtimeDriver.js';
import { AutomationRunner } from '../src/ecosystem/runner.js';
import { createBrowserRunner, pushbackReason } from '../src/schedules/browser.js';
import { SitePushback } from '../src/schedules/plan.js';

// Found on the way to the ready-made strategies (#330), each in what was there before.

/** A runtime that has tabs and says of each address what the challenge broker would. */
function fakeRuntime(challenge?: unknown) {
  const open = new Map<number, string>();
  let next = 0;
  const runtime = {
    tabs: async (action: string, id?: number, _url?: string, options?: { profile: string }) => { if (action === 'new') { open.set(++next, options!.profile); return { id: next }; } open.delete(id!); return {}; },
    profileOf: async (id: number) => { const profile = open.get(id); if (!profile) throw new Error('closed'); return profile; },
    navigateAction: async (id: number) => ({ pageId: id, url: 'https://site.example/', httpStatus: 200, ...(challenge ? { challenge } : {}) }),
    page: () => { throw new Error('not needed'); }
  };
  return { runtime: runtime as unknown as BrowserRuntime, open };
}

test('#327 a captcha that was solved on the way is no refusal, for a schedule, a module and a recipe', async () => {
  const solved = { id: 'c1', kind: 'image', status: 'resolved_unverified' }, stands = { ...solved, status: 'human_required' };
  assert.deepEqual([stillStands(solved), stillStands(stands), stillStands(undefined), stillStands(true)], [false, true, false, true]);
  assert.equal(pushbackReason({ httpStatus: 200, challenge: solved }), undefined);
  assert.equal(pushbackReason({ httpStatus: 200, challenge: stands }), 'challenge');
  for (const [challenge, reached] of [[solved, false], [stands, true]] as const) {
    const page = await runtimeDriver(fakeRuntime(challenge).runtime).open('default', 'run');
    assert.equal((await page.navigate('https://site.example/', 5000)).challenge, reached);
  }
});

test('#327 a schedule of a page asks the same after each step of its script: a captcha that was solved while it waited is no refusal', async () => {
  const solved = { id: 'c1', kind: 'image', status: 'resolved_unverified' }, { runtime, open } = fakeRuntime();
  let challenge: unknown;
  Object.assign(runtime, {
    getConfig: () => loadConfig('server', { quiet: true }), tabOwnership: new Map(), assertTaskTabWrite: () => undefined, isPaused: () => false, audit: { record: () => undefined }, asOneCall: (work: () => Promise<void>) => work(),
    manageScripts: async () => ({ script: { name: 'waits', steps: [{ kind: 'wait', ms: 10 }] } }),
    read: async () => ({ url: 'https://site.example/', final: 'https://site.example/', title: 'A list', text: 'what the schedule is for', outcome: 'content', evidence: { httpStatus: 200 } }),
    batch: async ({ page, steps }: { page: number; steps: Array<{ kind: string }> }) => ({ ok: true, page, steps: steps.map(({ kind }, step) => ({ step, kind, ok: true, ...(challenge ? { challenge } : {}) })) })
  });
  const run = () => createBrowserRunner(runtime)({ id: 'plan', name: 'A list', url: 'https://site.example/', script: 'waits' }, new AbortController().signal);
  challenge = solved;
  assert.equal((await run()).text, 'what the schedule is for');
  challenge = { ...solved, status: 'human_required' };
  await assert.rejects(run(), (error: unknown) => error instanceof SitePushback && error.reason === 'challenge');
  assert.equal(open.size, 0);
});

test('#352 a workflow stops over the captcha of its own step, and not because another tab has one', async () => {
  const tripped: string[] = [], asked: Array<string | undefined> = [];
  const risk = { invoke: async ({ challengeKind }: { challengeKind?: string }) => { asked.push(challengeKind); return { state: challengeKind ? 'captcha' : 'none', haltWrites: Boolean(challengeKind), signals: [] }; } };
  const elsewhere = { list: () => [{ origin: 'https://other.example', status: 'human_required' }] }, breaker = { trip: (profile: string) => { tripped.push(profile); } };
  const runner = new AutomationRunner({ slotProvider: () => risk } as never, elsewhere as never, breaker as never), after = (status: string) => runner.guardAfter('shop', { url: 'https://site.example/', challenge: { kind: 'image', status } as never });
  await after('resolved_unverified');
  await after('cancelled');
  assert.deepEqual([tripped, asked], [[], [undefined, undefined]]);
  await assert.rejects(after('human_required'), /Active challenge \(image\)/);
  assert.deepEqual(tripped, ['shop']);
});

test('#332 two runs in one profile have a tab each, and a run that is over leaves none', async () => {
  const { runtime, open } = fakeRuntime(), driver = runtimeDriver(runtime);
  await driver.open('default', 'one'); await driver.open('default', 'two'); await driver.open('default', 'one');
  assert.deepEqual([...open.keys()], [1, 2], 'the first run goes on in its own tab');
  await driver.close!('one', false);
  await driver.close!('two', true);
  assert.deepEqual([...open.keys()], [2], 'one that waits for a person keeps its page');
});

test('#330 words that matter: short ones stand by themselves, long ones may be a part', () => {
  const has = (word: string, text: string) => mentions([word])(text).length > 0;
  assert.deepEqual([has('AI', '一AI公司'), has('AI', 'Explain it'), has('GPU', 'Two GPUs'), has('art', 'party')], [true, false, true, false]);
  assert.deepEqual([has('foto', 'Fotografie heute'), has('rain', 'the train'), has('rain', 'rainy days')], [true, false, true]);
  assert.deepEqual([has('phone', 'iPhone 17'), has('drucken', 'Handyfotos ausdrucken'), has('照片', '手机照片怎么打印')], [true, true, true]);
});
