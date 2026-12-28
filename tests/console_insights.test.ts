import { freeLoopbackPort } from './fixtures/freePort.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { loadConfig } from '../src/config.js';
import { startServer } from '../src/server.js';
import { removeDir } from './fixtures/removeDir.js';

function stubRuntime(audit: AuditLog) {
  return {
    audit,
    tabOwnership: new Map(),
    clearTaskTakeovers: () => undefined,
    taskTabs: async () => ({ mine: [], otherAgents: [], user: [], degraded: false }),
    tidyTask: async () => [],
    capabilities: { list: () => [] },
    isPaused: () => false, setPaused: () => undefined, busyCount: () => 0, pageCount: () => 0, isDegraded: () => false,
    getClipboardProviderId: () => 'action.clipboard.virtual', getAmbientMouseState: () => ({ enabled: false, moving: false }), slots: () => ({}),
    tabs: async () => []
  };
}

test('console restores #/insights route, serves charts/insights assets, and exposes savedTokens in /api/summary', async () => {
  mkdirSync(join(process.cwd(), 'data'), { recursive: true });
  const root = mkdtempSync(join(process.cwd(), 'data', 'console-insights-'));
  const config = loadConfig();
  config.server.port = await freeLoopbackPort();
  config.taskDirectory = join(root, 'tasks');
  const audit = new AuditLog(root);
  audit.record({ action: 'snapshot', status: 'success', pageId: 1, detail: { textLength: 800 } });
  audit.record({ action: 'mcp.call', status: 'info', pageId: 1, detail: { tool: 'snapshot', ok: true, responseChars: 800, durationMs: 40 } });
  audit.record({ action: 'batch', status: 'success', pageId: 1, detail: { batchId: 'b1', stepsCompleted: 4, tokensSavedEst: 3600 } });

  const server = await startServer(config, stubRuntime(audit) as any, { list: () => [], command: async () => ({}) } as any);
  const base = `http://127.0.0.1:${config.server.port}`;
  try {
    const homeHtml = await fetch(base + '/home').then(r => r.text());
    assert.match(homeHtml, /\/assets\/charts\.js/);
    assert.match(homeHtml, /\/assets\/console-insights\.js/);

    const places = await fetch(base + '/assets/console-places.js').then(r => r.text());
    assert.match(places, /insights: \{ label/);

    const insightsAsset = await fetch(base + '/assets/console-insights.js');
    assert.equal(insightsAsset.status, 200);

    const summary = await fetch(base + '/api/summary').then(r => r.json()) as { savedTokens: number };
    assert.ok(summary.savedTokens >= 3600, `expected savedTokens >= 3600, got ${summary.savedTokens}`);

    const insights = await fetch(base + '/api/insights?days=7').then(r => r.json()) as { metrics: Array<{ id: string; value: number }> };
    assert.equal(insights.metrics.find(m => m.id === 'tokensSavedBatch')?.value, 3600);

    const redir = await fetch(base + '/insights', { redirect: 'manual' });
    assert.equal(redir.status, 302);
    assert.equal(redir.headers.get('location'), '/home#/insights');

    const classic = await fetch(base + '/insights?classic=1');
    assert.equal(classic.status, 200);
    assert.match(await classic.text(), /Waymark · Insights/);
  } finally {
    await server.close();
    removeDir(root);
  }
});
