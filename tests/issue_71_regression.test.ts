import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { acceptScore } from '../src/browser/media/fileTypes.js';
import { PAGE_TEXT_SCRIPT } from '../src/browser/perception/shownFrames.js';
import { perceptionHarness, refLines, refOf, type PerceptionHarness } from './fixtures/perception.js';

// The structures of #71: a publish bar whose buttons live in open shadow roots, an editor document in a frame below
// navigation chrome, styled widgets without roles, and hidden file inputs that share one upload box.

const BAR = `<title>Publish</title><body>
<h1>发布笔记</h1><p>正文设置</p>
<custom-publish-bar></custom-publish-bar><x-button id="slotted"><span>立即分享</span></x-button>
<script>
window.log = [];
const root = document.querySelector('custom-publish-bar').attachShadow({ mode: 'open' });
root.innerHTML = '<style>div{display:flex}</style><h2>发布设置</h2><div><button id="hold">暂存离开</button><button id="go">发布</button></div><p>定时发布说明</p><x-inner></x-inner>';
const inner = root.querySelector('x-inner').attachShadow({ mode: 'open' });
inner.innerHTML = '<label for="topic">话题</label><input id="topic">';
root.addEventListener('click', e => log.push(e.target.id));
const slotted = document.getElementById('slotted').attachShadow({ mode: 'open' });
slotted.innerHTML = '<button><slot></slot></button>';
slotted.firstChild.addEventListener('click', () => log.push('share'));
</script></body>`;

const EDITOR = `<title>Doc</title><body style="margin:0"><h2>会议纪要</h2><p id="body">第一条 预算已经批准</p><button onclick="document.getElementById('body').textContent = '已保存'">保存文档</button></body>`;
const SHELL = `<title>Docs</title><body style="margin:0"><nav><a href="/home">文件夹</a> <button>新建</button></nav>
<iframe src="/passive" width="0" height="0"></iframe>
<iframe src="/passive" style="display:none" width="600" height="300"></iframe>
<div style="visibility:hidden"><iframe src="/passive" width="600" height="100"></iframe></div>
<iframe src="/passive" style="position:absolute;left:-9999px" width="600" height="100"></iframe>
<iframe name="editor" src="/editor" width="600" height="200"></iframe>
<iframe name="remote" src="OTHER_SITE/remote" width="600" height="200"></iframe></body>`;

const WIDGETS = `<title>App form</title><style>
.d-radio,.tag,.box{cursor:pointer;display:inline-block;padding:4px 8px} .box{width:16px;height:16px;padding:0;border:1px solid}
</style><body><p>请选择应用类型</p>
<div class="d-radio"><span class="dot"></span><span>免费</span></div><div class="d-radio"><span class="dot"></span><span>付费</span></div>
<div>${['读取', '写入', '评论', '私信', '统计', '直播'].map(name => `<span class="tag">${name}</span>`).join('')}</div>
<div><span class="box"></span>我已阅读协议</div>
<script>window.log = []; for (const el of document.querySelectorAll('.d-radio,.tag,.box')) el.addEventListener('click', () => log.push(el.textContent.trim() || 'box'));</script></body>`;

const COVER = `<title>Cover</title><body><div class="semi-upload" style="width:300px;height:80px">
<input type="file" class="semi-upload-hidden-input" accept="image/png,image/jpeg" style="display:none">
<input type="file" class="semi-upload-hidden-input-replace" accept="image/png,image/jpeg" style="display:none">
<div>上传封面 点击上传文件或拖拽文件到这里</div></div>
<div class="folder" style="width:300px;height:40px"><input type="file" style="display:none"><input type="file" webkitdirectory style="display:none">导入素材</div></body>`;

const SLOTS = `<title>Slots</title><body><h1>Media</h1><media-form></media-form><script>
const form = document.querySelector('media-form').attachShadow({ mode: 'open' });
form.innerHTML = '<div><media-slot id="image"></media-slot><media-slot id="video"></media-slot></div><section><same-slot></same-slot></section>';
const slot = (host, html) => { host.attachShadow({ mode: 'open' }).innerHTML = html; };
slot(form.getElementById('image'), '<div style="width:200px;height:50px">选择文件<input type="file" accept="image/*" style="display:none"></div>');
slot(form.getElementById('video'), '<div style="width:200px;height:50px">选择文件<input type="file" accept="video/*" style="display:none"></div>');
slot(form.querySelector('same-slot'), '<div style="width:200px;height:50px">附件<input type="file" style="display:none"><input type="file" style="display:none"></div>');
window.names = () => [form.getElementById('image'), form.getElementById('video')].map(host => host.shadowRoot.querySelector('input').files[0]?.name ?? '');
</script></body>`;

const PROSE = `<h1>标题</h1><p>第一段 <b>粗体</b>   文字<br>换行</p><p>第二段</p><ul><li>一</li><li>二 <a href="#">链接</a></li></ul>
<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table><pre>x  y
  z</pre><div>外 <div>内</div> 尾</div><div style="display:flex"><span>左</span><span>右</span></div>
<button>甲</button><button>乙</button><div style="display:none">无</div>
<div style="display:contents"><p>透明盒</p></div><details><summary>摘要</summary>折叠内容</details><div><span> 末 </span><span>尾 </span></div>`;
// Here innerText places its line breaks by rules of its own; the words have to be the same.
const LOOSE = `<div style="visibility:hidden">隐<i style="visibility:visible">显</i></div><select><option>选项</option></select><textarea>草稿</textarea> 完`;

let h: PerceptionHarness;
before(async () => {
  h = await perceptionHarness({
    '/bar': BAR, '/shell': SHELL, '/editor': EDITOR, '/remote': '<body><p>跨站正文内容</p><button>远程按钮</button></body>',
    '/passive': '<body><p>risk probe text</p><button>隐藏按钮</button></body>', '/widgets': WIDGETS, '/cover': COVER, '/slots': SLOTS,
    '/prose': `<body>${PROSE}</body>`, '/loose': `<body><div>${LOOSE}</div></body>`, '/hung': '<body><button>主按钮</button><p>主文档正文</p><iframe src="/busy" width="300" height="200"></iframe><iframe src="/editor" width="600" height="200"></iframe></body>',
    '/busy': '<body><p>忙</p></body>',
    '/holder': '<body><iframe src="/editor" width="600" height="300"></iframe></body>',
    '/sign-in-frame': '<body><nav>站点导航</nav><p>这是一篇完整的文章，正文写在主文档里，旁边嵌了一个登录框。</p><iframe src="/sign-in" width="300" height="200"></iframe></body>',
    '/sign-in': '<body><form><input type="password"></form></body>'
  });
});
after(() => h.close());

const upload = (id: number, files: string[], query: Record<string, unknown>) => h.runtime.upload(id, undefined, files.map(name => {
  const path = join(h.dir, name);
  writeFileSync(path, 'x');
  return path;
}), query);

test('#71: controls and text in open shadow roots are listed, read and can be acted on', async () => {
  const { id, page } = await h.open('/bar');
  const { text } = await h.runtime.snapshot(id);
  for (const name of ['暂存离开', '发布', '立即分享']) refOf(text, new RegExp(`button "${name}"`));
  assert.match(text, /^h2: 发布设置$/m);
  await h.runtime.act({ page: id, kind: 'click', ref: refOf(text, /button "发布"/) });
  await h.runtime.act({ page: id, kind: 'click', ref: refOf(text, /button "立即分享"/) });
  await h.runtime.act({ page: id, kind: 'click', text: '暂存离开' });
  await h.runtime.act({ page: id, kind: 'click', text: '发布', exact: true });
  await h.runtime.act({ page: id, kind: 'click', selector: '#hold' });
  await h.runtime.act({ page: id, kind: 'click', text: '立即分享' });
  assert.deepEqual(await page.evaluate('log'), ['go', 'share', 'hold', 'go', 'hold', 'share']);
  await h.runtime.act({ page: id, kind: 'fill', fields: [{ ref: refOf(text, /"话题"/), value: '旅行' }] });
  assert.match((await h.runtime.snapshot(id)).text, /"话题" filled value="旅行"/);
  const read = await h.runtime.read(id);
  for (const line of ['发布笔记', '正文设置', '发布设置', '暂存离开', '定时发布说明', '话题', '立即分享']) assert.equal(read.text.split(line).length, 2, `${line} once in:\n${read.text}`);
  assert.doesNotMatch(read.text, /display:flex/);
  assert.match((await h.runtime.read(id, undefined, 'text', { grep: '定时发布' })).text, /定时发布说明/);
  assert.match((await h.runtime.grepSource(id, 'content')).text, /定时发布说明/);
});

test('#71: visible frames are part of the page although it has chrome of its own; hidden ones are not', async () => {
  const { id, page } = await h.open('/shell');
  await page.frameLocator('[name=remote]').locator('button').waitFor();
  const shot = await h.runtime.snapshot(id), save = refOf(shot.text, /button "保存文档"/), remote = refOf(shot.text, /button "远程按钮"/);
  refOf(shot.text, /button "新建"/);
  assert.doesNotMatch(shot.text, /隐藏按钮|\/passive/);
  assert.match(shot.text, /^h2: 会议纪要$/m);
  const read = await h.runtime.read(id);
  for (const piece of ['文件夹', '第一条 预算已经批准', '跨站正文内容']) assert.ok(read.text.includes(piece), piece);
  assert.doesNotMatch(read.text, /risk probe text/);
  assert.equal(read.outcome, 'content');
  assert.match((await h.runtime.grepSource(id, 'content')).text, /预算已经批准/);
  await h.runtime.act({ page: id, kind: 'click', ref: save });
  assert.match((await h.runtime.read(id)).text, /已保存/);
  await h.runtime.act({ page: id, kind: 'click', ref: remote });
  // The number a frame is listed under is the one act takes.
  await h.runtime.act({ page: id, kind: 'click', text: '远程按钮', frame: shot.refs[remote].frame });
});

test('#71: what a frame holds decides whether a page is empty, not whether it is a sign-in page', async () => {
  const holder = await h.open('/holder');
  assert.equal((await h.runtime.read(holder.id)).outcome, 'content');
  const article = await h.open('/sign-in-frame');
  assert.equal((await h.runtime.read(article.id)).outcome, 'content');
});

test('#71: styled radios, pills and boxes without a role have refs of their own', async () => {
  const { id, page } = await h.open('/widgets');
  const { text } = await h.runtime.snapshot(id);
  for (const name of ['付费', '私信']) await h.runtime.act({ page: id, kind: 'click', ref: refOf(text, new RegExp(`"${name}"`)) });
  await h.runtime.act({ page: id, kind: 'click', ref: refOf(text, /我已阅读协议/) });
  assert.deepEqual(await page.evaluate('log'), ['付费', '私信', 'box']);
  assert.equal(refLines(text).length, 9, text);
});

test('#71: file inputs that share an upload box are told apart', async () => {
  const { id, page } = await h.open('/cover');
  const { text } = await h.runtime.snapshot(id), files = refLines(text).filter(line => / file /.test(line));
  assert.equal(new Set(files.map(line => line.replace(/^\S+ /, ''))).size, 4, text);
  assert.match(files[0], /上传封面.*; 1 of 2\)"/);
  assert.match(files[1], /上传封面.*; 2 of 2: replace\)"/);
  assert.match(files[3], /导入素材; 2 of 2: folder\)"/);
  const path = join(h.dir, 'cover.png');
  writeFileSync(path, 'x');
  await h.runtime.upload(id, /^\[ref=(e\d+)\]/.exec(files[0])![1], [path]);
  assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.semi-upload input')].map(el => el.files.length)`), [1, 0]);
  // Nothing tells the two apart for the files, so the caller has to; the candidates say how they differ.
  await assert.rejects(upload(id, ['cover.png'], { text: '上传封面' }), (error: any) => {
    assert.equal(error.code, 'AMBIGUOUS_TARGET');
    assert.match(JSON.stringify(error.data.candidates), /1 of 2.*2 of 2: replace/);
    return true;
  });
});

test('#71: an upload goes to the slot that accepts the file, also two shadow roots deep', async () => {
  const { id, page } = await h.open('/slots');
  await upload(id, ['clip.mp4'], { text: '选择文件' });
  assert.deepEqual(await page.evaluate('names()'), ['', 'clip.mp4']);
  await upload(id, ['cover.png'], { text: '选择文件' });
  assert.deepEqual(await page.evaluate('names()'), ['cover.png', 'clip.mp4']);
  await assert.rejects(upload(id, ['notes.txt'], { text: '选择文件' }), { code: 'AMBIGUOUS_TARGET' });
  await assert.rejects(upload(id, ['cover.png'], { text: '附件' }), { code: 'AMBIGUOUS_TARGET' });
  await upload(id, ['cover2.png'], { text: '选择文件', nth: 0 });
  assert.deepEqual(await page.evaluate('names()'), ['cover2.png', 'clip.mp4']);
  // The allowed folders are checked before any page is looked at.
  const outside = mkdtempSync(join(tmpdir(), 'wm-71-outside-')), secret = join(outside, 'secret.png');
  writeFileSync(secret, 'x');
  try {
    await assert.rejects(h.runtime.upload(id, undefined, [secret], { text: '选择文件' }), /allowed|outside|not permitted/i);
    assert.deepEqual(await page.evaluate('names()'), ['cover2.png', 'clip.mp4']);
  } finally { await rm(outside, { recursive: true, force: true }); }
});

test('#71: text around a shadow root reads as innerText does', async () => {
  for (const [path, same] of [['/prose', (text: string) => text], ['/loose', (text: string) => text.replace(/\s+/g, '')]] as const) {
    const { page } = await h.open(path);
    const plain = await page.evaluate('document.body.innerText') as string;
    assert.equal(await page.evaluate(PAGE_TEXT_SCRIPT), plain);
    // Empty hosts all over make the reader put the text together itself; what is on show stays the same.
    await page.evaluate(`for (const el of [...document.body.querySelectorAll('p,li,td,div,b,summary,span')]) { const host = document.createElement('x-empty'); host.attachShadow({ mode: 'open' }); el.append(host); }`);
    assert.equal(await page.evaluate('document.body.innerText'), plain);
    assert.equal(same(await page.evaluate(PAGE_TEXT_SCRIPT) as string), same(plain));
  }
});

test('#71: a frame that does not answer is named and does not hold up the rest', async () => {
  const { id, page } = await h.open('/hung');
  await page.frameLocator('iframe >> nth=1').locator('button').waitFor();
  const busy = page.frames().find(frame => frame.url().endsWith('/busy'))!;
  Object.defineProperty(busy, 'evaluate', { value: () => new Promise(() => undefined) }); // as a document that is still being fetched
  const started = Date.now(), shot = await h.runtime.snapshot(id), read = await h.runtime.read(id);
  assert.ok(Date.now() - started < 9000, `${Date.now() - started} ms`);
  refOf(shot.text, /button "保存文档"/);
  assert.match(shot.note ?? '', /Frame 1 did not answer/);
  assert.match(read.text, /主文档正文[^]*第一条 预算已经批准/);
  assert.match(read.note ?? '', /Frame 1 did not answer/);
});

test('#71: accept decides by extension and type, and says nothing about types it cannot know', () => {
  const cases: Array<[string, string[], number]> = [
    ['image/*', ['a.PNG'], 2], ['video/*', ['a.png'], 0], ['.jpg, .png', ['a.png'], 2], ['.jpg', ['a.png'], 0], ['image/jpg', ['a.jpeg'], 2],
    ['', ['a.png'], 1], ['*/*', ['a.png'], 1], ['image/*', ['a.png', 'b.mp4'], 0], ['image/*', ['a.xyz'], 1], ['.png', ['a.xyz'], 0], ['image/*', [], 1]
  ];
  for (const [accept, files, score] of cases) assert.equal(acceptScore(accept, files), score, `${accept} ${files}`);
});
