/**
 * What a document says and shows, for `classifier.ts`. Runs in the page, as text (`pageScripts.ts`).
 *
 * Words are counted, and what stands there is looked at, each on its own: whether words matter depends on what stands
 * beside them, and that is decided outside.
 */
(function pageFacts(selectors, page, visible, besideField, related, pictured, pictureName) {
  const { all, some, text, fields, shown, above, says } = page;
  const body = text.slice(0, 50000), title = (document.title || '').slice(0, 200);
  const elsewhere = link => /^https?:$/.test(link.protocol) && link.href.split('#')[0] !== location.href.split('#')[0];
  const known = some(selectors.knownFrame);
  // Something to work. A component of its own may keep what it has in a closed root. Links lead elsewhere.
  const worked = el => el.matches('input:not([type="hidden" i]),button,select,textarea,canvas,iframe,frame,[role="button" i],[role="checkbox" i],[role="slider" i],[tabindex],[onclick]')
    || el.localName.includes('-') || (/^(?:pointer|grab|move)$/.test(getComputedStyle(el).cursor) && !el.closest('a[href]'));
  const within = root => [root, ...Array.from(root.querySelectorAll('*')).slice(0, 500)];
  const wide = el => { const box = el.getBoundingClientRect(); return box.width >= 50 && box.height >= 18; };
  // A box named after a check is one when there is something in it to look at or to work. A line of words is not, nor is
  // a field for a code that comes by message; and a known frame inside it answers for itself.
  const asks = box => {
    const parts = within(box).filter(part => !known.includes(part) && visible(part));
    return parts.some(part => part.matches('iframe,frame,input[type="checkbox" i],[role="checkbox" i],[role="slider" i]') || part.localName.includes('-')
      || (wide(part) && (part.matches('img,svg,canvas') || getComputedStyle(part).backgroundImage !== 'none')))
      || (parts.some(worked) && !parts.some(part => part.matches('input:not([type="button" i]):not([type="submit" i]),textarea')));
  };
  const named = all(selectors.widget).slice(0, 20).some(el => !el.matches('iframe,frame,input,textarea') && shown(el) && asks(el))
    || all('[class*="vcode" i],[id*="vcode" i]').slice(0, 10).some(el => shown(el) && (el.matches('img,canvas') || Array.from(el.querySelectorAll('img,canvas,[role="slider"]')).some(shown)));
  const tick = page.tick(), widget = named || !!page.slider() || !!tick || !!page.choosing() || !!page.ordered(() => false);
  const waiting = page.waiting();

  const images = some('img').slice(0, 60).filter(img => pictured(img) && shown(img) && fields.some(field => related(field, img))), read = page.reading();
  // A canvas has no name to go by, but the field for what it shows has one, and drawn characters are about as high as
  // that field; a chart, a drawing or a signature pad is not.
  const coded = field => /code|captcha|verif|check|answer|yzm/i.test(`${field.name} ${field.id}`) || says.code.test(page.nameOf(field)) || says.signal.test(page.nameOf(field));
  const drawn = some('form canvas').slice(0, 12).filter(canvas => {
    const box = canvas.getBoundingClientRect();
    return box.width >= 50 && box.width >= 2 * box.height && box.height >= 18 && box.height <= 90 && shown(canvas) && fields.some(field => coded(field) && related(field, canvas) && besideField(field, canvas) && box.height <= 3 * field.getBoundingClientRect().height);
  });

  // ---- what else is asked for here ----
  const apart = (field, picture) => { const a = field.getBoundingClientRect(), b = picture.getBoundingClientRect(); return Math.max(0, a.top - b.bottom, b.top - a.bottom) + Math.max(0, a.left - b.right, b.left - a.right); };
  /** The field for what a picture shows is the check's own, with the boxes beside it that take a character each. */
  const answers = new Set([...images, ...(read ? [read.picture] : []), ...drawn].flatMap(picture => {
    const near = fields.filter(field => related(field, picture) && besideField(field, picture)), own = read && read.picture === picture ? read.field : near.sort((a, b) => apart(a, picture) - apart(b, picture))[0];
    return own ? near.filter(field => field === own || (above(field) === above(own) && own.maxLength >= 1 && own.maxLength === field.maxLength)) : [];
  }));
  // A search box in the head of the site belongs to the site, and not to what this page asks for.
  const asked = fields.filter(field => !answers.has(field) && !field.matches('[type="search" i],[role="searchbox" i],[role="search" i] *,[name="q" i],[name="query" i],[name="keyword" i],[name="search" i],[name="wd" i],header [name="s" i]'));
  const options = some('input[type="checkbox" i],input[type="radio" i],textarea').filter(el => !el.disabled && visible(el));
  const form = asked.length > 0 || options.some(el => el !== tick);
  const attribute = /(?:^|[-_])(otp|totp|2fa|mfa|pin|passcode|sms|email[-_]?code|verification[-_]?code|confirmation[-_]?code|auth[-_]?code|security[-_]?code|vcode|approvals[-_]?code|code)(?:$|[-_])/i;
  const single = asked.filter(el => el.getAttribute('maxlength') === '1').length;
  const otpForm = !waiting && (single >= 2 && single <= 8 || asked.some(el => {
    if (el.matches('[autocomplete~="one-time-code" i]')) return true;
    const mode = (el.getAttribute('inputmode') || '').toLowerCase(), type = (el.getAttribute('type') || '').toLowerCase(), most = Number(el.getAttribute('maxlength') || 0);
    return mode === 'numeric' || mode === 'decimal' || type === 'tel' || type === 'number' || (most >= 4 && most <= 8) || attribute.test([el.getAttribute('name'), el.getAttribute('id'), el.getAttribute('data-testid'), el.getAttribute('autocomplete')].filter(Boolean).join(' '));
  }) || (asked.length > 0 && asked.length <= 3 && says.code.test([body.length <= 2000 ? body : '', ...asked.map(el => `${el.placeholder || ''} ${el.getAttribute('aria-label') || ''}`)].join(' '))));

  // ---- what the words are about ----
  // The words of a link are about the page it leads to.
  const count = (words, pattern) => (words.match(pattern) || []).length, signal = new RegExp(says.signal.source, 'gi'), strong = new RegExp(says.strong.source, 'gi');
  const linked = pattern => Array.from(document.links).filter(link => count(link.textContent || '', pattern) && elsewhere(link) && visible(link)).reduce((sum, link) => sum + count(link.innerText || '', pattern), 0);
  const told = count(body, signal), asking = count(body, strong);
  // Nor does the name of something to press ask for anything: it says what pressing it leads to, such as another way to
  // sign in ("by a code we send you"). In Chinese the same word stands for that code and for a captcha. A page that
  // is pressable as a whole says nothing about its words, and what plainly asks for a proof counts wherever it stands.
  const pressed = () => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let sum = 0;
    for (let n = 0; n < 20000 && walker.nextNode(); n++) {
      const words = walker.currentNode.data.trim(), box = walker.currentNode.parentElement;
      if (!words || words.length > 40 || !count(words, signal) || says.strong.test(words) || !box || box.closest('a[href],label,script,style,noscript') || !visible(box)) continue;
      if (box.closest('button,[role="button" i],[role="tab" i],[role="link" i],[onclick]') || getComputedStyle(box).cursor === 'pointer') sum += count(words, signal);
    }
    return sum;
  };
  const strongly = asking > (asking ? linked(strong) : 0);
  // The page asks plainly, and its picture has a name but nothing to show: it is on its way, or was not let through.
  const awaited = strongly && some('img').some(img => pictureName(img) && img.checkVisibility({ visibilityProperty: true }) && fields.some(field => related(field, img)));
  const elsewhereTold = told ? linked(signal) : 0, frames = some('iframe,frame'), sight = frames.flatMap((frame, i) => visible(frame) ? [i] : []);
  return {
    title, length: text.length, textSignal: told > elsewhereTold + (told > elsewhereTold && getComputedStyle(document.body).cursor !== 'pointer' ? pressed() : 0),
    controls: document.body ? within(document.body).some(el => worked(el) && visible(el)) : false,
    field: images.length > 0 && fields.some(el => el.matches('[name*="captcha" i],[id*="captcha" i],[placeholder*="captcha" i],[placeholder*="\u9a8c\u8bc1\u7801"]') && images.some(img => related(el, img))),
    widget, knownFrame: known.some(shown), captchaImage: images.length + drawn.length > 0 || !!read || awaited, form, otpForm, otpOnly: otpForm, waiting,
    interstitial: waiting === true || all(selectors.interstitial).some(shown), strongSignal: strongly,
    frameCheck: window !== window.top && !fields.length && some('input[type="checkbox" i]:enabled,[role="checkbox"]:not([aria-disabled="true"])').some(visible),
    frames: sight.length, sight: `${sight.join(' ')} of ${frames.length}`
  };
})
