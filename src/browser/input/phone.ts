import type { CDPSession, Page } from 'playwright-core';
import type { PhoneLayout } from '../../core/phoneLayout.js';
import type { AppConfig } from '../../core/options.js';
import type { AuditLog } from '../../audit/AuditLog.js';
import { deviceSettingsOf } from '../../profiles.js';
import { prepareIdentityMode } from '../persona/IdentityResolver.js';
import { setPageInput } from './device.js';

const layouts = new WeakMap<Page,PhoneLayout>();
const pending = new WeakMap<Page,Promise<void>>();
const sessions = new WeakMap<Page,CDPSession>();
export const layoutOf = (page:Page) => layouts.get(page);
/** The session that holds the phone's screen where the profile has no Persona. */
export const sessionOf = (page:Page) => sessions.get(page);

export function phoneNote(page: Page) {
  const layout = layoutOf(page);
  if (!layout) return;
  const controls = layout.input === 'touch'
    ? 'Click taps, scroll swipes, drag uses touch. No hover. Use text entry rather than keyboard shortcuts.'
    : 'Mouse controls enabled for this layout.';
  return 'Phone layout: ' + layout.model + ' ' + layout.orientation + '. ' + controls;
}

/** Notes that a tab is a phone: what is clicked, scrolled and typed there goes by touch. */
function adoptPhone(page: Page, layout: PhoneLayout) {
  layouts.set(page,layout);
  setPageInput(page,layout.input);
  page.once('close',()=>{sessions.delete(page);layouts.delete(page);pending.delete(page);});
}

/** For a profile that shows this computer (persona off): the phone's layout alone. Keep the metrics session attached for the life of the page. Never resize a desktop tab here. */
export async function applyPhone(page:Page, layout:PhoneLayout) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride',{
      width:layout.width, height:layout.height, screenWidth:layout.screenWidth, screenHeight:layout.screenHeight,
      mobile:true, deviceScaleFactor:layout.dpr,
      screenOrientation:layout.orientation === 'portrait' ? {type:'portraitPrimary',angle:0} : {type:'landscapePrimary',angle:90}
    });
    if (layout.input === 'touch') await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
    sessions.set(page,cdp);
    adoptPhone(page,layout);
  } catch (error) {
    await cdp.detach().catch(()=>undefined);
    throw error;
  }
}

export async function prepareLayout(s:{config:AppConfig;audit:AuditLog}, page:Page, profile:string) {
  if (!s.config.profiles?.[profile]?.device) return;
  const layout = deviceSettingsOf(s.config,profile)?.layout;
  if (!layout) return;
  let work = pending.get(page);
  // A profile with its Persona is the whole phone, and the session that owns the tab made it one before its first
  // document. A second one would take the screen from the page when it leaves.
  if (!work && prepareIdentityMode(s.config, profile, false).mode === 'persona') {
    adoptPhone(page, layout);
    pending.set(page, work = Promise.resolve());
  }
  if (!work) {
    work = applyPhone(page,layout).then(()=>{
      s.audit.record({action:'persona.applied',status:'info',detail:{profile,device:layout,scope:'layout-only',verifiedOnHardware:false}});
    }).catch(error=>{pending.delete(page);throw error;});
    pending.set(page,work);
  }
  await work;
}

/** Scrolls a control into the part of the page that the keyboard leaves free (phoneKeyboard.ts), where scrolling can. */
export async function revealTouchTarget(locator: import('playwright-core').Locator) {
  if (!layoutOf(locator.page?.())) return;
  await locator.evaluate(el=>{
    const v = window.visualViewport;
    if (!v || v.height >= innerHeight) return;
    const rect = el.getBoundingClientRect();
    if (rect.top < v.offsetTop || rect.bottom > v.offsetTop + v.height) el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
  });
}
