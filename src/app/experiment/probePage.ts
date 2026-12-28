/** The page of the test site: it looks at the browser as a site can, watches the input, and sends both on submit. */
export const PROBE_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Probe</title>
<style>body{font:16px sans-serif;margin:40px;height:1800px}form{margin-top:120px;width:420px}input,button{display:block;margin:24px 0;padding:10px;font:inherit}#name{width:320px}#go{margin-left:180px}</style>
<h1>Probe</h1><p>This page belongs to a Waymark experiment. It runs on this computer only.</p>
<form id="form"><label>Name <input id="name" autocomplete="off"></label><label><input type="checkbox" id="agree"> I agree</label><button id="go" type="submit">Send</button></form>
<output id="out"></output>
<script>
(() => {
  const events = [], started = performance.now(), round = n => Math.round(n * 100) / 100;
  let runtime = false;
  // Chrome 159 no longer reads a getter on error.stack for a DevTools client; it still formats the stack for one.
  Object.defineProperty(Error, 'prepareStackTrace', { configurable: true, value() { runtime = true; return ''; } }); console.debug(new Error('probe')); delete Error.prepareStackTrace;
  for (const type of ['pointermove', 'pointerdown', 'pointerup', 'click', 'keydown', 'keyup', 'wheel', 'focus', 'blur']) addEventListener(type, e => {
    const at = round(e.timeStamp - started), trusted = e.isTrusted ? 1 : 0;
    if (type === 'pointermove') for (const p of e.getCoalescedEvents().length ? e.getCoalescedEvents() : [e]) events.push([type, round(p.timeStamp - started), round(p.clientX), round(p.clientY), trusted]);
    else if (type.startsWith('key')) events.push([type, at, e.key, e.code, trusted]);
    else if ('clientX' in e) events.push([type, at, round(e.clientX), round(e.clientY), trusted, e.button, round(e.screenX - e.clientX), round(e.screenY - e.clientY)]);
    else events.push([type, at]);
  }, { capture: true, passive: true });
  const glName = () => { const gl = document.createElement('canvas').getContext('webgl'); if (!gl) return {}; const x = gl.getExtension('WEBGL_debug_renderer_info'); return { renderer: x && gl.getParameter(x.UNMASKED_RENDERER_WEBGL), getParameter: Function.prototype.toString.call(gl.getParameter) }; };
  const inWorker = () => new Promise(done => { const w = new Worker(URL.createObjectURL(new Blob(['postMessage({ua:navigator.userAgent,cores:navigator.hardwareConcurrency,languages:navigator.languages.join(),timezone:Intl.DateTimeFormat().resolvedOptions().timeZone})']))); w.onmessage = e => done(e.data); setTimeout(() => done({}), 3000); });
  const gpu = async () => { try { const a = await navigator.gpu?.requestAdapter(); return a ? a.info.vendor + ' ' + a.info.architecture : ''; } catch { return ''; } };
  const place = () => new Promise(done => { navigator.permissions.query({ name: 'geolocation' }).then(p => done(p.state), () => done('')); });
  const look = async () => {
    const intl = Intl.DateTimeFormat().resolvedOptions(), data = await navigator.userAgentData?.getHighEntropyValues(['platformVersion', 'architecture', 'bitness', 'uaFullVersion', 'fullVersionList']).catch(() => undefined);
    return {
      userAgent: navigator.userAgent, platform: navigator.platform, brands: data && data.brands.map(b => b.brand + ' ' + b.version).sort().join(), fullVersion: data && data.uaFullVersion, platformVersion: data && data.platformVersion,
      languages: navigator.languages.join(), timezone: intl.timeZone, locale: intl.locale, cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory, webdriver: navigator.webdriver, plugins: navigator.plugins.length,
      screen: screen.width + 'x' + screen.height, available: screen.availWidth + 'x' + screen.availHeight, dpr: devicePixelRatio, window: outerWidth + 'x' + outerHeight, viewport: innerWidth + 'x' + innerHeight, frame: (outerWidth - innerWidth) + 'x' + (outerHeight - innerHeight),
      ...glName(), webgpu: await gpu(), geolocation: await place(), notifications: typeof Notification === 'undefined' ? '' : Notification.permission, worker: await inWorker(), runtimeDomain: runtime, sync: 'credentials' in navigator
    };
  };
  const seen = look();
  window.probe = { events, seen };
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const at = performance.now() - started, body = JSON.stringify({ look: await seen, events, focused: document.hasFocus(), visible: document.visibilityState, value: document.getElementById('name').value, at });
    const answer = await fetch('/verify' + location.search, { method: 'POST', headers: { 'content-type': 'application/json' }, body }), said = await answer.json();
    document.getElementById('out').textContent = answer.ok ? 'Accepted' : said.error.code; document.title = answer.ok ? 'Accepted' : 'Refused';
  });
})();
</script></html>`;

/** A check as sites show it, for the factor that says who tries it first. It cannot be solved and leads nowhere. */
export const WALL_PAGE = `<!doctype html><meta charset="utf-8"><title>Security check</title><body><div class="captcha" style="width:300px;height:120px;border:1px solid"><p>Verify you are human</p><button>Start</button></div></body>`;

/** Targets to click, one after another, for a person: the ways between them are kept. */
// i18n-ignore: a page of the test site, in both languages at once.
export const RECORD_PAGE = `<!doctype html><meta charset="utf-8"><title>Record</title><style>body{font:16px sans-serif;margin:24px;height:90vh}#t{position:absolute;width:44px;height:44px;border-radius:22px;border:0;background:#c33}</style>
<p id="say">Click the dot, thirty times, as you usually would. / 像平时那样点圆点，共 30 次。</p><button id="t" aria-label="target"></button><script>
const all=[]; let points=[]; const t=document.getElementById('t'); const move=()=>{t.style.left=Math.random()*(innerWidth-60)+'px';t.style.top=60+Math.random()*(innerHeight-130)+'px';}; move();
let last=0; addEventListener('pointermove',e=>{if(!e.isTrusted||e.pointerType!=='mouse')return;for(const p of e.getCoalescedEvents().length?e.getCoalescedEvents():[e]){points.push({x:p.clientX,y:p.clientY,dt:points.length?Math.min(200,p.timeStamp-last):0});last=p.timeStamp;}},{passive:true});
t.onclick=async e=>{if(!e.isTrusted)return;all.push({points});points=[];if(all.length<30){move();return;}t.remove();await fetch('/recorded',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(all)});document.getElementById('say').textContent='Saved. You can close this page. / 已保存，可以关闭。';};</script>`;
