// A page can ask whether anybody has pressed something in it, and a request says so as well (#509). Waymark looks at pages by
// scripts, and none of them may count as a press; what an AI presses does, and so does a script of its own that presses.
// Run: npm run build && npx tsx tests/user_gesture_electron_e2e.ts
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { startElectronApp, until } from './fixtures/electronApp.js';

const WATCH = `<script>window.told = []; const look = () => told.push(navigator.userActivation.hasBeenActive ? 'pressed' : 'none'); look(); setInterval(look, 20);</script>`;
const arrivals: Array<{ path: string; user: string | undefined }> = [];
const server = createServer((request, response) => {
  const path = request.url!.split('?')[0];
  arrivals.push({ path, user: request.headers['sec-fetch-user'] as string | undefined });
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.end(`<!doctype html><title>press ${path}</title>${WATCH}<p id="state">waiting</p><button onclick="state.textContent = 'pressed for real'">Press me</button>
    <button id="own" onclick="state.textContent = navigator.userActivation.isActive ? 'may open a window' : 'may not'">Own</button>
    <button onclick="window.open('/opened')">Open</button>
    <script>${path === '/leaves' ? "setTimeout(() => { location.href = '/arrived'; }, 1500);" : ''}</script>`);
});
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const base = `http://localhost:${(server.address() as { port: number }).port}`;
const engines = ['electron', ...(['chrome', 'edge'] as const).filter(engine => findEngineExecutable(engine) || console.log(`no ${engine} on this computer, left out`))];
const app = await startElectronApp({ config: { profiles: Object.fromEntries(engines.map(engine => [engine, { engine }])) } });
try {
  for (const engine of engines) {
    const { id: page } = await app.call('tabs', { action: 'new', url: `${base}/looks`, profile: engine });
    const told = async (): Promise<string[]> => JSON.parse((await app.call('evaluate', { page, expression: 'JSON.stringify([...new Set(told)])' })).result);
    const { text } = await app.call('snapshot', { page });
    await app.call('read', { page });
    await app.call('find', { page, query: 'Press me' }).catch(() => undefined);
    await app.call('evaluate', { page, expression: '[...document.querySelectorAll("button")].map(button => button.textContent)' });
    await new Promise(done => setTimeout(done, 500));
    assert.deepEqual(await told(), ['none'], `${engine}: whoever only looks has pressed nothing`);

    // An address that a script of the page goes to by itself, while Waymark looks.
    const { id: leaving } = await app.call('tabs', { action: 'new', url: `${base}/leaves`, profile: engine });
    await app.call('snapshot', { page: leaving });
    const { user } = await until(`${engine} to go on`, () => arrivals.find(({ path }) => path === '/arrived'));
    assert.equal(user, undefined, `${engine}: nobody sent the page there`);
    arrivals.length = 0;
    await app.call('tabs', { action: 'close', page: leaving });

    const ref = /\[?(?:ref=)?(e\d+)\]?[^\n]*Press me|Press me[^\n]*?\b(e\d+)\b/.exec(text)?.slice(1).find(Boolean);
    assert.ok(ref, `${engine}: ${text}`);
    await app.call('act', { page, kind: 'click', ref });
    assert.deepEqual(await told(), ['none', 'pressed'], `${engine}: a press of the AI counts`);

    const { opened } = await app.call('act', { page, kind: 'click', target: { role: 'button', name: 'Open' } });
    assert.deepEqual(opened?.map((tab: { url: string }) => tab.url), [`${base}/opened`], `${engine}: a window that a press opens`);
    await app.call('tabs', { action: 'close', page: opened[0].id });

    // A script that presses: the browser lets it do what it lets only a press do.
    await app.call('navigate', { page, url: `${base}/script` });
    assert.deepEqual(await told(), ['none'], `${engine}: another page, and nobody pressed there`);
    await app.call('evaluate', { page, expression: 'document.querySelector("#own").click()' });
    assert.equal((await app.call('evaluate', { page, expression: 'document.querySelector("#state").textContent' })).result, 'may open a window', engine);
    await app.call('tabs', { action: 'close', page });
  }
  console.log(`USER GESTURE E2E PASS: looking is no press, and a press is one, in ${engines.join(', ')}`);
} finally { await app.stop(); server.closeAllConnections(); server.close(); }
process.exit(0);
