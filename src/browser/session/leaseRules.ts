import type { CdpCommand } from '../../core/cdpGovernance.js';
import { WaymarkError } from '../../errors.js';
import type { AppConfig } from '../../types.js';

/** What a DevTools command means for a leased profile (#106). By what it does; a command nobody listed counts as a script. */
export type CommandKind = 'navigate' | 'input' | 'upload' | 'cookies' | 'script' | 'plumbing' | 'waymark' | 'identity' | 'browser' | 'leave';

/**
 * Playwright sends these to every tab it finds, nobody's script asks for them, and Waymark has set them for the profile:
 * files go to its folder, tabs work in the background, pages have the profile's fonts. They are answered and go no further.
 */
const WAYMARK = new Set(['Browser.setDownloadBehavior', 'Page.setDownloadBehavior', 'Emulation.setFocusEmulationEnabled', 'Page.setFontFamilies']);
/** Who the profile is. Another client's values would replace the Persona's, and its leaving would take them away altogether. */
const IDENTITY = /^(Emulation\.(set|clear)(UserAgent|Timezone|Locale|DeviceMetrics|HardwareConcurrency|Geolocation|NavigatorOverrides|Touch|EmitTouch|SensorOverride|DevicePosture|Automation)\w*|Network\.setUserAgentOverride|Page\.(set|clear)(DeviceMetrics|Geolocation|DeviceOrientation|TouchEmulation)\w*)$/;
const PLAIN_MEDIA = new Set(['', 'light', 'no-preference', 'none']);
/** Keeps a connection going and touches no page. */
const PLUMBING = /^(\w+\.(enable|disable)|Page\.(getFrameTree|setLifecycleEventsEnabled|createIsolatedWorld)|Runtime\.(runIfWaitingForDebugger|releaseObject|releaseObjectGroup)|Target\.(setAutoAttach|getTargetInfo|attachToTarget|detachFromTarget)|Fetch\.(continue|fail|fulfill)\w*)$/;
/** These domains reach past the tab, whatever session they come through, and `Target.sendMessageToTarget` past the rules. */
const WHOLE = /^(Browser|Target|Storage|SystemInfo|Tracing)\./;
/** Of them, and on the browser as a whole, only this. */
const BROWSER = /^(Browser\.getVersion|Browser\.getWindowForTarget|Target\.(setAutoAttach|setDiscoverTargets|getTargets|getTargetInfo|attachToTarget|detachFromTarget|activateTarget|closeTarget|createTarget|getBrowserContexts))$/;
const COOKIES = /^(Network|Storage)\.(get|set|delete|clear)\w*Cookies?$/;
const NAVIGATE = /^(Page\.(navigate|reload|navigateToHistoryEntry)|Target\.createTarget)$/;

export function kindOf({ method, params, type }: CdpCommand): CommandKind {
  if (method === 'Browser.close') return 'leave';
  if (WAYMARK.has(method)) return 'waymark';
  // Playwright sends its defaults to every tab it finds, which asks for nothing. Any other value would replace the Persona's.
  if (method === 'Emulation.setEmulatedMedia') return params.media || (params.features as Array<{ value?: string }> | undefined)?.some(item => !PLAIN_MEDIA.has(item.value ?? '')) ? 'identity' : 'waymark';
  if (method.endsWith('.setUserAgentOverride') && !params.userAgent) return 'waymark';
  if (IDENTITY.test(method)) return 'identity';
  if (COOKIES.test(method)) return 'cookies';
  if ((type === 'browser' || WHOLE.test(method)) && !BROWSER.test(method)) return 'browser';
  if (NAVIGATE.test(method)) return 'navigate';
  if (method === 'DOM.setFileInputFiles' || filesOf(params).length || carriesFile(params)) return 'upload';
  if (method.startsWith('Input.')) return 'input';
  // An empty script only names a world for later.
  if (method === 'Page.addScriptToEvaluateOnNewDocument' && !String(params.source ?? '').trim()) return 'plumbing';
  return PLUMBING.test(method) || type === 'browser' && !params.targetId ? 'plumbing' : 'script';
}

/** Paths a command puts into a page. */
export function filesOf(params: Record<string, unknown>): string[] {
  const list = params.files ?? (params.data as { files?: unknown } | undefined)?.files;
  return Array.isArray(list) ? list.map(String) : [];
}

/**
 * A file as a value: a name, a type and the content, which is how clients send files to a browser they take for remote.
 * Where the content comes from cannot be seen here, so the allowlist could not decide. Playwright writes an object as
 * `{ o: [{ k, v }] }`, others as it is.
 */
function carriesFile(params: Record<string, unknown>): boolean {
  if (!Array.isArray(params.arguments)) return false;
  const look = (value: unknown, depth: number): boolean => {
    if (!value || typeof value !== 'object' || depth > 8) return false;
    if (Array.isArray(value)) return value.some(item => look(item, depth + 1));
    const row = value as Record<string, unknown>, keys = Array.isArray(row.o) ? row.o.map(item => String((item as { k?: unknown })?.k)) : Object.keys(row);
    if (['name', 'mimeType', 'buffer'].every(key => keys.includes(key))) return true;
    return Object.values(row).some(item => look(item, depth + 1));
  };
  return look(params.arguments, 0);
}

export interface InputNote { kind: 'mouse' | 'touch' | 'keyboard' | 'drag' | 'gesture'; chars: number }
/** What the ledger may know of an input: that there was one and how long a text was. Never where, which key or what. */
export function inputNote({ method, params }: CdpCommand): InputNote {
  const kind = /Mouse/.test(method) ? 'mouse' : /Touch/.test(method) ? 'touch' : /Key|Text|ime/i.test(method) ? 'keyboard' : /Drag/.test(method) ? 'drag' : 'gesture';
  const text = method === 'Input.insertText' || params.type === 'keyDown' || params.type === 'char' ? params.text : undefined;
  return { kind, chars: typeof text === 'string' ? text.length : 0 };
}

/** Two safety modes look at every step before it is taken; what comes in over DevTools shows its meaning only in the page. */
export function assertStepsUnjudged(config: AppConfig): void {
  const mode = config.safety?.mode;
  if (mode !== 'review' && mode !== 'dry-run') return;
  throw new WaymarkError('ACTION_DENIED', `Safety mode "${mode}" looks at every step before it is taken, and raw DevTools input cannot be judged that way, so nothing was done. Use Waymark's own tools, or set the mode to "guard".`, { mode });
}

export const refusals = {
  identity: () => new WaymarkError('ACTION_DENIED', 'The User-Agent, screen, media features, time zone, language and position belong to the profile, and nothing was changed. Set them in the profile\'s settings (geo, device, persona), or leave these options out of the script.'),
  browser: (method: string) => new WaymarkError('ACTION_DENIED', `${method} reaches the whole browser and not only this lease's tabs, so it was not sent. Work in the first context (browser.contexts[0]) and open tabs there.`),
  payload: () => new WaymarkError('UPLOAD_PATH_DENIED', 'The script sent a file as data, so Waymark cannot tell where it comes from, and nothing was uploaded. Connect with is_local=True (isLocal in Node): files then go by their path, and those in uploads.allowedRoots are accepted.'),
  cookies: () => new WaymarkError('ACCESS_DENIED', 'This lease may not read or change cookies: the token it was made with lacks the "cookies" scope.', { requiredScope: 'cookies' })
};
