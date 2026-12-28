import { OP_HEADER } from '../adapters/types.js';
import { sha256 } from '../canonical.js';
import type { AttemptCounts } from '../types.js';
import { ready, type ExecutorContext } from './child.js';
import { RemoteLedger } from './remote.js';
import type { Message } from './schema.js';

/**
 * The no-browser executor (the isolated twin of runners.SimAttemptRunner): two model turns through the coordinator,
 * then the fixture task the way a correct agent does it, over plain HTTP through the loopback forwarder, reading the
 * pages it is issued (never a store, never an expected file). Every write is an atomic dispatch row before the request
 * and a result and call row after; its operation header names that dispatch.
 */

export async function runSimTask(x: ExecutorContext): Promise<void> {
  const { channel, issue, forwarder } = x;
  const ledger = new RemoteLedger(channel), started = performance.now();
  await ready(channel, 0, null);
  const counts: AttemptCounts = { requests: 0, turns: 0, tool_calls: 0, refused_calls: 0, micro_actions: 0 };
  let lastRequest = '', modelWait = 0;
  for (let turn = 1; turn <= 2; turn++) {
    const reply = await channel.request({ type: 'model.turn', turn, items: [] }) as Message & { ok: boolean; requests: number; request_id?: string; waited_ms: number };
    counts.requests += reply.requests; modelWait += reply.waited_ms;
    if (!reply.ok || !reply.request_id) throw new Error('the coordinator could not get a model turn');
    counts.turns++; lastRequest = reply.request_id;
  }
  const base = { attempt_id: issue.attempt_id, cell: '' };
  const site = `${forwarder.origin}${issue.entry_prefix}`;
  const get = (path: string) => fetch(`${site}${path}`).then(r => r.text());
  const post = async (path: string, body: unknown) => {
    const seq = counts.micro_actions + 1, action_id = `${issue.attempt_id}-sim-${counts.tool_calls + 1}`;
    ledger.write('actions', { type: 'atomic', ...base, action_id, phase: 'dispatch', seq, step: 0, kind: 'click', target: 'http', at: new Date().toISOString() }, true);
    const res = await fetch(`${site}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', [OP_HEADER]: `${issue.attempt_id}:${seq}` }, body: JSON.stringify(body) });
    await res.text();
    ledger.write('actions', { type: 'atomic', ...base, action_id, phase: 'result', step: 0, kind: 'click', action: res.ok ? 'ok' : 'error', assertion: 'none', continued: res.ok, code: res.ok ? null : 'HTTP', duration_ms: 0 });
    ledger.write('actions', { type: 'call', ...base, action_id, turn: 2, request_id: lastRequest, tool_call_id: action_id, index_in_reply: 0, tool: 'sim_http', args: { kind: 'click' }, refused: false, planned_atomic: 1, dispatched_atomic: 1, ok: res.ok, error_code: res.ok ? null : 'HTTP', started_at: new Date().toISOString(), duration_ms: 0 });
    counts.tool_calls++; counts.micro_actions++;
  };
  let answer: string | null = null;
  // The form token the page carries goes back with the write, as the page script sends it (same as runners.simulateTask).
  const token = (html: string) => /name="form_token" value="([^"]*)"/.exec(html)?.[1] ?? '';
  if (issue.task_id === 'form-onboarding') await post('/api/onboarding', { full_name: 'Ada Quist', email: 'ada.quist@example.test', department: 'Finance', start_date: '2027-01-11', confirm: true, form_token: token(await get('/onboarding')) });
  else if (issue.task_id === 'contact-edit') {
    const id = /href="[^"]*\/contacts\/([\w-]+)\/edit" aria-label="Edit Lena Ortiz, Porto"/.exec(await get('/contacts'))?.[1];
    const page = await get(`/contacts/${id}/edit`), email = /name="email" type="email" value="([^"]*)"/.exec(page)?.[1] ?? '';
    await post(`/api/contacts/${id}`, { phone: '+351 912 000 431', email, form_token: token(page) });
  } else {
    const row = (await get('/orders')).split('</tr>').find(line => line.includes('Mika Tanaka') && line.includes('2026-11-03'));
    const order = row && /SO-\d+/.exec(row)?.[0];
    answer = order ? /TRK-[A-Z0-9]{4}-\d{4}/.exec(await get(`/orders/${order}`))?.[0] ?? null : null;
  }
  ledger.write('actions', { type: 'call', ...base, action_id: `${issue.attempt_id}-sim-done`, turn: 2, request_id: lastRequest, tool_call_id: `${issue.attempt_id}-sim-done`, index_in_reply: 0, tool: 'done', args: { status: 'completed', answer_length: answer?.length ?? null, answer_sha256: answer === null ? null : sha256(answer) }, refused: false, planned_atomic: 0, dispatched_atomic: 0, ok: true, error_code: null, started_at: new Date().toISOString(), duration_ms: 0 });
  counts.tool_calls++;
  channel.send({ type: 'attempt.result', outcome: 'done', stop_reason: 'done:completed', done_status: 'completed', answer, counts, timings: { model_wait_ms: Math.round(modelWait), backoff_ms: 0, tool_ms: Math.round(performance.now() - started) }, executed: null, error: null });
  await channel.request({ type: 'attempt.closed', dom: null, blocked_requests: forwarder.refused.map(r => `forwarder ${r}`), opened: { pages: 0, downloads: 0 }, browser_witness: null, cleanup: { clean: true, reason: null } });
}
