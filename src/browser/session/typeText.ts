import type { Page } from 'playwright-core';
import type { KeyboardContext, KeyboardActor, AppConfig } from '../../core/options.js';
import { HumanKeyboard, PluginKeyboard } from '../../capabilities/providers/HumanKeyboard.js';
import { callSignal } from '../../core/callSignal.js';
import { pageHabits } from '../../core/profileHabits.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import { pageInput } from '../input/device.js';
import { enterText } from '../../capabilities/execution/CdpExecutor.js';
import { keyboardFollowsFocus } from '../input/phoneKeyboard.js';
import '../input/composeOnce.js';
import { resolveActionTyping } from '../actions/typingResolver.js';
import { meters } from './inputMeter.js';
import { noteSending } from './dispatchLog.js';

interface TextHost {
  config: AppConfig;
  ids: WeakMap<Page, number>;
  profileOf(id:number): Promise<string>;
  keyboardFor(page:Page, fast?:boolean): KeyboardActor;
}

export async function typeOnPage(host:TextHost, page:Page, text:string, context?:KeyboardContext) {
  const signal = context?.signal ?? callSignal();
  if (pageInput(page) === 'touch') {
    await context?.ensureFocus?.();
    await keyboardFollowsFocus(page, 'typing');
    signal?.throwIfAborted();
    await noteSending();
    return enterText(page, text);
  }
  const pageId = host.ids.get(page);
  const profile = context?.profile ?? (pageId !== undefined ? await host.profileOf(pageId) : DEFAULT_PROFILE);
  const url = context?.url ?? page.url();
  const resolved = resolveActionTyping(host.config, profile, url, context?.speed, context?.typing);
  const meter = meters.getStore();
  if (meter) { meter.keystrokes += [...text].length; meter.typingTier = resolved.effectiveTier; }
  const chosen = host.keyboardFor(page, resolved.preferFastProvider);
  const actor = context?.secret && chosen instanceof PluginKeyboard ? new HumanKeyboard(host.config.browser.typing) : chosen;
  await noteSending();
  await actor.type(page, text, { ...context, signal, speed: resolved.speed, typing: context?.secret ? { ...resolved.typing, typoChance: 0 } : resolved.typing, habits: pageHabits(page), profile, url });
}
