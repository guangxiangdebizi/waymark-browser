import test from 'node:test';
import assert from 'node:assert/strict';
import { deviceSettings, parseDeviceText } from '../src/core/deviceOptions.js';
import { pressedNodes } from '../src/browser/perception/clickListeners.js';

const read = (options:unknown,signedIn=false) => deviceSettings(options,signedIn,(k,m)=>Error(k+': '+m));
test('phone: reject contradictory fields and keep signed-in desktop defaults',()=>{
  assert.deepEqual(read({},true),{change:{on:'never'},keepSiteData:false,unchecked:false,apply:'engine'});
  assert.equal(read(parseDeviceText('form=phone; model=Pixel 7; orientation=landscape')).layout?.width,839);
  assert.throws(()=>read({form:'phone'},true),/form.*anonymous/);
  assert.throws(()=>read({form:'phone',model:'Unknown'}),/model/);
  assert.throws(()=>read({form:'phone',screen:'1440x900'}),/screen/);
  assert.throws(()=>read({model:'Pixel 5'}),/model/);
  assert.equal(read({form:'phone',input:'mouse'}).layout?.input,'mouse');
  const config={form:'phone',model:['Pixel 5','Pixel 7'],seed:'sample'};
  assert.deepEqual(read(config).layout,read(config).layout);
});

test('touch-only controls but not move surfaces enter touch snapshots',()=>{
  const listeners=[{type:'touchstart',backendNodeId:1},{type:'touchend',backendNodeId:2},{type:'touchmove',backendNodeId:2}];
  assert.deepEqual(pressedNodes(listeners),[]);
  assert.deepEqual(pressedNodes(listeners,true),[1]);
});
