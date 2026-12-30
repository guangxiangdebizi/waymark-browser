import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import type { Conversation, Did } from '../src/assistant/parts.js';
import { SeenSecrets } from '../src/core/secrets/seenSecrets.js';
import { ConversationStore } from '../src/assistant/store.js';
import { removeDir } from './fixtures/removeDir.js';

/** The conversations of the assistant on the disk: a step adds what is new, and what is read again is what was there. */

let root: string;
beforeEach(t => { root = mkdtempSync(join(tmpdir(), 'waymark-talks-')); (t as { after(fn: () => unknown): void }).after(() => removeDir(root)); });
let secrets: string[] = [];
const open = () => new ConversationStore(join(root, 'assistant'), { scrub: text => secrets.reduce((out, one) => out.replaceAll(one, '••••'), text), keepDays: () => 0 });
const plain = (one: Conversation | undefined) => JSON.parse(JSON.stringify(one)) as Conversation;
const names = (id: string) => readdirSync(join(root, 'assistant', id)).filter(name => !/^p\d+\.json$/.test(name)).sort();
const talk = (store: ConversationStore, title = 'Go') => store.create({ title, connection: null, model: null });
/** A call as the assistant makes it: under way first, and then with what came of it. */
function step(store: ConversationStore, one: Conversation, text: string): () => void {
  const part = store.add(one, { kind: 'did', tool: 'read', action: null, state: 'running', ms: null, about: {}, input: {}, output: '', whole: true, things: [] }) as Did;
  const result = { id: part.id, name: 'read', part: part.id, text: 'under way', failed: true };
  one.entries.push({ kind: 'answer', answer: { role: 'assistant', text: '', calls: [{ id: part.id, name: 'read', input: {} }] } }, { kind: 'results', results: [result] });
  return () => { Object.assign(part, { state: 'done', output: text.slice(0, 50) }); Object.assign(result, { text, failed: false }); store.touch(one, part); };
}

test('whatever happens to a conversation, what is read again is what was written', async () => {
  secrets = [];
  const store = open(), one = await talk(store);
  one.state = 'working';
  let seed = 7;
  const chance = (of: number) => (seed = seed * 48271 % 2147483647) % of;
  const ways = new Set<string>();
  for (let i = 0; i < 120; i++) {
    const what = ['call', 'call', 'half', 'say', 'grow', 'cut', 'name', 'pause', 'rest', 'gather'][chance(10)];
    if (what === 'call') step(store, one, `page ${i} `.repeat(chance(400)))();
    else if (what === 'half') { const done = step(store, one, `half ${i}`); await store.save(one); done(); }
    else if (what === 'say') { store.add(one, { kind: 'said', by: 'person', text: `words ${i} 价格`, done: true }); one.entries.push({ kind: 'person', text: `words ${i}` }); }
    else if (what === 'grow') { const said = one.parts.findLast(part => part.kind === 'said'); if (said?.kind === 'said') { said.text += ` more ${i}`; store.touch(one, said); } }
    // Room is made by leaving out old results, which no part tells of.
    else if (what === 'cut') { for (const entry of one.entries.slice(0, chance(one.entries.length + 1))) if (entry.kind === 'results') for (const result of entry.results) result.text = result.text.slice(0, 20); one.shortBefore = i; }
    else if (what === 'name') { one.title = `Name ${i}`; store.changed(one); }
    else if (what === 'pause') { if (one.pause) delete one.pause; else one.pause = { reason: 'TOO_FAST', until: 'soon' }; store.changed(one); }
    else if (what === 'rest') { one.state = one.state === 'working' ? 'idle' : 'working'; store.changed(one); }
    else await (store as unknown as { files: { gather(one: Conversation): Promise<unknown> } }).files.gather(one);
    if (chance(3)) continue;
    await store.save(one);
    ways.add(names(one.id).join());
    assert.deepEqual(plain(await open().open(one.id)), plain(one), `after ${i} changes, the last was: ${what}`);
  }
  assert.ok([...ways].some(files => files.includes('changes.jsonl')), 'most of it is added, and not written again');
  await store.close();
  assert.deepEqual(names(one.id), ['conversation.json', 'said.json'], 'at the end it is in one file, which an earlier Waymark reads as well');
  assert.deepEqual(plain(JSON.parse(readFileSync(join(root, 'assistant', one.id, 'conversation.json'), 'utf8'))), plain(one));
});

test('a line without its end, and changes of another conversation than the one that is there, do no harm', async () => {
  secrets = [];
  const store = open(), one = await talk(store), folder = join(root, 'assistant', one.id);
  await store.save(one);
  one.state = 'working';
  for (let i = 0; i < 3; i++) { step(store, one, `page ${i}`)(); await store.save(one); }
  const changes = readFileSync(join(folder, 'changes.jsonl'), 'utf8'), whole = readFileSync(join(folder, 'conversation.json'), 'utf8');
  writeFileSync(join(folder, 'changes.jsonl'), changes.slice(0, -40));
  const second = open(), cut = (await second.open(one.id))!;
  assert.equal(cut.parts.length, 2, 'what was whole before it counts');
  second.add(cut, { kind: 'said', by: 'person', text: 'Go on', done: true });
  await second.save(cut);
  assert.deepEqual(plain(await open().open(one.id)), plain(cut), 'and nothing is added behind the half line');

  // 0.43.0 was started in between: it knows only the whole conversation, and has gone on from there.
  const older = JSON.parse(whole) as Conversation;
  Object.assign(older, { seq: older.seq + 5, parts: [{ id: 'p1', seq: older.seq + 5, turn: 0, at: older.createdAt, kind: 'said', by: 'person', text: 'From 0.43.0', done: true }] });
  writeFileSync(join(folder, 'conversation.json'), JSON.stringify(older));
  writeFileSync(join(folder, 'changes.jsonl'), changes);
  const third = open(), now = (await third.open(one.id))!;
  assert.deepEqual(plain(now), plain(older));
  third.add(now, { kind: 'said', by: 'person', text: 'And here', done: true });
  await third.save(now);
  assert.deepEqual((await open().open(one.id))!.parts.map(part => part.kind === 'said' && part.text), ['From 0.43.0', 'And here']);
});

test('a secret is written nowhere, and one that is only known later goes once nobody is at work', async () => {
  secrets = ['hunter2'];
  const store = open(), one = await talk(store), folder = join(root, 'assistant', one.id), all = () => readdirSync(folder).map(name => readFileSync(join(folder, name), 'utf8')).join('\n');
  await store.save(one);
  one.state = 'working';
  store.add(one, { kind: 'said', by: 'person', text: 'It is hunter2, and swordfish', done: true });
  one.entries.push({ kind: 'answer', answer: { role: 'assistant', text: 'hunter2', calls: [], raw: { api: 'anthropic', model: 'm', provider: 'p', body: [{ thinking: 'hunter2', signature: 's' }] } } });
  await store.save(one);
  one.title = 'Later';
  store.changed(one); await store.save(one);
  assert.doesNotMatch(all(), /hunter2/);
  assert.equal((await open().open(one.id))!.plainBefore, 1, 'an answer that was changed goes back in its plain form, also after the next line');
  assert.match(all(), /swordfish/);
  secrets.push('swordfish');
  one.state = 'idle';
  store.changed(one); await store.save(one);
  await store.close();
  assert.doesNotMatch(all(), /swordfish|hunter2/);
});

test('one step of a long conversation holds up nobody, and all of it is written some at a time', async () => {
  secrets = [];
  const store = open(), one = await talk(store), page = 'Preis price 价格 '.repeat(1500);
  for (let i = 0; i < 400; i++) step(store, one, page + i)();
  await store.save(one);
  one.state = 'working';
  const size = JSON.stringify(one).length;
  assert.ok(size > 8e6, String(size));
  step(store, one, page)();
  await store.save(one);
  assert.ok(readFileSync(join(root, 'assistant', one.id, 'changes.jsonl')).length < size / 100, 'only what is new is written');
  const files = (store as unknown as { files: { gather(one: Conversation): Promise<unknown> } }).files;
  // The best of some tries on both sides: this computer does other things as well.
  const atOnce: number[] = [], held: number[] = [];
  for (let i = 0; i < 5; i++) {
    const began = performance.now();
    Buffer.from(JSON.stringify(one));
    atOnce.push(performance.now() - began);
    step(store, one, page)();
    await store.save(one);
    let last = performance.now(), longest = 0, on = true;
    const tick = () => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; if (on) setImmediate(tick); };
    setImmediate(tick);
    await files.gather(one);
    on = false;
    held.push(longest);
  }
  assert.ok(Math.min(...held) < Math.min(...atOnce) / 2, `held up for ${Math.min(...held)} ms, at once ${Math.min(...atOnce)} ms`);
  assert.ok(!existsSync(join(root, 'assistant', one.id, 'changes.jsonl')));
  await store.close();
});

test('a search reads the words alone, finds what an earlier Waymark kept, and ends when nobody waits for it', async () => {
  secrets = [];
  const store = open(), ids: string[] = [];
  for (let i = 0; i < 70; i++) { const one = await talk(store, `Talk ${i}`); store.add(one, { kind: 'said', by: 'person', text: i % 30 === 7 ? 'about Pelikans' : 'about mice', done: true }); step(store, one, 'a page about pelikans')(); await store.save(one); ids.push(one.id); }
  await store.close();
  // One as 0.43.0 has left it: no words of its own, and a list with the same number.
  const old = join(root, 'assistant', ids[7]);
  mkdirSync(join(root, 'kept'));
  assert.ok(existsSync(join(old, 'said.json')));
  removeDir(join(old, 'said.json'));
  const again = open(), titles = async (q: string, signal?: AbortSignal) => (await again.find({ q }, signal)).conversations.map(({ title }) => title).sort();
  assert.deepEqual(await titles('peLIkans'), ['Talk 37', 'Talk 67', 'Talk 7']);
  assert.ok(existsSync(join(old, 'said.json')), 'the next search finds them');
  const all = await again.find({ q: 'mice' }), rest = await again.find({ q: 'mice', before: all.nextBefore });
  assert.deepEqual([all.conversations.length, rest.conversations.length, rest.nextBefore], [30, 30, all.nextBefore && rest.nextBefore]);
  // Words said since are found while it is at work, and afterwards.
  const one = (await again.open(ids[0]))!;
  again.add(one, { kind: 'said', by: 'person', text: 'and herons', done: true });
  assert.deepEqual(await titles('herons'), ['Talk 0']);
  await again.close();
  assert.deepEqual((await open().find({ q: 'herons' })).conversations.map(({ title }) => title), ['Talk 0']);
  const stop = new AbortController(), waits = titles('nothing', stop.signal);
  stop.abort(new Error('the next letter'));
  await assert.rejects(waits, /the next letter/);
});

test('every secret is found in a text, wherever it stands and however many are known', () => {
  const seen = new SeenSecrets(), known: string[] = [];
  let seed = 11;
  const chance = (of: number) => (seed = seed * 48271 % 2147483647) % of, word = (length: number) => Array.from({ length }, () => 'abcXYZ019-_é价'[chance(13)]).join('');
  for (let i = 0; i < 1100; i++) { const secret = word(6 + chance(5)); seen.note(secret); known.push(secret); }
  const kept = known.filter((secret, i) => i >= 100 || known.lastIndexOf(secret) >= 100);
  for (let i = 0; i < 300; i++) {
    const secret = kept[chance(kept.length)], text = `${word(chance(30))}${secret}${word(chance(30))}`;
    assert.ok(seen.has(text), `${secret} in ${text}`);
    assert.ok(!seen.scrub(text, () => '\n').includes(secret));
  }
  seen.clear();
  assert.ok(!kept.some(secret => seen.has(secret)));
});

test('a list that is missing is made again once', async () => {
  secrets = [];
  const store = open();
  for (let i = 0; i < 3; i++) await store.save(await talk(store, `Talk ${i}`));
  await store.close();
  const list = join(root, 'assistant', 'index.json');
  removeDir(list);
  const again = open();
  assert.equal((await again.find()).conversations.length, 3);
  await again.close();
  assert.equal(JSON.parse(readFileSync(list, 'utf8')).length, 3);
});
