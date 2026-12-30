import type { Page } from 'playwright-core';
import type { KeyboardContext, KeyboardActor, AppConfig } from '../../core/options.js';
import { HumanKeyboard, PluginKeyboard } from '../../capabilities/providers/HumanKeyboard.js';
import { callSignal } from '../../core/callSignal.js';
import { callTimeLeft } from '../../core/deadline.js';
import { pageHabits, type ProfileHabits } from '../../core/profileHabits.js';
import { paceInTime, resolveCadenceOptions } from '../../capabilities/providers/typingCadence.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import { pageInput } from '../input/device.js';
import { enterText } from '../../capabilities/execution/CdpExecutor.js';
import { keyboardFollowsFocus } from '../input/phoneKeyboard.js';
import '../input/composeOnce.js';
import { resolveActionTyping, type ResolvedActionTyping } from '../actions/typingResolver.js';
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
  const chosen = host.keyboardFor(page, resolved.preferFastProvider), habits = pageHabits(page), length = [...text].length;
  const hurry = chosen instanceof HumanKeyboard && !context?.speed && !context?.typing ? hurryFor(host.config.browser.typing, resolved, habits, Math.max(length, meter?.toType ?? 0)) : undefined;
  if (hurry) { resolved.speed = resolved.effectiveTier = hurry; resolved.typing = undefined; }
  if (meter) { meter.keystrokes += length; meter.typingTier = resolved.effectiveTier; if (meter.toType) meter.toType = Math.max(0, meter.toType - length) || undefined; }
  const actor = context?.secret && chosen instanceof PluginKeyboard ? new HumanKeyboard(host.config.browser.typing) : chosen;
  await noteSending();
  await actor.type(page, text, { ...context, signal, speed: resolved.speed, typing: context?.secret ? { ...resolved.typing, typoChance: 0 } : resolved.typing, habits, profile, url });
}

/**
 * The share of the time left that typing may take. The rest is for reaching the fields, for checking what they hold and
 * for the report, and it leaves the next step of a batch its own share.
 */
const TYPING_SHARE = 0.5;

/**
 * A call that sets no speed gets the pace of its profile, unless the text could not be finished in the time the call
 * has: then it would be cut off in the middle of a field, every time. A person with that much to enter hurries as well.
 */
function hurryFor(base: AppConfig['browser']['typing'], resolved: ResolvedActionTyping, habits: ProfileHabits | undefined, characters: number) {
  const left = callTimeLeft();
  return Number.isFinite(left) ? paceInTime(resolveCadenceOptions(base, resolved.speed, resolved.typing, habits), characters, Math.max(0, left) * TYPING_SHARE, base) : undefined;
}
