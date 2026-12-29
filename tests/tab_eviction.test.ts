import assert from 'node:assert/strict';
import test from 'node:test';
import { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { findReusableTabForProfile, isEvictableAgentTab, parkSingleTab, enforceProfileTabCap } from '../src/browser/hygiene/TabEvictor.js';
import { shellTabs } from '../src/app/shellTabs.js';

function fixture() {
  const page = { isClosed: () => false, url: () => 'https://example.test/article', title: async () => 'title', evaluate: async () => false, close: async () => {}, context: () => ({ pages: () => [page, page, { isClosed: () => false }] }) };
  const state = Object.assign(Object.create(RuntimeState.prototype), {
    config: { server: { host: '127.0.0.1', port: 9999 } },
    pages: new Map([[1, page], [2, page]]), claims: new Map(), reusing: new Set(), busyPages: new Set(),
    pageProfiles: new Map([[1, 'a'], [2, 'a']]), tabOwnership: new Map([[1, { lastUsed: Date.now() - 60000 }]]),
    openers: new Map([[1, { agent: 'worker', session: 'one' }]]), shellIds: new Map([[1, 101]]),
    pendingClose: new Map(), takingOver: new Set(), tabTakeovers: new Set(), takeover: new Set(),
    challengeOpen: () => false, waiting: new Set(), pinnedPages: new Map(), parked: new Map(),
    lazyTabs: new Map(), observedAt: new Map(), capturing: new Map(), asking: new Map(), uploads: { waiting: () => false }, titles: new Map(), ops: {}
  }) as RuntimeState;
  return { s: state, page };
}

test('automatic eviction excludes leased, captured, visible, windowed, protected and recent tabs', () => {
  for (const protect of [
    (s: RuntimeState) => s.capturing.set(s.page(1), Promise.resolve()),
    (s: RuntimeState) => s.tabTakeovers.add(1),
    (s: RuntimeState) => s.pinnedPages.set(1, 'post'),
    (s: RuntimeState) => s.observedAt.set(1, Date.now() - 29000),
    (s: RuntimeState) => s.tabOwnership.get(1)!.touched = true,
    (s: RuntimeState) => s.reusing.add(1),
    (s: RuntimeState) => s.waiting.add(1),
    (s: RuntimeState) => s.asking.set(1, 1),
    (s: RuntimeState) => Object.assign(s, { uploads: { waiting: () => true } }),
    (s: RuntimeState) => Object.assign(s, { driver: { isWindowed: (id: number) => id === 101 } }),
    (s: RuntimeState) => Object.assign(s, { driver: { activeShellTab: () => 101 } }),
    (s: RuntimeState) => Object.assign(s, { challengeOpen: () => true }),
    (s: RuntimeState) => s.lazyTabs.set(1, { id: 1, url: 'https://example.test/download/file', title: '' }),
    (s: RuntimeState) => s.lazyTabs.set(1, { id: 1, url: 'about:blank', title: '' })
  ]) {
    const { s } = fixture();
    assert.ok(isEvictableAgentTab(s, 1));
    protect(s);
    assert.equal(isEvictableAgentTab(s, 1), false, protect.toString());
  }
});

test('the cap keeps an idle tab whose unsaved input cannot be checked', async () => {
  const { s, page } = fixture();
  Reflect.deleteProperty(page, 'evaluate');
  let attempted = false;
  s.ops.closeTab = async () => { attempted = true; return { closed: 0 }; };
  assert.deepEqual(await enforceProfileTabCap(s, 'a', 1), []);
  assert.equal(attempted, false);
});

test('a lease acquired while title or close state is being read wins; cap never trims parked records', async () => {
  const { s, page } = fixture();
  page.title = async () => { (s as any).claims.set(1, 1); return 'raced'; };
  assert.equal(await parkSingleTab(s, 1), undefined);
  assert.equal(s.parked.size, 0);
  (s as any).claims.clear();
  for (const id of [7, 8]) s.parked.set(id, { id, title: '', profile: 'a', url: page.url() });
  let allowedAfterClaim: boolean | undefined;
  s.ops.closeTab = async (id, guard) => {
    (s as any).claims.set(id, 1);
    allowedAfterClaim = guard!();
    return { closed: 0 };
  };
  assert.deepEqual(await enforceProfileTabCap(s, 'a', 1), []);
  assert.equal(allowedAfterClaim, false, 'close was attempted and refused after the lease was acquired');
  assert.equal(s.parked.size, 2);
});

test('reuse never adopts human or unowned parked tabs', async () => {
  const { s, page } = fixture();
  s.pages.clear();
  s.parked.set(7, { id: 7, profile: 'a', title: '', url: page.url() });
  s.parked.set(8, { ...s.parked.get(7)!, id: 8, opener: { agent: 'human', source: 'local-ui', transport: 'cockpit' } });
  s.ops.unpark = async () => assert.fail('not an agent tab');
  assert.equal(await findReusableTabForProfile(s, 'a'), undefined);
  assert.equal(s.parked.size, 2);
});

test('native close after unregister does not leave a stale target mapping', async () => {
  let id: number | undefined = 5;
  const native = shellTabs(async () => 'target', {
    activate: async () => {}, tabOf: async () => id, close: async () => { id = undefined; }
  });
  const page = fixture().s.page(1);
  native.forget('target');
  await native.close(page);
  assert.equal(await native.of(page), undefined);
});
