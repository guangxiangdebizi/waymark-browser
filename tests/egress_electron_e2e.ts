import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { systemTun } from '../src/browser/network/egress.js';

const base = process.env.WAYMARK_URL;
const profile = process.env.WAYMARK_TEST_PROFILE;
assert(base && profile && new URL(base).port !== '9510');
const [port] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
try {
  const shell = browser.contexts()[0].pages().find(page => page.url().includes('agent-shell=1'));
  assert(shell);
  const response = await fetch(base + '/api/profiles?profile=default');
  assert(response.ok);
  const data = await response.json();
  assert.equal(data.proxy, 'direct');
  const { domestic, international, mismatch } = data.egress;
  assert(domestic === null || isIP(domestic));
  assert(international === null || isIP(international));
  if (process.env.WAYMARK_REQUIRE_PUBLIC_EGRESS === '1') assert(domestic && international, 'both public probes must answer');
  assert.equal(mismatch, domestic && international ? domestic !== international : null);
  assert.deepEqual(data.systemTun ?? [], await systemTun());
  const card = shell.locator('#p-network');
  await card.waitFor({ state: 'visible', timeout: 15000 });
  const text = await card.innerText();
  for (const value of [domestic, international, ...(data.systemTun ?? [])]) if (value) assert(text.includes(value));
  console.log(`EGRESS ELECTRON E2E PASS: domestic=${domestic !== null}; international=${international !== null}; mismatch=${mismatch}; TUN=${data.systemTun?.length ?? 0}`);
} finally { await browser.close(); }
