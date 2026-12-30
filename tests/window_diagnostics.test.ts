import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { startProbeFixture } from '../src/browser/persona/probeFixture.js';
import { probePage } from '../src/browser/persona/liveProbe.js';
import { coherenceChecks } from '../src/browser/persona/coherenceChecks.js';
import { gpuFamilyOfRenderer } from '../src/core/gpuFamilies.js';

test('Intel Mac diagnostics compare an unambiguous Metal model without guessing from the reported architecture', () => {
  const metal = (model: string) => `ANGLE (Intel, ANGLE Metal Renderer: Intel(R) UHD Graphics${model}, Unspecified Version)`;
  const status = (model: string, architecture: string) => {
    const page = { webgl: { renderer: metal(model) }, webgpu: { vendor: 'intel', architecture } };
    return coherenceChecks(page as Parameters<typeof coherenceChecks>[0], { checked: 0, replaced: [] }, [])
      .find(check => check.id === 'gpu_agreement')?.status;
  };
  assert.equal(status(' 630', 'gen-9'), 'pass');
  assert.equal(status(' 630', 'gen-11'), 'fail');
  assert.equal(status('', 'gen-9'), 'not_verified');
  assert.equal(status(' 6300', 'gen-9'), 'not_verified');
  assert.equal(gpuFamilyOfRenderer(metal(' 630')), undefined, 'the diagnostic does not change device selection');
});

test('service registration differences are visible without weakening the document header gate',()=>{
  const headers = {server:'main' as const,path:'/',host:'127.0.0.1',userAgent:'local',acceptLanguage:'de'};
  const checks = coherenceChecks({ua:'local',languages:['en']} as any,{checked:0,replaced:[]},
    [headers,{...headers,serviceRegistration:true}]);
  assert.equal(checks.find(c=>c.id==='request_parity')?.status,'fail');
  const warn=checks.find(c=>c.id==='service_worker_registration');
  assert.equal(warn?.status,'warning');
  assert.match(warn!.detail,/Accept-Language/);
});

test('the engine receives no window position replacement script',()=>{
  const proxy=readFileSync('src/browser/engine/StealthCdpProxy.ts','utf8');
  assert.ok(!proxy.includes('OFFSCREEN_SCRIPT') && !proxy.includes('stealthOffscreen'));
});

test('local doctor reads window aliases and all five form-factor surfaces',async()=>{
  const browser=await chromium.launch({headless:true, executablePath:resolveBrowserExecutable('auto')});
  const fixture=await startProbeFixture({frameHost:'127.0.0.1'});
  try {
    const page=await browser.newPage();
    const report=await probePage({page,fixture,profile:'local',engine:'chrome',isProxied:false});
    const form=report.checks.find(c=>c.id==='form_factors');
    console.log(form?.detail);
    assert.ok(report.checks.some(c=>c.id==='service_worker_registration'));
    assert.ok(form);
    assert.deepEqual(Object.keys(form.actual as object),['page','frame','dedicated','shared','service']);
    const data = form.actual as Record<string,string[]|null>;
    assert.ok(Array.isArray(data.page));
    assert.ok(Array.isArray(data.service));
    assert.equal(await page.evaluate(async()=>(await navigator.serviceWorker.getRegistrations()).length),0);
    const cdp = await page.context().newCDPSession(page);
    const {windowId}=await cdp.send('Browser.getWindowForTarget');
    for (const windowState of ['minimized','normal'] as const) {
      await cdp.send('Browser.setWindowBounds',{windowId,bounds:{windowState}});
      const {bounds}=await cdp.send('Browser.getWindowBounds',{windowId});
      assert.equal(bounds.windowState,windowState);
      const coords=await page.evaluate(()=>[screenX,screenY,screenLeft,screenTop]);
      console.log('headless window',windowState,coords);
      assert.deepEqual(coords.slice(0,2),coords.slice(2));
      const natives=await page.evaluate(()=>(window as any).probeHarness.collectNatives().replaced as string[]);
      assert.ok(!natives.some(key=>['screenX','screenY','screenLeft','screenTop'].includes(key)));
    }
    await cdp.detach();
    const replaced=await page.evaluate(()=>{
      const w=window as any;
      const aliases=['screenLeft','screenTop'];
      const before=w.probeHarness.collectNatives();
      for(const name of aliases) Object.defineProperty(window,name,{configurable:true,get:Object.prototype.valueOf});
      return [before.replaced,w.probeHarness.collectNatives().replaced] as string[][];
    });
    for(const name of ['screenLeft','screenTop']) {
      assert.equal(replaced[0].includes(name),false);
      assert.equal(replaced[1].includes(name),true);
    }
  } finally {
    await browser.close();
    await fixture.close();
  }
});
