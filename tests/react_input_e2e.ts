import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { HumanKeyboard } from '../src/browser/HumanKeyboard.js';
import { prepareEditableSession } from '../src/browser/actions/editableTarget.js';

// Keep the offline fixture independent of Playwright's minified trace viewer.
const editor = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  const h=React.createElement;
  window.trace=[];
  window.reactVersion=React.version;
  function Editor(){
    const [value,setValue]=React.useState('');
    return h('div',null,h('input',{
      value, onChange:e=>setValue(e.target.value),
      onCompositionStart:()=>trace.push('start'),onCompositionUpdate:()=>trace.push('update'),onCompositionEnd:()=>trace.push('end')
    }),h('output',null,value));
  }
  createRoot(document.querySelector('#root')).render(h(Editor));
`;
const { outputFiles } = await build({
  stdin: { contents: editor, resolveDir: import.meta.dirname },
  bundle: true, write: false, define: { 'process.env.NODE_ENV': '"production"' }
});
const browser=await chromium.launch({headless:true,executablePath:resolveBrowserExecutable('auto')});
try {
  const page=await browser.newPage({serviceWorkers:'block'});
  page.on('pageerror',e=>console.error(e.message));
  await page.route('**/*', route => route.request().url() === 'http://127.0.0.1/'
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><div id="root"></div>' })
    : route.abort());
  await page.goto('http://127.0.0.1/');
  await page.addScriptTag({ content: outputFiles[0].text });
  const field=page.locator('input');
  await field.waitFor({timeout:4000});
  await field.focus();
  const session=await prepareEditableSession(page,{locator:field,clear:true,timeoutMs:2000});
  try {await new HumanKeyboard({tier:'fast'}).type(page,'中文',session);}
  finally {await session.dispose();}
  const result=await page.evaluate(()=>({react:(window as any).reactVersion,trace:(window as any).trace,
    value:document.querySelector('input')!.value,state:document.querySelector('output')!.textContent}));
  console.log(result);
  assert.equal(result.value,'中文');
  assert.equal(result.state,result.value);
  assert.match(result.trace.join(''),/^(start(update)+end){2}$/);
} finally {await browser.close();}
