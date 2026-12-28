import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { InputPolicyBaseline } from '../src/capabilities/providers/InputPolicy.js';
import { fitsSlot } from '../src/capabilities/slots.js';
import { applyLocalSettings, loadConfig } from '../src/config.js';
import type { InputSignals } from '../src/core/inputPolicyTypes.js';

const policy = new InputPolicyBaseline(), plan = (signals: InputSignals) => { const { tier, pace } = policy.planInput(signals); return `${tier}/${pace}`; };
const LOCAL = 'local_fixture/brisk', WEB = 'standard_web/human', RISK = 'high_risk/careful';

test('#101: only pages of this machine are brisk', () => {
  for (const url of ['http://127.0.0.1:3000/form', 'http://127.8.9.1/', 'http://localhost/', 'https://app.localhost:8443/', 'http://[::1]:80/', 'http://shop.test/', 'about:blank', 'file:///C:/preview.html', 'data:text/html,<p>']) assert.equal(plan({ url }), LOCAL, url);
});

test('#101: an unknown public site is never brisk, whatever its address looks like', () => {
  const near = ['https://example.com/', 'https://localhost.example.com/', 'https://127.0.0.1.nip.io/', 'https://mytest/', 'https://latest/', 'https://a.testing/', 'http://192.168.1.1/', 'http://10.0.0.5/', 'http://128.0.0.1/', 'http://intranet/',
    'https://example.com/?next=http://localhost/', 'https://localhost@example.com/', 'blob:https://example.com/1', 'chrome-extension://abc/x.html', 'not an address', '', 'javascript:1'];
  for (const url of near) assert.equal(plan({ url }), WEB, url);
  // Ten thousand addresses nobody thought of: labels that contain the local names, but do not end in them.
  let state = 7;
  const next = (n: number) => (state = (state * 48271) % 2147483647) % n;
  const labels = ['localhost', 'test', '127', '0', '1', 'local', 'xn--p1ai', 'about', 'file', 'shop', 'www'], ends = ['com', 'cn', 'io', 'dev', 'local', 'testing', 'localhosts', 'co.uk'];
  for (let i = 0; i < 10_000; i++) {
    const host = [...Array.from({ length: 1 + next(4) }, () => labels[next(labels.length)]), ends[next(ends.length)]].join('.');
    assert.notEqual(policy.planInput({ url: `https://${host}/${labels[next(labels.length)]}` }).pace, 'brisk', host);
  }
});

test('#101: sign-ins, payments, open challenges and a site that pushes back get careful input', () => {
  const url = 'https://example.com/';
  const cases: InputSignals[] = [
    { url, target: { inputType: 'password' } }, { url, target: { formHasSensitiveField: true } }, { url, target: { protectedLogin: true } },
    { url, target: { autocomplete: 'section-pay cc-number' } }, { url, target: { autocomplete: 'one-time-code' } },
    { url, safety: ['struct:payment_host'] }, { url, safety: ['struct:oauth_flow'] }, { url, challengeOpen: true }, { url, speedFactor: 0.65 }
  ];
  for (const signals of cases) assert.equal(plan(signals), RISK, JSON.stringify(signals));
  for (const signals of [{ url, target: { inputType: 'text', autocomplete: 'name' } }, { url, safety: ['struct:modal_confirm'] }, { url, speedFactor: 1 }]) assert.equal(plan(signals), WEB, JSON.stringify(signals));
  assert.equal(plan({ url: 'http://localhost/', target: { inputType: 'password' } }), LOCAL, 'a sign-in of this machine is a fixture');
  assert.equal(plan({ url: 'http://localhost/', challengeOpen: true }), RISK);
});

test('#101: the owner\'s rule decides for its origin; one for all origins cannot make them brisk', () => {
  const rules = [{ origin: 'http://127.0.0.1:5000', tier: 'standard_web' }, { origin: 'https://staging.example.com', tier: 'local_fixture' }, { origin: '*', tier: 'local_fixture' }] as const;
  assert.equal(plan({ url: 'http://127.0.0.1:5000/detector', rules }), WEB);
  assert.equal(plan({ url: 'http://127.0.0.1:5001/', rules }), LOCAL);
  assert.equal(plan({ url: 'https://staging.example.com/a', rules }), LOCAL);
  assert.equal(plan({ url: 'https://example.com/', rules }), WEB);
  assert.equal(plan({ url: 'http://localhost/', rules: [{ origin: '*', tier: 'standard_web' }] }), WEB);
  assert.equal(plan({ url: 'about:blank', rules: [{ origin: 'nonsense', tier: 'high_risk' }] }), LOCAL, 'an opaque origin matches no rule');
});

test('#101: the tier depends on the signals alone', () => {
  const signals: InputSignals = Object.freeze({ url: 'https://example.com/', target: Object.freeze({ inputType: 'password' }), speedFactor: 0.4 });
  const first = policy.planInput(signals);
  for (let i = 0; i < 50; i++) assert.deepEqual(new InputPolicyBaseline().planInput(signals), first);
});

test('#101: policy.input is a slot of its own, on by default, and its rules come from the settings', () => {
  const config = loadConfig('server', { quiet: true }), registry = createLocalCapabilities(config);
  assert.equal(config.capabilities.policyInput, 'policy.input.structural');
  assert.ok(fitsSlot('policy.input', registry.get('policy.input.structural')) && !fitsSlot('policy.browser', registry.get('policy.input.structural')));
  applyLocalSettings(config, { browser: { inputRules: [{ origin: 'http://127.0.0.1:5000', tier: 'standard_web' }] } });
  assert.deepEqual(config.browser.inputRules, [{ origin: 'http://127.0.0.1:5000', tier: 'standard_web' }]);
});
