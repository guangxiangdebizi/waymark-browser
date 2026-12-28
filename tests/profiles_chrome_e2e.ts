// Profiles and proxy rules with the Chrome driver (Playwright launches Chrome; issues #23, #24): each named profile is
// a persistent context of its own, sign-ins stay apart, proxy rules go in as a PAC script, and Waymark's own requests,
// which cannot use a proxy here, are refused rather than sent directly.
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '../src/types.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { runAs } from '../src/audit/Actor.js';
import type { WaymarkError } from '../src/errors.js';
import { removeDir } from './fixtures/removeDir.js';

const listen = async (handler: (req: IncomingMessage, res: ServerResponse) => void) => {
  const server = createServer(handler);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return { server, port: (server.address() as { port: number }).port };
};
const page = (res: ServerResponse, body: string, headers: Record<string, string> = {}) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers }); res.end(`<!doctype html><title>t</title>${body}`); };
const site = await listen((req, res) => {
  const url = new URL(req.url!, 'http://site');
  if (url.pathname === '/login') return page(res, 'signed in', { 'set-cookie': `who=${url.searchParams.get('who')}; Path=/` });
  page(res, `<p>me=${/who=(\w+)/.exec(req.headers.cookie ?? '')?.[1] ?? 'nobody'}</p>`);
});
const seen: string[] = [];
const proxy = await listen((req, res) => { seen.push(req.url!); page(res, `via proxy ${new URL(req.url!).host}`); });
const siteUrl = `http://127.0.0.1:${site.port}`;

const directory = mkdtempSync(join(tmpdir(), 'waymark-profiles-chrome-'));
const config: AppConfig = {
  settingsFile: join(directory, 'settings.json'),
  server: { host: '127.0.0.1', port: 1 },
  browser: { executablePath: 'auto', userDataDir: join(directory, 'chrome'), headless: true, settleMs: 20, readLimit: 10000, systemPasteSettleMs: 20, ambientMouse: { enabled: false, minPauseMs: 1000, maxPauseMs: 2000, marginPx: 40 }, mouse: { minSteps: 1, maxSteps: 2, minDelayMs: 1, maxDelayMs: 2 } },
  capabilities: { pointer: 'action.pointer.bezier', challengeOcr: 'challenge.ocr.ddddocr', clipboard: 'action.clipboard.virtual' },
  audit: { directory: join(directory, 'audit'), captureScreenshots: false },
  challenge: { pythonCommand: './.missing/python.exe', pythonFallback: '__missing_python__', timeoutMs: 1000, maxImageBytes: 1000000, maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true },
  profiles: { a: {}, b: {} },
  proxy: { default: 'direct', rules: [{ match: '*.wm-proxied.test', server: `http://127.0.0.1:${proxy.port}` }] }
};
const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
const actor = { agent: 'codex', source: 'declared' as const, session: 'chrome-profiles', transport: 'mcp-http' as const };
const text = async (id: number) => (await runtime.read(id)).text;
try {
  await runAs(actor, async () => {
    await runtime.launch();
    const a = (await runtime.tabs('new', undefined, `${siteUrl}/login?who=alice`, { profile: 'a' }) as { id: number; profile?: string });
    const b = (await runtime.tabs('new', undefined, `${siteUrl}/login?who=bob`, { profile: 'b' }) as { id: number });
    assert.equal(a.profile, 'a');
    await runtime.navigateAction(a.id, 'url', `${siteUrl}/me`);
    await runtime.navigateAction(b.id, 'url', `${siteUrl}/me`);
    assert.match(await text(a.id), /me=alice/);
    assert.match(await text(b.id), /me=bob/);
    const plain = (await runtime.tabs('new', undefined, `${siteUrl}/me`) as { id: number }).id;
    assert.match(await text(plain), /me=nobody/);
    const exported = await runtime.cookies('export', { profile: 'a', domains: ['127.0.0.1'] }) as { cookies: Array<{ value: string }> };
    assert.deepEqual(exported.cookies.map(cookie => cookie.value), ['alice']);

    // Rules as a PAC script, in the named profile's Chrome too.
    const proxied = (await runtime.tabs('new', undefined, 'http://one.wm-proxied.test/x', { profile: 'b' }) as { id: number }).id;
    assert.match(await text(proxied), /via proxy one\.wm-proxied\.test/);
    assert.deepEqual(seen.filter(url => !url.includes('favicon')), ['http://one.wm-proxied.test/x']);
    // Waymark's own request to a proxied address cannot use the proxy here: refused, not sent directly.
    const refused = await runtime.download(proxied, { url: 'http://one.wm-proxied.test/file.txt' }).then(() => assert.fail('downloaded'), (error: WaymarkError) => error);
    assert.equal(refused.code, 'USAGE');
    assert.match(refused.message, /with the Chrome driver Waymark's own requests cannot use a proxy/);
    assert.ok(!seen.includes('http://one.wm-proxied.test/file.txt'));
  });
  console.log('PROFILES CHROME E2E PASS: a persistent context per profile, separate sign-ins, PAC rules, own requests refused behind a proxy');
} finally {
  await runtime.close();
  site.server.close();
  proxy.server.close();
  removeDir(directory);
}
