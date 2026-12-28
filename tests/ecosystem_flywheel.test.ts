import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities, createLocalCapabilities } from '../src/capabilities/local.js';
import { CAPABILITY_SLOTS, fitsSlot } from '../src/capabilities/slots.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { CircuitBreaker } from '../src/ecosystem/CircuitBreaker.js';
import { PluginRuntime, sampleLogNormalMs } from '../src/ecosystem/PluginRuntime.js';
import { TraceExporter, redactTraceText } from '../src/ecosystem/TraceExporter.js';
import { createMcpServer } from '../src/mcp/server.js';
import type { ContentDiscriminator, RiskDiscriminator, BrowserPolicyModel } from '../src/core/options.js';
import { removeDir } from './fixtures/removeDir.js';

const python = process.platform === 'win32' ? (['C:\\Python313\\python.exe', 'python'].find(p => p === 'python' || existsSync(p)) ?? 'python') : 'python3';

test('Issue #7: 3 new small-model capability slots, built-ins, .mjs plugin, Python stdio & timeout fallback', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-slots-'));
  t.after(() => removeDir(dir));
  const base = loadConfig('server', { quiet: true });
  const cfg = {
    ...base,
    audit: { ...base.audit, directory: join(dir, 'audit') },
    capabilities: {
      ...base.capabilities,
      plugins: [
        { module: './examples/plugins/content-discriminator.mjs' },
        { module: './examples/plugins/risk-discriminator.mjs' },
        { id: 'policy.browser.py-slm', kind: 'policy.browser' as const, command: [python, 'examples/plugins/browser-policy-slm.py'], timeoutMs: 4000 },
        { id: 'discriminator.risk.timeout-test', kind: 'discriminator.risk' as const, command: [python, '-c', 'import time; time.sleep(5)'], timeoutMs: 120 }
      ]
    }
  };
  const caps = await createCapabilities(cfg);
  t.after(() => caps.close());
  assert.equal(CAPABILITY_SLOTS.includes('discriminator.content'), true);
  assert.equal(CAPABILITY_SLOTS.includes('discriminator.risk'), true);
  assert.equal(CAPABILITY_SLOTS.includes('policy.browser'), true);

  // Built-ins
  const content = caps.get('discriminator.content.heuristic') as unknown as ContentDiscriminator;
  assert.equal(fitsSlot('discriminator.content', content), true);
  assert.equal((await content.invoke({ text: 'Delve into tapestry in today\'s fast-paced landscape of game-changer', topic: 'rust' })).allowAction, false);
  assert.equal((await content.invoke({ text: 'Measured p95 latency dropped from 480ms to 19ms on our Postgres read replica after adding a covering index.', topic: 'postgres' })).allowAction, true);

  const risk = caps.get('discriminator.risk.heuristic') as unknown as RiskDiscriminator;
  assert.equal(fitsSlot('discriminator.risk', risk), true);
  const otp = await risk.invoke({ url: 'https://x.com/login', text: 'Enter one-time verification code sent to email' });
  assert.equal(otp.state, 'otp_verification');
  assert.equal(otp.haltWrites, false);
  const block = await risk.invoke({ url: 'https://x.com/post', httpStatus: 429, text: 'Too many requests' });
  assert.equal(block.state, 'soft_block');
  assert.equal(block.haltWrites, true);

  // Hot-swappable .mjs & Python stdio policy + timeout fallback
  const pyPolicy = caps.get('policy.browser.py-slm') as unknown as BrowserPolicyModel;
  assert.equal(fitsSlot('policy.browser', pyPolicy), true);
  const plan = await pyPolicy.invoke({ goal: 'go to next page', url: 'https://example.com', snapshotText: '- button "Next page" [ref=e42]' });
  assert.equal(plan.escalateToCloud, false);
  assert.deepEqual(plan.steps, [{ kind: 'click', ref: 'e42' }]);
  const escalate = await pyPolicy.invoke({ goal: 'negotiate multi-step invoice reconciliation', url: 'https://example.com', snapshotText: '- text "hello"' });
  assert.equal(escalate.escalateToCloud, true);

  // Timeout fallback on risk provider falls back to RiskDiscriminatorHeuristic cleanly
  const slowRisk = caps.get('discriminator.risk.timeout-test') as unknown as RiskDiscriminator;
  const fallbackRes = await slowRisk.invoke({ url: 'https://example.com', text: 'Verify you are human turnstile' });
  assert.equal(fallbackRes.state, 'captcha');
  assert.equal(fallbackRes.haltWrites, true);

  // BrowserRuntime slots() + setSlot() switches among all 9 slots
  const rt = new BrowserRuntime(cfg, new AuditLog(cfg.audit.directory), caps);
  const allSlots = rt.slots();
  assert.equal(allSlots['policy.browser'].active, 'policy.browser.declarative');
  rt.setSlot('policy.browser', 'policy.browser.py-slm');
  assert.equal(rt.slots()['policy.browser'].active, 'policy.browser.py-slm');
});

test('Issue #7: DualTrackRouter blocks writes on read track, enforces rate caps, log-normal dwell, and trips CircuitBreaker', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-eco-'));
  t.after(() => removeDir(dir));
  const pluginDir = join(dir, 'plugins');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'bad-read-write.json'), JSON.stringify({
    id: 'bad-read-write', version: '1.0.0', description: 'Invalid write on read track',
    tracks: { anonPool: ['anon_pool_1', 'anon_pool_2'], writeProfile: 'main_acct' },
    steps: [{ track: 'read', kind: 'act', actKind: 'fill', fields: [{ ref: 'e1', value: 'hello' }] }]
  }));
  writeFileSync(join(pluginDir, 'gated-write.json'), JSON.stringify({
    id: 'gated-write', version: '1.0.0', description: 'Write track with content gate & rate limit',
    tracks: { writeProfile: 'main_acct', anonPool: ['anon_pool_1'] },
    guardrails: { maxWritesPerHour: 1, contentMinScore: 0.6 },
    steps: [
      { track: 'write', kind: 'act', actKind: 'type', text: 'Helpful genuine benchmark note with concrete reproducible numbers 42ms vs 99ms' }
    ]
  }));

  const base = loadConfig('server', { quiet: true });
  const cfg = { ...base, audit: { ...base.audit, directory: join(dir, 'audit'), captureScreenshots: false }, profiles: { main_acct: {}, anon_pool_1: {} } };
  const caps = createLocalCapabilities(cfg);
  const audit = new AuditLog(cfg.audit.directory);
  const rt = new BrowserRuntime(cfg, audit, caps);
  const ch = new ChallengeBroker(rt, cfg, caps);
  const breaker = new CircuitBreaker(audit);
  const eco = new PluginRuntime(rt, ch, breaker);

  const found = await eco.discover([pluginDir]);
  assert.ok(found.some(m => m.id === 'bad-read-write'));
  assert.ok(found.some(m => m.id === 'account-health-probe'));
  assert.equal(eco.selectProfile(found.find(m => m.id === 'bad-read-write')!, 'read'), 'anon_pool_1');
  assert.equal(eco.selectProfile(found.find(m => m.id === 'bad-read-write')!, 'read'), 'anon_pool_2');

  await assert.rejects(() => eco.run('bad-read-write', { dryRun: true, extraDirs: [pluginDir] }), /mutating action/i);
  const dry = await eco.run('gated-write', { dryRun: true, extraDirs: [pluginDir] });
  assert.equal(dry.ok, true);
  assert.equal(dry.traces[0].status, 'dry_run');

  // Content gate rejects AI slop
  writeFileSync(join(pluginDir, 'slop-write.json'), JSON.stringify({
    id: 'slop-write', version: '1.0.0', description: 'Blocked by content discriminator',
    tracks: { writeProfile: 'main_acct' },
    guardrails: { contentMinScore: 0.6 },
    steps: [{ track: 'write', kind: 'act', actKind: 'type', text: "Delve into this tapestry in today's fast-paced world #a #b #c #d #e" }]
  }));
  const slopRes = await eco.run('slop-write', { dryRun: true, extraDirs: [pluginDir] });
  assert.equal(slopRes.ok, false);
  assert.match(slopRes.haltedReason ?? '', /Content gate blocked/);
  assert.match(slopRes.haltedReason ?? '', /"content": false/, 'and says what a step that fills a form does');

  // The values of a form are no text for readers (#294): entered as given, and shown to no check.
  const shown: string[] = [], judge = caps.get('discriminator.content.heuristic') as unknown as ContentDiscriminator, judged = judge.invoke.bind(judge);
  judge.invoke = async input => { shown.push(input.text); return await judged(input); };
  t.after(() => { judge.invoke = judged; });
  const form = async (step: object, guardrails: object = {}) => {
    writeFileSync(join(pluginDir, 'form.json'), JSON.stringify({ id: 'form', version: '1.0.0', description: 'A form', tracks: { writeProfile: 'main_acct' }, guardrails, steps: [{ track: 'write', kind: 'act', actKind: 'fill', fields: [{ ref: 'e4', value: '701.5' }], ...step }] }));
    return (await eco.run('form', { dryRun: true, extraDirs: [pluginDir] })).ok;
  };
  assert.deepEqual([await form({}), shown.splice(0)], [false, ['701.5']], 'unless the step says so, as before');
  assert.deepEqual([await form({ content: false }), await form({}, { contentMinScore: 0 }), shown], [true, true, []]);

  // Circuit breaker & hourly rate cap
  assert.equal(breaker.recordWrite('main_acct'), 1);
  const capCheck = breaker.canWrite('main_acct', 1);
  assert.equal(capCheck.allowed, false);
  assert.match(capCheck.reason ?? '', /Hourly write cap/);
  breaker.trip('main_acct', 'soft_block 429', ['http 429']);
  assert.equal(breaker.isOpen('main_acct'), true);
  assert.ok(audit.all().some(e => e.action === 'ecosystem.breaker_tripped'));
  breaker.reset('main_acct');
  assert.equal(breaker.isOpen('main_acct'), false);

  // Dwell distribution bounds
  for (let i = 0; i < 20; i++) {
    const ms = sampleLogNormalMs([200, 900]);
    assert.ok(ms >= 200 && ms <= 900);
  }
});

test('Issue #7: TraceExporter produces redacted SFT and DPO JSONL + MCP plugins/traces tools work', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-traces-'));
  t.after(() => removeDir(dir));
  const auditDir = join(dir, 'audit');
  mkdirSync(join(auditDir, 'snapshots'), { recursive: true });
  const audit = new AuditLog(auditDir);
  const snap = audit.saveSnapshot({ id: 's1', pageId: 1, url: 'https://app.example/form?token=supersecret99', title: 'Form', text: 'Email user@example.com OTP secret_key sk-testsecret123456', refs: {} });

  audit.record({ pageId: 1, session: 'sess1', action: 'act', basisSnapshotId: snap.id, target: { kind: 'click', ref: 'e9', token: 'secret-tok' }, before: { url: 'https://app.example/form?token=supersecret99', title: 'Form' }, status: 'failure', error: 'STALE_REF Authorization: Bearer myjwt123' });
  audit.record({ pageId: 1, session: 'sess1', action: 'act', basisSnapshotId: snap.id, target: { kind: 'click', ref: 'e12' }, before: { url: 'https://app.example/form', title: 'Form' }, after: { url: 'https://app.example/done', title: 'Done' }, status: 'success', detail: { tokensSaved: 800 } });

  const exporter = new TraceExporter(audit, () => 'Submit verification form');
  const outSft = join(dir, 'sft.jsonl');
  const outDpo = join(dir, 'dpo.jsonl');
  const sftRes = await exporter.export({ format: 'sft', outputPath: outSft });
  const dpoRes = await exporter.export({ format: 'dpo', outputPath: outDpo });
  const sumRes = await exporter.summary();
  assert.equal(sftRes.count, 2);
  assert.equal(dpoRes.count, 1);
  assert.deepEqual(sumRes, { sftRecords: 2, dpoPairs: 1, sessions: 1 });

  const sftText = readFileSync(outSft, 'utf8');
  assert.equal(sftText.includes('supersecret99'), false);
  assert.equal(sftText.includes('myjwt123'), false);
  assert.equal(sftText.includes('testsecret123456'), false);
  assert.equal(sftText.includes('user@example.com'), false);
  assert.equal(sftText.includes('secret-tok'), false);
  assert.ok(sftText.includes('[REDACTED]'));
  assert.ok(redactTraceText('call 415-555-0143 sk-abcdefghijklmn').includes('[PHONE_REDACTED]'));

  const dpoRow = JSON.parse(readFileSync(outDpo, 'utf8').trim());
  assert.equal(dpoRow.chosen.target.ref, 'e12');
  assert.equal(dpoRow.rejected.target.ref, 'e9');

  // Verify MCP server registers plugins & traces tools cleanly
  const base = loadConfig('server', { quiet: true });
  const cfg = { ...base, audit: { ...base.audit, directory: auditDir } };
  const caps = createLocalCapabilities(cfg);
  const rt = new BrowserRuntime(cfg, audit, caps);
  const server = createMcpServer(rt, new ChallengeBroker(rt, cfg, caps));
  assert.ok(server);
});
