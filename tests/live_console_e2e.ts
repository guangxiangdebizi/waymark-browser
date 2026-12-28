import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { chromium, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { attachCopilotApi } from '../src/http/copilotApi.js';

const folder=process.argv[2] || join(tmpdir(),'waymark-live-console');
mkdirSync(folder,{recursive:true});
const app=express();
app.use(express.json());
app.get('/sample/:name',(req,res)=>res.type('html').send(`<!doctype html>
<title>${req.params.name} · Project review</title>
<style>body{background:#f0f4fb;color:#162349;margin:24px;font:18px system-ui}section{padding:20px;background:white;border-radius:12px}
a{display:block;background:#2256ce;color:white;padding:14px;border-radius:8px;text-align:center}
h2{color:#204a89}input{width:90%;padding:8px;font-size:20px}</style>
<h2>${req.params.name}</h2><section><b>Project review</b><p>Release checklist</p>
<a target="_blank" href="/sample/Details">Open details</a>
<p>Reviewer notes</p><input><p>Design · Ready</p><p>QA · Pending</p></section>`));
const browser=await chromium.launch({headless:true,executablePath:resolveBrowserExecutable('auto')});
const server=app.listen(0,'127.0.0.1');
await once(server,'listening');
const base='http://127.0.0.1:'+(server.address() as any).port;
const pages=new Map<number,Page>(), profiles=new Map<number,string>(),held=new Set<number>();
let next=0;
const config={uiLanguage:'en'};
const live=attachCopilotApi(app,config as any,{
  livePage:(id:number)=>pages.get(id),manualInput:(id:number,send:any)=>send(pages.get(id)),
  isTabTakenOver:(id:number)=>held.has(id),setTabTakeover:(id:number,value:boolean)=>{if(value)held.add(id);else held.delete(id);return true;},
  profileOf:async(id:number)=>profiles.get(id),externalEngine:()=> 'Chrome',pageLocation:()=>({}),tabOwnership:new Map(),audit:{record(){}},
  liveTabs:()=>Promise.all([...pages].filter(([,page])=>!page.isClosed()).map(async([id,page])=>{
    const opener=await page.opener();
    return {id,profile:profiles.get(id),title:await page.title(),opener:[...pages].find(([,p])=>p===opener)?.[0]};
  }))
} as any,{pending:()=>undefined} as any);
live.attach(server);
const errors:string[]=[];
async function add(profile:string,title:string) {
  const context=await browser.newContext({viewport:{width:360,height:480}});
  context.on('page',p=>{pages.set(++next,p);profiles.set(next,profile);});
  const page=await context.newPage();
  await page.goto(base+'/sample/'+title);
}

async function run(mobile:boolean,lang:string) {
  config.uiLanguage=lang;
  const viewport=mobile?{width:390,height:844}:{width:1440,height:900};
  const client=await browser.newPage({viewport,hasTouch:mobile,isMobile:mobile});
  client.on('pageerror',e=>errors.push(e.message));
  const click=(selector:string)=>mobile?client.tap(selector):client.click(selector);
  const shot=async(name:string)=>{
    await client.waitForTimeout(150);
    const issues=await client.evaluate(()=>{
      const issues:string[]=[];
      if(document.documentElement.scrollWidth>innerWidth)issues.push('scroll');
      const buttons=[...document.querySelectorAll('button,select,input.txt')].filter(el=>el.getClientRects().length);
      for(const [i,el] of buttons.entries()){
        const r=el.getBoundingClientRect();
        if(r.width<44||r.height<44||r.left<0||r.right>innerWidth+1||r.bottom>innerHeight+1)issues.push(el.outerHTML);
        for(const b of buttons.slice(0,i)){
          const o=b.getBoundingClientRect();
          if(Math.min(o.right,r.right)>Math.max(o.left,r.left)+1 && Math.min(o.bottom,r.bottom)>Math.max(o.top,r.top)+1)issues.push('overlap '+el.id);
        }
      }
      return issues;
    });
    await client.screenshot({path:join(folder,[lang,viewport.width,name].join('-')+'.png')});
    assert.deepEqual(issues,[]);
    assert.deepEqual(errors,[]);
  };
  const ready=()=>client.waitForFunction(()=>document.querySelector<HTMLImageElement>('#screen')?.naturalWidth===360);
  await client.goto(base+'/copilot/1');
  await ready();
  assert.equal(await client.evaluate(()=>matchMedia('(pointer:coarse) and (hover:none)').matches),mobile);
  assert.equal(await client.evaluate(()=>matchMedia('(pointer:fine) and (hover:hover)').matches),!mobile);
  await client.waitForSelector('#tabs option:nth-child(2)',{state:'attached'});
  assert.equal(await client.locator('#tabs option').count(),2);
  await shot('single');
  await client.selectOption('#tabs','2');
  await client.waitForURL('**/copilot/2');
  await ready();
  await client.selectOption('#tabs','1');
  await client.waitForURL('**/copilot/1');
  await ready();
  await click('#hand');
  await client.waitForSelector('#hand[aria-pressed=true]');
  assert.deepEqual([...held],[1]);
  await shot('taken');
  const a=(await pages.get(1)!.locator('a').boundingBox())!;
  const position={x:a.x+25,y:a.y+20};
  if(mobile)await client.tap('#screen',{position});else await client.click('#screen',{position});
  await client.waitForURL(/\/copilot\/\d+\?from=1/);
  await ready();
  await shot('popup');
  await pages.get(next)!.close();
  await client.waitForFunction(()=>/closed|已关闭/i.test(document.querySelector('#pill')!.textContent!));
  await click('#back');
  await client.waitForURL('**/copilot/1');
  await ready();
  live.revoke();
  await client.waitForSelector('#retry');
  await shot('lost');
  await click('#retry');
  await ready();
  for (const n of [1,2,4]) {
    await client.selectOption('#layout',String(n));
    await client.waitForURL('**/copilot/1?watch='+n);
    await client.waitForFunction(count=>document.querySelectorAll('#grid img:not([hidden])').length===count,n);
    assert.equal(held.size,0);
    const widths=await client.locator('#grid article').evaluateAll(items=>new Set(items.map(item=>item.getBoundingClientRect().x)).size);
    assert.equal(widths,mobile||n===1?1:2);
    await shot('grid'+n);
  }
  await pages.get(1)!.locator('a').click();
  await client.waitForFunction(()=>document.querySelector<HTMLSelectElement>('#grid select')?.selectedOptions[0].text.includes('Details'));
  await client.selectOption('#grid select','1');
  await pages.get(next)!.close();
  await click('#grid article:nth-child(2) button');
  await ready();
  await client.waitForSelector('#hand[aria-pressed=true]');
  assert.deepEqual([...held],[3]);
  const field=(await pages.get(3)!.locator('input').boundingBox())!;
  const at={position:{x:field.x+16,y:field.y+14}};
  if(mobile)await client.tap('#screen',at);else await client.click('#screen',at);
  await client.fill('#quickText','协作');
  await click('#sendBtn');
  await pages.get(3)!.waitForFunction(()=>document.querySelector('input')!.value==='协作');
  for(const id of [1,2,4,5])assert.equal(await pages.get(id)!.locator('input').inputValue(),'');
  await pages.get(3)!.locator('input').fill('');
  await click('#hand');
  await client.waitForSelector('#hand[aria-pressed=false]');
  assert.equal(held.size,0);
  await client.close();
  console.log('live console',viewport,lang,'passed');
}

try {
  await add('Studio','Overview');
  await add('Studio','Schedule');
  await add('Research','Interview');
  await add('Support','Tickets');
  await add('Planning','Priorities');
  for(const mobile of [true,false]) for(const lang of ['zh-CN','en']) await run(mobile,lang);
} finally { live.close();await browser.close();server.closeAllConnections();server.close(); }
