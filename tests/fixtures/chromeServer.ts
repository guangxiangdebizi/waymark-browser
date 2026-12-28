import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../../src/audit/AuditLog.js';
import { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../../src/capabilities/local.js';
import type { ChallengeBroker } from '../../src/challenge/ChallengeBroker.js';
import { startServer } from '../../src/server.js';
import type { AppConfig } from '../../src/types.js';
import { freeLoopbackPort } from './freePort.js';
import { removeDir } from './removeDir.js';

/** The real server over a real, headless Chrome with a new profile, and a site that serves `pages` by path. */
export async function chromeServer(pages: Record<string, string>) {
  const site = createServer((req, res) => {
    const page = pages[new URL(req.url ?? '/', 'http://x').pathname];
    res.writeHead(page === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' }).end(page ?? 'not found');
  });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  const directory = mkdtempSync(join(tmpdir(), 'waymark-chrome-'));
  const config: AppConfig = {
    settingsFile: join(directory, 'settings.json'), taskDirectory: join(directory, 'tasks'),
    server: { host: '127.0.0.1', port: await freeLoopbackPort() },
    browser: { executablePath: 'auto', userDataDir: join(directory, 'profile'), headless: true, settleMs: 20, readLimit: 10000, systemPasteSettleMs: 20,
      ambientMouse: { enabled: false, minPauseMs: 1000, maxPauseMs: 2000, marginPx: 40 }, mouse: { minSteps: 1, maxSteps: 2, minDelayMs: 1, maxDelayMs: 2 } },
    capabilities: { pointer: 'action.pointer.bezier', keyboard: 'action.keyboard.fast', pacing: 'action.pacing.off', challengeOcr: 'challenge.ocr.ddddocr', clipboard: 'action.clipboard.virtual' },
    audit: { directory: join(directory, 'audit'), captureScreenshots: false },
    challenge: { pythonCommand: './.missing/python.exe', pythonFallback: '__missing_python__', timeoutMs: 1000, maxImageBytes: 1000000, maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true }
  };
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
  await runtime.launch();
  const server = await startServer(config, runtime, { list: () => [], command: async () => [], prepare: () => undefined } as unknown as ChallengeBroker);
  return {
    base: `http://127.0.0.1:${config.server.port}`, site: `http://127.0.0.1:${(site.address() as { port: number }).port}`, runtime, config,
    async close() {
      await server.close();
      await runtime.close();
      site.closeAllConnections();
      site.close();
      process.once('exit', () => removeDir(directory));
    }
  };
}
