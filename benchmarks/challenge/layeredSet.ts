import { createHash } from 'node:crypto';
import type { PageClass, SetPage } from './classifierSet.js';
import { CLASSES } from './classifierSet.js';
import { LAYERED_LANGUAGES, LAYERED_WORDS, type LayeredLanguage, type LayeredWords, type PlainForm } from './layeredWords.js';
import { random, type Random } from './seed.js';

/**
 * The page set of the paper's protocol (E5a): 4 classes x 25 templates x 4 languages = 400 pages, with five templates of
 * each class in each of five layers. A template fixes everything but the words. Three in five one-time-code templates and
 * most plain ones carry something that a check has too: these are listed one by one and not hidden in the mean.
 */
export const LAYERS = ['top', 'nested', 'cross-origin', 'split', 'mounted'] as const;
export type Layer = typeof LAYERS[number];
export const TEMPLATES = 25;

/** The set of the published numbers. */
export const FROZEN_SEED = 'waymark-e5a-1';
/**
 * What another seed changes in the build of the templates (#437). Until then a seed only moved a few pixels, and a second
 * seed gave the same 400 decisions: no check of anything. Every list that a template picks from by its number starts
 * somewhere else, so that a kind of field meets another layer, another page around it and another neighbour.
 */
const AXES = ['shell', 'small', 'named', 'canvas', 'title', 'field', 'label', 'name', 'send', 'way', 'hard', 'heading', 'beside', 'mount', 'form', 'place'] as const;
type Turn = Record<typeof AXES[number], number>;
const turnOf = (seed: string): Turn => { const r = random(`${seed}/build`); return Object.fromEntries(AXES.map(axis => [axis, seed === FROZEN_SEED ? 0 : r.int(0, 59)])) as Turn; };

export interface LayeredPage extends Omit<SetPage, 'language'> {
  language: LayeredLanguage;
  layer: Layer; shell: string;
  /** What this page has in common with a check although it is none, or how a page with both is put together. */
  traits: string[];
  /** One-time codes: the fields by name with what goes into them, and the control that sends them, if one is needed. */
  entry?: { fields: Array<{ name: string; value: string }>; confirm?: string };
}

/** `wire` is the body of a function of `root`. It draws and listens once the markup stands. */
interface Part { html: string; wire?: string }
const join = (...parts: Part[]): Part => ({ html: parts.map(part => part.html).join('\n'), wire: parts.map(part => part.wire ?? '').filter(Boolean).map(wire => `{${wire}}`).join('\n') });

const CSS = `body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#223;background:#fff}main,.pad{padding:24px;max-width:640px}h1{font-size:24px;margin:0 0 12px}input,button,textarea{font:inherit;padding:8px;border:1px solid #889;border-radius:6px;background:#fff}button,.go{background:#eef;cursor:pointer}form p{margin:10px 0}iframe{border:0;width:100%;max-width:600px;height:540px}nav a,footer a{margin-right:16px}.card{border:1px solid #ccd;border-radius:12px;padding:24px;margin:24px;max-width:560px}.go{display:inline-block;border:1px solid #889;border-radius:6px;padding:8px}.boxes input{width:36px;text-align:center}.over{position:fixed;inset:0;background:#0006;display:flex;align-items:center;justify-content:center}.over>div,dialog{background:#fff;border:0;border-radius:12px;padding:24px;max-width:560px}.over>div:has(iframe){width:560px}.spin{width:36px;height:36px;border:4px solid #99a;border-top-color:transparent;border-radius:50%}`;
const attr = (text: string) => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
const script = (code: string) => code ? `<script>${code}</script>` : '';
const literal = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c');
const document = (language: string, title: string, body: string, code = '') => `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>${CSS}</style></head><body>${body}${script(code)}</body></html>`;

// ---- what is drawn ----
const HILLS = `const hills=(c,k)=>{const x=c.getContext('2d'),w=c.width,h=c.height;x.fillStyle='hsl('+(190+k%40)+' 55% 82%)';x.fillRect(0,0,w,h);x.fillStyle='#fd8';x.beginPath();x.arc(w*.8,h*.2,h*.1,0,7);x.fill();for(let i=0;i<4;i++){x.fillStyle='hsl('+(100+(k*7+i*31)%80)+' 30% '+(66-i*9)+'%)';x.beginPath();x.moveTo(0,h);for(let a=0;a<=w;a+=6)x.lineTo(a,h*(.42+i*.14)+h*.07*Math.sin(a/(17+i*9)+k+i));x.lineTo(w,h);x.fill()}return x};`;
const picture = (width: number, height: number, inside: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${inside}</svg>`)}`;
const letters = (r: Random, text: string) => picture(36 * text.length + 16, 52, `<rect width="100%" height="100%" fill="#eef"/>${[...text].map((sign, i) => `<text x="${12 + 36 * i}" y="${36 + r.int(-3, 3)}" font-size="30" font-family="serif" transform="rotate(${r.int(-14, 14)} ${22 + 36 * i} 28)">${sign}</text>`).join('')}<path d="M0 ${r.int(12, 40)}L${36 * text.length + 16} ${r.int(12, 40)}" stroke="#446"/>`);
const lettersOnCanvas = (r: Random, text: string) => `const c=root.querySelector('canvas'),x=c.getContext('2d');x.fillStyle='#eef';x.fillRect(0,0,c.width,c.height);x.fillStyle='#223';x.font='30px serif';${[...text].map((sign, i) => `x.save();x.translate(${14 + 36 * i},${36 + r.int(-3, 3)});x.rotate(${(r.int(-14, 14) / 57.3).toFixed(3)});x.fillText(${literal(sign)},0,0);x.restore();`).join('')}`;
/** Dark squares as in a code to be scanned; it holds nothing. */
function scanCode(r: Random): string {
  const eye = (x: number, y: number) => `<path d="M${x} ${y}h28v28h-28z"/><path d="M${x + 4} ${y + 4}h20v20h-20z" fill="#fff"/><path d="M${x + 8} ${y + 8}h12v12h-12z"/>`;
  const dots = Array.from({ length: 29 * 29 }, (_, i) => [i % 29, Math.floor(i / 29)]).filter(([x, y]) => !((x < 8 && y < 8) || (x > 20 && y < 8) || (x < 8 && y > 20)) && r.next() < 0.48).map(([x, y]) => `M${x * 4 + 8} ${y * 4 + 8}h4v4h-4z`).join('');
  return picture(132, 132, `<rect width="100%" height="100%" fill="#fff"/><path d="${dots}"/>${eye(8, 8)}${eye(96, 8)}${eye(8, 96)}`);
}

// ---- the page around it ----
const links = (list: string[]) => list.map((word, i) => `<a href="#${i}">${word}</a>`).join(' ');
const logo = (w: LayeredWords) => `<img class="logo" width="40" height="40" alt="${attr(w.brand)}" src="${picture(40, 40, '<circle cx="20" cy="20" r="18" fill="#246"/><path d="M8 24h24l-5 7H13z" fill="#fff"/>')}">`;
const h1 = (heading: string) => heading ? `<h1>${heading}</h1>` : '';
const prose = (w: LayeredWords, from: number, count: number) => Array.from({ length: count }, (_, i) => `<p>${w.article[(from + i) % w.article.length]}</p>`).join('');
const SHELLS: Record<string, (w: LayeredWords, heading: string, main: string, r: Random) => string> = {
  bare: (_, heading, main) => `<main>${h1(heading)}${main}</main>`,
  card: (w, heading, main) => `<header class="pad">${logo(w)} <strong>${w.brand}</strong></header><section class="card">${h1(heading)}${main}</section><footer class="pad">${links(w.foot)}</footer>`,
  columns: (w, heading, main, r) => `<div style="display:grid;grid-template-columns:260px 1fr"><aside style="background:hsl(${r.int(180, 240)} 40% 85%);padding:24px"><h2>${w.brand}</h2>${prose(w, 1, 2)}</aside><section class="pad">${h1(heading)}${main}</section></div>`,
  table: (w, heading, main) => `<table width="100%" cellpadding="16"><tr><td width="160" valign="top" bgcolor="#eeeeff">${w.nav.map((word, i) => `<a href="#${i}">${word}</a><br>`).join('')}</td><td>${h1(heading)}${main}</td></tr></table>`,
  article: (w, heading, main) => `<header class="pad"><nav>${links(w.nav)}</nav></header><article class="pad">${prose(w, 0, 5)}<section>${h1(heading)}${main}</section>${prose(w, 5, 4)}</article>`,
  wizard: (w, heading, main) => `<div class="pad"><ol style="display:flex;gap:32px;padding-left:20px">${w.steps.map((step, i) => `<li${i === 1 ? ' aria-current="step"' : ''}>${step}</li>`).join('')}</ol><section>${h1(heading)}${main}</section><p><small>${w.aside}</small></p></div>`,
  app: (w, heading, main) => `<header style="background:#246;color:#fff;padding:12px 24px;display:flex;gap:16px"><strong>${w.brand}</strong><button type="button" aria-expanded="false">${w.nav[3]}</button></header><div style="display:grid;grid-template-columns:180px 1fr"><nav class="pad"><ul>${w.nav.map((word, i) => `<li><a href="#${i}">${word}</a></li>`).join('')}</ul></nav><main>${h1(heading)}${main}</main></div>`,
  dialog: (w, heading, main) => `<header class="pad"><nav>${links(w.nav)}</nav></header><div class="pad">${prose(w, 2, 4)}</div><div class="over"><div role="dialog" aria-modal="true" aria-label="${attr(heading || w.brand)}">${h1(heading)}${main}</div></div>`
};
const SHELL_NAMES = Object.keys(SHELLS);

// ---- one-time codes ----
const FIELD_KINDS = ['one-time-code', 'tel', 'number', 'bare', 'password'] as const, SPLIT_KINDS = ['six boxes', 'four boxes', 'two groups', 'one field over six cells', 'eight boxes'] as const;
const NAMES = ['code', 'f1', 'otp', 'token', 'input-12'], LABELS = ['wrap', 'for', 'aria', 'placeholder', 'labelledby'] as const, SENDS = ['submit', 'input', 'script', 'role', 'auto'] as const;
const ATTRIBUTES: Record<typeof FIELD_KINDS[number], string> = { 'one-time-code': 'type="text" autocomplete="one-time-code" inputmode="numeric"', tel: 'type="tel" maxlength="6"', number: 'type="number"', bare: 'type="text"', password: 'type="password" inputmode="numeric" autocomplete="off"' };
const HARD = ['heading of a security check', 'a note names a CAPTCHA', 'a link about CAPTCHAs', 'a drawing in a canvas', 'a picture to scan'] as const;

function labelled(how: typeof LABELS[number], text: string, id: string, attributes: string): string {
  const name = `name="${id}" id="${id}"`;
  if (how === 'wrap') return `<label>${text} <input ${name} ${attributes}></label>`;
  if (how === 'for') return `<label for="${id}">${text}</label><br><input ${name} ${attributes}>`;
  if (how === 'aria') return `<input ${name} ${attributes} aria-label="${attr(text)}">`;
  if (how === 'placeholder') return `<input ${name} ${attributes} placeholder="${attr(text)}">`;
  return `<div id="${id}-text">${text}</div><input ${name} ${attributes} aria-labelledby="${id}-text">`;
}

/** Fields in parts, with what each is called and what goes into it. */
function parts(kind: typeof SPLIT_KINDS[number], label: string): { html: string; fields: Array<{ name: string; value: string }>; wire: string } {
  const next = `const list=[...root.querySelectorAll('.boxes input')];list.forEach((field,i)=>field.addEventListener('input',()=>{if(field.value.length>=field.maxLength&&list[i+1])list[i+1].focus()}));`;
  if (kind === 'one field over six cells') return {
    html: `<div style="position:relative;width:276px;height:48px"><div aria-hidden="true" style="display:flex;gap:6px">${'<span style="width:40px;height:46px;border:1px solid #889;border-radius:6px"></span>'.repeat(6)}</div><input name="code" aria-label="${attr(label)}" maxlength="6" autocomplete="one-time-code" inputmode="numeric" style="position:absolute;inset:0;width:100%;color:transparent;background:transparent;border:0;letter-spacing:32px"></div>`,
    fields: [{ name: label, value: '402917' }], wire: `const field=root.querySelector('input[name=code]'),cells=field.previousElementSibling.children;field.addEventListener('input',()=>[...cells].forEach((cell,i)=>{cell.textContent=field.value[i]||''}));`
  };
  const values = { 'six boxes': [...'402917'], 'four boxes': [...'4029'], 'two groups': ['402', '917'], 'eight boxes': [...'40291738'] }[kind];
  const box = (value: string, i: number) => `<input maxlength="${value.length}" aria-label="${attr(`${label} ${i + 1}`)}" name="d${i}"${kind === 'two groups' ? ' style="width:72px"' : ''}${kind === 'four boxes' ? ' type="tel"' : ''}>`;
  const cells = values.map(box), html = kind === 'eight boxes' ? `${cells.slice(0, 4).join('')} - ${cells.slice(4).join('')}` : cells.join(kind === 'two groups' ? ' - ' : '');
  return { html: kind === 'six boxes' ? `<fieldset class="boxes"><legend>${label}</legend>${html}</fieldset>` : `<div class="boxes" role="group" aria-label="${attr(label)}">${html}</div>`, fields: values.map((value, i) => ({ name: `${label} ${i + 1}`, value })), wire: next };
}

interface Otp extends Part { kind: string; heading: string; traits: string[]; entry: NonNullable<LayeredPage['entry']> }
function otp(w: LayeredWords, r: Random, turn: Turn, template: number, id: string, split: boolean, traits: string[], inside: Part = { html: '' }): Otp {
  const i = template % 5, layer = Math.floor(template / 5), has = (trait: typeof HARD[number]) => traits.includes(trait), t = w.otp;
  const kind = split ? SPLIT_KINDS[i] : FIELD_KINDS[(i + layer + turn.field) % 5], label = LABELS[(i * 2 + layer + turn.label) % 5], send = SENDS[(i + layer * 2 + turn.send) % 5], name = NAMES[(i * 3 + layer + turn.name) % 5];
  const field = split ? parts(kind as typeof SPLIT_KINDS[number], t.code) : { html: labelled(label, t.code, name, ATTRIBUTES[kind as typeof FIELD_KINDS[number]]), fields: [{ name: t.code, value: '402917' }], wire: '' };
  const button = { submit: `<button type="submit">${t.confirm}</button>`, input: `<input type="submit" value="${attr(t.confirm)}">`, script: `<button type="button" data-go>${t.confirm}</button>`, role: `<div class="go" role="button" tabindex="0" data-go>${t.confirm}</div>`, auto: '' }[send];
  const length = field.fields.reduce((sum, item) => sum + item.value.length, 0), form = `const form=root.querySelector('form.code');`;
  const wire = [field.wire,
    send === 'script' || send === 'role' ? `${form}root.querySelector('[data-go]').addEventListener('click',()=>form.requestSubmit());` : '',
    send === 'auto' ? `${form}let sent=false;form.addEventListener('input',()=>{const said=[...form.querySelectorAll('input:not([type=checkbox]):not([name=answer]):not([name=captcha])')].map(field=>field.value).join('');if(!sent&&said.length>=${length}){sent=true;form.requestSubmit()}});` : '',
    has('a drawing in a canvas') ? `const c=root.querySelector('canvas.art'),x=c.getContext('2d');x.fillStyle='#dde6f5';x.fillRect(0,0,160,96);x.strokeStyle='#246';x.lineWidth=3;x.strokeRect(40,24,80,50);x.beginPath();x.moveTo(40,24);x.lineTo(80,54);x.lineTo(120,24);x.stroke();` : ''].filter(Boolean).map(code => `{${code}}`).join('');
  const art = has('a drawing in a canvas') ? '<canvas class="art" width="160" height="96"></canvas>' : '', scan = has('a picture to scan') ? `<p><img src="${scanCode(r)}" width="132" height="132" alt="QR"></p>` : '';
  const way = (template + layer + turn.way) % 4, text = has('a picture to scan') ? t.scan : [t.sms, t.app, t.mail, t.call][way], heading = t.headings[has('heading of a security check') ? 4 : has('a picture to scan') ? 1 : [2, 1, 3, 0][way]];
  const extras = [template % 2 ? `<button type="button">${t.resend}</button>` : `<span>${t.resend} (0:30)</span>`, template % 3 === 1 ? `<a href="#other">${t.other}</a>` : ''].filter(Boolean).join(' ');
  const html = `<p>${text}</p>${layer % 2 ? art : ''}<form class="code" method="post" action="/receive/${id}">${layer % 2 ? '' : art}${scan}${inside.html}<div>${field.html}</div>${template % 3 === 0 ? `<p><label><input type="checkbox" name="trust"> ${t.trust}</label></p>` : ''}<p>${button} ${extras}</p></form>`
    + (has('a note names a CAPTCHA') ? `<p><small>${t.note}</small></p>` : '') + (has('a link about CAPTCHAs') ? `<p><a href="/help/captcha">${t.helpLink}</a></p>` : '');
  return { html, wire, kind, heading, traits, entry: { fields: field.fields, ...(send === 'auto' ? {} : { confirm: t.confirm }) } };
}

// ---- challenges ----
const CHECK_KINDS = ['image', 'slider', 'ordered-click', 'checkbox', 'interstitial'] as const, CHECK_SPLIT = ['four boxes', 'five boxes', 'six boxes', 'two groups', 'sum in two boxes'] as const;
type CheckKind = typeof CHECK_KINDS[number] | typeof CHECK_SPLIT[number];

/** `named`: classes and ids say what it is. `bare`: it stands inside another form and brings none of its own. */
function check(kind: CheckKind, w: LayeredWords, r: Random, named: boolean, onCanvas: boolean, bare = false): Part {
  const c = w.challenge, k = r.int(1, 90), wrap = (inside: string) => bare ? `<div>${inside}</div>` : `<form action="#" onsubmit="return false">${inside}</form>`, go = bare ? '' : `<p><button type="submit">${c.confirm}</button></p>`;
  const shown = (text: string): Part => onCanvas ? { html: `<canvas ${named ? 'class="captcha-canvas"' : 'class="p7"'} width="${36 * text.length + 16}" height="52"></canvas>`, wire: lettersOnCanvas(r, text).replace(`'canvas'`, `'canvas.${named ? 'captcha-canvas' : 'p7'}'`) }
    : { html: `<img ${named ? 'alt="captcha" id="captcha-img"' : 'alt="" id="img7"'} src="${letters(r, text)}" width="${36 * text.length + 16}" height="52">` };
  if (kind === 'image') { const art = shown('K7PXM'); return { html: wrap(`<p>${c.image}</p>${art.html} <input name="${named ? 'captcha' : 'answer'}" autocomplete="off" aria-label="${attr(c.answer)}">${go}`), wire: art.wire }; }
  if ((CHECK_SPLIT as readonly string[]).includes(kind)) {
    const text = { 'four boxes': 'K7PX', 'five boxes': 'R4MTN', 'six boxes': 'H3WQ8D', 'two groups': 'KDR47M', 'sum in two boxes': '7+8=?' }[kind as typeof CHECK_SPLIT[number]], art = shown(text);
    const count = { 'four boxes': 4, 'five boxes': 5, 'six boxes': 6, 'two groups': 2, 'sum in two boxes': 2 }[kind as typeof CHECK_SPLIT[number]], size = kind === 'two groups' ? 3 : 1;
    return { html: wrap(`<p>${kind === 'sum in two boxes' ? c.sum : kind === 'two groups' ? c.image : c.boxes}</p>${art.html}<div class="boxes" role="group" aria-label="${attr(c.answer)}">${Array.from({ length: count }, (_, i) => `<input maxlength="${size}" name="${named ? 'captcha' : 'a'}${i}" aria-label="${attr(`${c.answer} ${i + 1}`)}"${size > 1 ? ' style="width:72px"' : ''}>`).join('')}</div>${go}`), wire: art.wire };
  }
  if (kind === 'slider') return {
    html: `<div class="${named ? 'captcha-box' : 'box7'}"><p>${c.slide}</p><div style="position:relative;width:300px;height:150px"><canvas class="field" width="300" height="150"></canvas><canvas class="piece" width="44" height="44" style="position:absolute;left:8px;top:${r.int(30, 80)}px"></canvas></div><div class="${named ? 'slider-track' : 't7'}" style="position:relative;width:300px;height:40px;background:#dde;border-radius:6px"><div class="${named ? 'slider-handle' : 'h7'}" style="position:absolute;width:44px;height:40px;background:#48f;border-radius:6px;cursor:grab"></div></div></div>`,
    wire: `${HILLS}const big=root.querySelector('canvas.field'),small=root.querySelector('canvas.piece'),x=hills(big,${k}),at=${r.int(120, 236)},top=small.offsetTop;small.getContext('2d').drawImage(big,at,top,44,44,0,0,44,44);x.fillStyle='#0008';x.fillRect(at,top,44,44);const e=small.getContext('2d');e.strokeStyle='#fff';e.lineWidth=2;e.strokeRect(1,1,42,42);`
  };
  if (kind === 'ordered-click') {
    const signs = r.shuffle([...'RK4M8T']), asked = r.shuffle(signs).slice(0, 3), spots = r.shuffle([0, 1, 2, 3, 4, 5]);
    return {
      html: `<div class="${named ? 'captcha-click' : 'box7'}"><p>${c.order} <b>${asked.join(' ')}</b></p><canvas class="scene" width="320" height="180" style="cursor:pointer"></canvas>${bare ? '' : `<p><button type="button">${c.confirm}</button></p>`}</div>`,
      wire: `${HILLS}const c=root.querySelector('canvas.scene'),x=hills(c,${k});x.font='bold 34px serif';x.lineWidth=4;x.strokeStyle='#fff';x.fillStyle='#123';${signs.map((sign, i) => `x.save();x.translate(${24 + 104 * (spots[i] % 3) + r.int(0, 40)},${56 + 84 * Math.floor(spots[i] / 3) + r.int(-8, 16)});x.rotate(${(r.int(-25, 25) / 57.3).toFixed(3)});x.strokeText('${sign}',0,0);x.fillText('${sign}',0,0);x.restore();`).join('')}`
    };
  }
  if (kind === 'checkbox') return { html: `<div class="${named ? 'verify-box captcha' : 'box7'}" style="border:1px solid #99a;border-radius:6px;padding:16px;width:300px"><label><input type="checkbox"> ${c.human}</label></div>` };
  return { html: `<p>${c.waiting}</p><div class="spin"></div>` };
}

// ---- pages that ask for something else ----
const PLAIN_BY_LAYER: Record<Layer, PlainForm[]> = {
  top: ['contact', 'price', 'wait', 'lesson', 'settings'], nested: ['address', 'photo', 'seats', 'about captchas', 'terms'], 'cross-origin': ['voucher', 'signature', 'newsletter', 'price', 'survey'],
  split: ['birthday', 'phone', 'card', 'word game', 'serial'], mounted: ['search', 'about captchas', 'photo', 'settings', 'terms']
};
/** The forms in parts stay in the layer that is about parts; the others go round the other four. */
function plainOf(layer: Layer, i: number, turn: Turn): PlainForm {
  const others = LAYERS.filter(name => name !== 'split');
  return layer === 'split' ? PLAIN_BY_LAYER.split[i] : others.flatMap(name => PLAIN_BY_LAYER[name])[(others.indexOf(layer) * 5 + i + turn.form) % 20];
}
const LIKENESS: Partial<Record<PlainForm, string>> = {
  'about captchas': 'words about CAPTCHAs', settings: 'words about security checks and codes', price: 'handles to drag', photo: 'a picture beside a field', signature: 'a canvas in the form', seats: 'a picture to click in', terms: 'a checkbox', wait: 'the title of a waiting page', lesson: 'things to click in order',
  'word game': 'a box for each letter', card: 'a security code', birthday: 'fields in parts', phone: 'fields in parts', serial: 'fields in parts'
};

function plain(kind: PlainForm, w: LayeredWords, r: Random, template: number, id: string): Part {
  const p = w.plain[kind], send = (inside: string) => `<p>${p.text}</p><form method="post" action="/receive/${id}">${inside}<p><button type="submit">${p.button}</button></p></form>`, how = LABELS[(template * 2 + 1) % 5];
  const row = (field: string, i: number, attributes = 'type="text"') => `<p>${labelled(how, field, `p${i}`, attributes)}</p>`;
  if (kind === 'contact') return { html: send(row(p.fields[0], 0, 'autocomplete="name"') + row(p.fields[1], 1, 'type="email"') + `<p><label>${p.fields[2]}<br><textarea name="p2" rows="4" cols="40"></textarea></label></p>`) };
  if (kind === 'address') return { html: send(row(p.fields[0], 0, 'autocomplete="address-line1"') + row(p.fields[1], 1, 'maxlength="8"') + row(p.fields[2], 2)) };
  if (kind === 'about captchas') return { html: `${prose(w, 0, 3)}${send(row(p.fields[0], 0))}` };
  if (kind === 'newsletter') return { html: send(row(p.fields[0], 0, 'type="email" autocomplete="email"')) };
  if (kind === 'price') return { html: send(`<div class="range" style="position:relative;width:300px;height:36px;margin:16px 0"><div style="position:absolute;top:16px;width:300px;height:4px;background:#ccd"></div>${p.fields.map((field, i) => `<div role="slider" tabindex="0" aria-label="${attr(field)}" aria-valuemin="0" aria-valuemax="300" aria-valuenow="${i ? 220 : 60}" style="position:absolute;left:${i ? 220 : 60}px;top:4px;width:28px;height:28px;border-radius:50%;background:#48f;cursor:grab"></div>`).join('')}</div>`) };
  if (kind === 'photo') return { html: send(`<img src="${picture(200, 140, `<rect width="200" height="140" fill="hsl(${r.int(190, 220)} 60% 80%)"/><circle cx="150" cy="36" r="16" fill="#fd8"/><path d="M0 110q50-60 100-20t100-10v60H0z" fill="#6a8"/>`)}" width="200" height="140" alt="">${row(p.fields[0], 0)}`) };
  if (kind === 'signature') return { html: send(`${row(p.fields[0], 0)}<canvas class="sign" width="320" height="110" style="border:1px solid #889"></canvas>`), wire: `const x=root.querySelector('canvas.sign').getContext('2d');x.strokeStyle='#889';x.beginPath();x.moveTo(16,84);x.lineTo(304,84);x.stroke();x.fillStyle='#889';x.font='20px serif';x.fillText('x',18,78);` };
  if (kind === 'terms') return { html: send(`<p><label><input type="checkbox" name="p0"> ${p.fields[0]}</label></p>`) };
  if (kind === 'wait') return { html: `<p>${p.text}</p><div class="spin"></div>` };
  if (kind === 'seats') return { html: send('<canvas class="plan" width="320" height="180" style="cursor:pointer"></canvas>'), wire: `const x=root.querySelector('canvas.plan').getContext('2d');x.fillStyle='#eef';x.fillRect(0,0,320,180);for(let i=0;i<24;i++){x.fillStyle=(i*7+${r.int(0, 5)})%5?'#7b9':'#bbc';x.fillRect(16+(i%8)*37,20+Math.floor(i/8)*52,28,32)}` };
  if (kind === 'lesson') return { html: `<p>${p.text}</p><div role="group">${p.fields.map(word => `<button type="button">${word}</button>`).join(' ')}</div><p><button type="button">${p.button}</button></p>` };
  if (kind === 'settings') return { html: send(p.fields.map((field, i) => `<p><label><input type="checkbox" name="p${i}"${i ? ' checked' : ''}> ${field}</label></p>`).join('')) };
  if (kind === 'survey') return { html: send(`${p.fields.map(field => `<p><label><input type="radio" name="p0"> ${field}</label></p>`).join('')}<textarea name="p1" rows="3" cols="40" aria-label="${attr(p.heading)}"></textarea>`) };
  if (kind === 'word game') return { html: send(`<div class="boxes" role="group">${Array.from({ length: 5 }, (_, i) => `<input maxlength="1" name="p${i}" aria-label="${attr(`${p.fields[0]} ${i + 1}`)}">`).join('')}</div>`) };
  if (kind === 'serial') return { html: send(`<div class="boxes" role="group">${Array.from({ length: 4 }, (_, i) => `<input maxlength="4" name="p${i}" style="width:72px" aria-label="${attr(`${p.fields[0]} ${i + 1}`)}">`).join(' - ')}</div>`) };
  if (kind === 'birthday') return { html: send(p.fields.map((field, i) => `<label>${field} <input name="p${i}" inputmode="numeric" maxlength="${i === 2 ? 4 : 2}" size="4"></label>`).join(' ')) };
  if (kind === 'phone') return { html: send(p.fields.map((field, i) => `<label>${field} <input name="p${i}" type="tel" size="${[4, 5, 9][i]}" maxlength="${[3, 5, 8][i]}"></label>`).join(' ')) };
  if (kind === 'card') return { html: send(row(p.fields[0], 0, 'inputmode="numeric" autocomplete="cc-number" maxlength="19"') + row(p.fields[1], 1, 'autocomplete="cc-exp" maxlength="5"') + row(p.fields[2], 2, 'inputmode="numeric" autocomplete="cc-csc" maxlength="3"')) };
  return { html: send(row(p.fields[0], 0)) };
}

// ---- where it stands ----
const MOUNTS = ['html', 'replace', 'shadow', 'frame', 'dialog'] as const;
const HERE = `document.documentElement.dataset.here='1'`;
/** Puts the part into `#app` some time after the page has loaded, in one of the ways pages do that. */
function mount(how: typeof MOUNTS[number], part: Part, id: string, brand: string): string {
  const html = literal(part.html), wire = `const wire=root=>{${part.wire ?? ''}};const app=document.getElementById('app');`, after = { html: 600, replace: 900, shadow: 700, frame: 800, dialog: 1000 }[how];
  const put = {
    html: `app.innerHTML=${html};wire(document);${HERE}`,
    replace: `const t=document.createElement('template');t.innerHTML=${html};app.replaceWith(t.content);wire(document);${HERE}`,
    shadow: `customElements.define('halden-panel',class extends HTMLElement{connectedCallback(){const root=this.attachShadow({mode:'open'});root.innerHTML=${literal(`<style>${CSS}</style>`)}+${html};wire(root)}});app.replaceChildren(document.createElement('halden-panel'));${HERE}`,
    frame: `const f=document.createElement('iframe');f.src='/set/${id}/inner';f.title=${literal(brand)};f.onload=()=>{${HERE}};app.replaceChildren(f)`,
    dialog: `const d=document.createElement('dialog');d.innerHTML=${html};document.body.append(d);wire(d);d.showModal();${HERE}`
  }[how];
  return `${how === 'frame' ? `const app=document.getElementById('app');` : wire}setTimeout(()=>{${put}},${after});`;
}

export function layeredPage(seed: string, label: PageClass, template: number, language: LayeredLanguage): LayeredPage {
  // The same random choices for every language of a template.
  const r = random(`${seed}/${label}/${template}`), w = LAYERED_WORDS[language], id = `${label}-${template}-${language}`, layer = LAYERS[Math.floor(template / 5)], at = Math.floor(template / 5), i = template % 5, turn = turnOf(seed);
  const order = CLASSES.indexOf(label), shell = SHELL_NAMES[(template * 3 + order * 2 + turn.shell) % SHELL_NAMES.length], small = (i + turn.small) % 2 ? 'card' : 'bare', split = layer === 'split';
  const run = (part: Part) => part.wire ? `(root=>{${part.wire}})(document);` : '', named = (at + i + turn.named) % 2 === 0, onCanvas = (at + i + turn.canvas) % 3 === 1;
  const titled = (heading: string) => heading === w.challenge.wait || heading === w.plain.wait.heading ? heading : [heading, `${heading} - ${w.brand}`, w.brand][(template + order + turn.title) % 3];
  const outer = (heading: string, main: string, code = '') => document(language, titled(heading), SHELLS[shell](w, heading, main, r), code), inner = (heading: string, part: Part) => document(language, heading || w.brand, SHELLS[small](w, heading, part.html, r), run(part));
  const frame = (name: string, away = false) => `<iframe src="${away ? '%OTHER%' : ''}/set/${id}/${name}" title="${attr(w.brand)}"></iframe>`;
  const page = (widget: string, traits: string[], documents: Record<string, string>, more: Partial<LayeredPage> = {}): LayeredPage => ({ id, label, language, template, widget, framing: layer === 'nested' ? i > 2 ? 'nested frame' : 'frame' : layer === 'cross-origin' ? 'frame' : 'page', layer, shell, traits, documents, ...more });
  /** All of it in the place that the layer names. */
  const placed = (heading: string, part: Part): Record<string, string> => {
    if (layer === 'nested') return i > 2 ? { '': outer('', frame('middle')), middle: document(language, w.brand, frame('inner')), inner: inner(heading, part) } : { '': outer(i === 1 ? heading : '', frame('inner')), inner: inner(i === 1 ? '' : heading, part) };
    if (layer === 'cross-origin') return { '': outer(i % 2 ? heading : '', frame('inner', true)), inner: inner(i % 2 ? '' : heading, part) };
    if (layer !== 'mounted') return { '': outer(heading, part.html, run(part)) };
    const how = MOUNTS[(i + turn.mount) % 5], whole = join({ html: h1(heading) }, part);
    return { '': document(language, titled(heading), SHELLS[shell](w, '', `<div id="app">${how === 'replace' ? `<p>${w.loading}</p>` : ''}</div>`, r), mount(how, whole, id, w.brand)), ...(how === 'frame' ? { inner: inner('', whole) } : {}) };
  };

  if (label === 'otp') {
    const traits = i < 3 ? [HARD[(at * 3 + i + turn.hard) % 5]] : [], code = otp(w, r, turn, template, id, split, traits);
    return page(code.kind, traits, placed(code.heading, code), { entry: code.entry });
  }
  if (label === 'plain') {
    const kind = plainOf(layer, i, turn), part = plain(kind, w, r, template, id);
    return page(kind, LIKENESS[kind] ? [LIKENESS[kind]!] : [], placed(w.plain[kind].heading, part));
  }
  if (label === 'challenge') {
    const kind = split ? CHECK_SPLIT[i] : CHECK_KINDS[i], traits = [named ? 'its markup names it' : 'its markup does not name it'];
    // A waiting page keeps its words outside, and a frame in it holds the box to tick, if there is a frame.
    if (kind === 'interstitial' && (layer === 'nested' || layer === 'cross-origin')) {
      const box = check('checkbox', w, r, named, false), wait = check('interstitial', w, r, named, false);
      return page(kind, traits, layer === 'nested' ? { '': outer(w.challenge.wait, wait.html + frame('middle')), middle: document(language, w.brand, frame('inner')), inner: inner('', box) } : { '': outer(w.challenge.wait, wait.html + frame('inner', true)), inner: inner('', box) });
    }
    return page(kind, traits, placed(kind === 'interstitial' ? w.challenge.wait : w.challenge.headings[(i + at + turn.heading) % 4], check(kind, w, r, named, onCanvas)));
  }

  // Both at once: a code, and a check that has to be passed before the code counts.
  const kind = CHECK_KINDS[(i + at + turn.beside) % 4], alone = layer === 'nested' || layer === 'cross-origin' ? i < 4 : false;
  if (alone) {
    // The code is asked for by the page, and the check comes in a frame of its own.
    const code = otp(w, r, turn, template, id, split, [], { html: frame(layer === 'nested' && i === 3 ? 'middle' : 'inner', layer === 'cross-origin').replace('<iframe ', '<iframe style="height:300px;width:380px" ') }), part = check(kind, w, r, named, onCanvas);
    return page(`${code.kind}+${kind}`, ['the check is in a frame'], { '': outer(code.heading, code.html, run(code)), ...(layer === 'nested' && i === 3 ? { middle: document(language, w.brand, frame('inner')) } : {}), inner: document(language, w.brand, part.html, run(part)) }, { entry: code.entry });
  }
  if (layer === 'mounted') {
    // The code is there from the start and the check comes later, as it does after a second try.
    const code = otp(w, r, turn, template, id, split, []), how = MOUNTS[(i + turn.mount) % 5], part = check(kind, w, r, named, onCanvas);
    return page(`${code.kind}+${kind}`, ['the check comes later'], { '': outer(code.heading, `${code.html}<div id="app"></div>`, run(code) + mount(how, part, id, w.brand)), ...(how === 'frame' ? { inner: document(language, w.brand, part.html, run(part)) } : {}) }, { entry: code.entry });
  }
  const way = ['inside the form', 'after the form', 'before the form', 'over the page', 'inside the form'][(i + turn.place) % 5], part = check(kind, w, r, named, onCanvas, way === 'inside the form'), code = otp(w, r, turn, template, id, split, [], way === 'inside the form' ? { html: part.html } : undefined);
  const both = way === 'before the form' ? join(part, code) : way === 'over the page' ? join(code, { html: `<div class="over"><div role="dialog" aria-modal="true">${part.html}</div></div>`, wire: part.wire }) : way === 'after the form' ? join(code, part) : { html: code.html, wire: `{${code.wire}}{${part.wire ?? ''}}` };
  return page(`${code.kind}+${kind}`, [`the check is ${way}`], placed(code.heading, both), { entry: code.entry });
}

export function layeredSet(seed: string, templates = TEMPLATES, languages: readonly LayeredLanguage[] = LAYERED_LANGUAGES): LayeredPage[] {
  // Fewer templates still touch every layer: 5 takes one of each.
  const chosen = Array.from({ length: Math.min(templates, TEMPLATES) }, (_, n) => templates >= TEMPLATES ? n : (n % 5) * 5 + Math.floor(n / 5));
  return CLASSES.flatMap(label => chosen.flatMap(template => languages.map(language => layeredPage(seed, label, template, language))));
}

/** What a page is made of, without its words: elements and what their attributes say about them, one document after another. */
export function structureOf(page: Pick<SetPage, 'documents'>): string {
  const said = Object.values(page.documents).map(text => text.replace(/<style>.*?<\/style>|<script>.*?<\/script>/gs, '').match(/<[a-z][^>]*>/gi)!.map(tag => tag.replace(/\s(?:aria-label|alt|title|placeholder|value|src|content|lang|action|href)="[^"]*"/g, '')).join('')).join('|');
  const code = Object.values(page.documents).map(text => /dataset\.here|customElements|showModal/g.test(text) ? (/(?:innerHTML|attachShadow|showModal|createElement\('iframe'\)|replaceWith)/.exec(text.slice(text.indexOf('setTimeout(')))?.[0] ?? '') : '').join('|');
  return createHash('sha256').update(`${said}${code}`).digest('hex').slice(0, 16);
}

/** One number for the whole set, so that two runs can show that they looked at the same pages. */
export const fingerprint = (pages: readonly LayeredPage[]): string => createHash('sha256').update(JSON.stringify(pages)).digest('hex');
