import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { chromeLaunchOptions } from '../src/browser/network/ProfileTransport.js';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { loadConfig } from '../src/config.js';
import { replaceProfiles } from '../src/profiles.js';

test('proxied external browsers use the desktop WebRTC policy; direct profiles retain local WebRTC', async t => {
  const config = loadConfig('server', { quiet: true });
  config.browser.headless = true;
  replaceProfiles(config, {
    local: { proxy: 'direct' }, fixed: { proxy: 'http://127.0.0.1:1' }, managed: { proxy: 'pool:auto' }
  });
  const executable = resolveBrowserExecutable('auto');
  const options = (profile: string) => chromeLaunchOptions(config, profile, executable, async () => 1);
  const policy = '--webrtc-ip-handling-policy=disable_non_proxied_udp';
  assert.ok(!(await options('local')).args.includes(policy));
  assert.ok((await options('managed')).args.includes(policy));
  const fixed = await options('fixed');
  assert.ok(fixed.args.includes(policy));
  if (!executable) return t.skip('Chromium not installed');
  const browser = await chromium.launchPersistentContext('', { executablePath: executable, args: fixed.args, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const count = await page.evaluate(async () => {
    const pc = new RTCPeerConnection({ iceServers: [] });
    try {
      pc.createDataChannel('test');
      let hostUdp = 0;
      const complete = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('ICE gathering timed out')), 8000);
        pc.onicecandidate = ({ candidate }) => {
          if (!candidate) { clearTimeout(timer); resolve(); }
          else if (candidate.type === 'host' && candidate.protocol === 'udp') hostUdp++;
        };
      });
      await pc.setLocalDescription(await pc.createOffer());
      await complete;
      return hostUdp;
    } finally { pc.close(); }
  });
  assert.equal(count, 0);
});
