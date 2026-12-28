import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { setPageInput } from '../src/browser/input/device.js';
import { attachCopilotApi } from '../src/http/copilotApi.js';
import assert from 'node:assert/strict';
import express from 'express';
import { shellAsset } from './fixtures/shellAsset.js';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const browser = await chromium.launch({headless:true, executablePath:resolveBrowserExecutable('auto')});
const ledger: any[] = [];
let drag: number[] = [];
const errors: string[] = [];
const target = await browser.newPage({viewport:{width:390,height:700}, hasTouch:true});
await target.setContent(`<style>body{background:#034;color:white;font:20px system-ui;margin:28px} input{font-size:20px;width:100%}</style>
  <h1>Local fixture</h1><input placeholder="Notes"><p>Meeting agenda</p>
  <ol><li>Review changes</li><li>Compare results</li><li>Next steps</li></ol>
  <script>
    window.trace=[];
    for(const name of ['pointerdown','pointerup','pointermove','keydown','keyup','compositionstart','compositionupdate','compositionend','touchstart','wheel'])
      addEventListener(name,e=>trace.push([name,e.pointerType,performance.now()]));
    addEventListener('click',()=>{document.body.style.background='#ad3124';document.querySelector('input').focus();});
  </script>`);
const app = express();
app.use(express.json({limit:'1mb'}));
app.get(/^\/assets\/i18n/, (req, res) => { const { contentType, body } = shellAsset(req.path); res.type(contentType).send(body); });
app.use((req, _res, next) => {
  const events = req.body?.samples;
  if (req.body?.kind === 'human.stream' && events) {
    if (events[0]?.type === 'pointerdown') drag = [];
    drag.push(...events.map((s:any)=>s.t));
  }
  next();
});
const server = app.listen(0,'127.0.0.1');
await once(server,'listening');
const base = 'http://127.0.0.1:' + (server.address() as any).port;
let lang = 'zh-CN', held = false;
attachCopilotApi(app, {get uiLanguage() {return lang;}} as any, {
  livePage:()=>target, manualInput:(_:number,send:any)=>send(target), profileOf:()=> 'Research workspace',
  externalEngine:()=> 'Chrome', pageLocation:()=>({title:'Fixture'}), tabOwnership:new Map(),
  audit:{record:(entry:any)=>ledger.push(entry)},isTabTakenOver:()=>held,setTabTakeover:(_:number,value:boolean)=>{held=value;return true;},liveTabs:async()=>[]
} as any,{pending:()=>({id:'help',reason:'Review the meeting notes and confirm that the dates are correct.'})} as any);

async function exercise(mobile:boolean, locale:string) {
  lang = locale;
  setPageInput(target,mobile?'touch':'mouse');
  const viewport=mobile?{width:390,height:844}:{width:1440,height:900};
  const client=await browser.newPage({viewport,isMobile:mobile,hasTouch:mobile});
  client.on('pageerror',e=>errors.push(e.message));
  await target.evaluate(()=>{document.body.style.background='#034'; (window as any).trace=[];});
  await client.goto(base+'/copilot/1');
  await client.waitForFunction(()=>document.querySelector('img')!.naturalWidth>0 && document.querySelector('.help.show'));
  const layout=await client.evaluate(()=>{
    const boxes=Array.from(document.querySelectorAll('button, #quickText, img')).filter(el=>el.checkVisibility()).map(el=>el.getBoundingClientRect());
    return {coarse:matchMedia('(pointer:coarse)').matches, hover:matchMedia('(hover:hover)').matches,
      overflow:document.body.scrollWidth>innerWidth || document.body.scrollHeight>innerHeight,
      invalid:boxes.some((b,i)=> b.width<44 || b.height<44 || b.left<0 || b.top<0 || b.bottom>innerHeight || b.right>innerWidth ||
        boxes.slice(i+1).some(c=>b.left<c.right && b.right>c.left && b.top<c.bottom && b.bottom>c.top))};
  });
  assert.deepEqual(layout,{coarse:mobile,hover:!mobile,overflow:false,invalid:false});
  await client.screenshot({path:join(tmpdir(),'view-'+locale+'-'+viewport.width+'.png')});
  await client.evaluate(()=>{
    const img=document.querySelector('img')!;
    img.addEventListener('pointerdown',()=>{(window as any).start=performance.now();});
    img.addEventListener('load',()=>{
      const c=document.createElement('canvas').getContext('2d')!;
      c.drawImage(img,0,0);
      if ((window as any).start && !(window as any).ms && c.getImageData(2,2,1,1).data[0]>120)
        (window as any).ms=performance.now()-(window as any).start;
    });
  });
  if (mobile) await client.locator('img').tap();
  else await client.locator('img').click();
  await client.waitForFunction(()=>(window as any).ms>0,null,{timeout:12000});
  console.log(browser.version(),locale,viewport.width,'pointerdown to decoded frame (ms)',await client.evaluate(()=>(window as any).ms));
  if (!mobile) {
    await client.keyboard.press('a');
    const accepted = await client.locator('#keytrap').evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'é',code:'Digit2',cancelable:true})));
    assert.ok(accepted);
    await client.keyboard.insertText('é');
    await client.locator('#keytrap').dispatchEvent('keyup',{key:'é',code:'Digit2'});
    await target.waitForFunction(()=>document.querySelector('input')!.value==='aé',null,{timeout:2500});
  }
  await client.locator('#quickText').fill('中文');
  await client.locator('#sendBtn').click();
  await target.waitForFunction(()=>document.querySelector('input')!.value.endsWith('中文'));
  const trace = await target.evaluate(()=>(window as any).trace as string[][]);
  assert.equal(trace.find(v=>v[0]==='pointerdown')?.[1],mobile?'touch':'mouse');
  for (const name of ['compositionstart','compositionupdate','compositionend',...(mobile?['touchstart']:['keydown','keyup'])])
    assert.ok(trace.some(v=>v[0]===name),name);
  await client.locator('#bkspBtn').click();
  await target.waitForFunction(()=>document.querySelector('input')!.value.endsWith('中'));
  await client.route('**/act',r=>r.fulfill({status:409,body:'{}'}),{times:1});
  await client.fill('#quickText','draft');
  await client.click('#sendBtn');
  await client.waitForFunction(()=>/Check|检查/.test(document.querySelector('#pill')!.textContent!),null,{timeout:3000});
  assert.equal(await client.inputValue('#quickText'),'draft');
  if (!mobile && locale === 'en') {
    const box = (await client.locator('img').boundingBox())!;
    await client.mouse.move(box.x+30,box.y+210);
    await client.mouse.down();
    for (let i=1;i<=12;i++) {
      await client.waitForTimeout(35);
      await client.mouse.move(box.x+30+i*15,box.y+210);
    }
    await client.mouse.up();
    await target.waitForFunction(()=>(window as any).trace.filter((v:string[])=>v[0]==='pointerup').length===2,null,{timeout:8000});
    const moves = await target.evaluate(()=>(window as any).trace.filter((v:string[])=>v[0].startsWith('pointer')) as [string,string,number][]);
    const actual=moves.slice(moves.map(v=>v[0]).lastIndexOf('pointerdown')).map(v=>v[2]);
    const errors=actual.slice(1).map((t,i)=>Math.abs(t-actual[i]-(drag[i+1]-drag[i])));
    console.log('drag samples client/page',drag.length,actual.length,'max interval deviation (ms)',Math.max(...errors));
    assert.equal(actual.length,drag.length);
  }
  await client.close();
  await target.fill('input','');
}
try {
  for (const mobile of [true,false]) for (const locale of ['zh-CN','en']) await exercise(mobile,locale);
  assert.deepEqual(errors,[]);
  assert.ok(ledger.every(row=>row.action==='human.raw' && row.status==='success' && Object.keys(row.detail).sort().join()==='characters,samples'));
} finally {
  await browser.close();
  server.closeAllConnections(); server.close();
}
