import type { CDPSession, Page } from 'playwright-core';
import type { WindowPort, WindowRect } from '../core/ports.js';

export const layouts = ['grid', 'columns', 'cascade'] as const;
export type Layout = typeof layouts[number];

/** Both native work areas and CDP screen geometry are logical pixels. Never multiply by deviceScaleFactor. */
export function computeWindowBounds(count: number, layout: Layout, area: WindowRect): WindowRect[] {
  if (!Number.isInteger(count) || count < 0 || area.width < 1 || area.height < 1) throw new RangeError('Invalid window layout');
  const columns = layout === 'columns' ? count : Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / columns);
  const step = Math.min(32, Math.floor(Math.min(area.width, area.height) / Math.max(1, 3 * count)));
  return Array.from({length: count}, (_, i) => {
    if (layout === 'cascade') return { x: area.x + step*i, y: area.y + step*i,
      width: area.width - (count-1)*step, height: area.height - (count-1)*step };
    const col = i % columns, row = Math.floor(i / columns);
    const x = (n: number) => area.x + Math.floor(n * area.width / columns);
    const y = (n: number) => area.y + Math.floor(n * area.height / rows);
    return { x: x(col), y: y(row), width: x(col+1)-x(col), height: y(row+1)-y(row) };
  });
}

export function distribute(count: number, layout: Layout, areas: WindowRect[]) {
  if (!areas.length) return [];
  const screens = areas.map((area,i) => computeWindowBounds(Math.ceil((count-i)/areas.length), layout, area));
  return Array.from({length: count}, (_,i) => screens[i % areas.length][Math.floor(i / areas.length)]);
}

type Placement = { id: number; kind: 'external' | 'desktop'; place(bounds: WindowRect): Promise<WindowRect> };

/** Some window managers clamp small tiles. Fit the observed minima before retrying this display. */
function fit(area: WindowRect, minima: WindowRect[], columns: number): WindowRect[] | undefined {
  const rows = Math.ceil(minima.length/columns);
  const widths = Array<number>(columns).fill(1), heights = Array<number>(rows).fill(1);
  minima.forEach((box,i)=>{
    const col = i % columns, row = Math.floor(i/columns);
    widths[col] = Math.max(widths[col], box.width);
    heights[row] = Math.max(heights[row], box.height);
  });
  function edges(length: number, sizes: number[]) {
    let free = length - sizes.reduce((a,b)=>a+b,0);
    if (free < 0) return;
    const points=[0];
    sizes.forEach((n,i)=>{
      const extra=Math.floor(free/(sizes.length-i));
      free-=extra;
      points.push(points[i]+n+extra);
    });
    return points;
  }
  const xs=edges(area.width,widths), ys=edges(area.height,heights);
  if (!xs || !ys) return;
  return minima.map((_,i)=>{
    const x=i%columns, y=Math.floor(i/columns);
    return {x:area.x+xs[x],y:area.y+ys[y],width:xs[x+1]-xs[x],height:ys[y+1]-ys[y]};
  });
}

async function placeOne({id,kind,place}: Placement, requested: WindowRect) {
  try {
    const bounds = await place(requested);
    // At a scale of 1.5 a window ends on a whole pixel of the screen, which is not always a whole one here.
    const matched = (Object.keys(requested) as (keyof WindowRect)[]).every(k=>Math.abs(requested[k]-bounds[k])<=1);
    return { id, kind, requested, bounds, matched };
  } catch { return { id, kind, requested, matched:false }; }
}

async function tile(targets: Placement[], layout: Layout, areas: WindowRect[]) {
  const plan = distribute(targets.length,layout,areas);
  const windows = await Promise.all(targets.map((target,i)=>placeOne(target,plan[i])));
  if (layout==='cascade') return windows;
  for (const [index,area] of areas.entries()) {
    const group=windows.filter((_,i)=>i%areas.length===index);
    if (!group.some(w=>!w.matched && w.bounds)) continue;
    const minima=group.map(({bounds,requested})=>({...requested,
      width:bounds && bounds.width>requested.width?bounds.width:1,
      height:bounds && bounds.height>requested.height?bounds.height:1}));
    for(let cols=layout==='columns'?group.length:Math.ceil(Math.sqrt(group.length));cols>=1;cols--){
      const retry=fit(area,minima,cols);
      if (retry) {
        await Promise.all(retry.map(async (box,n)=>{
          const i=index+n*areas.length;
          windows[i]=await placeOne(targets[i],box);
        }));
        break;
      }
      if (layout==='columns') break;
    }
  }
  return windows;
}
const wait = () => new Promise(resolve => setTimeout(resolve, 40));

async function move(cdp: CDPSession, windowId: number, box: WindowRect) {
  const read = async () => (await cdp.send('Browser.getWindowBounds', {windowId})).bounds;
  let actual = await read();
  if (actual.windowState !== 'normal') {
    await cdp.send('Browser.setWindowBounds', {windowId, bounds:{windowState:'normal'}});
    for (let i=0; i<30 && actual.windowState!=='normal'; i++) { await wait(); actual=await read(); }
    if (actual.windowState!=='normal') throw new Error('Window did not restore');
  }
  const {x:left,y:top,width,height}=box;
  await cdp.send('Browser.setWindowBounds', {windowId, bounds:{left,top,width,height}});
  for(let i=0;i<10;i++) {
    actual=await read();
    if (actual.left===left && actual.top===top && actual.width===width && actual.height===height) break;
    await wait();
  }
  // The native origin and far edge may round independently on a fractional-scale display.
  const delta = [left-actual.left!,top-actual.top!,width-actual.width!,height-actual.height!];
  if (delta.some(Boolean) && delta.every(n=>Math.abs(n)<=1)) {
    await cdp.send('Browser.setWindowBounds',{windowId,bounds:{
      left:left+delta[0], top:top+delta[1], width:width+delta[2], height:height+delta[3]
    }});
    await wait();
    actual=await read();
  }
  return { x:actual.left!,y:actual.top!,width:actual.width!,height:actual.height! };
}

async function displays(cdp: CDPSession) {
  const {screenInfos}=await cdp.send('Emulation.getScreenInfos');
  return screenInfos.sort((a,b)=>Number(b.isPrimary)-Number(a.isPrimary)).map(s=>({
    x:s.availLeft, y:s.availTop, width:s.availWidth, height:s.availHeight
  }));
}

export async function arrangeWindows(pages: Page[], layout: Layout, native?: WindowPort) {
  const areas = native?.workAreas?.() ?? [];
  const targets: Placement[] = native?.place ? native.list().filter(({hidden})=>!hidden).map(({id})=>({
    id, kind:'desktop', place:bounds=>native.place!(id,bounds)
  })) : [];
  const engines = new Map<object,Set<number>>();
  const sessions: CDPSession[] = [];
  let skipped = 0;
  try {
    for (const page of pages) {
      try {
        const context = page.context(), engine = context.browser() ?? context;
        const cdp = await context.newCDPSession(page);
        sessions.push(cdp);
        const {windowId:id} = await cdp.send('Browser.getWindowForTarget');
        const seen = engines.get(engine) ?? new Set<number>();
        if (seen.has(id)) continue;
        engines.set(engine, seen.add(id));
        if (!areas.length) areas.push(...await displays(cdp));
        targets.push({ id, kind:'external', place:box=>move(cdp,id,box) });
      } catch { skipped++; }
    }
    const windows = await tile(targets,layout,areas);
    const arranged = windows.filter(item=>item.matched).length;
    return { layout, windows, arranged, skipped, complete: !skipped && !!arranged && arranged===windows.length,
      ...(skipped || !arranged || arranged< windows.length ? { next:'Check the returned bounds. Restore unsupported windows manually or use fewer windows.' } : {}) };
  } finally { await Promise.all(sessions.map(cdp=>cdp.detach().catch(()=>undefined))); }
}
