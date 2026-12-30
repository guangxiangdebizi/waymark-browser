import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import type { DeclarativeScript } from '../src/browser/DeclarativeScripts.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

/**
 * #147 end to end: runs of one task become a script. The site keeps what was submitted, so a test knows what a run did
 * without asking the page.
 */
type Submission = Record<string, string>;
let h: PerceptionHarness, site: Server, origin = '';
/** What a deployment of the site changed. */
let form: 'first' | 'relabelled' | 'button renamed' | 'field moved' | 'refuses' | 'goes elsewhere' = 'first';
const submitted: Submission[] = [];

function requestPage(order: string): string {
  const amount = form === 'relabelled' ? 'Amount in cents' : 'Amount';
  const person = form === 'field moved' ? 'Contact' : 'Full name';
  return `<!doctype html><title>Refund</title><h1>Refund for order ${order}</h1><a href="/help">Help</a>
    <form method="post" action="/orders/${order}/refund">
      <label for="n">${person}</label> <input id="n" name="name"><br><label for="a">${amount}</label> <input id="a" name="amount"><br>
      <label for="k">Reason</label> <select id="k" name="reason"><option>Choose</option><option>Damaged</option><option>Late</option></select><br>
      <label for="m">Note</label> <input id="m" name="note"><br><label><input type="checkbox" name="agree"> I have checked the order</label><br>
      <button>${form === 'button renamed' ? 'Delete order' : 'Send refund'}</button></form>`;
}

before(async () => {
  site = createServer((req, res) => {
    const url = new URL(req.url!, 'http://site'), order = /^\/orders\/(\w+)/.exec(url.pathname)?.[1];
    const page = (html: string) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); };
    if (req.method === 'POST') {
      let body = '';
      req.on('data', part => { body += part; }).on('end', () => {
        if (form === 'refuses') return page('<!doctype html><title>Refund</title><h1>We could not take your request</h1>');
        submitted.push({ order: order!, ...Object.fromEntries(new URLSearchParams(body)) });
        page('<!doctype html><title>Refund</title><h1>Refund sent</h1><a href="/">Home</a>');
      });
    } else if (order) {
      if (form === 'goes elsewhere') { res.writeHead(302, { location: '/signin' }); res.end(); } else page(requestPage(order));
    } else page(`<!doctype html><title>Desk</title><h1>${url.pathname === '/signin' ? 'Sign in' : 'Desk'}</h1><a href="/orders/1001/refund">Order 1001</a>`);
  });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  h = await perceptionHarness({});
});
after(async () => { await h.close(); site.closeAllConnections(); site.close(); });
beforeEach(() => { form = 'first'; submitted.length = 0; });

const who = (session: string): Actor => ({ agent: 'desk', session, source: 'header', isolation: 'shared', pace: 'fast' });
const scripts = (input: Parameters<PerceptionHarness['runtime']['manageScripts']>[0]) => runAs(who('caller'), () => h.runtime.manageScripts(input)) as Promise<any>;
const stored = (name: string) => (JSON.parse(readFileSync(join(h.runtime.audit.root, 'declarative-scripts.json'), 'utf8')) as Record<string, DeclarativeScript>)[name];

/** Whole values are looked for in the ledger, and none that a time (12.50 seconds past) or an id (four digits) can hold by chance. */
interface Order { order: string; name: string; amount: string; note?: string; lookAround?: boolean; secondTry?: boolean; nameLast?: boolean }
/** The task as an agent does it: it looks, fills by ref, sends, and looks at the result. */
async function refund(session: string, given: Order): Promise<void> {
  const rt = h.runtime;
  await runAs(who(session), async () => {
    const { id } = await rt.tabs('new') as { id: number };
    if (given.lookAround) { await rt.navigateAction(id, 'url', `${origin}/help`); await rt.read(id); }
    await rt.navigateAction(id, 'url', `${origin}/orders/${given.order}/refund`);
    const { refs } = await rt.snapshot(id), ref = (name: string) => Object.values(refs).find(item => item.name.startsWith(name))!.ref;
    const fill = (name: string, value: string) => rt.act({ page: id, kind: 'fill', fields: [{ ref: ref(name), value }] });
    if (!given.nameLast) await fill('Full name', given.name);
    if (given.secondTry) await fill('Amount', '1');
    await fill('Amount', given.amount);
    if (given.nameLast) await fill('Full name', given.name);
    await rt.act({ page: id, kind: 'select', ref: ref('Reason'), value: 'Late' });
    if (given.note) await fill('Note', given.note);
    await fill('I have checked', 'true');
    await rt.snapshot(id);
    await rt.act({ page: id, kind: 'click', ref: ref('Send refund') });
    await rt.snapshot(id);
    await rt.tabs('close', id);
  });
}

let learned: any;
async function learn() {
  if (learned) return learned;
  await refund('run-a', { order: '1001', name: 'Alice Chen', amount: '912.50', lookAround: true });
  await refund('run-b', { order: '1002', name: 'Bob', amount: '7', secondTry: true, note: 'window broken' });
  await refund('run-c', { order: '1003', name: 'Carol Diaz', amount: '300', nameLast: true });
  submitted.length = 0;
  return learned = await scripts({ action: 'synthesize', session: ['run-a', 'run-b', 'run-c'], name: 'refund' });
}

test('#147: three runs with other values, detours and a second try become one script with named inputs', { timeout: 180_000 }, async () => {
  const made = await learn();
  assert.equal(made.runs, 3);
  assert.equal(made.state, 'draft');
  assert.deepEqual(made.inputs.map((input: any) => [input.name, input.kind, input.required]).sort(), [
    ['amount', 'text', true], ['full_name', 'text', true], ['note', 'text', false], ['orders', 'text', true]
  ], JSON.stringify(made.inputs));
  const steps = made.steps as any[];
  assert.equal(steps[0].url, `${origin}/orders/{{orders}}/refund`);
  assert.deepEqual(steps.map(step => step.kind).sort(), ['click', 'fill', 'fill', 'fill', 'fill', 'navigate', 'select'].sort());
  assert.equal(steps.at(-1).kind, 'click');
  assert.deepEqual(steps.at(-1).find, { role: 'button', name: 'Send refund', exact: true });
  // What was the same every time stays: the reason and the tick.
  assert.equal(steps.find(step => step.kind === 'select').value, 'Late');
  assert.equal(steps.find(step => step.find?.role === 'checkbox').value, 'true');
  assert.equal(made.end.text, 'Refund sent');
  assert.ok(made.dropped.some((line: string) => /run-a: navigate .*\/help/.test(line)), JSON.stringify(made.dropped));
  // No value of any run is in the script or in the ledger.
  for (const file of ['declarative-scripts.json', 'events.jsonl']) {
    await h.runtime.audit.flush();
    const text = readFileSync(join(h.runtime.audit.root, file), 'utf8');
    for (const value of ['Alice Chen', 'Carol Diaz', '912.50', 'window broken']) assert.ok(!text.includes(value), `${value} in ${file}`);
  }
});

test('#147: a draft proves itself on a new tab with a new value, and is trusted from then on', { timeout: 120_000 }, async () => {
  await learn();
  const inputs = { orders: 'R1077', full_name: 'Dora Ek', amount: 941.5 };
  const missing = await scripts({ action: 'run', name: 'refund', inputs: { amount: 1 } }).catch(error => error);
  assert.match(missing.message, /needs a value for orders, full_name\. Nothing was run/);
  assert.deepEqual(missing.data.missing, ['orders', 'full_name']);
  await assert.rejects(scripts({ action: 'run', name: 'refund', inputs: { ...inputs, colour: 'red' } }), /has no input colour/);
  assert.equal(submitted.length, 0);

  const first = await scripts({ action: 'run', name: 'refund', inputs });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual([first.state, first.validated], ['validated', true]);
  assert.deepEqual(submitted, [{ order: 'R1077', name: 'Dora Ek', amount: '941.5', reason: 'Late', note: '', agree: 'on' }]);
  const kept = stored('refund');
  assert.equal(kept.state, 'validated');
  assert.equal(kept.history!.validations!.length, 1);
  assert.ok(kept.history!.lastSuccess && kept.formFactor!.width > 0 && kept.formFactor!.pointer === 'fine', JSON.stringify(kept));
  assert.deepEqual(kept.history!.sources, ['run-a', 'run-b', 'run-c']);
  for (const value of ['Dora Ek', '941.5', 'R1077']) assert.ok(!JSON.stringify(kept).includes(value), value);

  const again = await scripts({ action: 'run', name: 'refund', page: first.page, inputs: { orders: '1078', full_name: 'Emil', amount: 3, note: 'second' } });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.page, first.page, 'a trusted script runs in the tab it is given');
  assert.deepEqual([submitted.length, submitted[1].note, submitted[1].order], [2, 'second', '1078']);
  assert.equal(again.steps, undefined, 'a run that went well says so in few words');
});

for (const [change, step, sent] of [['relabelled', /fill textbox "Amount"/, 'none'], ['button renamed', /click button "Send refund"/, 'none'], ['field moved', /fill textbox "Full name"/, 'none'], ['goes elsewhere', /navigate/, 'all']] as const) {
  test(`#147: a site that changed (${change}) stops the script before it submits, and the rest is handed back`, { timeout: 120_000 }, async () => {
    await learn();
    const before = stored('refund').state;
    form = change;
    const values = { orders: '1090', full_name: 'Fay Holt', amount: '88' };
    // Whether it was trusted or not makes no difference to how it stops.
    const run = await scripts({ action: 'validate', name: 'refund', inputs: values });
    assert.equal(run.ok, false, `${before}: ${JSON.stringify(run)}`);
    assert.deepEqual(submitted, []);
    assert.equal(run.state, 'suspect');
    assert.match(run.divergedAt.do, step);
    assert.equal(run.divergedAt.sent, sent);
    assert.deepEqual(run.remaining, stored('refund').steps.slice(run.divergedAt.step), 'the steps left, with names for the values');
    assert.match(run.next, new RegExp(`Go on from step ${run.divergedAt.step} on page ${run.page}`));
    assert.ok(!JSON.stringify(run.remaining).includes('Fay Holt'));

    const held = await scripts({ action: 'run', name: 'refund', inputs: values });
    assert.deepEqual([held.ok, held.state, held.completed], [false, 'suspect', 0]);
    assert.match(held.error, /Nothing was run/);
    assert.deepEqual(submitted, []);

    form = 'first';
    const cleared = await scripts({ action: 'validate', name: 'refund', inputs: values });
    assert.deepEqual([cleared.ok, cleared.state], [true, 'validated'], JSON.stringify(cleared));
    assert.equal(submitted.length, 1);
  });
}

test('#147: a submission that the site refuses is a failure, though every step was carried out', { timeout: 120_000 }, async () => {
  await learn();
  form = 'refuses';
  const run = await scripts({ action: 'validate', name: 'refund', inputs: { orders: '1091', full_name: 'Gus', amount: '1' } });
  assert.deepEqual([run.ok, run.state, run.divergedAt.step], [false, 'suspect', 'end'], JSON.stringify(run));
  assert.match(run.next, /before anything is repeated/);
  assert.equal(stored('refund').history!.lastFailure!.step, 'end');
});

test('#147: corrected steps keep the inputs and the end state, and start as a draft again', { timeout: 120_000 }, async () => {
  await learn();
  form = 'button renamed';
  const steps = structuredClone(stored('refund').steps) as any[];
  steps.at(-1).find.name = 'Delete order';
  const saved = await scripts({ action: 'save', name: 'refund', steps });
  assert.deepEqual([saved.script.state, saved.script.end.text], ['draft', 'Refund sent']);
  assert.deepEqual(saved.script.inputs.map((input: any) => input.name).sort(), ['amount', 'full_name', 'note', 'orders']);
  const run = await scripts({ action: 'run', name: 'refund', inputs: { orders: '1092', full_name: 'Hal', amount: '5' } });
  assert.deepEqual([run.ok, run.state], [true, 'validated'], JSON.stringify(run));
  learned = undefined;
});

test('#147: without a session, the last work of the caller and all earlier work of its kind are used; one session may hold several runs', { timeout: 180_000 }, async () => {
  const rt = h.runtime;
  await runAs(who('elsewhere'), async () => { const { id } = await rt.tabs('new', undefined, `${origin}/help`) as { id: number }; await rt.act({ page: id, kind: 'click', find: { role: 'link', name: 'Order 1001' } }); });
  await refund('in-a-row', { order: '2001', name: 'Ida', amount: '1' });
  await refund('in-a-row', { order: '2002', name: 'Jan', amount: '2' });
  const made: any = await runAs(who('in-a-row'), () => rt.manageScripts({ action: 'synthesize' }));
  assert.ok(made.runs >= 2 && made.sessions.includes('in-a-row') && !made.sessions.includes('elsewhere'), JSON.stringify([made.runs, made.sessions]));
  assert.equal(made.steps[0].url, `${origin}/orders/{{orders}}/refund`);
  const one = await scripts({ action: 'synthesize', session: 'in-a-row' });
  assert.equal(one.runs, 2);
  assert.equal(one.saved, undefined);
  await assert.rejects(scripts({ action: 'synthesize', session: 'nobody' }), /no successful steps of session nobody/);
});

test('#147: scripts from before keep working, as unknown; a script without an end state is not held back', { timeout: 120_000 }, async () => {
  const { id } = await h.runtime.tabs('new', undefined, `${origin}/orders/3001/refund`) as { id: number };
  await scripts({ action: 'save', name: 'plain', steps: [{ kind: 'click', selector: '#gone' }] });
  const file = join(h.runtime.audit.root, 'declarative-scripts.json');
  const all = JSON.parse(readFileSync(file, 'utf8'));
  // As 0.32 wrote it; braces were ordinary text then.
  all.old = { name: 'old', steps: [{ kind: 'fill', selector: '#n', value: 'Mr {{name}}' }], createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', synthesizedFrom: 's' };
  writeFileSync(file, JSON.stringify(all));
  assert.equal((await scripts({ action: 'get', name: 'old' })).script.state, 'unknown');
  const ran = await scripts({ action: 'run', name: 'old', page: id });
  assert.deepEqual([ran.ok, ran.state], [true, 'unknown'], JSON.stringify(ran));
  assert.equal(await (await h.runtime.getPage(id)).inputValue('#n'), 'Mr {{name}}');
  for (let i = 0; i < 2; i++) {
    const failed = await scripts({ action: 'run', name: 'plain', page: id });
    assert.deepEqual([failed.ok, failed.state, failed.steps[0].code], [false, 'suspect', 'TARGET_NOT_FOUND'], JSON.stringify(failed));
  }
});

test('#147: a link is found again by its role, and an address that leads elsewhere fails the step that opened it', { timeout: 120_000 }, async () => {
  const rt = h.runtime;
  await runAs(who('by-link'), async () => {
    const { id } = await rt.tabs('new', undefined, `${origin}/`) as { id: number }, { refs } = await rt.snapshot(id);
    await rt.act({ page: id, kind: 'click', ref: Object.values(refs).find(item => item.name === 'Order 1001')!.ref });
  });
  const made = await scripts({ action: 'synthesize', session: 'by-link', name: 'open_order' });
  assert.deepEqual([made.runs, made.steps.at(-1).find], [1, { role: 'link', name: 'Order 1001', exact: true }]);
  assert.match(made.next, /Made from one run/);
  assert.ok(made.end.url, 'the address it led to is its end state');
  const run = await scripts({ action: 'run', name: 'open_order' });
  assert.deepEqual([run.ok, run.state], [true, 'validated'], JSON.stringify(run));

  form = 'goes elsewhere';
  const { id } = await rt.tabs('new') as { id: number };
  const batch = await runAs(who('caller'), () => rt.batch({ page: id, steps: [{ kind: 'navigate', url: `${origin}/orders/1/refund`, expect: { text: 'Refund for order', timeoutMs: 300 } }, { kind: 'click', find: { role: 'link', name: 'Order 1001' } }] }));
  assert.deepEqual([batch.ok, batch.stoppedAt, batch.steps[0].expect?.passed], [false, 0, false], JSON.stringify(batch));
});

test('#277: work that named its controls by role and name teaches the same script as work by ref', { timeout: 180_000 }, async () => {
  const rt = h.runtime;
  const byName = async (session: string, order: string, name: string, amount: string) => runAs(who(session), async () => {
    const { id } = await rt.tabs('new') as { id: number };
    await rt.navigateAction(id, 'url', `${origin}/orders/${order}/refund`);
    const steps = [
      { kind: 'fill', role: 'textbox', name: 'Full', value: name }, { kind: 'fill', target: { role: 'textbox', name: 'Amount' }, value: amount }, { kind: 'select', find: { role: 'combobox', name: 'Reason' }, value: 'Late' },
      { kind: 'fill', role: 'checkbox', name: 'I have checked', value: 'true' }, { kind: 'click', role: 'button', name: 'Send', expect: { text: 'Refund sent' } }
    ];
    const done = await rt.batch({ page: id, steps: steps.slice(0, 4) as never });
    assert.equal(done.ok, true, JSON.stringify(done));
    await rt.snapshot(id);
    await rt.act({ page: id, ...steps[4] } as never);
    await rt.snapshot(id);
    await rt.tabs('close', id);
  });
  await byName('names-1', '4001', 'Quinn Named', '4711.5'); await byName('names-2', '4002', 'Ravi Named', '12');
  await refund('refs-1', { order: '4001', name: 'Quinn Named', amount: '4711.5' }); await refund('refs-2', { order: '4002', name: 'Ravi Named', amount: '12' });
  const names = await scripts({ action: 'synthesize', session: ['names-1', 'names-2'], name: 'by_name' }), refs = await scripts({ action: 'synthesize', session: ['refs-1', 'refs-2'] });
  assert.deepEqual([names.steps, names.inputs, names.end, names.dropped], [refs.steps, refs.inputs, refs.end, refs.dropped]);
  assert.deepEqual(names.steps[1], { kind: 'fill', find: { role: 'textbox', name: 'Full name', exact: true }, value: '{{full_name}}' });
  submitted.length = 0;
  const run = await scripts({ action: 'run', name: 'by_name', inputs: { orders: '4003', full_name: 'Sam', amount: '3' } });
  assert.deepEqual([run.ok, run.state, submitted[0]], [true, 'validated', { order: '4003', name: 'Sam', amount: '3', reason: 'Late', note: '', agree: 'on' }], JSON.stringify(run));
  await rt.audit.flush();
  const acts = readFileSync(join(rt.audit.root, 'events.jsonl'), 'utf8').split('\n').filter(line => line.includes('names-1'));
  assert.ok(acts.some(line => line.includes('"role":"textbox","name":"Full"')), 'the query is in the ledger');
  assert.deepEqual(acts.filter(line => /Quinn Named|4711\.5/.test(line)), [], 'what was typed is not in the ledger');
});

test('#147: what a person typed is nowhere in the ledger after a call of the tool', { timeout: 120_000 }, async () => {
  await learn();
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js'), { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { createMcpServer } = await import('../src/mcp/server.js');
  const server = createMcpServer(h.runtime, {} as never), client = new Client({ name: 'desk', version: '1' }), [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  try {
    const call = async (args: Record<string, unknown>) => (await client.callTool({ name: 'scripts', arguments: args }) as { content: Array<{ text: string }> }).content[0].text;
    assert.match(await call({ action: 'run', name: 'refund', inputs: {} }), /"missing"/);
    const text = await call({ action: 'validate', name: 'refund', inputs: { orders: '1093', full_name: 'Quentin Xu', amount: '77.31' } });
    assert.match(text, /"state": ?"validated"/, text);
    assert.equal(submitted.at(-1)!.name, 'Quentin Xu');
    await h.runtime.audit.flush();
    const ledger = readFileSync(join(h.runtime.audit.root, 'events.jsonl'), 'utf8');
    assert.ok(!ledger.includes('Quentin Xu') && !ledger.includes('77.31'));
    const runs = ledger.split('\n').filter(line => line.includes('"script.run"')).map(line => JSON.parse(line));
    assert.deepEqual([runs.at(-1).detail.script, runs.at(-1).detail.verdict, runs.at(-1).detail.state], ['refund', 'reached', 'validated']);
  } finally { await client.close(); }
});
