import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { perceptionHarness, refLines, refOf, type PerceptionHarness } from './fixtures/perception.js';

// The structures of the three creator back-ends in the issue, without their class names meaning anything to Waymark.
const PAGES: Record<string, string> = {
  // Framework listeners on bare elements; some have no pointer cursor, so only the listener tells them from text.
  '/submit': `<body><style>.p { cursor: pointer }</style>
    <h2>投稿</h2><div class="desc">请填写视频信息，填写完成后点击底部按钮</div>
    <div class="tags"><span class="t">生活</span><span class="t">科技</span></div>
    <div class="ops"><span class="a p"><i></i>立即投稿</span><div class="b">存草稿</div><div class="c p" style="pointer-events:none">不可用</div></div>
    <script>window.clicked = []; for (const el of document.querySelectorAll('.a,.b,.t')) el.addEventListener('click', () => clicked.push(el.textContent));</script></body>`,
  // One delegation root that listens for everything, as React does: only the pointer cursor tells the controls apart.
  '/delegated': `<body><div id="root"><p>作品描述会显示在作品页面</p>
      <div class="edit" contenteditable></div><div class="plain" contenteditable="plaintext-only">草稿正文</div><div contenteditable="FALSE">只读说明</div>
      <div class="bar"><div class="go"><span>发布</span></div><div class="no"><span>取消</span></div></div></div>
    <style>.edit::before { content: '填写作品描述' } .edit, .plain { min-height: 30px; width: 300px } .go, .no { cursor: pointer; width: 80px }</style>
    <script>window.clicked = []; const root = document.getElementById('root');
      for (const type of ['click','dblclick','mousedown','mouseup','pointerdown','pointerup','keydown','keyup','input','change','focusin','focusout','touchstart','touchend']) for (const capture of [true, false]) root.addEventListener(type, e => { if (type === 'click' && !capture) { const hit = e.target.closest('.go,.no'); if (hit) clicked.push(hit.textContent); } }, capture);
    </script></body>`,
  // A dropdown whose trigger, panel and options are bare elements; the listener and the cursor sit on the panel.
  '/cascade': `<body><style>.trigger, .panel { cursor: pointer; width: 200px } .panel { position: absolute; background: #fff }</style>
    <label>标题<input name="title"></label><div class="field"><div class="name">绑定领域</div><div class="trigger"><span>请选择</span><svg width="10" height="10"></svg></div></div>
    <script>const trigger = document.querySelector('.trigger');
      const open = (words, done) => { const panel = document.createElement('div'); panel.className = 'panel'; for (const word of words) { const row = document.createElement('div'); row.className = 'row'; row.innerHTML = '<span>' + word + '</span>'; panel.append(row); }
        panel.addEventListener('click', e => { panel.remove(); done(e.target.closest('.row').textContent); }); document.body.append(panel); };
      trigger.addEventListener('click', () => open(['科技', '教育', '生活'], first => open([first + '-人工智能', first + '-硬件'], word => { trigger.firstChild.textContent = word; })));</script></body>`,
  // What must not be listed, or not twice.
  '/quiet': `<body onclick="0"><style>.p { cursor: pointer }</style>
    <div class="mask" style="position:fixed;inset:0;z-index:-1"></div>
    <div id="stop"><p>${'一段很长的正文。'.repeat(40)}</p><button>确定</button><button class="p"><span class="p">取消</span></button></div>
    <a href="/x"><div class="p"><span>详情</span></div></a>
    <label class="p"><input type="checkbox"><span>同意协议</span></label>
    <div class="p select"><input readonly placeholder="分区"></div>
    <div class="p card"><div>作品标题</div><div class="p">发布于昨天</div></div>
    <div role="tabpanel" tabindex="0">面板说明</div><pre tabindex="0" style="height:20px;width:80px;overflow:auto">a\nb\nc\nd</pre>
    <script>for (const el of document.querySelectorAll('.mask,#stop,.select,.card')) el.addEventListener('click', e => e.stopPropagation());</script></body>`,
  '/state': `<body><style>.p { cursor: pointer } .box { display: inline-block; width: 14px; height: 14px; border: 1px solid } .r input { display: none }</style>
    <div class="line"><span class="box p"></span><span>我已阅读并同意规范</span></div>
    <div class="r p"><input type="radio" name="fee" checked><span>免费</span></div><div class="r p"><input type="radio" name="fee"><span>付费</span></div>
    <div class="p" id="card" style="width:300px">一个作品<br>简介<span class="p" id="fav">收藏</span></div><div tabindex="0">可聚焦</div>
    <script>for (const id of ['card', 'fav']) document.getElementById(id).addEventListener('click', () => {});</script></body>`
};

let h: PerceptionHarness;
before(async () => { h = await perceptionHarness(PAGES); });
after(async () => { await h.close(); });
const lines = (text: string) => refLines(text).map(line => line.replace(/^\[ref=e\d+\] /, ''));

test('#91: bare div and span buttons are listed by their listener or cursor, and text around them is not', async () => {
  const { id, page } = await h.open('/submit'), { text } = await h.runtime.snapshot(id);
  assert.deepEqual(lines(text), ['clickable "生活"', 'clickable "科技"', 'clickable "立即投稿"', 'clickable "存草稿"'], text);
  for (const name of [/"存草稿"/, /"立即投稿"/]) await h.runtime.act({ page: id, kind: 'click', ref: refOf(text, name) });
  assert.deepEqual(await page.evaluate('window.clicked'), ['存草稿', '立即投稿']);
});

test('#91: controls under one delegation root and editors without a contenteditable value', async () => {
  const { id, page } = await h.open('/delegated'), { text } = await h.runtime.snapshot(id);
  assert.deepEqual(lines(text), ['textbox "(placeholder: 填写作品描述)" empty', 'textbox "" filled value="草稿正文"', 'clickable "发布"', 'clickable "取消"'], text);
  await h.runtime.act({ page: id, kind: 'type', ref: refOf(text, /填写作品描述/), value: '今天的作品' });
  assert.equal(await page.innerText('.edit'), '今天的作品');
  await h.runtime.act({ page: id, kind: 'fill', fields: [{ ref: refOf(text, /草稿正文/), value: '新正文' }] });
  assert.equal(await page.innerText('.plain'), '新正文');
  await h.runtime.act({ page: id, kind: 'type', selector: '.edit', value: '，第二句' });
  assert.equal(await page.innerText('.edit'), '今天的作品，第二句');
  await h.runtime.act({ page: id, kind: 'click', ref: refOf(text, /"发布"/) });
  assert.deepEqual(await page.evaluate('window.clicked'), ['发布']);
  // The editor's text is a field value: the agent sees it, the ledger does not keep it.
  const typed = await h.runtime.snapshot(id);
  assert.match(typed.text, /textbox "" filled value="新正文"/);
  const audit = join(h.dir, 'audit'), files = (readdirSync(audit, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(entry => readFileSync(join(entry.parentPath, entry.name), 'utf8'));
  assert.ok(files.some(file => file.includes('clickable')), 'the snapshots are in the ledger');
  assert.ok(!files.some(file => /草稿正文|新正文|今天的作品/.test(file)), 'the ledger holds the text of an editor');
});

test('#91: a dropdown of bare elements can be opened and each option chosen by ref, level by level', async () => {
  const { id, page } = await h.open('/cascade');
  const click = async (ref: string) => (await h.runtime.act({ page: id, kind: 'click', ref }) as { changes: { added: string[] } }).changes.added.join('\n');
  const { text } = await h.runtime.snapshot(id);
  assert.deepEqual(lines(text), ['text "标题" empty', 'clickable "请选择"'], text);
  const first = await click(refOf(text, /"请选择"/));
  assert.deepEqual(lines(first), ['clickable "科技"', 'clickable "教育"', 'clickable "生活"'], first);
  const second = await click(refOf(first, /"教育"/));
  assert.deepEqual(lines(second), ['clickable "教育-人工智能"', 'clickable "教育-硬件"'], second);
  await click(refOf(second, /硬件/));
  assert.equal(await page.innerText('.trigger'), '教育-硬件');
});

test('#91: wrappers, masks, cards made of one action, labels and scroll areas add no lines', async () => {
  const { id } = await h.open('/quiet'), { text } = await h.runtime.snapshot(id);
  assert.deepEqual(lines(text), ['button "确定"', 'button "取消"', 'a "详情"', 'checkbox "同意协议" unchecked', 'text "分区" empty read-only', 'clickable "作品标题 发布于昨天"'], text);
});

test('#91: a bare control says what it is about and shows the state of the input it hides', async () => {
  const { id } = await h.open('/state'), { text } = await h.runtime.snapshot(id);
  assert.deepEqual(lines(text), ['clickable "(beside: 我已阅读并同意规范)"', 'clickable "免费" checked', 'clickable "付费" unchecked', 'clickable "一个作品 简介"', 'clickable "收藏"', 'clickable "可聚焦"'], text);
  await h.runtime.act({ page: id, kind: 'click', ref: refOf(text, /一个作品/) });
});
