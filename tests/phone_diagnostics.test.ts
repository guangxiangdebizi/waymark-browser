import test from 'node:test';
import assert from 'node:assert/strict';
import { phoneChecks } from '../src/browser/persona/phoneChecks.js';
import { phoneLayout } from '../src/core/phoneLayout.js';

test('layout measurements do not certify phone hardware',()=>{
  const layout=phoneLayout({form:'phone',model:'Pixel 5'},false,(_,m)=>new Error(m),'test')!;
  const checks=phoneChecks(layout,{screen:{width:393,height:851}, dpr:2.75, maxTouchPoints:1} as any);
  const status=(id:string)=>checks.find(c=>c.id==='phone_'+id)?.status;
  assert.equal(status('maxTouchPoints'),'fail');
  assert.equal(status('screenWidth'),'pass');
  assert.equal(status('dpr'),'pass');
  for (const field of ['graphics','sensors','fonts','codecs','connection','interfaces','identity','keyboard','hardware','orientation','pointer','storage']) {
    assert.equal(status(field),'not_verified');
  }
});
