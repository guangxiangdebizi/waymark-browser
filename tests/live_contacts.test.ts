import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { setImmediate as turn } from 'node:timers/promises';
import { LiveContacts } from '../src/http/liveContacts.js';
import { setPageInput } from '../src/browser/input/device.js';
import { PLAYOUT_MS } from '../src/browser/input/LiveContact.js';

const point = (seq:number, type:string, t = seq*15) => ({
  type, seq, pointerType:'touch', pointerId:2, pressure:.4, buttons:Number(type!=='pointerup'), rx:.5, ry:.25, t
});
const down = point(0,'pointerdown'), move = point(1,'pointermove'), up = point(2,'pointerup');
const first='contact-111111', second='contact-222222';

function fixture(touch=false) {
  const dispatched:string[] = [], times:number[]=[], audit:any[]=[];
  const frame={};
  const cdp = { detach: async()=>{}, send:async (opcode:string,payload:any)=>{
    if (opcode==='Page.getLayoutMetrics') return {cssVisualViewport:{clientWidth:400,clientHeight:300,scale:1}};
    dispatched.push(payload.type); times.push(performance.now());
  }};
  const page=Object.assign(new EventEmitter(),{mainFrame:()=>frame,isClosed:()=>false,context:()=>({newCDPSession:async()=>cdp})});
  if (touch) setPageInput(page as any,'touch');
  let live={page};
  const contacts=new LiveContacts({livePage:()=>live.page, manualInput:(_:number,send:any)=>send(page),
    audit:{record:(row:any)=>audit.push(row)}} as any);
  async function send(chunk:number,samples:unknown[],id=first,extra={}) {
    const res=Object.assign(new EventEmitter(),{statusCode:200, json(){}, status(code:number){this.statusCode=code;return this;}});
    await contacts.receive(1,{kind:'human.stream',id,chunk,count:samples.length,samples,...extra},res as any);
    await turn();
    return res.statusCode;
  }
  return {send,dispatched,times,audit,replace:()=>{live={page:{} as any};},navigate:()=>page.emit('framenavigated',frame)};
}

test('immediate down, timed continuation, one contact per tab, no delayed retry', async()=>{
  const {send,dispatched,audit}=fixture();
  assert.equal(await send(0,[down]),200);
  assert.deepEqual(dispatched,['mousePressed']);
  assert.equal(await send(0,[down],second),409);
  assert.equal(await send(1,[move]),200);
  assert.deepEqual(dispatched,['mousePressed']);
  assert.equal(await send(2,[up]),200);
  assert.deepEqual(dispatched,['mousePressed','mouseMoved','mouseReleased']);
  assert.equal(await send(0,[down]),409);
  assert.deepEqual(audit.map(row=>row.detail),[{samples:3,characters:0}]);
});

test('malformed or missing samples release the original contact, with no invented move', async()=>{
  for (const [chunk,samples] of [[2,[move]],[1,[up]],[1,[down]],[0,[down]],[1,[move,{...up,t:2}]],
      [1,[{...move,pointerId:9}]],[1,[{...move,rx:2}]],[1,[{...move,t:4000}]]] as const) {
    const {send,dispatched}=fixture(true);
    await send(0,[down]);
    assert.equal(await send(chunk,[...samples]),409);
    assert.deepEqual(dispatched,['touchStart','touchCancel']);
  }
});

test('a late packet moves the rest of the drag back and keeps its pauses', async()=>{
  const f=fixture();
  await f.send(0,[down]);
  await sleep(PLAYOUT_MS+120);
  assert.equal(await f.send(1,[move,point(2,'pointermove',115)]),200);
  assert.deepEqual(f.dispatched,['mousePressed','mouseMoved']);
  assert.equal(await f.send(2,[point(3,'pointerup',215)]),200);
  assert.deepEqual(f.dispatched,['mousePressed','mouseMoved','mouseMoved','mouseReleased']);
  const [,first,next,up]=f.times;
  // Timers may be late, never early: 100 ms of the person stay at least 100 ms.
  assert.ok(next-first>=95 && up-next>=80, JSON.stringify(f.times));
});

test('a missing heartbeat ends the hold', async()=>{
  const lost=fixture();
  await lost.send(0,[down]);
  await sleep(PLAYOUT_MS+730);
  assert.deepEqual(lost.dispatched,['mousePressed','mouseReleased']);
  assert.equal(await lost.send(1,[move]),409);
});

test('cancel, replacement and navigation drop even buffered moves and release once',async()=>{
  for(const why of ['cancel','replace','navigate']) {
    const f=fixture();
    await f.send(0,[down]);
    await f.send(1,[point(1,'pointermove',250)]);
    if(why==='replace') f.replace();
    else if(why==='navigate') f.navigate();
    else await f.send(2,[],first,{cancel:true});
    await sleep(150);
    assert.deepEqual(f.dispatched,['mousePressed','mouseReleased']);
  }
});
