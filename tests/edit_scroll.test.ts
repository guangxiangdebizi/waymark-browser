import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { prepareEditableSession } from '../src/browser/actions/editableTarget.js';
import { HumanKeyboard } from '../src/browser/HumanKeyboard.js';
import { scrollPage } from '../src/browser/actions/scrollAction.js';

test('empty fields, CJK composition and incremental scroll on a local page', async () => {
  const browser = await chromium.launch({executablePath:resolveBrowserExecutable('auto'), headless:true});
  try {
    const page=await browser.newPage();
    await page.setContent(`<body style="height:3000px"><input><script>
      window.events=[];
      for(const n of ['keydown','compositionstart','compositionupdate','compositionend','wheel'])
        addEventListener(n,e=>events.push(e.key || e.type));
      const field=document.querySelector('input');
      field.oninput=()=>{window.model=field.value; field.value=window.model;};
    </script></body>`);
    for (const initial of ['', '   ', 'existing']) {
      await page.fill('input', initial);
      const session=await prepareEditableSession(page,{locator:page.locator('input'),clear:true,timeoutMs:3000});
      assert.equal(await page.inputValue('input'),'');
      await session.dispose();
    }
    await new HumanKeyboard({tier:'fast'}).type(page,'中文');
    assert.equal(await page.evaluate(()=>(window as any).model),'中文');
    const result=await scrollPage(page,{x:0,y:700},{},3000,async()=>{});
    assert.equal(result.scrolled?.dy,700);
    const events=await page.evaluate(()=>(window as any).events as string[]);
    const counts=['Backspace','compositionstart','compositionupdate','compositionend','wheel'].map(k=>events.filter(n=>n===k).length);
    assert.deepEqual([counts[0],...counts.slice(1).map(c=>c>=2)],[2,true,true,true,true],JSON.stringify(counts));
    await page.setContent('<iframe srcdoc="<input value=old>"></iframe>');
    const field = page.frameLocator('iframe').locator('input');
    await field.focus();
    const nested=await prepareEditableSession(page,{locator:field,clear:true,timeoutMs:2000});
    assert.equal(await field.inputValue(),'');
    await nested.dispose();
  } finally {await browser.close();}
});
