/**
 * Which of the checks that Waymark works by itself stands in this document, with marks on its parts for the solvers.
 * Runs in the page, as text (`pageScripts.ts`). `inside`: the document is that of a check, so its parts need no words.
 */
(function detectWidgetsInDom(opts, page, visible, besideField, related, pictured) {
  const { all, text, above, says } = page;
  const area = el => { const box = el.getBoundingClientRect(); return box.width * box.height; };
  const mark = (el, name) => { if (el) el.setAttribute(`data-agent-challenge-${name}`, '1'); };
  function named(el) {
    if (opts.inside) return true;
    for (let up = el, i = 0; up && i < 10; up = above(up), i++) {
      if (/captcha|verif|geetest|yidun|tcaptcha|nc[-_]|puzzle|\u9a8c\u8bc1/i.test(`${up.id || ''} ${typeof up.className === 'string' ? up.className : ''} ${up.getAttribute('aria-label') || ''}`)) return true;
    }
    return false;
  }
  all(opts.marks.map(name => `[${name}]`).join(',')).forEach(el => opts.marks.forEach(name => el.removeAttribute(name)));
  const signal = says.signal.test(text);

  // An answer is typed and sent off by itself only where the page calls the picture and the field by their name.
  const inputs = all('input:not([type="hidden"]),textarea').filter(el => {
    if (el.disabled || !visible(el)) return false;
    return /captcha|\u9a8c\u8bc1\u7801/i.test([el.getAttribute('name'), el.getAttribute('id'), el.getAttribute('placeholder'), el.form ? el.form.textContent || '' : ''].join(' '));
  });
  const images = all('img').filter(img => pictured(img) && visible(img));
  for (const input of inputs) {
    const image = images.find(img => related(input, img));
    if (!image) continue;
    mark(input, 'input');
    mark(image, 'image');
    const container = input.form || input.parentElement, submit = container ? container.querySelector('button[type="submit"],input[type="submit"],button:not([type])') : null;
    mark(submit, 'submit');
    return { kind: 'text_image', hasImage: true, hasInput: true, hasSubmit: !!submit, detail: 'Generic text/image challenge detected' };
  }

  const found = page.slider();
  let grip = found && found.grip, picture = found && found.picture;
  if (!grip && (opts.inside || /\u62d6\u52a8|\u6ed1\u52a8|\u5411\u53f3\u6ed1|\u62fc\u56fe|slide to|drag the|slide the|slide right/i.test(text) || says.puzzle.test(text) || says.pull.test(text))) {
    const pulls = el => Number(/grab|move|pointer/.test(getComputedStyle(el).cursor));
    [grip] = all('[class*="slid" i],[class*="drag" i],[class*="handle" i],[class*="knob" i],[class*="thumb" i],[id*="slid" i],[id*="drag" i],[role="slider"]')
      .filter(el => { const box = el.getBoundingClientRect(); return (signal || named(el)) && visible(el) && box.width >= 16 && box.width <= 100 && box.height >= 16 && box.height <= 100; })
      .sort((a, b) => pulls(b) - pulls(a) || area(a) - area(b));
    for (let box = grip && above(grip), i = 0; box && i < 6 && !picture; i++, box = above(box)) {
      [picture] = Array.from(box.querySelectorAll('img,canvas')).filter(el => visible(el) && el.getBoundingClientRect().width >= 120 && el.getBoundingClientRect().height >= 50).sort((a, b) => area(b) - area(a));
    }
  }
  if (grip) {
    mark(grip, 'handle');
    mark(picture, 'bg');
    return { kind: 'slider', hasImage: !!picture, hasInput: false, hasSubmit: false, detail: 'Slider challenge detected' };
  }

  const clicks = page.ordered(named);
  if (!clicks) return null;
  mark(clicks.canvas, 'canvas');
  mark(clicks.prompt, 'prompt');
  const confirm = Array.from(clicks.box.querySelectorAll('button,[role="button"],input[type="button"],input[type="submit"],a,div,span')).find(el => {
    const label = (el instanceof HTMLInputElement ? el.value : el.textContent) || '';
    return visible(el) && (el.matches('button,[role="button"],input[type="button"],input[type="submit"]') || el.children.length === 0) && /^\s*(\u786e\u5b9a|\u786e\u8ba4|\u63d0\u4ea4|\u9a8c\u8bc1|submit|confirm|verify|done|ok)\s*$/i.test(label);
  });
  mark(confirm, 'confirm');
  return { kind: 'click_sequence', hasImage: true, hasInput: false, hasSubmit: !!confirm, detail: 'Ordered-click challenge detected', tokens: clicks.tokens };
})
