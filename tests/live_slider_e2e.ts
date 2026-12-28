import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { shellAsset } from './fixtures/shellAsset.js';
import { chromium, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { setPageInput } from '../src/browser/input/device.js';
import { attachCopilotApi } from '../src/http/copilotApi.js';

// Encode the actual range value as a coloured strip. Observe only decoded JPEG pixels,
// not a response timestamp, a server event or the local position of the pointer.
const slider = `<style>body{margin:0;background:#111;color:white;font:20px system-ui}
input{width:360px;height:64px;margin:0;touch-action:none} #bar{height:50px;background:#ef2911;width:0}</style>
<div id="bar"></div><input type="range" min="0" max="100" value="0"><p>Volume</p>
<script>
  window.traces=[];
  const range=document.querySelector('input');
  range.oninput=()=>bar.style.width=range.value*3.6+'px';
  for(const name of ['pointerdown','pointermove','pointerup','pointercancel']) addEventListener(name,e=>{
    if(name==='pointerdown') traces.push([]);
    if(name!=='pointermove'||e.buttons) traces.at(-1)?.push([name, performance.now(), e.pointerType]);
  });
</script>`;

const app = express();
const packets: any[] = [];
app.use(express.json(),(req,res,next)=>{
app.get(/^\/assets\/i18n/, (req, res) => { const { contentType, body } = shellAsset(req.path); res.type(contentType).send(body); });
  if(req.body?.samples) {
    const received=performance.now();
    const packet={...req.body,received};
    packets.push(packet);
    res.on('finish',()=>{packet.latency=performance.now()-received; packet.status=res.statusCode;});
  }
  next();
});
const browser = await chromium.launch({headless:true, executablePath:resolveBrowserExecutable('auto')});
const server=app.listen(0,'127.0.0.1');
await once(server,'listening');
const base='http://127.0.0.1:'+(server.address() as any).port;
const engine=await chromium.launch({headless:true, executablePath:resolveBrowserExecutable('auto')});
const info=await engine.newBrowserCDPSession();
const cpu=async()=> (await info.send('SystemInfo.getProcessInfo')).processInfo.reduce((sum,p)=>sum+p.cpuTime,0);
const sockets = new Set<import('node:net').Socket>();
server.on('connection', socket=>sockets.add(socket));
const bytes = ()=>[...sockets].reduce((sum,s)=>sum+s.bytesRead+s.bytesWritten,0);
const target=await engine.newPage({viewport:{width:360,height:480},hasTouch:true});
let held = false;
const live=attachCopilotApi(app, {uiLanguage:'en'} as any,{
  livePage:()=>target, manualInput:(_:number,send:any)=>send(target), profileOf:()=> 'Local test',
  externalEngine:()=> 'Chrome', pageLocation:()=>({title:'Fixture'}), tabOwnership:new Map(),
  audit:{record:()=>{}},isTabTakenOver:()=>held,setTabTakeover:(_:number,value:boolean)=>{held=value;return true;},liveTabs:async()=>[]
} as any,{pending:()=>undefined} as any);
if (process.argv[2] !== 'http') live.attach(server);

async function watch(client:Page) {
  await client.goto(base+'/copilot/1');
  await client.waitForFunction(()=>document.querySelector('img')!.naturalWidth===360);
  await client.evaluate(()=>{
    const w=window as any, img=document.querySelector('img')!;
    const g=document.createElement('canvas').getContext('2d',{willReadFrequently:true})!;
    w.rounds=[];
    img.addEventListener('pointerdown',()=>w.rounds.push({changes:0}));
    img.addEventListener('pointermove',e=>{
      if(e.buttons && w.rounds.length) w.rounds.at(-1).first ??= e.timeStamp;
    });
    img.addEventListener('pointerup',()=>w.rounds.at(-1).up=true);
    w.sample=()=>{
      const r=w.rounds.at(-1);
      g.drawImage(img,0,0);
      const row=g.getImageData(0,10,300,1).data;
      let pixels=0;
      for(let i=0;i<row.length;i+=4) if(row[i]>150) pixels++;
      w.empty=pixels<=8;
      if(!r?.first || r.up) return;
      if(pixels<=8 || pixels===r.last) return;
      r.last=pixels;
      r.changes++;
      r.lag ??= performance.now()-r.first;
    };
    img.addEventListener('load',w.sample);
    if(img.complete) w.sample();
  });
}

function stats(values:number[]) {
  values.sort((a,b)=>a-b);
  const q=(p:number)=>Number(values[Math.ceil(values.length*p)-1].toFixed(2));
  return {n:values.length, median:q(.5), p95:q(.95)};
}

async function run(mobile:boolean) {
  setPageInput(target,mobile?'touch':'mouse');
  await target.goto('about:blank');
  await target.setContent(slider);
  const viewport=mobile?{width:390,height:844}:{width:1440,height:900};
  const client=await browser.newPage({viewport,hasTouch:mobile,isMobile:mobile});
  client.on('pageerror',e=>console.error(e.message));
  let binary=0;
  client.on('websocket',ws=>{
    ws.on('framesent',({payload})=>{const p=JSON.parse(String(payload)); if(p.samples) packets.push(p);});
    ws.on('framereceived',({payload})=>{if(Buffer.isBuffer(payload)) binary++;});
  });
  await watch(client);
  const cdp=await client.context().newCDPSession(client);
  const box=(await client.locator('img').boundingBox())!;
  const x=Math.round(box.x+9), y=Math.round(box.y+82);
  const errors:number[]=[], lags:number[]=[], steady:number[]=[];
  let sent=0, seen=0;
  const beforeCpu=await cpu(), beforeBytes=bytes(), start=performance.now();
  for(let n=0;n<20;n++){
    packets.length=0;
    await target.evaluate(()=>{document.querySelector('input')!.value='0'; document.querySelector('div')!.style.width='0px';});
    await client.waitForFunction(()=>(window as any).empty,null,{timeout:5000});
    if(mobile) await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
    else { await client.mouse.move(x,y); await client.mouse.down(); }
    for(let i=1;i<=16;i++) {
      await client.waitForTimeout(40);
      if(mobile) await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+i*20,y}]});
      else await client.mouse.move(x+i*20,y);
    }
    const during=await client.evaluate(()=>(window as any).rounds.at(-1));
    if (!(during.changes>=2)) console.log('interrupted', n, await client.textContent('#pill'),
      JSON.stringify(packets.map(p=>[p.chunk,Math.round(p.received-packets[0].received),p.status,p.latency,p.samples.map((s:any)=>[s.type,s.t- (packets[0].samples[0]?.t||0)])])),
      await target.evaluate(()=>[document.querySelector('input')!.value,(window as any).traces.at(-1)]));
    assert.ok(during.changes>=2, 'no moving picture before release: '+JSON.stringify(during));
    lags.push(during.lag);
    if(mobile) await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    else await client.mouse.up();
    await target.waitForFunction((i)=>(window as any).traces[i]?.at(-1)[0]==='pointerup',n,{timeout:2500});
    const trace=await target.evaluate(i=>(window as any).traces[i] as [string,number,string][],n);
    const samples=packets.flatMap(p=>p.samples).filter(s=>s.buttons||s.type==='pointerup');
    assert.deepEqual(samples.map(s=>s.seq),samples.map((_,i)=>i));
    assert.deepEqual(trace.map(([name])=>name),samples.map(s=>s.type));
    assert.ok(trace.every(t=>t[2]===(mobile?'touch':'mouse')));
    sent+=samples.length; seen+=trace.length;
    for(let i=1;i<trace.length;i++) {
      const error=Math.abs((trace[i][1]-trace[i-1][1])-(samples[i].t-samples[i-1].t));
      errors.push(error);
      if(i>1) steady.push(error);
    }
  }
  console.log(browser.version(),viewport,{sent,seen,binary,bytes:bytes()-beforeBytes,cpuSeconds:await cpu()-beforeCpu,wallMs:performance.now()-start,firstMoveToPicture:stats(lags),allIntervals:stats(errors),afterPress:stats(steady)});
  assert.equal(binary>0,process.argv[2]!=='http');
  await client.close();
  return stats(errors).median;
}

async function interruption(reason:'cancel'|'lost'|'leave') {
  setPageInput(target,'mouse');
  await target.goto('about:blank');
  await target.setContent(slider);
  const client=await browser.newPage();
  await watch(client);
  const box=(await client.locator('img').boundingBox())!;
  await client.mouse.move(box.x+9,box.y+82);
  await client.mouse.down();
  await target.waitForFunction(()=>(window as any).traces.length===1,null,{timeout:3000});
  const start=performance.now();
  if (reason==='lost') {
    if (process.argv[2]==='http') await client.route('**/act',r=>r.abort());
    else live.revoke();
  }
  if (reason==='leave') await client.goto('about:blank');
  if (reason==='cancel') await client.locator('img').dispatchEvent('pointercancel');
  await target.waitForFunction(()=>(window as any).traces[0].at(-1)[0]==='pointerup',null,{timeout:1000});
  const elapsed=performance.now()-start;
  console.log('release',reason,Math.round(elapsed));
  assert.ok(elapsed<1000);
  if (reason!=='leave') assert.match(await client.innerText('#pill'),/interrupted|connection lost/i);
  await client.close();
  // A partition loses the last POST too. The HTTP viewer is released by its lease, not pagehide.
  if (reason==='lost' && process.argv[2]==='http') await new Promise(resolve=>setTimeout(resolve,5100));
}

try {
  if(process.argv[2]!=='bench') for(const reason of ['cancel','lost','leave'] as const) {
    await interruption(reason);
  }
  const medians = [await run(true),await run(false)];
  // Chrome hands touch moves to the page with its frames, so they can be a frame off; a mouse has no such step.
  assert.ok(medians[0]<1000/60 && medians[1]<10,JSON.stringify(medians));
}
finally { live.close(); await engine.close(); await browser.close(); server.closeAllConnections(); server.close(); }
