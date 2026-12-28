import { _electron } from 'playwright-core';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { longPress } from '../src/browser/input/TouchExecutor.js';
import { applyPhone } from '../src/browser/input/phone.js';
import { phoneLayout } from '../src/core/phoneLayout.js';

const root=mkdtempSync(join(tmpdir(),'phone-electron-'));
const app=await _electron.launch({
  executablePath:createRequire(import.meta.url)('electron'),
  args:['--user-data-dir='+root,'--disable-background-networking',resolve('tests/fixtures/phone_window.cjs')],
  timeout:20000,env:{...process.env,NODE_OPTIONS:''}
});
try {
  const page=await app.firstWindow({timeout:10000});
  await page.waitForSelector('button');
  const window=await app.browserWindow(page);
  assert.deepEqual(await window.evaluate(w=>[w.isVisible(),w.isFocused()]),[false,false]);
  await applyPhone(page,phoneLayout({form:'phone'},false,()=>Error(),'test')!);
  await page.evaluate(()=>{
    (globalThis as any).trace=[];
    for(const name of ['pointerdown','touchstart','contextmenu','click','touchcancel'])
      document.addEventListener(name,e=>{(globalThis as any).trace.push([e.type,e.isTrusted]);if (e.type==='contextmenu') e.preventDefault();}, {passive:false});
  });
  await longPress(page,{x:80,y:90});
  await page.waitForTimeout(400);
  const trace=await page.evaluate(()=>(globalThis as any).trace as [string,boolean][]);
  console.log('Hidden BrowserWindow',await app.evaluate(()=>process.versions.electron),trace);
  assert.equal(trace.filter(([n])=>n==='contextmenu').length,1);
  assert.ok(trace.some(([n])=>n==='touchstart'));
  assert.ok(!trace.some(([n])=>n==='click'));
} finally {await app.close();}
