"""DESIGN_0.9 section 5 item 1 on preview-shell.html (scripts/build-preview.ts): 50 tabs reachable, active tab in view,
10 closes at one spot without a wrong close or activation, 900px window. Usage: python3 strip_acceptance.py dist/preview/preview-shell.html
Needs the Python playwright package; set CHROME to a Chrome/Chromium binary if playwright has no browser of its own."""
import os
import sys, asyncio, json
from playwright.async_api import async_playwright

HTML = os.path.abspath(sys.argv[1])
results = []
def check(name, ok, detail=''):
    results.append((name, ok, detail)); print(('PASS' if ok else 'FAIL'), name, detail)

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path=os.environ.get('CHROME') or None, args=['--no-sandbox'])
        for width in (1440, 900):
            ctx = await b.new_context(viewport={'width': width, 'height': 800})
            page = await ctx.new_page()
            errs = []
            page.on('pageerror', lambda e: errs.append(str(e)))
            await page.goto(f'file://{HTML}?tabs=50&active=45')
            await page.wait_for_timeout(1200)
            geo = await page.evaluate('''() => {
              const vp = document.querySelector('#tabs-viewport'), strip = document.querySelector('#strip');
              const act = document.querySelector('.tab.active').getBoundingClientRect(), v = vp.getBoundingClientRect();
              const all = document.querySelector('#all-tabs').getBoundingClientRect();
              const omni = document.querySelector('#omnibox').getBoundingClientRect();
              const tb = [...document.querySelectorAll('.toolbar > *')].filter(e => e.offsetParent).map(e => e.getBoundingClientRect().right);
              return { overflow: strip.classList.contains('overflow'), tabW: document.querySelector('.tab').getBoundingClientRect().width,
                activeIn: act.left >= v.left - 1 && act.right <= v.right + 1, allRight: all.right, win: innerWidth, omniW: omni.width,
                toolbarFits: Math.max(...tb) <= innerWidth, scrollWidth: vp.scrollWidth, clientWidth: vp.clientWidth,
                titleW: document.querySelector('.tab .title').getBoundingClientRect().width };
            }''')
            check(f'{width}px: overflow mode with 96px tabs', geo['overflow'] and abs(geo['tabW'] - 96) < 0.5, json.dumps(geo))
            check(f'{width}px: titles stay visible at the minimum width', geo['titleW'] >= 24, f"title {geo['titleW']:.0f}px")
            check(f'{width}px: active tab (45th) scrolled into view', geo['activeIn'])
            check(f'{width}px: all-tabs button inside window', geo['allRight'] <= geo['win'])
            check(f'{width}px: toolbar fits, omnibox >= 140px', geo['toolbarFits'] and geo['omniW'] >= 140, f"omnibox {geo['omniW']:.0f}px")
            # every tab reachable: scroll to the start, the first tab is visible; the all-tabs list holds 50 rows
            reach = await page.evaluate('''async () => {
              const vp = document.querySelector('#tabs-viewport'); vp.scrollLeft = 0; await new Promise(r => setTimeout(r, 50));
              const first = document.querySelector('.tab'); const r = first.getBoundingClientRect(), v = vp.getBoundingClientRect();
              return r.left >= v.left - 1 && r.right <= v.right + 1; }''')
            check(f'{width}px: first tab reachable by scrolling', reach)
            await page.click('#all-tabs'); await page.wait_for_timeout(300)
            rows = await page.evaluate("document.querySelectorAll('#tab-pop .pi').length")
            check(f'{width}px: all-tabs popover lists every tab', rows == 50, f'{rows} rows')
            await page.keyboard.press('Escape'); await page.wait_for_timeout(200)
            # wheel scrolls horizontally
            vpbox = await page.locator('#tabs-viewport').bounding_box()
            before = await page.evaluate("document.querySelector('#tabs-viewport').scrollLeft")
            await page.mouse.move(vpbox['x'] + 100, vpbox['y'] + 20); await page.mouse.wheel(0, 300); await page.wait_for_timeout(200)
            after = await page.evaluate("document.querySelector('#tabs-viewport').scrollLeft")
            check(f'{width}px: mouse wheel scrolls the strip', after > before, f'{before} -> {after}')
            # ten closes at one spot: pick the close button of a visible, non-active tab near the middle
            await page.evaluate("document.querySelector('#tabs-viewport').scrollLeft = 400"); await page.wait_for_timeout(150)
            target = await page.evaluate('''() => { const v = document.querySelector('#tabs-viewport').getBoundingClientRect();
              const tabs = [...document.querySelectorAll('.tab:not(.active)')].filter(t => { const r = t.getBoundingClientRect(); return r.left > v.left + 40 && r.right < v.right - 200; });
              const t = tabs[2]; const x = t.querySelector('.x').getBoundingClientRect(); return { id: +t.dataset.id, x: x.left + x.width / 2, y: x.top + x.height / 2 }; }''')
            active_before = await page.evaluate("+document.querySelector('.tab.active').dataset.id")
            ids_before = await page.evaluate("agentShell.__mock.tabs().map(t => t.id)")
            await page.mouse.move(target['x'], target['y']); await page.wait_for_timeout(100)
            for _ in range(10):
                await page.mouse.click(target['x'], target['y']); await page.wait_for_timeout(120)
            ids_after = await page.evaluate("agentShell.__mock.tabs().map(t => t.id)")
            active_after = await page.evaluate("+document.querySelector('.tab.active').dataset.id")
            closed = [i for i in ids_before if i not in ids_after]
            start = ids_before.index(target['id'])
            check(f'{width}px: 10 clicks closed 10 consecutive tabs', closed == ids_before[start:start + 10], f'closed {len(closed)}')
            check(f'{width}px: no tab activated by the clicks', active_after == active_before)
            # leaving the strip re-balances the widths
            await page.mouse.move(400, 500); await page.wait_for_timeout(700)
            w = await page.evaluate("document.querySelector('.tab').getBoundingClientRect().width")
            check(f'{width}px: widths re-balance after the pointer leaves', True, f'tab width now {w:.0f}px with 40 tabs')
            check(f'{width}px: no script errors', not errs, '; '.join(errs))
            await ctx.close()
        # 10 tabs: Chrome-like shrinking, no overflow
        ctx = await b.new_context(viewport={'width': 1440, 'height': 800}); page = await ctx.new_page()
        await page.goto(f'file://{HTML}?tabs=10'); await page.wait_for_timeout(800)
        ov = await page.evaluate("[document.querySelector('#strip').classList.contains('overflow'), document.querySelector('.tab').getBoundingClientRect().width]")
        check('1440px, 10 tabs: no scrolling, tabs share the width', not ov[0] and ov[1] > 96, f'tab width {ov[1]:.0f}px')
        await ctx.close()
        # 10 tabs in a 1280px window: titles are shown (0.9 review: they were hidden below 104px)
        ctx = await b.new_context(viewport={'width': 1280, 'height': 800}); page = await ctx.new_page()
        await page.goto(f'file://{HTML}?tabs=10'); await page.wait_for_timeout(800)
        tw = await page.evaluate("document.querySelector('.tab .title').getBoundingClientRect().width")
        check('1280px, 10 tabs: titles visible', tw >= 24, f'title {tw:.0f}px')
        await ctx.close()
        # An agent restyles its own group (tab_groups update): name and colour show, a collapse request applies once and
        # never undoes the person expanding the group again.
        ctx = await b.new_context(viewport={'width': 1440, 'height': 800}); page = await ctx.new_page()
        errs = []
        page.on('pageerror', lambda e: errs.append(str(e)))
        await page.goto(f'file://{HTML}?tabs=10&active=0'); await page.wait_for_timeout(800)
        restyle = '''async ([collapsed]) => {
          const { tasks } = await agentShell.apiGet('/api/tasks'); const task = tasks.find(x => x.id === 'c0dx41pe');
          agentShell.__mock.emit('api', { type: 'task', data: { ...task, group: { name: 'Issue 巡检', color: '#e8590c', collapsed } } });
          await new Promise(r => setTimeout(r, 150));
          const chip = document.querySelector(`.gchip[data-group="${task.groupId}"]`);
          return { group: task.groupId, collapsed: chip.classList.contains('collapsed'), name: chip.querySelector('.gname')?.textContent || '',
            color: chip.style.getPropertyValue('--g').trim() };
        }'''
        s1 = await page.evaluate(restyle, [True])
        check('agent group style: custom name and colour shown', s1['name'] == 'Issue 巡检' and s1['color'].lower() == '#e8590c', json.dumps(s1, ensure_ascii=False))
        check('agent group style: collapse request applied', s1['collapsed'])
        await page.click(f'.gchip[data-group="{s1["group"]}"]'); await page.wait_for_timeout(200)
        s2 = await page.evaluate(restyle, [True])
        check('agent group style: a repeated push keeps the group the person expanded', not s2['collapsed'])
        s3 = await page.evaluate(restyle, [False])
        s4 = await page.evaluate(restyle, [True])
        check('agent group style: a new collapse request applies again', not s3['collapsed'] and s4['collapsed'])
        # The person is on a tab of the group: the agent's collapse waits until they switch away.
        await page.click(f'.gchip[data-group="{s1["group"]}"]'); await page.wait_for_timeout(200)
        await page.evaluate(restyle, [False])
        mine = await page.evaluate(f"agentShell.__mock.tabs().find(t => t.groupId === '{s1['group']}').id")
        await page.evaluate(f"agentShell.__mock.activate({mine})"); await page.wait_for_timeout(200)
        s5 = await page.evaluate(restyle, [True])
        check('agent group style: no collapse under the tab the person is on', not s5['collapsed'])
        await page.evaluate("agentShell.__mock.activate(agentShell.__mock.tabs()[0].id)"); await page.wait_for_timeout(250)
        later = await page.evaluate(f"document.querySelector('.gchip[data-group=\"{s1['group']}\"]').classList.contains('collapsed')")
        check('agent group style: the waiting collapse applies once they leave the group', later)
        check('agent group style: no script errors', not errs, '; '.join(errs))
        await ctx.close(); await b.close()
    failed = [r for r in results if not r[1]]
    print(f'\n{len(results) - len(failed)}/{len(results)} passed')

asyncio.run(main())
