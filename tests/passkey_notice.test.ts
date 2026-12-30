import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

// #398: a page that asks for a passkey waits for a window of the system that no tool can see, and on a locked computer for
// ever. A test must not bring up that window, so these pages make the request that browsers keep for the suggestions of a
// field: Chromium holds it in the same place, and without such a field nothing tells it from the other one.
const ASK = `navigator.credentials.get({ mediation: 'conditional', signal: stop.signal, publicKey: { challenge: new Uint8Array(32) } }).then(() => { state = 'answered'; }, error => { state = error.name; });`;
const page = (body: string, script = '') => `<title>Sign in</title><body><h1>Sign in</h1>${body}<script>let state = 'none', stop = new AbortController(); function ask() { state = 'waits'; ${ASK} }
  addEventListener('pageshow', event => { document.documentElement.dataset.kept = event.persisted; }); ${script}</script></body>`;
const PAGES = {
  '/next': page('<button onclick="ask()">Next</button>'),
  '/asks': page('<button>Other way</button>', 'ask();'),
  '/suggests': page('<input aria-label="Email" autocomplete="username webauthn"><button>Next</button>', 'ask();'),
  '/hidden-field': page('<input aria-label="Email" autocomplete="username webauthn" style="display:none"><button>Next</button>', 'ask();'),
  '/framed': '<title>Shop</title><body><h1>Shop</h1><iframe src="/asks" width="400" height="200"></iframe></body>'
};
let h: PerceptionHarness;
before(async () => { h = await perceptionHarness(PAGES, config => { config.browser.allowPageScripts = true; }); });
after(async () => { await h.close(); });
/** On localhost: an address of numbers can have no passkey. */
const open = async (path: string) => { const { id } = await h.runtime.tabs('new', undefined, h.otherSite + path) as { id: number }; return { id, page: await h.runtime.getPage(id) }; };
interface Reply { passkey?: { note: string }; steps?: Reply[] }
const told = (reply: unknown) => Boolean((reply as Reply).passkey);

test('the answer of the act that brought it up says that the site asks for a passkey, and so does every look', { timeout: 90_000 }, async () => {
  const { id, page: tab } = await open('/next'), before = await h.runtime.snapshot(id);
  assert.equal(told(before), false);
  const clicked = await h.runtime.act({ page: id, kind: 'click', ref: refOf(before.text, /"Next"/) } as never) as Reply;
  assert.match(String(clicked.passkey?.note), /passkey.*request_human_help/s);
  const looks: Record<string, () => Promise<unknown>> = {
    snapshot: () => h.runtime.snapshot(id), read: () => h.runtime.read(id), grep: () => h.runtime.grepSource(id, 'content'), evaluate: () => h.runtime.evaluate(id, '1'), extract: () => h.runtime.extract(id, { fields: { title: 'h1' } }),
    wait: () => h.runtime.wait(id, { kind: 'time', value: 5 }), batch: async () => (await h.runtime.batch({ page: id, steps: [{ kind: 'hover', at: { x: 3, y: 3 } }] as never })).steps[0]
  };
  for (const [name, look] of Object.entries(looks)) assert.equal(told(await look()), true, name);
  // Asking does not end it, and the page has noticed nothing.
  assert.equal(await tab.evaluate('state'), 'waits');
  await tab.evaluate('stop.abort()');
  assert.equal(await tab.evaluate('new Promise(done => setTimeout(() => done(state), 50))'), 'AbortError');
  assert.equal(told(await h.runtime.snapshot(id)), false, 'nothing is said once it is over');
  const { url } = await h.runtime.navigateAction(id, 'url', `${h.otherSite}/asks`) as { url: string } & Reply;
  assert.ok(url.endsWith('/asks'));
  assert.equal(told(await h.runtime.snapshot(id)), true, 'a page that asks by itself');
});

test('passkeys offered among the suggestions of a field keep nobody from the form', { timeout: 60_000 }, async () => {
  assert.equal(told(await h.runtime.snapshot((await open('/suggests')).id)), false);
  assert.equal(told(await h.runtime.snapshot((await open('/hidden-field')).id)), true, 'a field nobody sees suggests nothing');
});

test('a sign-in in a frame counts as well', { timeout: 60_000 }, async () => {
  const { id } = await open('/framed');
  await h.runtime.snapshot(id);
  assert.equal(told(await h.runtime.snapshot(id)), true);
});

test('a page cannot tell that it was asked', { timeout: 60_000 }, async () => {
  const { id, page: tab } = await open('/next');
  // The page would see a call of its own functions, a refused promise, or a request of its own that is refused.
  await tab.evaluate(`window.seen = []; for (const name of ['get', 'create']) { const real = CredentialsContainer.prototype[name]; CredentialsContainer.prototype[name] = function (...args) { seen.push(name); return real.apply(this, args); }; }
    addEventListener('unhandledrejection', () => seen.push('refused')); addEventListener('error', () => seen.push('error'));`);
  const requests: string[] = [];
  tab.on('request', request => requests.push(request.url()));
  tab.on('console', message => requests.push(message.text()));
  for (let i = 0; i < 3; i++) await h.runtime.snapshot(id);
  assert.deepEqual([await tab.evaluate('seen'), requests], [[], []]);
  await tab.evaluate('ask()');
  assert.equal(await tab.evaluate('new Promise(done => setTimeout(() => done(state), 50))'), 'waits', 'its own request is taken');
});
