import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { scrollSteps, planScroll, incrementalScroll } from '../src/capabilities/providers/scrollPlan.js';

const request = {x:-7,y:700,viewport:{width:900,height:720},purpose:'action'} as const;
test('scroll slot: exact distance and fallback before delivery', async () => {
  const expected=planScroll(request);
  assert.deepEqual(expected.reduce(([x,y],p)=>[x+p.x,y+p.y],[0,0]),[-7,700]);
  for (const planScroll of [()=>[],()=>[{x:-7,y:700,dt:-1}],()=>[{x:-7,y:699,dt:0}],()=>{throw Error();}]) {
    assert.deepEqual(await scrollSteps(request,{...incrementalScroll,planScroll}),expected);
  }
});

test('scroll slot: swap to JSONL process and back without restarting the runtime', async () => {
  const cfg=loadConfig('server',{quiet:true});
  cfg.audit.directory=mkdtempSync(join(tmpdir(),'scroll-slot-'));
  const program=`require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,request:{x,y}}=JSON.parse(line);
    console.log(JSON.stringify({id,steps:[{x,y,dt:0}]}));
  })`;
  cfg.capabilities.plugins=[{id:'scroll.external',kind:'scroll',command:[process.execPath,'-e',program], timeoutMs:5000}];
  const caps=await createCapabilities(cfg);
  const rt=new BrowserRuntime(cfg,new AuditLog(cfg.audit.directory),caps);
  try {
    rt.setSlot('scroll','scroll.external');
    const active=()=>caps.get(rt.slots().scroll.active) as any;
    assert.deepEqual(await scrollSteps(request,active()),[{x:-7,y:700,dt:0}]);
    rt.setSlot('scroll','action.scroll.incremental');
    assert.deepEqual(await scrollSteps(request,active()),planScroll(request));
  } finally {await rt.close();}
});
