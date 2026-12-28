import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { arrangeWindows, computeWindowBounds, distribute } from '../src/browser/WindowLayout.js';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { toolNeed } from '../src/core/auth/toolPolicy.js';

const area={x:-1537,y:23,width:1537,height:913};
test('logical work areas include negative origins, odd remainders and different display scales',()=>{
  const second={x:0,y:0,width:1920,height:1080};
  assert.deepEqual(distribute(2,'grid',[area,second]),[area,second]);
  const boxes=computeWindowBounds(3,'columns',area);
  assert.equal(boxes[0].x,-1537);
  assert.equal(boxes[2].x+boxes[2].width,0);
  assert.equal(boxes[1].x+boxes[1].width,boxes[2].x);
  const grid=computeWindowBounds(4,'grid',area);
  assert.equal(grid[3].y+grid[3].height,936);
  const stack=computeWindowBounds(7,'cascade',second);
  assert.ok(stack[0].x<stack[1].x);
  assert.equal(stack.at(-1)!.y+stack.at(-1)!.height,1080);
  assert.deepEqual(toolNeed('windows','arrange'),{scope:'act',global:true});
});

test('deduplicate tabs within each engine only, restore state before geometry, share space with desktop',async()=>{
  const engines=[{},{}], commands:string[]=[];
  function tab(engine:object,initial:string) {
    let bounds={windowState:initial};
    const cdp={detach:async()=>{},send:async(method:string,args:any)=>{
      commands.push(method);
      if(method==='Browser.getWindowForTarget')return {windowId:1};
      if(method==='Browser.getWindowBounds')return {bounds};
      assert.equal(method,'Browser.setWindowBounds');
      if(bounds.windowState!=='normal')assert.deepEqual(args.bounds,{windowState:'normal'});
      bounds={...bounds,...args.bounds};
    }};
    return {context:()=>({newCDPSession:async()=>cdp,browser:()=>engine})};
  }
  const native={workAreas:()=>[area],list:()=>[{id:1,kind:'main' as const,focused:false}],
    attach:()=>{throw Error();},place:async(_:number,box:typeof area)=>box};
  const result=await arrangeWindows([tab(engines[0],'minimized'),tab(engines[0],'minimized'),tab(engines[1],'fullscreen')] as any,'columns',native);
  assert.equal(result.arranged,3);
  assert.equal(commands.filter(c=>c==='Browser.setWindowBounds').length,4);
  assert.deepEqual(result.windows.map(w=>w.bounds),computeWindowBounds(3,'columns',area));
});

test('two real Chromium windows read back separate tiles',async()=>{
  const browser=await chromium.launch({executablePath:resolveBrowserExecutable('auto'),headless:true});
  try {
    const first=await browser.newPage({viewport:null}), second=await browser.newPage({viewport:null});
    const result=await arrangeWindows([first,second],'grid');
    assert.equal(result.windows.length,2,JSON.stringify(result));
    const actual=await Promise.all([first,second].map(async page=>{
      const cdp=await page.context().newCDPSession(page);
      const {windowId}=await cdp.send('Browser.getWindowForTarget');
      return (await cdp.send('Browser.getWindowBounds',{windowId})).bounds;
    }));
    console.log(browser.version(),actual);
    assert.ok(result.complete,JSON.stringify(result));
    assert.ok(actual[0].left!+actual[0].width!<=actual[1].left! || actual[0].top!+actual[0].height!<=actual[1].top!);
    const cdp=await first.context().newCDPSession(first);
    // Chromium's Display::SetScale uses integer scales on macOS. Keep a second screen with a different scale.
    const devicePixelRatio=process.platform==='darwin'?2:1.5;
    const {screenInfo}=await cdp.send('Emulation.addScreen',{left:800,top:0,width:1600,height:1000,
      devicePixelRatio,workAreaInsets:{left:0,top:24,right:0,bottom:0}});
    const multi=await arrangeWindows([first,second],'grid');
    console.log('second screen',screenInfo.devicePixelRatio,multi.windows[1].bounds);
    assert.equal(screenInfo.devicePixelRatio,devicePixelRatio);
    // At a scale of 1.5 a window ends on a whole pixel of the screen, which can be one less here.
    const whole={x:screenInfo.availLeft,y:screenInfo.availTop,width:screenInfo.availWidth,height:screenInfo.availHeight}, bounds=multi.windows[1].bounds!;
    for(const side of ['x','y','width','height'] as const) assert.ok(Math.abs(bounds[side]-whole[side])<=1,JSON.stringify([bounds,whole]));
    assert.ok(multi.complete);
  } finally {await browser.close();}
});
