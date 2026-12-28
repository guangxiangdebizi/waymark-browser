import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { accessServer } from './fixtures/accessServer.js';
import { LiveHands } from '../src/http/liveHands.js';
import { LiveViewport } from '../src/browser/LiveViewport.js';

test('one guarded ticket, one profile, one permission, one upgrade', async t => {
  const server = await accessServer({access:'token'});
  t.after(()=>server.close());
  const cdp = Object.assign(new EventEmitter(),{send:async()=>({data:'AQ==' }),detach:async()=>{}});
  const page = Object.assign(new EventEmitter(),{
    context:()=>({newCDPSession:async()=>cdp}),url:()=>'',title:async()=>'fixture',isClosed:()=>false
  });
  server.runtime.livePage=()=>page as any;
  let profile='work';
  server.runtime.profileOf=async()=>profile;
  server.runtime.externalEngine=()=>undefined;
  server.runtime.liveTabs=async()=>[];
  const path='/api/copilot/1/ticket', body={mode:'view'};
  assert.equal((await server.send(path,{body})).status,401);
  const token=server.master();
  const issue=async(auth=token)=>{
    const result=await server.send(path,{token:auth,body});
    assert.equal(result.status,200);
    assert.match(result.body.ticket,/^[0-9a-f]{64}$/);
    return result.body.ticket as string;
  };
  const dial=(key:string,mode='view',origin=server.base,host=new URL(server.base).host)=>
    new WebSocket(server.base.replace('http:','ws:')+'/api/copilot/1/live/'+mode,['wm-live',key],{origin,headers:{host}});
  async function denied(ws:WebSocket) {
    const [_,response]=await once(ws,'unexpected-response');
    response.resume();
    assert.equal(response.statusCode,403);
  }
  await denied(dial('invalid'));
  await denied(new WebSocket(server.base.replace('http:','ws:')+'/api/copilot/1/live/view',{origin:server.base}));
  const reader=await server.send('/api/tokens',{token,body:{scopes:['read','act']}});
  assert.equal((await server.send(path,{token:reader.body.token,body})).status,403);
  await denied(dial(await issue(),'control'));
  await denied(dial(await issue(),'view','http://localhost:1'));
  await denied(dial(await issue(),'view',server.base,'localhost:1'));
  const wrong=await issue();
  profile='default';
  await denied(dial(wrong));
  const key=await issue(),ws=dial(key);
  await once(ws,'message');
  await denied(dial(key));
  ws.send(JSON.stringify({request:1,kind:'human.hold',held:true}));
  assert.equal((await once(ws,'close'))[0],1008);
  const admin=await server.send('/api/tokens',{token,body:{scopes:['admin']}});
  const spare=await issue(admin.body.token);
  const connected=dial(await issue(admin.body.token));
  await once(connected,'message');
  const ended=once(connected,'close');
  assert.equal((await server.send('/api/tokens/'+admin.body.id+'/revoke',{token,body:{}})).status,200);
  await ended;
  await denied(dial(spare));
});

test('manual takeover interrupts once, does not release another holder and expires on outside hand-back',()=>{
  let held=false;
  const changes:boolean[]=[];
  const page={isClosed:()=>false};
  const hands=new LiveHands({livePage:()=>page,isTabTakenOver:()=>held,
    setTabTakeover:(_:number,value:boolean)=>{ changes.push(value);held=value;return true; }} as any);
  assert.ok(hands.take(1,'a'));
  assert.ok(hands.take(1,'a'));
  assert.ok(!hands.take(1,'b'));
  hands.drop(1,'b');
  hands.drop(1,'a');
  assert.deepEqual(changes,[true,false]);
  held=true;
  hands.take(1,'a');
  hands.drop(1,'a');
  assert.equal(held,true);
  hands.take(1,'a');
  held=false;
  assert.equal(hands.renew(1,'a'),false);
  hands.close();
  assert.deepEqual(changes,[true,false]);
});

test('a stalled decoder costs one pending picture; CDP still gets every acknowledgment',async()=>{
  let acks=0;
  const seen:number[]=[];
  const cdp=Object.assign(new EventEmitter(),{send:async(name:string)=>{
    if(name==='Page.screencastFrameAck')acks++;
    return {data:'AA=='};
  },detach:async()=>{}});
  const view=new LiveViewport(cdp as any,{send:data=>seen.push(data[0]),failed:()=>assert.fail()},0);
  await view.start();
  for(let i=1;i<=100;i++)cdp.emit('Page.screencastFrame',{data:Buffer.from([i]).toString('base64'),sessionId:i});
  assert.equal(acks,100);
  assert.deepEqual(seen,[0]);
  view.displayed(1);
  assert.deepEqual(seen,[0,100]);
  await view.stop();
});
