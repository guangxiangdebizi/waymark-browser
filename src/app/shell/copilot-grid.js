import {connect} from './copilot-channel.js';

const {t} = window.WaymarkI18n;
const grid = document.getElementById('grid');

function tile(tab, choices, take) {
  const article = document.createElement('article'), head = document.createElement('header');
  const selector = document.createElement('select'), hand = document.createElement('button');
  const img = new Image(), status = document.createElement('p');
  selector.setAttribute('aria-label',t('选择观看的标签页'));
  hand.textContent = t('接管此页');
  head.append(selector,hand);
  article.append(head,img,status);
  grid.append(article);
  let channel, current = tab, known;

  function render() {
    const items = choices(current);
    selector.replaceChildren(...items.map(item=>new Option(item.profile+' · #'+item.id+' '+item.title,
      item.id,false,current?.id===item.id)));
    if (!current) selector.prepend(new Option(t('暂无其他配置的标签页'),'',true,true));
    selector.disabled = !items.length;
  }
  function state(value) {
    const ready = value === 'live' || value === 'http';
    img.hidden = !ready;
    status.hidden = ready;
    hand.disabled = !ready;
    if (!ready) status.textContent = !current ? t('暂无其他配置的标签页') : value === 'closed' ?
      t('此标签页已关闭。请选择其他标签页。') : value === 'lost' ?
      t('连接已断开，请重新连接后核对页面。') : t('正在连接…');
  }
  function start() {
    state('idle');
    if (!current) return;
    channel = connect({pageId:current.id,mode:'view',img,meta,state});
    void channel.start();
  }
  function meta({tabs}) {
    const popup = known && tabs.find(item=>item.opener===current.id && !known.has(item.id));
    known = new Set(tabs.map(item=>item.id));
    if (!popup) return;
    channel.stop();
    current = popup;
    grid.dispatchEvent(new CustomEvent('selection',{detail:popup}));
    start();
  }
  selector.onchange = () => {
    const next = choices(current).find(item=>item.id===Number(selector.value));
    if (!next) return;
    channel?.stop();
    current = next;
    known = undefined;
    grid.dispatchEvent(new Event('selection'));
    start();
  };
  hand.onclick = () => take(current.id);
  return {current:()=>current,render,start,stop:()=>channel?.stop()};
}

export async function watch(count, pageId, take) {
  document.body.classList.add('watching');
  grid.dataset.count = count;
  const response = await fetch('/api/copilot/tabs',{cache:'no-store'});
  if (!response.ok) throw new Error('Unavailable');
  const list = await response.json();
  list.sort((a,b)=>Number(b.id===pageId)-Number(a.id===pageId));
  const tiles = [];
  const choices = current => list.filter(item => !tiles.some(other=>
    other.current()!==current && other.current()?.profile===item.profile));
  const render = event => {
    if (event?.detail && !list.some(item=>item.id===event.detail.id)) list.push(event.detail);
    tiles.forEach(item=>item.render());
  };
  const stop = () => tiles.forEach(item=>item.stop());
  const start = () => { stop(); if (!document.hidden) tiles.forEach(item=>item.start()); };
  function enter(id) {
    stop();
    grid.removeEventListener('selection',render);
    document.removeEventListener('visibilitychange',start);
    window.removeEventListener('pagehide',stop);
    window.removeEventListener('pageshow',resume);
    grid.replaceChildren();
    document.body.classList.remove('watching');
    take(id);
  }
  const resume = e => { if (e.persisted) start(); };
  for(let i=0;i<count;i++) tiles.push(tile(choices()[0],choices,enter));
  grid.addEventListener('selection',render);
  document.addEventListener('visibilitychange',start);
  window.addEventListener('pagehide',stop);
  window.addEventListener('pageshow',resume);
  render();
  start();
}
