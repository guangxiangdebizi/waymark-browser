import test from 'node:test';
import assert from 'node:assert/strict';
import type { AuditEvent } from '../src/audit/AuditLog.js';
import type { Actor } from '../src/audit/Actor.js';
import { computeInsights } from '../src/insights/Insights.js';

// Issue #26: idle ledger lines (debug skips and budget cut-offs, routine info, a real restore warning) never count as
// business actions, so the success rate and failure counts are computed from the agent's own actions only.

function ev(partial: Partial<AuditEvent> & { action: string; timestamp: string }): AuditEvent {
  return { id: Math.random().toString(36).slice(2), sequence: 0, session: 'default', status: 'success', run: 'r1', ...partial } as AuditEvent;
}

test('insights: idle debug, info and restore-warning lines leave the business success rate alone', () => {
  const now = Date.parse('2026-12-08T06:00:00Z');
  const t = (min: number) => new Date(now - 3600000 + min * 60000).toISOString();
  const codex: Actor = { agent: 'codex', source: 'declared', session: 'c1', transport: 'mcp-http' };
  const call = (minute: number) => ({ ...codex, call: `codex-${minute}`, tool: 'act' });
  const page = { url: 'https://shop.test/list', title: 'List' };
  const business: AuditEvent[] = [
    ev({ action: 'navigate', status: 'success', timestamp: t(0), actor: call(0), pageId: 2, after: page }),
    ev({ action: 'click', status: 'success', timestamp: t(1), actor: call(1), pageId: 2, after: page }),
    ev({ action: 'click', status: 'failure', timestamp: t(2), actor: call(2), pageId: 2, before: page, error: 'Stale or unknown ref e9; take a fresh snapshot' }),
    ev({ action: 'fill', status: 'success', timestamp: t(3), actor: call(3), pageId: 2, after: page })
  ];
  const idle: AuditEvent[] = [
    ev({ action: 'idle.skip', status: 'debug' as AuditEvent['status'], timestamp: t(4), pageId: 2, detail: { autonomous: true, reason: 'page still loading', pageReadyState: 'loading' } }),
    ev({ action: 'idle.cut', status: 'debug' as AuditEvent['status'], timestamp: t(5), pageId: 2, detail: { stepsDone: 0, steps: ['move'], planned: 1, reachedIndex: 0, clicked: false, navigated: false, step: 'move', error: 'idle step did not finish within 2000 ms' } }),
    ev({ action: 'mouse.ambient', status: 'info', timestamp: t(5), pageId: 2, before: page, after: page, detail: { autonomous: true, steps: ['move'], stepsDone: 0, reachedIndex: 0, cutOff: 'move', cutReason: 'budget' } }),
    ev({ action: 'idle.visit', status: 'info', timestamp: t(6), pageId: 2, before: page, after: page, detail: { autonomous: true, clicked: true, leftPage: false, restored: 'not-needed', steps: ['visit'], stepsDone: 0 } }),
    ev({ action: 'idle.visit', status: 'warning', timestamp: t(7), pageId: 2, before: page, after: { url: 'https://shop.test/elsewhere', title: 'Elsewhere' }, detail: { autonomous: true, clicked: true, leftPage: true, restored: 'skipped', restoreSkipped: 'the page navigated elsewhere after the idle visit', steps: ['visit'], stepsDone: 1 } })
  ];

  const withIdle = computeInsights([...business, ...idle], { days: 7, now });
  const without = computeInsights(business, { days: 7, now });
  const m = (report: typeof withIdle, id: string) => report.metrics.find(x => x.id === id)!.value;
  assert.equal(m(withIdle, 'actions'), 4);
  assert.equal(m(withIdle, 'failures'), 1);
  assert.equal(m(withIdle, 'successRate'), 75);
  for (const id of ['actions', 'failures', 'successRate', 'navigations']) assert.equal(m(withIdle, id), m(without, id), id);
  assert.deepEqual(withIdle.failures.byCategory, without.failures.byCategory);
  assert.deepEqual(withIdle.failures.recent.map(f => f.action), ['click']);
  const codexRow = withIdle.agents.find(a => a.agent === 'codex')!;
  assert.equal(codexRow.actions, 4);
  assert.equal(codexRow.failures, 1);
  assert.equal(codexRow.successRate, 75);
  // Idle lines are Waymark's own, never an agent's work.
  assert.equal(withIdle.agents.some(a => a.agent === 'unknown'), false);
});

test('insights: debug idle lines (skipped ticks, budget cut-offs) are not counted as idle behaviour', () => {
  const now = Date.parse('2026-12-08T06:00:00Z');
  const at = new Date(now - 60000).toISOString();
  const report = computeInsights([
    ev({ action: 'idle.skip', status: 'debug' as AuditEvent['status'], timestamp: at, pageId: 2, detail: { pageReadyState: 'interactive' } }),
    ev({ action: 'idle.cut', status: 'debug' as AuditEvent['status'], timestamp: at, pageId: 2, detail: { steps: ['move'], stepsDone: 0, step: 'move' } }),
    ev({ action: 'mouse.ambient', status: 'info', timestamp: at, pageId: 2, detail: { steps: ['move'], stepsDone: 0, cutOff: 'move', cutReason: 'budget' } }),
    ev({ action: 'idle.visit', status: 'warning', timestamp: at, pageId: 2, detail: { steps: ['visit'], stepsDone: 1, leftPage: true, restored: 'skipped' } })
  ], { days: 7, now });
  const m = (id: string) => report.metrics.find(x => x.id === id)!.value;
  assert.equal(m('idleBehaviours'), 2);
  assert.equal(m('idleMoves'), 2);
  assert.equal(m('idleVisits'), 1);
});
