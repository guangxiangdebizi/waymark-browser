import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';

const root=mkdtempSync(join(tmpdir(),'wm-phone-'));
const server=createServer((_,res)=>{
  res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
  res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>body{height:3200px} #drag,#touch,input{display:block;width:200px;height:70px}#drag{touch-action:none}</style>
  <div id="touch">Touch control</div><div id="drag">Drag</div><input>
  <script>
    window.first=innerWidth;
    window.events=[];
    for (const name of ['touchstart','touchmove','wheel','pointermove','contextmenu','click','compositionend']) {
      addEventListener(name,e=>events.push([name,e.pointerType]),true);
    }
    document.querySelector('#touch').addEventListener('touchend',()=>window.tapped=true);
  </script>`);
}).listen(0,'127.0.0.1');
await once(server,'listening');
const config={...loadConfig('server',{quiet:true})};
config.profiles={'anon-phone':{device:{form:'phone',model:'Pixel 7'}}};
Object.assign(config.browser,{headless:true,userDataDir:join(root,'user'),profilesRoot:join(root,'profiles'),
  restoreWorkspace:false,automationViewport:{width:1280,height:800},showAgentPointer:false});
Object.assign(config.browser.ambientMouse,{enabled:true,minPauseMs:800,maxPauseMs:1200});
config.audit.directory=join(root,'audit');
const audit=new AuditLog(config.audit.directory);
const rt=new BrowserRuntime(config,audit,await createCapabilities(config));
try {
  const {id}=await rt.tabs('new',undefined,'http://127.0.0.1:'+(server.address() as any).port+'/',{profile:'anon-phone'}) as {id:number};
  const page=await rt.getPage(id);
  const size=()=>page.evaluate(()=>[(window as any).first,innerWidth,devicePixelRatio]);
  console.log('phone first / current / DPR',await size());
  assert.equal(await page.evaluate(()=>navigator.maxTouchPoints),5);
  assert.deepEqual(await size(),[412,412,2.625]);
  const session=await page.context().newCDPSession(page);
  await session.send('Page.getLayoutMetrics');
  assert.deepEqual(await size(),[412,412,2.625]);
  await session.detach();
  assert.deepEqual(await size(),[412,412,2.625]);
  const snapshot=await rt.snapshot(id);
  console.log('snapshot',await size());
  assert.match(snapshot.note || '',/Phone layout/);
  assert.match(JSON.stringify(snapshot),/Touch control/);
  await rt.act({page:id,kind:'click',selector:'#touch'});
  assert.ok(await page.evaluate(()=>(window as any).tapped));
  console.log('tap',await size());
  await assert.rejects(rt.act({page:id,kind:'hover',selector:'#touch'}),/hover/);
  await rt.act({page:id,kind:'drag',from:{x:20,y:100},to:{x:170,y:100}});
  await rt.act({page:id,kind:'type',selector:'input',value:'中文'});
  assert.equal(await page.inputValue('input'),'中文');
  await rt.act({page:id,kind:'scroll',dy:240});
  await page.waitForFunction(()=>scrollY>0,null,{timeout:4000});
  console.log('scroll',await size());
  await rt.screenshot(id);
  assert.equal(await page.evaluate(()=>navigator.maxTouchPoints),5);
  assert.deepEqual(await size(),[412,412,2.625]);
  if (process.argv.includes('--idle')) await page.waitForTimeout(60000);
  const events=await page.evaluate(()=>(window as any).events as [string,string][]);
  const wheel=events.filter(([n])=>n==='wheel').length;
  const mouse=events.filter(([n,d])=>n==='pointermove' && d==='mouse').length;
  console.log({wheel,mouse,moves:events.filter(([n])=>n==='touchmove').length,
    idleRecords:audit.all().filter(e=>e.action.startsWith('idle.')).length});
  assert.equal(wheel+mouse,0);
  assert.ok(events.some(([n])=>n==='touchmove'));
  assert.ok(audit.all().some(e=>e.action==='persona.applied' && (e.detail?.device as any)?.model==='Pixel 7' && (e.detail?.device as any)?.verifiedOnHardware===false));
  const {runLiveFingerprintProbe}=await import('../src/browser/persona/liveProbe.js');
  const report=await runLiveFingerprintProbe({
    config,openTab:async url=>{await page.goto(url);return {id};},
    livePage:()=>page,engineOf:()=>rt.externalEngine(page)??'chrome',
    closeTab:async()=>{},snapshot:()=>rt.snapshot(id),screenshot:()=>rt.screenshot(id)
  },{profile:'anon-phone'});
  const layoutChecks=report.checks.filter(c=>c.id.startsWith('phone_'));
  assert.deepEqual(layoutChecks.filter(c=>c.status==='fail'),[]);
  assert.ok(layoutChecks.some(c=>c.id==='phone_hardware' && c.status==='not_verified'));
  assert.equal(layoutChecks.find(c=>c.id==='phone_identity')?.status,'pass',JSON.stringify(layoutChecks));
} finally {
  await rt.close();
  server.closeAllConnections();
  server.close();
}
