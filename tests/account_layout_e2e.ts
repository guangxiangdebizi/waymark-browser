import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium, type Page } from 'playwright-core';
import { consoleHtml } from '../src/web/console.js';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { publicProfileSettings } from '../src/http/profileApi.js';
import { SitePermissions } from '../src/core/sitePermissions.js';
import { identityDir } from '../src/browser/persona/IdentityResolver.js';
import { loadOrCreatePersona, savePersona } from '../src/browser/persona/PersonaCatalog.js';
import { updateProfile } from '../src/browser/session/ProfileUpdate.js';
import { angleStrings, findGpus } from '../src/core/gpuFamilies.js';
import { phoneModels } from '../src/core/phoneLayout.js';
import { shellAsset } from './fixtures/shellAsset.js';

const out = process.env.WAYMARK_E2E_SHOTS ?? join(tmpdir(),'account-layout');
mkdirSync(out,{recursive:true});
const browser=await chromium.launch({headless:true,executablePath:resolveBrowserExecutable('auto')});

async function inspect(page:Page, mobile:boolean, name:string) {
  const result=await page.evaluate(()=>{
    // A finger needs 44 px; a mouse does not, and the desktop page keeps its density.
    const least=matchMedia('(pointer: coarse)').matches ? 44 : 20;
    // On a phone the pane lies over the list.
    const pane=document.querySelector('.wl-pane:not([hidden])'), over=pane&&getComputedStyle(pane).position==='fixed';
    const selector=over ? '.wl-pane button' : document.getElementById('profile-create-form') ? '#layer :is(input,select,summary,button)' : '.wl-top button,.wl-table button,.wl-pane button';
    // The buttons of a dialog stay in sight at its edge, and what is scrolled behind them is reached by scrolling on.
    const acts=document.querySelector('.dialog .acts'), edge=acts && getComputedStyle(acts).position==='sticky' ? acts.getBoundingClientRect().top : Infinity;
    const nodes=Array.from(document.querySelectorAll(selector)).filter(el=>acts?.contains(el) || el.getBoundingClientRect().bottom<=edge);
    // A box to tick is pressed anywhere on its label.
    const boxes=nodes.filter(el=>el.checkVisibility()).map(el=>(el.matches('[type=checkbox]')?el.closest('label')!:el).getBoundingClientRect());
    const invalid=boxes.filter((r,i)=> r.width<least || r.height<least || r.left<0 || r.right>innerWidth+1 ||
      boxes.slice(i+1).some(b=>b.left<r.right && b.right>r.left && b.top<r.bottom && b.bottom>r.top));
    return {coarse:matchMedia('(pointer: coarse)').matches,hover:matchMedia('(hover: hover)').matches,
      overflow:document.documentElement.scrollWidth>innerWidth,invalid:invalid.map(b=>[b.x,b.y,b.width,b.height])};
  });
  await page.screenshot({path:join(out,name+'.png')});
  assert.deepEqual(result,{coarse:mobile,hover:!mobile,overflow:false,invalid:[]});
}

async function check(mobile:boolean,locale:string){
  const viewport=mobile?{width:390,height:844}:{width:1440,height:900};
  const page=await browser.newPage({viewport,hasTouch:mobile,isMobile:mobile});
  const errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(9000);
  const key='accounts-'+locale+'-'+viewport.width;
  const root=mkdtempSync(join(tmpdir(),key));
  const config:any={settingsFile:join(root,'settings.json'),browser:{userDataDir:join(root,'data'),engine:'chrome'},capabilities:{keyboard:'action.keyboard.human'},
    profiles:{studio:{label:'Studio'},design:{label:'Design review'},research:{label:'Research'},docs:{label:'Documentation'}}};
  const s:any={config,assertNotPaused(){},updatingProfiles:new Set(),openingProfiles:new Set()};
  // Two that have run: one with this computer's card, one that was given another (#213).
  for(const [name,card,basis] of [['studio','RTX 5060','host'],['design','RTX 5070','family']] as const){
    const [{family,device}]=findGpus(card), dir=identityDir(config,name), drawn=loadOrCreatePersona(name,dir);
    savePersona({...drawn,gpu:{basis,...family},webgl:{...drawn.webgl,...angleStrings(family.vendor,device)}},dir);
  }
  // What the person told two sites in the window (#477).
  const answers=new SitePermissions(identityDir(config,'design'));
  answers.keep('https://meet.example.com',['camera','microphone'],true);
  answers.keep('https://a-rather-long-name-of-a-site.maps.example.com',['location'],false);
  const patches:any[]=[];
  await page.route('**/*',async route=>{
    const request=route.request();
    const path=new URL(request.url()).pathname;
    if(path==='/home') return route.fulfill({contentType:'text/html',body:consoleHtml(locale)});
    if(path.startsWith('/assets/')) return route.fulfill(shellAsset(path));
    if (path === '/api/notifications' || path === '/api/state') return route.fulfill({ contentType: 'application/json', body: 'null' });
    if(path==='/api/events') return route.fulfill({contentType:'text/event-stream',body:': connected\n\n'});
    if(path==='/api/settings') return route.fulfill({json:{profiles:publicProfileSettings(config),phoneModels}});
    if(path==='/api/network') return route.fulfill({json:{profiles:[],configured:false,nodes:request.method()==='POST'?[]:0,regions:{},pool:{state:'idle'},subscriptions:[]}});
    // As the server does it: from here on the profile is there, and what is set next is set on it.
    if(path==='/api/profiles' && request.method()==='POST'){ const {name,anonymous}=request.postDataJSON(); config.profiles[name]=anonymous?{cookies:{anonymous:true}}:{}; return route.fulfill({json:{profile:name,created:true}}); }
    if(path.startsWith('/api/profiles/') && request.method()==='PATCH'){
      const patch=request.postDataJSON();
      patches.push(patch);
      try { return await route.fulfill({json:await updateProfile(s,path.split('/').pop()!,patch)}); }
      catch(error){ errors.push(String(error)); return route.fulfill({status:400,json:{error:String(error)}}); }
    }
    if(path==='/api/profiles/design/site-permissions' && request.method()==='DELETE'){ const {site,permission}=request.postDataJSON(); return route.fulfill({json:{ok:true,forgotten:answers.forget(site,permission)}}); }
    return route.fulfill({json:path==='/api/human-help'?[]:{}});
  });
  const press = (selector:string)=>mobile?page.locator(selector).tap():page.locator(selector).click();
  await page.goto('http://127.0.0.1/home#/network');
  await press('[data-do="new"]');
  await page.fill('#prof-new-label','Layout lab');
  assert.equal(await page.inputValue('#prof-new-form'),'desktop');
  assert.equal(await page.isVisible('#prof-new-model'),false);
  await page.selectOption('#prof-new-form','phone');
  await page.selectOption('#prof-new-model','Pixel 5');
  await page.selectOption('#prof-new-form','desktop');
  assert.equal(await page.isVisible('#prof-new-model'),false);
  await page.selectOption('#prof-new-form','phone');
  assert.equal(await page.inputValue('#prof-new-model'),'Pixel 5');
  await inspect(page,mobile,key+'-picker');
  await press('#profile-create-form summary');
  await page.locator('#prof-new-engine').scrollIntoViewIfNeeded();
  await press('#profile-create-form summary');
  await press('#prof-new-submit');
  await page.locator('.wl-pane').filter({hasText:'Pixel 5'}).waitFor();
  assert.deepEqual(patches[0].device,{form:'phone',model:'Pixel 5'});
  assert.equal(config.profiles['layout-lab'].cookies.anonymous,true);
  await page.locator('#toast').waitFor({state:'hidden'});
  const row=await page.locator(mobile?'.wl-pane-head':'[data-row="layout-lab"]').boundingBox();
  assert.ok(row && row.y>=0 && row.y+row.height<=viewport.height,'what was just made is in view');
  await assert.rejects(updateProfile(s,'layout-lab',{device:''}),/new, empty profile/);
  await assert.rejects(updateProfile(s,'studio',{device:{form:'phone'}}),/anonymous profile/);
  assert.equal(config.profiles.studio.device,undefined);
  await inspect(page,mobile,key+'-list');
  // One line in each profile's pane says what it is: its device, and how fast it types (#180).
  const zh=locale==='zh-CN';
  for(const [name,said] of [['layout-lab',zh?/^Pixel 5 · 文字一次填入$/:/^Pixel 5 · text goes in at once$/],['studio',zh?/^(Windows 电脑|Linux 电脑|Mac) · 打字约每分钟 \d+ 词$/:/^(Windows PC|Linux PC|Mac) · types about \d+ wpm$/]] as const){
    if(mobile && await page.locator('.wl-pane').isVisible()) await press('.wl-pane [data-shut]');
    await press(`[data-open="${name}"]`);
    await page.locator('.wl-pane h2').waitFor();
    const facts=await page.locator('.wl-pane .wl-dl dd').allInnerTexts();
    assert.ok(facts.some(text=>said.test(text)),JSON.stringify(facts));
    assert.equal(facts.filter(text=>/RTX/.test(text)).join(),name==='studio'?(zh?'NVIDIA GeForce RTX 5060，这台电脑自己的':'NVIDIA GeForce RTX 5060, this computer\'s own'):'','a phone names no card of its own');
    await press('.wl-pane [data-do="more"]');
    const menu=await page.evaluate(()=>{
      const r=document.querySelector('.menu')!.getBoundingClientRect();
      return {box:r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight,
        small:Array.from(document.querySelectorAll('.menu button')).filter(el=>el.getBoundingClientRect().height<(matchMedia('(pointer: coarse)').matches?44:20)).length};
    });
    await page.screenshot({path:join(out,`${key}-menu-${name}.png`)});
    assert.deepEqual(menu,{box:true,small:0});
    await page.keyboard.press('Escape');
  }
  if(mobile) await press('.wl-pane [data-shut]');
  await press('[data-open="design"]');
  await page.locator('.wl-pane h2').filter({hasText:'Design review'}).waitFor();
  assert.match((await page.locator('.wl-pane .wl-dl dd').allInnerTexts()).filter(text=>/RTX/.test(text)).join(),zh?/^NVIDIA GeForce RTX 5070，不是这台电脑的：仔细检查的网站看得出显卡名改过$/:/^NVIDIA GeForce RTX 5070, not this computer's: sites that check closely can tell/);
  await inspect(page,mobile,key+'-another-card');
  const told=()=>page.locator('.wl-pane [data-do="ask"]').count();
  assert.equal(await told(),3);
  await page.locator('.wl-pane [data-do="ask"]').last().scrollIntoViewIfNeeded();
  await inspect(page,mobile,key+'-site-permissions');
  await press('.wl-pane [data-do="ask"][data-permission="location"]');
  await page.locator('.wl-pane [data-permission="location"]').waitFor({state:'detached'});
  assert.equal(await told(),2);
  assert.deepEqual(answers.list().map(item=>item.permission),['camera','microphone'],'taken back, and the site asks again');
  if(mobile) await press('.wl-pane [data-shut]');
  await press('[data-do="new"]');
  await page.fill('#prof-new-label','Desktop lab');
  await press('#prof-new-submit');
  // On a phone the new account covers the list it now stands in.
  await page.locator('[data-row="desktop-lab"]').waitFor({state:'attached'});
  assert.equal(patches.length,2);
  assert.equal('device' in patches[1],false);
  await page.locator('#toast').waitFor({state:'hidden'});
  if(mobile && await page.locator('.wl-pane').isVisible()) await press('.wl-pane [data-shut]');
  // Another card is a choice, and says what it costs where it is made (#213).
  await press('[data-do="new"]');
  await page.fill('#prof-new-label','Card lab');
  await press('#profile-create-form summary');
  const note=page.locator('#prof-card-note');
  assert.match(await note.innerText(),zh?/^网站看不出任何改动/:/^Sites find nothing changed/);
  await page.selectOption('#prof-new-card','random');
  assert.match(await note.innerText(),zh?/看得出显卡名改过/:/can tell that the name was changed/);
  await page.selectOption('#prof-new-form','phone');
  assert.equal(await page.isVisible('#prof-new-card'),false,'a phone is a whole device');
  await page.selectOption('#prof-new-form','desktop');
  await page.locator('#prof-new-card').scrollIntoViewIfNeeded();
  await inspect(page,mobile,key+'-card-choice');
  await press('#prof-new-submit');
  await page.locator('[data-row="card-lab"]').waitFor({state:'attached'});
  assert.deepEqual([patches[2].device,config.profiles['card-lab'].device],[{gpu:'random'},{gpu:'random'}]);
  assert.deepEqual(errors,[]);
  await page.close();
}

try { for(const mobile of [true,false]) for(const locale of ['en','zh-CN']) await check(mobile,locale); }
finally { await browser.close(); }
