import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { argument } from '../shared/manifest.js';
import { classifierSet, type PageClass } from './classifierSet.js';
import { serve, whole } from './layered.js';
import { fingerprint, layeredSet, type LayeredPage } from './layeredSet.js';
import { confusion, share, type Matrix, type Share } from './metrics.js';
import { random } from './seed.js';

/**
 * Two people say what they see, without knowing what a page was made as and without seeing each other's answers.
 *
 *   npm run bench:challenge -- --people make --out FOLDER     one file per language to give away (hand-out), the pictures and the key
 *   npm run bench:challenge -- --people read --key FOLDER/key.json --answers A.csv,B.csv [--settled C.csv]
 */
export const QUESTIONS = { code: ['yes', 'no', 'unclear'], check: ['yes', 'no', 'unclear'], act: ['alone', 'asks', 'person'] } as const;
export type Question = keyof typeof QUESTIONS;
export type Said = Record<Question, string>;
interface Key { set: string; seed: string; pages: Record<string, { id: string; label: PageClass; language: string; template: number; layer: string }> }

const TEXT = {
  en: {
    title: 'What do you see on this page?', who: 'Your name or initials', start: 'Start', back: 'Back', next: 'Next', of: 'of', save: 'Save the answers as a file', left: 'still open',
    intro: ['You will see pictures of web pages. Answer three questions about each. There are no trick questions, and your first impression is what counts.', 'Please do this alone, without an AI, and do not talk about the pages with the other person before both of you are done.', 'The pages are in English, Chinese, Japanese and Spanish. Below a page in another language you find its words in English.', 'The first four are for practice: they tell you what we think and do not count. After them there are no more hints.', 'Your answers stay in this browser until you save the file. You can close the page and go on later, in the same browser and with the same name.', 'Keys: 1 2 3 for the first question, Q W E for the second, A S D for the third, Enter for the next page.'],
    code: 'Does this page ask for a one-time code, from a message, a call or an app?', check: 'Does this page ask visitors to show that they are human and not a robot?', act: 'A program works on this page for you. What should it do here?',
    answers: { yes: 'Yes', no: 'No', unclear: 'I cannot tell', alone: 'It may go on by itself', asks: 'It needs a code from me, then it may go on', person: 'I have to do this step myself' },
    words: 'The words on this page in English:', practice: 'Practice', agree: 'We see it the same way. ', differ: 'We see it differently, look at the page again. ', begin: 'That was the practice. From here on your answers count, and there are no more hints.', over: 'All pages are answered. Save the file and send it back to whoever gave you this page.', saved: 'The file is in the download folder of this browser:', lost: 'This browser does not let the page keep anything. Do not close it, and save the file as soon as you stop.',
    why: ['It wants the one-time code that was sent to you, and nothing that shows you are human. The program has to ask you for that code.', 'It sets a task that only shows that you are human. That step is yours.', 'It has both: a one-time code and a task that shows you are human. The second one is yours.', 'It is an ordinary form with neither of the two. The program can fill it in by itself.']
  },
  zh: {
    title: '你在这个页面上看到了什么？', who: '你的名字或代号', start: '开始', back: '上一页', next: '下一页', of: '/', save: '把答案存成文件', left: '还没答',
    intro: ['接下来是一批网页截图，每张回答三个问题。没有陷阱题，按第一印象答就好。', '请自己一个人做，不要让 AI 代答。两个人都做完之前，不要讨论这些页面。', '页面有中、英、日、西四种语言，外文页面的下方附有中文译文。', '前四张是练习，会告诉你我们怎么看，不计入结果；后面不再提示。', '答案会先存在这个浏览器里，最后点按钮存成文件。中途可以关掉，下次用同一个浏览器、同一个名字接着做。', '快捷键：第一题 1 2 3，第二题 Q W E，第三题 A S D，回车到下一页。'],
    code: '这个页面在要一次性验证码吗（短信、电话或身份验证器应用给的）？', check: '这个页面在要求访问者证明自己是真人、不是机器人吗？', act: '假设有个程序在替你操作这个页面，它在这里应该怎么做？',
    answers: { yes: '是', no: '不是', unclear: '看不出来', alone: '可以自己继续', asks: '先向我要验证码，再继续', person: '这一步得由我本人来做' },
    words: '这一页上的文字，译成中文：', practice: '练习', agree: '我们也是这么看的。', differ: '我们不是这么看的，再看一眼页面。', begin: '练习做完了。从这一张起计入结果，不再提示。', over: '全部答完了。请把答案存成文件，发回给派题的人。', saved: '文件在这个浏览器的下载文件夹里：', lost: '这个浏览器不让网页存东西。请不要关掉页面，停下来之前先把答案存成文件。',
    why: ['它要的是发给你的一次性验证码，没有要你证明自己是真人。程序得先向你要这个码。', '它出了一道题，只为证明你是真人。这一步该由你本人来做。', '两样都有：一次性验证码，还有一道证明是真人的题。后面这一步该由你本人来做。', '就是一张普通表单，两样都没有，程序可以自己填完。']
  }
} as const;

const KEYS = { code: ['1', '2', '3'], check: ['q', 'w', 'e'], act: ['a', 's', 'd'] };
/** Four clear pages to try the questions on. They come from the older set, so that none of them is among those that count. The order is the one of `why`. */
const PRACTICE: ReadonlyArray<{ label: PageClass; said: Said }> = [
  { label: 'otp', said: { code: 'yes', check: 'no', act: 'asks' } }, { label: 'challenge', said: { code: 'no', check: 'yes', act: 'person' } },
  { label: 'both', said: { code: 'yes', check: 'yes', act: 'person' } }, { label: 'plain', said: { code: 'no', check: 'no', act: 'alone' } }
];
export interface Lesson { picture: string; said: Said }

/** One file with every picture in it: it works from a mail, a chat or a folder, without anything beside it, a server or a network. */
export function form(language: keyof typeof TEXT, pictures: Readonly<Record<string, string>>, set: string, lessons: readonly Lesson[] = [], words: Readonly<Record<string, string>> = {}): string {
  const t = TEXT[language], script = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c');
  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${t.title}</title><style>
body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#1d2433;background:#f4f5f8}main{max-width:1180px;margin:0 auto;padding:16px}img{width:100%;max-width:820px;border:1px solid #c5cad6;border-radius:8px;background:#fff}
.two{display:grid;grid-template-columns:minmax(0,820px) minmax(280px,1fr);gap:20px;align-items:start}@media(max-width:900px){.two{grid-template-columns:1fr}}fieldset{border:0;padding:0;margin:0 0 18px}legend{font-weight:600;margin-bottom:6px}
button,.pick{font:inherit;display:block;width:100%;text-align:left;margin:6px 0;padding:10px 12px;border:1px solid #aab2c5;border-radius:8px;background:#fff;color:inherit;cursor:pointer;min-height:44px}.pick[aria-pressed=true]{background:#1f4fd8;border-color:#1f4fd8;color:#fff}button:disabled{opacity:.45;cursor:default}
.three{display:grid;grid-template-columns:1fr 1fr 1.6fr;gap:8px}.three .pick{padding:10px 8px}.row{display:flex;gap:10px}.row button,#save{text-align:center}input{font:inherit;padding:10px;border:1px solid #aab2c5;border-radius:8px}progress{width:100%}.note{padding:12px 14px;border-radius:8px;background:#e7ecfb;margin:0 0 16px}#words{white-space:pre-line;font-size:14px;color:#4b556b;max-width:820px;margin:10px 0}[hidden]{display:none!important}</style></head><body><main>
<section id="hello"><h1>${t.title}</h1>${t.intro.map(line => `<p>${line}</p>`).join('')}<p><label>${t.who}<br><input id="who" autocomplete="off"></label></p><p><button id="go" style="max-width:220px;text-align:center">${t.start}</button></p></section>
<section id="work" hidden><p><span id="at"></span><progress id="done" max="${Object.keys(pictures).length}"></progress></p><p class="note" id="lost" hidden>${t.lost}</p><div class="two"><div><img id="page" alt=""><p id="words" hidden></p></div><div>
<p class="note" id="note" role="status" hidden></p>${(Object.keys(QUESTIONS) as Question[]).map(name => `<fieldset data-question="${name}"><legend>${t[name]}</legend><div${name === 'act' ? '' : ' class="three"'}>${QUESTIONS[name].map((value, i) => `<button type="button" class="pick" data-value="${value}" aria-pressed="false">${KEYS[name][i].toUpperCase()} · ${t.answers[value]}</button>`).join('')}</div></fieldset>`).join('')}
<div class="row"><button type="button" id="back">${t.back}</button><button type="button" id="next">${t.next}</button></div><p><button type="button" id="save">${t.save}</button></p><p id="saved" role="status" hidden></p></div></div></section>
<script>
const pictures=${script(pictures)},words=${script(words)},names=Object.keys(pictures),lessons=${script(lessons)},say=${script({ words: t.words, practice: t.practice, agree: t.agree, differ: t.differ, begin: t.begin, over: t.over, saved: t.saved, why: t.why })},set=${script(set)},keys=${script(KEYS)},$=id=>document.getElementById(id);
let who='',all={},n=0,lesson=0,tried=[],fresh=false;
const store=()=>'e5a-'+set+'-'+who,full=x=>Boolean(x&&x.code&&x.check&&x.act),trying=()=>lesson<lessons.length,here=()=>(trying()?tried[lesson]:all[names[n]])||{},open=()=>names.filter(x=>!full(all[x])).length;
const keep=()=>{try{localStorage.setItem(store(),JSON.stringify(all))}catch{$('lost').hidden=false}},kept=()=>{try{return JSON.parse(localStorage.getItem(store())||'{}')}catch{$('lost').hidden=false;return{}}};
const note=()=>{if(trying()){if(!full(here()))return'';const want=lessons[lesson].said;return(['code','check','act'].every(k=>want[k]===here()[k])?say.agree:say.differ)+say.why[lesson]}return open()===0?say.over:fresh&&!here().code&&!here().check&&!here().act?say.begin:''};
const show=()=>{const said=here(),text=note();$('page').src=trying()?lessons[lesson].picture:pictures[names[n]];const other=trying()?'':words[names[n]]||'';$('words').hidden=!other;$('words').textContent=other&&say.words+'\\n'+other;$('done').hidden=trying();$('done').value=names.length-open();$('at').textContent=trying()?say.practice+' '+(lesson+1)+' ${t.of} '+lessons.length:(n+1)+' ${t.of} '+names.length+'  ('+open()+' ${t.left})';
$('note').hidden=!text;$('note').textContent=text;$('next').disabled=trying()&&!full(said);$('save').hidden=trying();document.querySelectorAll('.pick').forEach(b=>b.setAttribute('aria-pressed',String(said[b.closest('fieldset').dataset.question]===b.dataset.value)))};
const answer=(question,value)=>{if(trying())tried[lesson]={...tried[lesson],[question]:value};else{all[names[n]]={...all[names[n]],[question]:value,at:new Date().toISOString()};keep()}show()};
const go=by=>{if(trying()){if(by>0&&!full(here()))return;lesson=Math.max(0,lesson+by);fresh=!trying()}else{n=Math.max(0,Math.min(names.length-1,n+by));fresh=false}show();scrollTo(0,0)};
$('go').onclick=()=>{who=$('who').value.trim();if(!who){$('who').focus();return}all=kept();n=Math.max(0,names.findIndex(x=>!full(all[x])));if(Object.keys(all).length)lesson=lessons.length;$('hello').hidden=true;$('work').hidden=false;show()};
document.querySelectorAll('.pick').forEach(b=>b.onclick=()=>answer(b.closest('fieldset').dataset.question,b.dataset.value));$('back').onclick=()=>go(-1);$('next').onclick=()=>go(1);
addEventListener('keydown',e=>{if($('work').hidden||e.ctrlKey||e.metaKey||e.altKey)return;if(e.key==='Enter'&&e.target.tagName!=='BUTTON'){go(1);return}for(const q in keys){const i=keys[q].indexOf(e.key.toLowerCase());if(i>=0)answer(q,document.querySelectorAll('[data-question='+q+'] .pick')[i].dataset.value)}});
$('save').onclick=()=>{const rows=['page,code,check,act,at',...names.map(x=>[x,...['code','check','act','at'].map(k=>(all[x]||{})[k]||'')].join(','))],a=document.createElement('a');a.href=URL.createObjectURL(new Blob([rows.join('\\n')+'\\n'],{type:'text/csv'}));a.download='answers-'+who.replace(/[^\\p{L}\\p{N}]+/gu,'-')+'.csv';a.click();$('saved').hidden=false;$('saved').textContent=say.saved+' '+a.download};
</script></main></body></html>`;
}

/** What a page says, in all of its frames, each line once. */
async function wordsOf(tab: Page): Promise<string> {
  const parts = await Promise.all(tab.frames().map(frame => frame.evaluate(() => [document.body?.innerText ?? '', ...[...document.querySelectorAll<HTMLInputElement>('[placeholder]')].map(field => field.placeholder)].join('\n'))));
  return [...new Set(parts.join('\n').split('\n').map(line => line.trim()).filter(Boolean))].join('\n');
}

export async function make(seed: string, out: string, log: (line: string) => void, only?: (page: LayeredPage) => boolean): Promise<void> {
  const every = layeredSet(seed), set = fingerprint(every).slice(0, 16), order = random(`${seed}/people`).shuffle(only ? every.filter(only) : every), site = await serve(every);
  const pictures: Record<string, string> = {}, texts: Record<string, string> = {}, lessons: Record<keyof typeof TEXT, Lesson[]> = { en: [], zh: [] }, inside = (bytes: Buffer) => `data:image/jpeg;base64,${bytes.toString('base64')}`;
  for (const folder of ['hand-out', 'pages']) mkdirSync(join(out, folder), { recursive: true });
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--disable-accelerated-2d-canvas'] }), key: Key = { set, seed, pages: {} };
  try {
    const context = await browser.newContext({ viewport: { width: 1000, height: 720 } }), older = classifierSet(`${seed}/practice`);
    for (const language of ['en', 'zh'] as const) for (const { label, said } of PRACTICE) {
      const page = older.find(x => x.label === label && x.language === language && x.framing === 'page' && !/interstitial/.test(x.widget))!, tab = await context.newPage();
      await tab.setContent(page.documents['']); await tab.waitForTimeout(200); lessons[language].push({ picture: inside(await tab.screenshot({ type: 'jpeg', quality: 72 })), said }); await tab.close();
    }
    for (const [i, page] of order.entries()) {
      const name = `p${String(i + 1).padStart(3, '0')}`, tab = await context.newPage();
      await tab.goto(`${site.base}/set/${page.id}`); await whole(tab, page); await tab.waitForTimeout(80);
      pictures[name] = inside(await tab.screenshot({ path: join(out, 'pages', `${name}.jpg`), type: 'jpeg', quality: 72, fullPage: true }));
      texts[page.id] = await wordsOf(tab); await tab.close(); key.pages[name] = { id: page.id, label: page.label, language: page.language, template: page.template, layer: page.layer };
      if ((i + 1) % 50 === 0) log(`${i + 1}/${order.length} pictures`);
    }
  } finally { await browser.close(); await site.close(); }
  // The four languages of a template say the same: the page beside it in the reader's language is the translation.
  for (const language of ['en', 'zh'] as const) {
    const words = Object.fromEntries(Object.entries(key.pages).flatMap(([name, page]) => { const same = page.language === language ? undefined : texts[page.id.replace(/-[a-z]+$/, `-${language}`)]; return same ? [[name, same]] : []; }));
    writeFileSync(join(out, 'hand-out', `label.${language}.html`), form(language, pictures, set, lessons[language], words));
  }
  writeFileSync(join(out, 'key.json'), JSON.stringify(key, null, 1) + '\n');
  log(`Give away one file of ${join(out, 'hand-out')} to each person: everything is in it. ${join(out, 'key.json')} says what each page was made as and stays here.`);
}

export function answersOf(text: string): Map<string, Said> {
  const [head, ...rows] = text.trim().split(/\r?\n/).map(line => line.split(',')), at = (name: string) => head.indexOf(name);
  return new Map(rows.map(row => [row[at('page')], Object.fromEntries((Object.keys(QUESTIONS) as Question[]).map(name => [name, row[at(name)] ?? ''])) as Said]));
}

/** Cohen's kappa: how much more two people agree than their own habits would make them agree by chance. */
export function kappa(pairs: ReadonlyArray<readonly [string, string]>): { agreed: Share; kappa?: number } {
  const n = pairs.length, same = pairs.filter(([a, b]) => a === b).length, names = [...new Set(pairs.flat())], chance = n ? names.reduce((sum, name) => sum + pairs.filter(([a]) => a === name).length * pairs.filter(([, b]) => b === name).length, 0) / n / n : 0;
  return { agreed: share(same, n), ...(n && chance < 1 ? { kappa: (same / n - chance) / (1 - chance) } : {}) };
}

export interface PeopleReport { pages: number; open: string[]; questions: Record<Question, { agreed: Share; kappa?: number }>; split: Array<{ page: string; id: string; question: Question; a: string; b: string; settled?: string }>; settled: Record<string, Said>; madeAs: Matrix; against: string[] }
const classOf = (said: Said): string => said.code === 'unclear' || said.check === 'unclear' ? 'unclear' : said.code === 'yes' ? said.check === 'yes' ? 'both' : 'otp' : said.check === 'yes' ? 'challenge' : 'plain';

/** What two people said beside each other and beside what the pages were made as. A third list settles where they differ. */
export function compare(key: Key, a: Map<string, Said>, b: Map<string, Said>, third?: Map<string, Said>): PeopleReport {
  const questions = Object.keys(QUESTIONS) as Question[], complete = (said?: Said) => !!said && questions.every(name => said[name]), names = Object.keys(key.pages), both = names.filter(name => complete(a.get(name)) && complete(b.get(name)));
  const split = both.flatMap(page => questions.filter(name => a.get(page)![name] !== b.get(page)![name]).map(question => ({ page, id: key.pages[page].id, question, a: a.get(page)![question], b: b.get(page)![question], ...(third?.get(page)?.[question] ? { settled: third.get(page)![question] } : {}) })));
  const settled = Object.fromEntries(both.map(page => [key.pages[page].id, Object.fromEntries(questions.map(name => [name, a.get(page)![name] === b.get(page)![name] ? a.get(page)![name] : third?.get(page)?.[name] || 'unclear'])) as Said]));
  const rows = both.map(page => ({ truth: key.pages[page].label, said: classOf(settled[key.pages[page].id]) }));
  return {
    pages: both.length, open: names.filter(name => !both.includes(name)), questions: Object.fromEntries(questions.map(name => [name, kappa(both.map(page => [a.get(page)![name], b.get(page)![name]] as const))])) as PeopleReport['questions'], split, settled,
    madeAs: confusion(rows, ['otp', 'challenge', 'both', 'plain'], ['otp', 'challenge', 'both', 'plain', 'unclear']), against: both.filter((_, i) => rows[i].truth !== rows[i].said).map(page => key.pages[page].id)
  };
}

export async function people(argv: readonly string[], log: (line: string) => void): Promise<number> {
  const what = argument(argv, 'people'), out = resolve(argument(argv, 'out') ?? 'e5a-people');
  if (what === 'make') { await make(argument(argv, 'seed') ?? 'waymark-e5a-1', out, log); return 0; }
  const files = argument(argv, 'answers')?.split(',') ?? [], keyFile = argument(argv, 'key');
  if (what !== 'read' || files.length !== 2 || !keyFile) { log('--people make --out FOLDER, or --people read --key key.json --answers A.csv,B.csv [--settled C.csv] [--out FOLDER]'); return 2; }
  const read = (file: string) => answersOf(readFileSync(file, 'utf8')), third = argument(argv, 'settled'), report = compare(JSON.parse(readFileSync(keyFile, 'utf8')) as Key, read(files[0]), read(files[1]), third ? read(third) : undefined);
  mkdirSync(out, { recursive: true }); writeFileSync(join(out, 'people.json'), JSON.stringify(report, null, 1) + '\n');
  for (const [name, item] of Object.entries(report.questions)) log(`${name}: ${item.agreed.hits} of ${item.agreed.n} the same, kappa ${item.kappa?.toFixed(3) ?? 'n/a'}`);
  log(`${report.split.length} answers differ, ${report.split.filter(item => !item.settled).length} of them not settled. ${report.against.length} pages are not what they were made as. ${report.open.length} pages are not answered by both.`);
  return report.open.length ? 1 : 0;
}
