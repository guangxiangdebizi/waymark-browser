import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { accessServer } from './fixtures/accessServer.js';

const folder=process.argv[2] || join(tmpdir(),'waymark-live-console');
mkdirSync(folder,{recursive:true});
const server=await accessServer({access:'legacy-loopback'});
const browser=await chromium.launch({headless:true,executablePath:resolveBrowserExecutable('auto'),args:['--screen-info={1440x900}']});
try {
  const tabs=await Promise.all([browser.newPage({viewport:null}),browser.newPage({viewport:null})]);
  server.runtime.externalWindowPages=()=>tabs;
  const result=await server.call(undefined,'windows',{action:'arrange',layout:'grid'});
  assert.equal(result.value.arranged,2,JSON.stringify(result));
  const bad=await server.send('/api/windows',{body:{action:'arrange',layout:'not-a-layout'}});
  assert.equal(bad.status,400);
  for (const mobile of [true,false]) {
    const viewport=mobile?{width:390,height:844}:{width:1440,height:900};
    const client=await browser.newPage({viewport,isMobile:mobile,hasTouch:mobile});
    const errors:string[]=[];
    client.on('pageerror',e=>errors.push(e.message));
    await client.route('**/*',route=>route.request().url().startsWith(server.base+'/')?route.continue():route.abort());
    for (const lang of ['en','zh-CN'] as const) {
      server.config.uiLanguage=lang;
      // Since the console of 0.36 the windows are arranged from the menu of the tabs page (#236). Whoever holds a phone does
      // not see the windows of the computer, so it is not offered there.
      await client.goto(server.base+'/home#/tabs');
      await client.reload();
      const btn=client.locator('[data-do=more]').first();
      const choices=client.locator('[role=menuitem]').filter({hasText:lang==='en'?'Arrange windows':'排列窗口'});
      if (mobile) {
        await client.locator('.wl').waitFor();
        if (await btn.isVisible()) { await btn.tap(); assert.equal(await choices.count(),0); }
        continue;
      }
      for(const layout of ['cascade','columns','grid']){
        await btn.click();
        assert.equal(await choices.count(),3);
        const done=client.waitForResponse(server.base+'/api/windows');
        await choices.nth(['grid','columns','cascade'].indexOf(layout)).click();
        const value=await (await done).json();
        assert.equal(value.layout,layout);
        assert.equal(value.arranged,2,JSON.stringify(value));
      }
      const box=(await btn.boundingBox())!;
      assert.ok(box.height>=20 && box.x>=0 && box.x+box.width<=viewport.width);
      assert.ok(await client.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      assert.deepEqual(errors,[]);
      await client.screenshot({path:join(folder,[lang,viewport.width,'arrange'].join('-')+'.png')});
      console.log('arrange',lang,viewport);
    }
    await client.close();
  }
} finally { await browser.close();await server.close(); }
