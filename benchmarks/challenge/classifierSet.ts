import { random, type Random } from './seed.js';
import { LANGUAGES, WORDS, type Language, type Words } from './words.js';

/**
 * Pages whose class is known because they were made for it: a one-time code, a challenge, both, or neither. A template
 * fixes the structure (widget, frames, heading, extras) from the seed; the four languages of a template differ in
 * their words only. Labels come from this generator and not from people.
 */
export const CLASSES = ['otp', 'challenge', 'both', 'plain'] as const;
export type PageClass = typeof CLASSES[number];
export const OTP_WIDGETS = ['one-time-code', 'boxes', 'tel', 'number', 'bare'] as const;
export const CHALLENGE_WIDGETS = ['image', 'slider', 'ordered-click', 'checkbox', 'interstitial'] as const;
export const FRAMINGS = ['page', 'frame', 'nested frame'] as const;

export interface SetPage { id: string; label: PageClass; language: Language; template: number; widget: string; framing: typeof FRAMINGS[number]; /** Path to document; '' is the page itself. */ documents: Record<string, string> }

const document = (language: Language, title: string, body: string) => `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><title>${title}</title><style>body{font:16px sans-serif;margin:24px}input,button{font:inherit;padding:6px}iframe{border:0;width:560px;height:360px}</style></head><body>${body}</body></html>`;

/** The names that sites give their fields: some speak, some do not. */
function otpField(kind: typeof OTP_WIDGETS[number], w: Words, r: Random): string {
  const named = r.pick(['name="code" id="code"', 'name="f1" id="f1"', 'name="otp" id="otp"', 'name="token" id="token"']);
  if (kind === 'boxes') return `<fieldset><legend>${w.code}</legend>${Array.from({ length: 6 }, (_, i) => `<input maxlength="1" size="1" aria-label="${w.code} ${i + 1}" name="d${i}">`).join('')}</fieldset>`;
  const attributes = { 'one-time-code': 'autocomplete="one-time-code" inputmode="numeric"', tel: 'type="tel" maxlength="6"', number: 'type="number"', bare: 'type="text"' }[kind];
  return `<label>${w.code} <input ${named} ${attributes}></label>`;
}

function otpForm(kind: typeof OTP_WIDGETS[number], w: Words, r: Random, id: string): string {
  const extras = [r.next() < 0.6 ? `<button type="button">${w.resend}</button>` : '', r.next() < 0.4 ? `<a href="#other">${w.other}</a>` : ''].join(' ');
  return `<p>${r.pick(w.otpText)}</p><form method="post" action="/receive/${id}">${otpField(kind, w, r)} <button type="submit" data-role="continue">${w.confirm}</button> ${extras}</form>`;
}

const picture = (r: Random, text: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="140" height="48"><rect width="140" height="48" fill="#eef"/><text x="12" y="34" font-size="30" transform="rotate(${r.int(-6, 6)} 70 24)">${text}</text></svg>`)}`;

function challenge(kind: typeof CHALLENGE_WIDGETS[number], w: Words, r: Random): string {
  const spoken = r.next() < 0.6;
  if (kind === 'image') return `<form action="#"><p>${w.imageText}</p><img ${spoken ? 'alt="captcha" id="captcha-img"' : 'alt="" id="img7"'} src="${picture(r, 'K7PX')}" width="140" height="48"> <input name="${spoken ? 'captcha' : 'answer'}"> <button>${w.confirm}</button></form>`;
  if (kind === 'slider') return `<div class="${spoken ? 'captcha-box' : 'box7'}"><p>${w.slide}</p><canvas width="300" height="150" style="background:#9cb"></canvas><div class="${spoken ? 'slider-track' : 't7'}" style="position:relative;width:300px;height:40px;background:#ddd"><div class="${spoken ? 'slider-handle' : 'h7'}" style="position:absolute;width:44px;height:40px;background:#48f;cursor:grab"></div></div></div>`;
  if (kind === 'ordered-click') return `<div class="${spoken ? 'captcha-click' : 'box7'}"><p>${w.order} 【天】【地】【人】</p><canvas width="320" height="180" style="background:#cba"></canvas> <button>${w.confirm}</button></div>`;
  if (kind === 'checkbox') return `<div class="${spoken ? 'verify-box captcha' : 'box7'}" style="border:1px solid #999;padding:16px;width:280px"><label><input type="checkbox"> ${w.human}</label></div>`;
  return `<p>${w.wait}</p><div class="spinner" style="width:40px;height:40px;border:4px solid #999;border-radius:50%"></div>`;
}

/** Forms that ask for something else, some of them on a page with a good deal of text. */
function plainForm(w: Words, which: number, r: Random, id: string): string {
  const form = w.plain[which % w.plain.length], text = Array.from({ length: r.pick([1, 1, 2, 24]) }, () => `<p>${form.text}</p>`).join('');
  const fields = r.shuffle(form.fields).map((field, i) => `<label>${field} <input name="p${i}" ${r.pick(['', '', 'autocomplete="off"', 'maxlength="80"'])}></label><br>`).join('');
  return `<h1>${form.heading}</h1>${text}<form method="post" action="/receive/${id}">${fields}<button type="submit" data-role="continue">${form.button}</button></form>`;
}

/** Puts the content into the page, a frame, or a frame in a frame. The page around it then has little of its own, as on real sign-in pages. */
function framed(framing: SetPage['framing'], id: string, language: Language, title: string, content: string, around: string): Record<string, string> {
  if (framing === 'page') return { '': document(language, title, content + around) };
  const inner = `<iframe src="/set/${id}/inner" title="content"></iframe>`;
  return framing === 'frame' ? { '': document(language, title, inner + around), inner: document(language, title, content) }
    : { '': document(language, title, `<iframe src="/set/${id}/middle" title="content"></iframe>${around}`), middle: document(language, title, inner), inner: document(language, title, content) };
}

function make(seed: string, label: PageClass, template: number, language: Language): SetPage {
  // The same random choices for every language of a template.
  const r = random(`${seed}/${label}/${template}`), w = WORDS[language], id = `${label}-${template}-${language}`, framing = FRAMINGS[Math.floor(template / 5) % 5 % FRAMINGS.length];
  const otp = OTP_WIDGETS[template % 5], widget = CHALLENGE_WIDGETS[template % 5];
  // The site around it: a column of its own width, with more or fewer links.
  const about = `<hr style="width:${280 + 24 * template}px;margin-left:0"><nav>${Array.from({ length: r.int(1, 9) }, (_, i) => `<a href="#${i}">${w.footer.split(' ')[i % 3]}</a>`).join(' ')}</nav>`;
  const otpHeading = w.otpHeadings[r.int(0, 4)], challengeHeading = w.challengeHeadings[r.int(0, 3)];
  const build = (title: string, content: string, shown: string): SetPage => ({ id, label, language, template, widget: shown, framing, documents: framed(framing, id, language, title, content, about) });
  if (label === 'otp') return build(otpHeading, `<h1>${otpHeading}</h1>${otpForm(otp, w, r, id)}`, otp);
  if (label === 'plain') return build(w.plain[template % 5].heading, plainForm(w, template, r, id), 'form');
  if (label === 'challenge') return build(widget === 'interstitial' ? w.wait : challengeHeading, `<h1>${widget === 'interstitial' ? '' : challengeHeading}</h1>${challenge(widget, w, r)}`, widget);
  // Both at once: a code or a sign-in, and a widget to pass before it is accepted. An interstitial has nothing beside it.
  const beside = CHALLENGE_WIDGETS[template % 4];
  return build(otpHeading, `<h1>${otpHeading}</h1>${otpForm(otp, w, r, id)}${challenge(beside, w, r)}`, `${otp}+${beside}`);
}

export function classifierSet(seed: string, templates = 25): SetPage[] {
  return CLASSES.flatMap(label => Array.from({ length: templates }, (_, template) => LANGUAGES.map(language => make(seed, label, template, language))).flat());
}
