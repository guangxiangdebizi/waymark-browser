import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromeServer } from './fixtures/chromeServer.js';
import { filesWith } from './fixtures/secretStores.js';

/** #123: what a person may do and an agent may not, and what is refused before anything is written. */
process.env.WAYMARK_KEY_BACKEND = 'file';
const root = mkdtempSync(join(tmpdir(), 'waymark-sync-api-')), cloud = join(root, 'cloud'), PASSPHRASE = 'correct horse battery';
mkdirSync(cloud);
const PERSON = { 'x-waymark-local-settings': 'cli' }, AGENT = { 'x-waymark-agent': 'codex' };
let lab: Awaited<ReturnType<typeof chromeServer>>;
before(async () => { lab = await chromeServer({}); });
after(async () => { await lab?.close(); });

const post = async (path: string, body: unknown, headers: Record<string, string> = PERSON) => {
  const response = await fetch(`${lab.base}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: response.status, ...await response.json() as { code?: string; error?: string; state?: string; reason?: string; data?: { reason?: string } } };
};
const enable = (name: string, more: Record<string, unknown> = {}, headers = PERSON as Record<string, string>) => post(`sync/${name}/enable`, { settings: { folder: cloud }, passphrase: PASSPHRASE, ...more }, headers);

test('#123 what cannot be kept in sync is refused with the reason, and nothing is written', { timeout: 60_000 }, async () => {
  assert.equal((await post('profiles', { name: 'shop' })).status, 200);
  assert.equal((await post('profiles', { name: 'plain' })).status, 200);
  assert.equal((await post('profiles', { name: 'guest' })).status, 200);
  lab.config.profiles = { ...lab.config.profiles, guest: { cookies: { anonymous: true } } };
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['shop', { passphrase: 'only eleven' }, /at least 12 characters.*Nothing was changed/s],
    ['shop', { settings: { folder: 'not/a/full/path' } }, /full path/],
    ['shop', { settings: { folder: join(root, 'missing') } }, /There is no folder .*Make it first/],
    ['shop', { settings: { folder: lab.config.browser.userDataDir } }, /belongs to this Waymark's own data/],
    ['shop', { storage: 'carrier-pigeon' }, /carrier-pigeon/],
    ['guest', {}, /forgets everything when it closes/],
    ['nobody', {}, /There is no profile nobody/]
  ];
  for (const [name, more, wanted] of cases) {
    const answer = await enable(name, more);
    assert.ok(answer.status === 400 || answer.status === 409, `${name} ${JSON.stringify(more)}: ${JSON.stringify(answer)}`);
    assert.match(answer.error!, wanted);
  }
  assert.deepEqual(readdirSync(cloud), []);
  const { profiles, places } = await (await fetch(`${lab.base}/api/sync`)).json() as { profiles: unknown[]; places: unknown[] };
  assert.deepEqual([profiles, places], [[], []]);
});

test('#123 an agent sees how a profile stands, in the list it has already, and can turn nothing on', { timeout: 60_000 }, async () => {
  for (const [verb, body] of [['enable', { settings: { folder: cloud }, passphrase: PASSPHRASE }], ['resolve', { keep: 'x' }], ['disable', {}]] as const) assert.equal((await post(`sync/shop/${verb}`, body, AGENT)).status, 403, verb);
  assert.equal((await post('sync/offered', { settings: { folder: cloud }, passphrase: PASSPHRASE }, AGENT)).status, 403, 'nor try passphrases');
  assert.deepEqual(readdirSync(cloud), []);
  const on = await enable('shop');
  assert.deepEqual([on.status, on.state], [200, 'synced'], JSON.stringify(on));

  const client = new Client({ name: 'codex', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${lab.base}/mcp`)));
  try {
    const call = async (name: string, args: Record<string, unknown>) => { const { content, isError } = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean }; return { text: content[0].text, isError }; };
    const { text } = await call('profiles', { action: 'list' });
    const listed = JSON.parse(/^\[UNTRUSTED_PAGE_CONTENT[^\]]*\]\n([\s\S]*)\n\[END_UNTRUSTED/.exec(text)?.[1] ?? text), shop = (listed.profiles ?? listed).find(({ name }: { name: string }) => name === 'shop');
    assert.equal(shop.sync.state, 'synced', text);
    assert.equal(typeof shop.sync.text, 'string');
    assert.doesNotMatch(text, new RegExp(PASSPHRASE));
    assert.equal((listed.profiles ?? listed).find(({ name }: { name: string }) => name === 'plain').sync, undefined, 'nothing is said of a profile that is not synced');
    // Where sign-ins are kept is a person's choice: the slot is not among those an agent may fill.
    const slot = await call('plugins', { action: 'set_slot', slot: 'sync.storage', provider: 'sync.storage.s3' });
    assert.equal(slot.isError, true, slot.text);
    assert.equal(lab.config.capabilities.syncStorage ?? 'sync.storage.folder', 'sync.storage.folder');
    assert.deepEqual((await client.listTools()).tools.filter(tool => /sync/i.test(tool.name)), []);
  } finally { await client.close(); }
  assert.deepEqual([...filesWith(root, [PASSPHRASE]), ...filesWith(join(lab.config.settingsFile!, '..'), [PASSPHRASE])], [], 'the passphrase is in no file in plain text');
});
