import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { chromium, type Page } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { attachCopilotApi } from '../src/http/copilotApi.js';
import { captureAuditBytes } from '../src/browser/media/screenshots.js';

const fixture = `<!doctype html><style>body{background:#123;color:white}canvas{display:block}</style>
<h1>Frame test</h1><canvas></canvas><input autofocus style="caret-color:transparent">
<script>
const snapshots = new Set(), events = [], surface = document.querySelector('canvas').getContext('2d');
let running = false;
function draw() {
  snapshots.add([screen.width,screen.height,innerWidth,innerHeight,outerWidth,outerHeight,
    document.visibilityState,document.hasFocus(),document.activeElement.tagName,
    visualViewport.width,visualViewport.height,visualViewport.scale,devicePixelRatio,scrollX,scrollY].join(':'));
  if(running) { surface.fillStyle='hsl('+performance.now()%360+' 80% 60%)';surface.fillRect(0,0,300,150); }
  requestAnimationFrame(draw);
}
window.monitor = ()=>{
  for (const name of ['blur','focus','resize','scroll','visibilitychange','pagehide','pointermove'])
    for (const target of [window,document,visualViewport]) target.addEventListener(name,()=>events.push(name),true);
  new MutationObserver(()=>events.push('mutation')).observe(document,{subtree:true,attributes:true,childList:true,characterData:true});
  draw();
};
</script>`;

const app = express();
app.use(express.json());
const browser = await chromium.launch({executablePath:resolveBrowserExecutable('auto'),headless:true});
const server = app.listen(0,'127.0.0.1');
await once(server,'listening');
const base = 'http://127.0.0.1:'+(server.address() as any).port;
const target = await browser.newPage({viewport:{width:540,height:420},deviceScaleFactor:1.25});
const client = await browser.newPage();
let held = false;
const runtime = {
  livePage:()=>target, manualInput:(_:number,send:any)=>send(target), profileOf:async()=> 'Fixture',
  externalEngine:()=> 'Chrome', pageLocation:()=>({title:'Fixture'}), tabOwnership:new Map(),audit:{record(){}},
  isTabTakenOver:()=>held,setTabTakeover:(_:number,value:boolean)=>{held=value;return true;},liveTabs:async()=>[]
};
const live = attachCopilotApi(app,{uiLanguage:'en'} as any,runtime as any,{pending:()=>undefined} as any);
live.attach(server);
const commands:string[] = [];
const errors:string[] = [];
client.on('pageerror',e=>errors.push(e.message));
let frames=0,connections=0, sessions=0, detached=0;
client.on('websocket', ws => {
  connections++;
  ws.on('framereceived',({payload})=>{
    if(typeof payload==='string')return;
    const start=4+payload.readUInt32BE();
    assert.equal(JSON.parse(payload.subarray(4,start).toString()).pageId,1);
    assert.equal(payload.readUInt16BE(start),0xffd8);
    frames++;
  });
});
client.on('request',r=>{ if(/\/(frame|act|meta)\b/.test(r.url()))errors.push(r.url()); });
const evidence = () => captureAuditBytes(target,70,{isExternal:true,targetIdOf:async()=>undefined});
async function until(ok:()=>boolean,ms=5000) {
  const start=performance.now();
  while(!ok()&&performance.now()-start<ms) await client.waitForTimeout(30);
  assert.ok(ok(),String(ok)+' '+JSON.stringify({frames,commands:commands.slice(0,8),errors}));
}

function observe(page:Page) {
  const context=page.context(), open=context.newCDPSession.bind(context);
  context.newCDPSession=async p=>{
    const cdp=await open(p);
    sessions++;
    const send=cdp.send.bind(cdp), detach=cdp.detach.bind(cdp);
    cdp.send=((method:any,params:any)=>{ commands.push(method);return send(method,params); }) as typeof send;
    cdp.detach=async()=>{await detach();detached++;};
    return cdp;
  };
  return ()=>{context.newCDPSession=open;};
}

try {
  await target.setContent(fixture);
  await target.locator('input').focus();
  await target.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
  await target.waitForTimeout(250);
  await target.evaluate('monitor()');
  const before=await evidence();
  assert.ok(before?.length);
  const restore=observe(target);
  await client.goto(base+'/copilot/1');
  await until(()=>frames>0);
  restore();
  assert.ok(before.equals((await evidence())!),'evidence changed');
  const finish=observe(target);
  await target.evaluate('running=true');
  await until(()=>frames>=11);
  await target.evaluate('running=false');
  const [snapshots,events]=await target.evaluate('[Array.from(snapshots),events]') as any;
  assert.equal(snapshots.length,1,JSON.stringify({snapshots,events}));
  assert.deepEqual(events,[]);
  await client.fill('#quickText','中文');
  await client.click('#sendBtn');
  await target.waitForFunction(()=>document.querySelector('input')?.value==='中文');
  assert.equal(connections,1);
  assert.equal(sessions,1);
  assert.equal(commands.includes('Runtime.enable'),false);
  assert.ok(commands.includes('Input.insertText'));
  assert.ok(commands.filter(c=>c==='Page.screencastFrameAck').length>=10);
  await client.evaluate(()=>{
    Object.defineProperty(document,'hidden',{value:true,configurable:true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await until(()=>detached===1);
  finish();
  assert.equal(sessions,1);
  assert.ok(commands.includes('Page.stopScreencast'));
  const stopped=frames;
  await client.waitForTimeout(450);
  assert.equal(frames,stopped);
  assert.deepEqual(errors,[]);
  console.log({engine:browser.version(),frames,sessions,detached,snapshots,events,evidence:before.length});
} finally {live.close(); await browser.close(); server.closeAllConnections();server.close();}
