import { randomBytes } from 'node:crypto';
import type { UpCall } from '../engine/stealthWorlds.js';

/**
 * Which properties the scripts of a page read (#196, layer 2). A network record shows that an anti-bot script sent 69 KB
 * of ciphertext; what it had looked at before can only be seen where it looks. The hooks run in the page, so a script
 * can notice them. They are therefore installed only in profiles that are signed in to nothing (Recorder asks).
 *
 * The table names what is watched: `get` are accessors and `call` methods of the interface before the dot-separated names.
 */
export const WATCHED: ReadonlyArray<{ on: string; get?: string; call?: string }> = [
  { on: 'Navigator', get: 'userAgent appVersion platform vendor product language languages hardwareConcurrency deviceMemory webdriver plugins mimeTypes maxTouchPoints userAgentData connection doNotTrack cookieEnabled pdfViewerEnabled', call: 'getBattery getGamepads javaEnabled' },
  { on: 'WorkerNavigator', get: 'userAgent appVersion platform language languages hardwareConcurrency deviceMemory userAgentData connection' },
  { on: 'NavigatorUAData', get: 'brands mobile platform', call: 'getHighEntropyValues toJSON' },
  { on: 'Screen', get: 'width height availWidth availHeight availLeft availTop colorDepth pixelDepth orientation' },
  { on: 'window', get: 'devicePixelRatio outerWidth outerHeight screenX screenY screenLeft screenTop', call: 'matchMedia getComputedStyle' },
  { on: 'HTMLCanvasElement', call: 'toDataURL toBlob' },
  { on: 'OffscreenCanvas', call: 'convertToBlob' },
  { on: 'CanvasRenderingContext2D', call: 'getImageData measureText isPointInPath' },
  { on: 'OffscreenCanvasRenderingContext2D', call: 'getImageData measureText' },
  { on: 'WebGLRenderingContext', call: 'getParameter getExtension getSupportedExtensions getShaderPrecisionFormat readPixels getContextAttributes' },
  { on: 'WebGL2RenderingContext', call: 'getParameter getExtension getSupportedExtensions getShaderPrecisionFormat readPixels getContextAttributes' },
  { on: 'GPU', call: 'requestAdapter getPreferredCanvasFormat' },
  { on: 'GPUAdapter', get: 'info features limits', call: 'requestDevice' },
  { on: 'BaseAudioContext', call: 'createOscillator createDynamicsCompressor createAnalyser' },
  { on: 'OfflineAudioContext', call: 'startRendering' },
  { on: 'AudioBuffer', call: 'getChannelData' },
  { on: 'AnalyserNode', call: 'getFloatFrequencyData getByteFrequencyData' },
  { on: 'FontFaceSet', call: 'check load' },
  { on: 'Intl.DateTimeFormat', call: 'resolvedOptions' },
  { on: 'Date', call: 'getTimezoneOffset' },
  { on: 'Permissions', call: 'query' },
  { on: 'MediaDevices', call: 'enumerateDevices getSupportedConstraints' },
  { on: 'HTMLMediaElement', call: 'canPlayType' },
  { on: 'RTCPeerConnection', call: 'createOffer createDataChannel' },
  { on: 'SpeechSynthesis', call: 'getVoices' },
  { on: 'StorageManager', call: 'estimate' },
  { on: 'Document', get: 'visibilityState hidden', call: 'hasFocus' }
];
/** Listeners that tell how someone moves, types and looks. */
export const LISTENED = 'mousemove mousedown mouseup click pointermove pointerdown pointerup pointerrawupdate touchstart touchmove touchend wheel scroll keydown keyup keypress input paste copy focus blur visibilitychange pagehide devicemotion deviceorientation resize';

/** A frame hands on to the page around it. */
const HAND_ON_MS = 300;
/** After a document has arrived; the last pause repeats. */
const ASK_MS = [250, 500, 1000, 2000];
/** Per property: after so many reads they are counted on without asking who it was. */
const TRACED = 500;

/**
 * The page's side. Natives stay in place behind a Proxy, so errors, names and lengths are their own. There is no global to
 * find: Function.prototype.toString, itself one of the watched, gives the counts to who calls it with `secret`.
 */
export function readsScript(secret: string): string {
  return `(() => {
  const G = globalThis, secret = ${JSON.stringify(secret)};
  const apply = Reflect.apply, define = Object.defineProperty, own = Object.getOwnPropertyDescriptor, Err = Error, stringify = JSON.stringify, parse = JSON.parse, later = G.setTimeout;
  const counts = new Map(), seen = new Map();
  let busy = false;
  const count = (key, n) => counts.set(key, (counts.get(key) || 0) + n);
  const drain = () => { const out = []; for (const [key, n] of counts) { const at = key.indexOf('\\n'); out.push({ what: key.slice(0, at), by: key.slice(at + 1), n }); } counts.clear(); return out; };
  const note = what => {
    if (busy) return; busy = true;
    try {
      const total = (seen.get(what) || 0) + 1; seen.set(what, total);
      let by = '';
      if (total <= ${TRACED}) {
        const limit = Err.stackTraceLimit; Err.stackTraceLimit = 8;
        const lines = new Err().stack.split('\\n'); Err.stackTraceLimit = limit;
        for (let i = 3; i < lines.length; i++) { const found = /((?:https?|blob|data):[^\\s)]*?)(?::\\d+){1,2}\\)?$/.exec(lines[i]); if (found) { by = found[1].split(/[?#]/)[0].slice(0, 200); break; } }
      }
      count(what + '\\n' + by, 1);
    } finally { busy = false; }
  };
  const watch = (target, name, what) => { if (typeof target !== 'function') return target; return new Proxy(target, { apply(native, self, args) { note(what); return apply(native, self, args); } }); };
  for (const { on, get, call } of ${JSON.stringify(WATCHED)}) {
    let home = on === 'window' ? G : on.split('.').reduce((at, part) => at && at[part], G);
    if (!home) continue;
    if (on !== 'window') home = home.prototype;
    for (const name of (get || '').split(' ').filter(Boolean)) { const d = own(home, name); if (d && d.get && d.configurable) { d.get = watch(d.get, name, on + '.' + name); define(home, name, d); } }
    for (const name of (call || '').split(' ').filter(Boolean)) { const d = own(home, name); if (d && d.configurable && typeof d.value === 'function') { d.value = watch(d.value, name, on + '.' + name); define(home, name, d); } }
  }
  const listened = new Set(${JSON.stringify(LISTENED)}.split(' ')), add = own(EventTarget.prototype, 'addEventListener');
  add.value = new Proxy(add.value, { apply(native, self, args) { if (listened.has(args[0])) note('listen ' + args[0]); return apply(native, self, args); } });
  define(EventTarget.prototype, 'addEventListener', add);
  const shown = own(Function.prototype, 'toString'), empty = () => {};
  shown.value = new Proxy(shown.value, { apply(native, self, args) {
    if (args[0] !== secret) { note('Function.toString'); return apply(native, self, args); }
    if (args[1]) for (const { what, by, n } of parse(args[1])) count(what + '\\n' + by, n);
    return args[1] ? '' : stringify(drain());
  } });
  define(Function.prototype, 'toString', shown);
  if (G.document && G.parent !== G) { const handOn = () => { try { if (counts.size) G.parent.Function.prototype.toString.call(empty, secret, stringify(drain())); apply(later, G, [handOn, ${HAND_ON_MS}]); } catch { /* another origin */ } }; apply(later, G, [handOn, ${HAND_ON_MS}]); }
})();`;
}

type Reads = Array<{ what: string; by: string; n: number }>;

interface Watched { secret: string; script?: string; gone?: boolean; timer?: NodeJS.Timeout; asked: number }

export class ReadsWatch {
  private readonly on = new Map<string, Watched>();
  /** Collected per session, so that a chatty page does not make a row every time it is asked. */
  private readonly pending = new Map<string, Map<string, number>>();

  constructor(private readonly call: UpCall, private readonly report: (sid: string, reads: Reads) => void) {}

  has(sid: string): boolean { return this.on.has(sid); }

  /** From the next document on; a worker is paused at its first line and is watched at once. */
  install(sid: string, origin: string): void {
    if (this.on.has(sid)) return;
    const entry: Watched = { secret: randomBytes(12).toString('hex'), asked: 0 }, source = readsScript(entry.secret);
    this.on.set(sid, entry);
    if (origin !== 'page' && origin !== 'iframe') { void this.call('Runtime.evaluate', { expression: source, silent: true }, sid).catch(() => undefined); this.arrived(sid); return; }
    void this.call('Page.addScriptToEvaluateOnNewDocument', { source }, sid).then(({ identifier }) => {
      entry.script = identifier;
      if (entry.gone) void this.call('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sid).catch(() => undefined);
    }, () => undefined);
    if (origin === 'iframe') this.arrived(sid);
  }

  remove(sid: string): void {
    const entry = this.on.get(sid);
    if (!entry) return;
    this.forget(sid);
    entry.gone = true;
    if (entry.script) void this.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.script }, sid).catch(() => undefined);
  }

  /** A new document is there: it is asked soon, and then less and less often. */
  arrived(sid: string): void {
    const entry = this.on.get(sid);
    if (!entry) return;
    entry.asked = 0;
    this.next(sid, entry);
  }

  private next(sid: string, entry: Watched): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => { void this.ask(sid).then(() => { if (this.on.get(sid) === entry) { this.flush(sid); this.next(sid, entry); } }); }, ASK_MS[Math.min(entry.asked++, ASK_MS.length - 1)]).unref();
  }

  /** Fetches what was counted since the last time. */
  async ask(sid: string, timeoutMs?: number): Promise<void> {
    const entry = this.on.get(sid);
    if (!entry) return;
    const expression = `Function.prototype.toString.call(() => {}, ${JSON.stringify(entry.secret)})`;
    const answer = await this.call('Runtime.evaluate', { expression, returnByValue: true, silent: true }, sid, timeoutMs).catch(() => undefined) as { result?: { value?: string } } | undefined;
    let reads: Reads;
    try { reads = JSON.parse(answer?.result?.value ?? '') as Reads; } catch { return; } // a document from before it was turned on
    const all = this.pending.get(sid) ?? new Map<string, number>();
    for (const { what, by, n } of reads) all.set(`${what}\n${by}`, (all.get(`${what}\n${by}`) ?? 0) + n);
    this.pending.set(sid, all);
  }

  flush(sid: string): void {
    const all = this.pending.get(sid);
    if (!all?.size) return;
    this.pending.delete(sid);
    this.report(sid, [...all].map(([key, n]) => { const [what, by] = key.split('\n'); return { what, by, n }; }));
  }

  forget(sid: string): void { this.flush(sid); clearTimeout(this.on.get(sid)?.timer); this.on.delete(sid); }
}
