// Local regression for #63: actual runtime operations while the child frame switches sites.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';

const engine = process.argv[2] || 'chrome';
const root = mkdtempSync(join(tmpdir(), 'waymark-frame-'));
const fixture = createServer((req, res) => {
  const path = req.url!;
  res.writeHead(200, { 'content-type': 'text/html' });
  if (path.startsWith('/child')) return res.end('<main>Child ' + path + '</main>');
  res.end(`<!doctype html><title>Round</title><main>Item ${path}</main>
    <iframe src="http://localhost:${port}/child${path}"></iframe>
    <script>
      const code = new Blob(['postMessage(1)'], {type: 'text/javascript'});
      const worker = new Worker(URL.createObjectURL(code));
      worker.onmessage = () => worker.terminate();
      history.replaceState({}, '', location.pathname + '#loaded');
    </script>`);
});
await new Promise<void>(done => fixture.listen(0, '127.0.0.1', done));
const port = (fixture.address() as { port: number }).port;
const form = join(root, 'config.json');
writeFileSync(form, JSON.stringify({
  settingsFile: join(root, 'settings.json'),
  browser: { userDataDir: join(root, 'profile'), headless: true, allowPageScripts: true, restoreWorkspace: false,
    openHomeOnStartup: false, settleMs: 0, ambientMouse: { enabled: false } },
  profiles: { fixture: { engine } }, proxy: { default: 'direct' }, network: { checkEgress: false },
  audit: { directory: join(root, 'audit'), captureScreenshots: false }
}));
const config = loadConfig('server', { form, local: join(root, 'none.json'), quiet: true });
const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createLocalCapabilities(config));
const max = new Map<string, number>();
async function timed<T>(name: string, work: () => Promise<T>) {
  const start = performance.now();
  const result = await work();
  const elapsed = Math.ceil(performance.now() - start);
  max.set(name, Math.max(max.get(name) ?? 0, elapsed));
  return result;
}
try {
  const { id } = await runtime.tabs('new', undefined, 'about:blank', { profile: 'fixture' }) as { id: number };
  const page = await runtime.getPage(id);
  for (let i = 0; i < 20; i++) {
    const path = '/item-' + i;
    await runtime.navigateAction(id, 'url', 'http://127.0.0.1:' + port + path);
    const result = await timed('evaluate', () => runtime.evaluate(id, '1+1', { timeoutMs: 2000 })) as { result: number };
    assert.equal(result.result, 2);
    // The visible frame's text follows once it has loaded (#71).
    assert.equal((await timed('read', () => runtime.read(id))).text.split('\n')[0], 'Item ' + path);
    await timed('reload', () => runtime.navigateAction(id, 'reload'));
    await page.frameLocator('iframe').getByText('Child /child' + path, { exact: true }).waitFor({ timeout: 5000 });
    const child = page.frames().find(f => f.url().endsWith('/child' + path))!;
    const text = await timed('frame', () => child.locator('main').evaluate(el => el.textContent, undefined, { timeout: 2000 }));
    assert.equal(text, 'Child /child' + path);
    assert.ok((await timed('read', () => runtime.read(id))).text.endsWith('\nChild /child' + path));
  }
  console.log(engine, '20 rounds, max ms', Object.fromEntries(max));
  for (const [name, ms] of max) assert.ok(ms <= 2000, name + ' exceeded 2s');
} finally {
  await runtime.close();
  fixture.closeAllConnections();
  fixture.close();
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}
