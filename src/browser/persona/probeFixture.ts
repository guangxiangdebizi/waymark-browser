import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

export interface ProbeFixtureOptions {
  /** Cross-port iframe host selection: auto tries localhost (true OOPIF) then 127.0.0.1 + Origin-Agent-Cluster. */
  frameHost?: 'auto' | 'localhost' | '127.0.0.1';
  /** Optional regression hook: override the language array reported by the Dedicated Worker. */
  tamperWorkerLanguages?: string[];
  /** Optional regression hook: inject extra JS inside the main document after setup. */
  extraMainScript?: string;
}

export interface FixtureRequestLog {
  server: 'main' | 'frame';
  path: string;
  host: string;
  userAgent?: string;
  acceptLanguage?: string;
  serviceRegistration?: boolean;
  /** Every header of the request, client hints included. */
  headers?: Record<string, string | string[] | undefined>;
}

export interface ProbeFixtureHandle {
  mainPort: number;
  framePort: number;
  mainOrigin: string;
  frameOrigin: string;
  mainUrl: string;
  storageUrl: string;
  requests: FixtureRequestLog[];
  close(): Promise<void>;
}

/** Every high-entropy value of Chrome 159; tests/issue_144_native.test.ts finds the next one Chrome adds. */
export const HIGH_ENTROPY_HINTS = ['architecture', 'bitness', 'brands', 'formFactors', 'fullVersionList', 'mobile', 'model', 'platform', 'platformVersion', 'uaFullVersion', 'wow64'] as const;
/** The request headers that carry them, asked for by the fixture's pages. */
export const CLIENT_HINT_HEADERS = [
  'Sec-CH-UA', 'Sec-CH-UA-Arch', 'Sec-CH-UA-Bitness', 'Sec-CH-UA-Form-Factors', 'Sec-CH-UA-Full-Version', 'Sec-CH-UA-Full-Version-List',
  'Sec-CH-UA-Mobile', 'Sec-CH-UA-Model', 'Sec-CH-UA-Platform', 'Sec-CH-UA-Platform-Version', 'Sec-CH-UA-WoW64'
] as const;

const COLLECT_ENV_JS = `
async function collectEnv() {
  let uaData = null;
  if (typeof navigator !== 'undefined' && navigator.userAgentData) {
    try {
      const high = await navigator.userAgentData.getHighEntropyValues(${JSON.stringify(HIGH_ENTROPY_HINTS)});
      uaData = {
        brands: Array.isArray(navigator.userAgentData.brands) ? navigator.userAgentData.brands.map(b => ({ brand: b.brand, version: b.version })) : [],
        mobile: Boolean(navigator.userAgentData.mobile),
        platform: navigator.userAgentData.platform || null,
        highEntropy: high
      };
    } catch (err) {
      uaData = { error: String(err) };
    }
  }
  let webgl = null;
  let webgpu = null;
  try {
    const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(8, 8) : document.createElement('canvas');
    const gl = canvas.getContext('webgl');
    const info = gl && gl.getExtension('WEBGL_debug_renderer_info');
    if (info) webgl = { vendor: gl.getParameter(info.UNMASKED_VENDOR_WEBGL), renderer: gl.getParameter(info.UNMASKED_RENDERER_WEBGL) };
  } catch {}
  try {
    const adapter = navigator.gpu && await Promise.race([navigator.gpu.requestAdapter(), new Promise(r => setTimeout(r, 6000))]);
    if (adapter && adapter.info) webgpu = { vendor: adapter.info.vendor, architecture: adapter.info.architecture };
  } catch {}
  const hasScreen = typeof screen === 'object' && screen !== null, net = navigator.connection;
  const media = typeof matchMedia === 'function' ? Object.fromEntries([['pointer', 'coarse'], ['any-pointer', 'fine'], ['hover', 'none'], ['any-hover', 'hover']]
    .map(([name, value]) => [name + ' ' + value, matchMedia('(' + name + ': ' + value + ')').matches])) : null;
  const dpr = typeof devicePixelRatio === 'number' ? devicePixelRatio : null;
  let dprMatches = null;
  let dprExceedsMatches = null;
  if (typeof matchMedia === 'function' && dpr !== null) {
    dprMatches = matchMedia('(resolution: ' + dpr + 'dppx)').matches;
    dprExceedsMatches = matchMedia('(min-resolution: ' + (dpr + 1) + 'dppx)').matches;
  }
  return {
    origin: typeof location !== 'undefined' ? location.origin : null,
    originAgentCluster: typeof originAgentCluster === 'boolean' ? originAgentCluster : null,
    ua: navigator.userAgent,
    platform: navigator.platform,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: 'deviceMemory' in navigator ? navigator.deviceMemory : null,
    language: navigator.language,
    languages: Array.isArray(navigator.languages) ? [...navigator.languages] : [],
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    webdriver: navigator.webdriver,
    maxTouchPoints: navigator.maxTouchPoints,
    media,
    orientation: hasScreen && screen.orientation ? screen.orientation.type : null,
    connection: net ? { type: net.type, effectiveType: net.effectiveType } : null,
    uaData,
    webgl,
    webgpu,
    window: typeof outerWidth === 'number' ? { width: outerWidth, height: outerHeight } : null,
    screen: hasScreen ? {
      width: screen.width,
      height: screen.height,
      availWidth: screen.availWidth,
      availHeight: screen.availHeight,
      colorDepth: screen.colorDepth
    } : null,
    dpr,
    matchMedia: { dprMatches, dprExceedsMatches }
  };
}`;

function workerScript(tamperLanguages?: string[]): string {
  const override = tamperLanguages
    ? `const data = await collectEnv(); data.languages = ${JSON.stringify(tamperLanguages)}; data.language = data.languages[0] || ''; postMessage(data);`
    : 'postMessage(await collectEnv());';
  return `${COLLECT_ENV_JS}\nonmessage = async () => {\n  try {\n    ${override}\n  } catch (err) {\n    postMessage({ error: String(err) });\n  }\n};\n`;
}

const SHARED_WORKER_JS = `${COLLECT_ENV_JS}
onconnect = async event => { try { event.ports[0].postMessage(await collectEnv()); } catch (err) { event.ports[0].postMessage({ error: String(err) }); } };`;

function frameHtml(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Waymark Probe OOPIF</title></head>
<body><p id="oopif-marker">probe-oopif</p>
<script>${COLLECT_ENV_JS}
window.addEventListener('message', async (ev) => {
  if (ev.data === 'waymark-probe-collect') {
    const data = await collectEnv();
    parent.postMessage({ type: 'waymark-probe-frame', data }, '*');
  }
});
</script></body></html>`;
}

function storageHtml(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Waymark Storage Probe</title></head>
<body><p id="storage-marker">probe-storage</p></body></html>`;
}

const PROBE_MAIN_COLLECTORS_JS = `
  let prepareStackTraceHits = 0;
  const v8StackSupported = typeof Error.captureStackTrace === 'function';
  if (v8StackSupported) {
    const prevPrepare = Error.prepareStackTrace;
    Error.prepareStackTrace = function (err, stack) {
      prepareStackTraceHits += 1;
      return prevPrepare ? prevPrepare(err, stack) : String(err);
    };
  }
  function collectCanvas() {
    const canvas = document.getElementById('probe-canvas');
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#f0f4f8';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#1c7ed6';
    ctx.fillRect(10, 10, 80, 32);
    ctx.fillStyle = '#111111';
    ctx.font = '14px sans-serif';
    ctx.fillText('Waymark Probe 0.27', 16, 48);
    const first = canvas.toDataURL('image/png');
    const second = canvas.toDataURL('image/png');
    return { first, second, equal: first === second, length: first.length };
  }
  /** Interfaces only a computer's Chrome has, and whether a motion sensor says anything (#181). */
  async function collectPhone() {
    const has = {
      hid: 'hid' in navigator, EyeDropper: 'EyeDropper' in window, queryLocalFonts: 'queryLocalFonts' in window,
      getDisplayMedia: Boolean(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia), documentPictureInPicture: 'documentPictureInPicture' in window,
      registerProtocolHandler: 'registerProtocolHandler' in navigator, PressureObserver: 'PressureObserver' in window, LanguageModel: 'LanguageModel' in window,
      setAppBadge: 'setAppBadge' in navigator, launchQueue: 'launchQueue' in window, windowControlsOverlay: 'windowControlsOverlay' in navigator
    };
    let notification = false;
    try { if (typeof Notification === 'function') { new Notification('').close(); notification = true; } } catch {}
    const gravity = await new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), 1500);
      addEventListener('devicemotion', event => {
        const at = event.accelerationIncludingGravity;
        if (at && at.z !== null) { clearTimeout(timer); resolve([at.x, at.y, at.z]); }
      });
    });
    return {
      desktopOnly: [...Object.keys(has).filter(name => has[name]), ...(notification ? ['new Notification()'] : [])],
      missing: [['contacts', 'contacts' in navigator], ['NDEFReader', 'NDEFReader' in window], ['share', 'share' in navigator]].filter(item => !item[1]).map(item => item[0]),
      orientationEvent: 'orientation' in window, gravity
    };
  }
  function collectRect() {
    const el = document.getElementById('probe-rect');
    const b = el.getBoundingClientRect();
    const list = el.getClientRects();
    const c = list.length > 0 ? list[0] : null;
    return {
      bounding: { x: b.x, y: b.y, width: b.width, height: b.height },
      firstClient: c ? { x: c.x, y: c.y, width: c.width, height: c.height } : null,
      clientCount: list.length
    };
  }
  function collectWmGlobals() {
    const isWm = k => typeof k === 'string' && k.toLowerCase().startsWith('__wm');
    const winProps = Object.getOwnPropertyNames(window).filter(isWm);
    const winSyms = Object.getOwnPropertySymbols(window).map(s => String(s.description || '')).filter(isWm);
    const toStrProps = Object.getOwnPropertyNames(Function.prototype.toString).filter(isWm);
    const navProps = typeof Navigator !== 'undefined' ? Object.getOwnPropertyNames(Navigator.prototype).filter(isWm) : [];
    return { window: winProps, windowSymbols: winSyms, functionToString: toStrProps, navigatorPrototype: navProps };
  }
  function collectWorker() {
    if (typeof Worker === 'undefined') return Promise.resolve({ unavailable: true, error: 'Worker API unavailable' });
    return new Promise(resolve => {
      let settled = false;
      const worker = new Worker('/worker.js');
      const finish = val => { if (settled) return; settled = true; clearTimeout(timer); worker.terminate(); resolve(val); };
      const timer = setTimeout(() => finish({ error: 'Worker timed out' }), 8000);
      worker.onmessage = ev => finish(ev.data);
      worker.onerror = ev => finish({ error: String(ev.message || 'Worker error') });
      worker.postMessage('collect');
    });
  }`;

/** Natives a persona could be tempted to replace: a page compares how each prints, and whether it became constructible (#144). */
const PROBE_NATIVES_JS = `
  function collectNatives() {
    const getter = (owner, name) => { const d = owner && Object.getOwnPropertyDescriptor(owner, name); return d && [name, d.get, 'get ' + name]; };
    const method = (owner, name) => owner && typeof owner[name] === 'function' && [name, owner[name], name];
    const list = [
      ...['platform', 'hardwareConcurrency', 'deviceMemory', 'maxTouchPoints', 'languages', 'language', 'webdriver', 'userAgent'].map(name => getter(Navigator.prototype, name)),
      ...['width', 'height', 'availWidth', 'availHeight', 'colorDepth', 'pixelDepth'].map(name => getter(Screen.prototype, name)),
      ...['devicePixelRatio', 'screenX', 'screenY', 'screenLeft', 'screenTop', 'outerWidth', 'outerHeight'].map(name => getter(window, name) || getter(Window.prototype, name)),
      method(window, 'matchMedia'), method(Function.prototype, 'toString'), method(Intl.DateTimeFormat.prototype, 'resolvedOptions'),
      method(HTMLCanvasElement.prototype, 'toDataURL'), method(Element.prototype, 'getBoundingClientRect'),
      ...(typeof WebGLRenderingContext === 'function' ? [method(WebGLRenderingContext.prototype, 'getParameter')] : []),
      ...(typeof WebGL2RenderingContext === 'function' ? [method(WebGL2RenderingContext.prototype, 'getParameter')] : [])
    ].filter(Boolean);
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const print = frame.contentWindow.Function.prototype.toString;
    const replaced = list.filter(([, fn, text]) => typeof fn !== 'function' || print.call(fn) !== 'function ' + text + '() { [native code] }' || 'prototype' in fn).map(([name]) => name);
    frame.remove();
    return { checked: list.length, replaced };
  }
  async function collectService() {
    if (!navigator.serviceWorker) return { unavailable: true, error: 'Service workers unavailable' };
    let registration, timer;
    const channel = new MessageChannel();
    try {
      registration = await navigator.serviceWorker.register('/probe-service.js', {scope:'/probe-temp/'});
      const worker = registration.active || registration.waiting || registration.installing;
      if (!worker) return { unavailable: true, error: 'No service worker started' };
      return await new Promise(resolve => {
        timer = setTimeout(() => resolve({ error: 'Service worker timed out' }), 8000);
        channel.port1.onmessage = event => resolve(event.data);
        worker.postMessage('read', [channel.port2]);
      });
    } catch (err) { return { unavailable: true, error: String(err) }; }
    finally {
      clearTimeout(timer);
      channel.port1.close();
      if (registration) await registration.unregister().catch(() => {});
    }
  }
  function collectSharedWorker() {
    if (typeof SharedWorker === 'undefined') return Promise.resolve({ unavailable: true, error: 'SharedWorker API unavailable' });
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve({ error: 'SharedWorker timed out' }), 8000);
      const worker = new SharedWorker('/shared.js');
      worker.onerror = () => { clearTimeout(timer); resolve({ error: 'SharedWorker error' }); };
      worker.port.onmessage = ev => { clearTimeout(timer); resolve(ev.data); };
    });
  }`;

const PROBE_FRAME_WEBRTC_JS = `
  async function chooseFrameOrigin(mode, port) {
    if (mode === '127.0.0.1') return 'http://127.0.0.1:' + port;
    if (mode === 'localhost') return 'http://localhost:' + port;
    try {
      const res = await fetch('http://localhost:' + port + '/ping', { mode: 'cors' });
      if (res.ok) return 'http://localhost:' + port;
    } catch {}
    return 'http://127.0.0.1:' + port;
  }
  async function collectFrame(mode, port) {
    const slot = document.getElementById('frame-slot');
    slot.innerHTML = '';
    const origin = await chooseFrameOrigin(mode, port);
    const iframe = document.createElement('iframe');
    iframe.src = origin + '/frame';
    slot.appendChild(iframe);
    return await new Promise(resolve => {
      let settled = false;
      let poll = null;
      const finish = val => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (poll) clearInterval(poll);
        window.removeEventListener('message', onMsg);
        resolve(val);
      };
      const onMsg = ev => {
        if (ev.data && ev.data.type === 'waymark-probe-frame') {
          let crossOrigin = false;
          try { void iframe.contentWindow.document; crossOrigin = false; } catch { crossOrigin = true; }
          finish({ ...ev.data.data, crossOrigin, targetOrigin: origin });
        }
      };
      window.addEventListener('message', onMsg);
      const ask = () => { try { iframe.contentWindow && iframe.contentWindow.postMessage('waymark-probe-collect', '*'); } catch {} };
      iframe.addEventListener('load', ask);
      poll = setInterval(ask, 120);
      const timer = setTimeout(() => finish({ unavailable: true, error: 'Cross-port OOPIF did not respond', targetOrigin: origin }), 8000);
    });
  }
  async function collectWebRtc() {
    if (typeof RTCPeerConnection === 'undefined') return { supported: false, candidates: [] };
    const pc = new RTCPeerConnection({ iceServers: [] });
    const candidates = [];
    return await new Promise(resolve => {
      let done = false;
      const finish = () => { if (done) return; done = true; clearTimeout(timer); try { pc.close(); } catch {} resolve({ supported: true, candidates }); };
      const timer = setTimeout(finish, 800);
      pc.onicecandidate = ev => {
        if (ev.candidate && ev.candidate.candidate) candidates.push(ev.candidate.candidate);
        else if (!ev.candidate) finish();
      };
      pc.createDataChannel('probe');
      pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(() => finish());
    });
  }
  function triggerStackProbe() {
    const err = new Error('waymark-stack-probe');
    console.debug(err);
    return prepareStackTraceHits;
  }`;

function mainHtml(framePort: number, frameHost: 'auto' | 'localhost' | '127.0.0.1', extraScript?: string): string {
  const mode = JSON.stringify(frameHost);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Waymark Fingerprint Probe</title>
<style>
  body { font-family: sans-serif; margin: 16px; }
  #probe-rect { display: inline-block; width: 123.4px; height: 45.6px; margin: 7px; padding: 3px; border: 1px solid #444; }
</style>
</head><body>
<h1>Waymark Offline Fingerprint Probe</h1>
<button id="probe-btn" type="button">Probe Ready</button>
<canvas id="probe-canvas" width="240" height="60"></canvas>
<div id="probe-rect">Waymark Rect Probe</div>
<div id="frame-slot"></div>
<script>
(() => {
${PROBE_MAIN_COLLECTORS_JS}
${COLLECT_ENV_JS}
${PROBE_NATIVES_JS}
${PROBE_FRAME_WEBRTC_JS}
  window.probeHarness = {
    collectMain: collectEnv,
    collectWorker,
    collectSharedWorker,
    collectService,
    collectNatives,
    collectFrame: () => collectFrame(${mode}, ${framePort}),
    collectCanvas,
    collectRect,
    collectPhone,
    collectWmGlobals,
    collectWebRtc,
    triggerStackProbe,
    getStackProbe: () => ({ supported: v8StackSupported, hits: prepareStackTraceHits })
  };
})();
</script>
${extraScript ? `<script>${extraScript}</script>` : ''}
</body></html>`;
}

function trackSockets(server: Server): Set<Socket> {
  const sockets = new Set<Socket>();
  server.on('connection', sock => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  return sockets;
}

function closeServer(server: Server, sockets: Set<Socket>): Promise<void> {
  for (const sock of sockets) { try { sock.destroy(); } catch { /* ignore */ } }
  return new Promise(resolve => server.close(() => resolve()));
}

function sendBody(res: ServerResponse, body: string, contentType: string, headers: Record<string, string> = {}): void {
  res.writeHead(200, { 'content-type': `${contentType}; charset=utf-8`, 'cache-control': 'no-store', ...headers });
  res.end(body);
}

/**
 * Start a dual-port offline loopback HTTP fixture on 127.0.0.1:0 + 127.0.0.1:0 (#98).
 * Zero external requests: CSP restricts all subresources to loopback.
 */
export async function startProbeFixture(options: ProbeFixtureOptions = {}): Promise<ProbeFixtureHandle> {
  const requests: FixtureRequestLog[] = [];
  const log = (server: 'main' | 'frame', req: IncomingMessage) => {
    requests.push({
      server,
      path: req.url ?? '/',
      host: String(req.headers.host ?? ''),
      userAgent: req.headers['user-agent'],
      acceptLanguage: req.headers['accept-language'],
      serviceRegistration: req.headers['service-worker'] === 'script' || req.headers['sec-fetch-dest'] === 'serviceworker',
      headers: req.headers
    });
  };

  const frameServer = createServer((req, res) => {
    log('frame', req);
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (path === '/ping') {
      sendBody(res, 'ok', 'text/plain', { 'access-control-allow-origin': '*' });
      return;
    }
    sendBody(res, frameHtml(), 'text/html', {
      'origin-agent-cluster': '?1',
      'access-control-allow-origin': '*',
      'content-security-policy': "default-src 'self' 'unsafe-inline'"
    });
  });
  const frameSockets = trackSockets(frameServer);
  await new Promise<void>((resolve, reject) => {
    frameServer.once('error', reject);
    frameServer.listen(0, '127.0.0.1', () => resolve());
  });
  const framePort = (frameServer.address() as { port: number }).port;
  const frameHost = options.frameHost ?? 'auto';
  const mainPage = mainHtml(framePort, frameHost, options.extraMainScript);
  const workerBody = workerScript(options.tamperWorkerLanguages);
  const storagePage = storageHtml();

  const mainServer = createServer((req, res) => {
    log('main', req);
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (path === '/shared.js') { sendBody(res, SHARED_WORKER_JS, 'text/javascript'); return; }
    if (path === '/probe-service.js') {
      sendBody(res, `${COLLECT_ENV_JS}\nself.onmessage = e => e.waitUntil(collectEnv().catch(err => ({ error: String(err) })).then(data => e.ports[0].postMessage(data)));`, 'text/javascript');
      return;
    }
    if (path === '/worker.js') { sendBody(res, workerBody, 'text/javascript'); return; }
    if (path === '/storage') { sendBody(res, storagePage, 'text/html'); return; }
    sendBody(res, mainPage, 'text/html', {
      'accept-ch': CLIENT_HINT_HEADERS.join(', '),
      'content-security-policy': "default-src 'self' 'unsafe-inline'; worker-src 'self'; frame-src http://127.0.0.1:* http://localhost:*; connect-src 'self' http://127.0.0.1:* http://localhost:*"
    });
  });
  const mainSockets = trackSockets(mainServer);
  await new Promise<void>((resolve, reject) => {
    mainServer.once('error', reject);
    mainServer.listen(0, '127.0.0.1', () => resolve());
  });
  const mainPort = (mainServer.address() as { port: number }).port;
  const mainOrigin = `http://127.0.0.1:${mainPort}`;
  const frameOrigin = `${frameHost === '127.0.0.1' ? 'http://127.0.0.1' : 'http://localhost'}:${framePort}`;

  return {
    mainPort,
    framePort,
    mainOrigin,
    frameOrigin,
    mainUrl: `${mainOrigin}/`,
    storageUrl: `${mainOrigin}/storage`,
    requests,
    async close() {
      await Promise.all([closeServer(mainServer, mainSockets), closeServer(frameServer, frameSockets)]);
    }
  };
}
