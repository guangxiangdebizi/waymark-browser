import {connect} from './copilot-channel.js';
import {bindInput} from './copilot-input.js';
import {watch} from './copilot-grid.js';

const {t} = window.WaymarkI18n;
const el = id => document.getElementById(id);
let pageId = Number(document.body.dataset.page);
const img = el('screen'), pill = el('pill'), retry = el('retry');
let helpId, online = false, channel, reset, takeover = false;
const params = new URLSearchParams(location.search);
const parents = (params.get('from') || '').split(',').map(Number).filter(id=>Number.isSafeInteger(id) && id>0);
let known, lastTabs;

function visit(id,from=[]) {
  const url = new URL(location.href);
  url.pathname = '/copilot/' + id;
  if (from.length) url.searchParams.set('from',from.slice(-16).join(','));
  else url.searchParams.delete('from');
  location.assign(url);
}

el('back').hidden = !parents.length;
el('back').onclick = () => visit(parents.at(-1),parents.slice(0,-1));
el('tabs').onchange = event => visit(Number(event.target.value));

function tabs(list) {
  const key = JSON.stringify(list);
  if (key === lastTabs) return;
  lastTabs = key;
  const popup = known && list.find(tab=>tab.opener === pageId && !known.has(tab.id));
  known = new Set(list.map(tab=>tab.id));
  if (popup) { visit(popup.id,[...parents,pageId]); return; }
  el('tabs').replaceChildren(...list.map(tab=>new Option('#'+tab.id+' · '+tab.title,tab.id,false,tab.id===pageId)));
}

function hold(held) {
  if (el('hand').getAttribute('aria-pressed') === String(held)) return;
  el('hand').setAttribute('aria-pressed',String(held));
  el('hand').textContent = held ? t('交还控制') : t('接管此页');
}

function meta(m) {
  tabs(m.tabs);
  hold(m.held);
  if (m.title) document.title = m.title;
  el('urlBox').textContent = m.url;
  el('engineBadge').textContent = m.layout ? m.layout.model + ' · ' + m.input :
    (m.engine || 'chrome').toUpperCase() + (m.profile ? ' (' + m.profile + ')' : '');
  helpId = m.help?.id;
  el('helpReason').textContent = m.help?.reason || t('需要您协助登录或验证');
  el('helpBanner').classList.toggle('show', Boolean(helpId));
}

function state(value) {
  document.body.classList.toggle('offline',value==='lost'||value==='closed');
  if (value === 'live' || value === 'http') {
    if (online) return;
    el('hand').disabled = false;
    pill.textContent = value === 'http' ? t('兼容模式') : t('实时画面 · 拖动时同步操作');
    online = true;
    if (takeover) { takeover = false; void claim(true); }
    return;
  }
  if (online) reset();
  online = false;
  el('hand').disabled = true;
  hold(false);
  retry.hidden = value === 'idle';
  pill.textContent = retry.hidden ? t('正在连接…') : t('连接已断开，请重新连接后核对页面。');
  if (value === 'closed') {
    retry.hidden = true;
    pill.textContent = t('此标签页已关闭。请选择其他标签页。');
  }
}

async function claim(held) {
  const result = await channel.act({kind:'human.hold',held}).catch(()=>null);
  if (!result?.ok) pill.textContent = t('传输中断，操作可能已生效。请先检查画面。');
}
el('hand').onclick = () => claim(el('hand').getAttribute('aria-pressed') !== 'true');
/** Where the console sent the person from (#230). Only a place inside the console: the address could come from anywhere. */
const home = /^#\/[\w/?=&%.+-]*$/.test(params.get('back') || '') ? '/home' + params.get('back') : '';
el('home').hidden = !home;
if (home) el('home').href = home;
async function answer(verb, body) {
  if (!helpId) return;
  const response = await fetch('/api/human-help/' + encodeURIComponent(helpId) + '/' + verb, {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)
  }).catch(()=>null);
  if (!response?.ok) { pill.textContent = t('传输中断，操作可能已生效。请先检查画面。'); return; }
  await claim(false);
  if (home) location.assign(home); else void channel.pullMeta();
}
el('resolveBtn').onclick = () => answer('resolve',{note:'completed via co-pilot'});
el('cancelBtn').onclick = () => answer('cancel',{});
function single(id) {
  if (id) {
    pageId = id;
    takeover = true;
    const url = new URL(location.href);
    url.pathname = '/copilot/' + id;
    url.searchParams.delete('watch');
    history.replaceState(null,'',url);
    el('layout').value = '0';
  }
  channel = connect({pageId, mode:'control', img, meta, state, hold});
  reset = bindInput({img, pill, keytrap:el('keytrap'), quickText:el('quickText'), ...channel});
  retry.onclick = channel.start;
  document.addEventListener('visibilitychange', channel.start);
  window.addEventListener('pagehide', channel.stop);
  window.addEventListener('pageshow', e => { if (e.persisted) void channel.start(); });
  void channel.start();
}

el('layout').onchange = event => {
  const url = new URL(location.href);
  url.searchParams.delete('from');
  url.searchParams.set('watch',event.target.value);
  location.assign(url);
};
const count = Number(params.get('watch'));
if ([1,2,4].includes(count)) {
  el('layout').value = String(count);
  watch(count,pageId,single).catch(()=>{
    document.body.classList.remove('watching');
    state('lost');
    retry.onclick = () => location.reload();
  });
} else single();
