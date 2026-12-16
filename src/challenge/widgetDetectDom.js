(function detectWidgetsInDom(opts, visible, related) {
  function area(el) { var r = el.getBoundingClientRect(); return r.width * r.height; }
  function widget(el) {
    if (opts.inside) return true;
    for (var n = el, i = 0; n && i < 10; n = n.parentElement, i++) {
      if (/captcha|verif|geetest|yidun|tcaptcha|nc[-_]|puzzle|\u9a8c\u8bc1/i.test((n.id || '') + ' ' + (typeof n.className === 'string' ? n.className : '') + ' ' + (n.getAttribute('aria-label') || ''))) return true;
    }
    return false;
  }
  document.querySelectorAll(opts.marks.map(function (m) { return '[' + m + ']'; }).join(',')).forEach(function (el) {
    opts.marks.forEach(function (m) { el.removeAttribute(m); });
  });
  var text = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 50000);
  var signal = new RegExp(opts.signal, 'i').test(text);

  var inputs = Array.from(document.querySelectorAll('input:not([type="hidden"]),textarea')).filter(function (el) {
    if (el.disabled || !visible(el)) return false;
    var form = el.form;
    return /captcha|\u9a8c\u8bc1\u7801/i.test([el.getAttribute('name'), el.getAttribute('id'), el.getAttribute('placeholder'), form ? form.textContent || '' : ''].join(' '));
  });
  var images = Array.from(document.images).filter(function (img) {
    var r = img.getBoundingClientRect();
    var shown = r.width >= 30 && r.height >= 14 && visible(img);
    return shown && /captcha|seccode|kaptcha|checkcode|vcode|\u9a8c\u8bc1\u7801/i.test([img.src, img.alt, img.id, typeof img.className === 'string' ? img.className : ''].join(' '));
  });
  for (var input of inputs) {
    var image = images.find(function (img) { return related(input, img); });
    if (!image) continue;
    input.setAttribute('data-agent-challenge-input', '1');
    image.setAttribute('data-agent-challenge-image', '1');
    var container = input.form || input.parentElement;
    var submit = container ? container.querySelector('button[type="submit"],input[type="submit"],button:not([type])') : null;
    if (submit) submit.setAttribute('data-agent-challenge-submit', '1');
    return { kind: 'text_image', hasImage: true, hasInput: true, hasSubmit: !!submit, detail: 'Generic text/image challenge detected' };
  }

  if (opts.inside || /\u62d6\u52a8|\u6ed1\u52a8|\u5411\u53f3\u6ed1|\u62fc\u56fe|slide to|drag the|slide the|slide right/i.test(text)) {
    var grips = Array.from(document.querySelectorAll('[class*="slid" i],[class*="drag" i],[class*="handle" i],[class*="knob" i],[class*="thumb" i],[id*="slid" i],[id*="drag" i],[role="slider"]'))
      .filter(function (el) { var r = el.getBoundingClientRect(); return (signal || widget(el)) && visible(el) && r.width >= 16 && r.width <= 100 && r.height >= 16 && r.height <= 100; })
      .sort(function (a, b) { return (Number(/grab|move|pointer/.test(getComputedStyle(b).cursor)) - Number(/grab|move|pointer/.test(getComputedStyle(a).cursor))) || area(a) - area(b); });
    if (grips[0]) {
      grips[0].setAttribute('data-agent-challenge-handle', '1');
      for (var i = 0, sbox = grips[0].parentElement; sbox && i < 6; i++, sbox = sbox.parentElement) {
        var pics = Array.from(sbox.querySelectorAll('img,canvas')).filter(function (el) { return visible(el) && el.getBoundingClientRect().width >= 120 && el.getBoundingClientRect().height >= 50; }).sort(function (a, b) { return area(b) - area(a); });
        if (pics[0]) { pics[0].setAttribute('data-agent-challenge-bg', '1'); break; }
      }
      return { kind: 'slider', hasImage: !!document.querySelector('[data-agent-challenge-bg]'), hasInput: false, hasSubmit: false, detail: 'Slider challenge detected' };
    }
  }

  var order = /\u4f9d\u6b21\u70b9\u51fb|\u6309\u987a\u5e8f\u70b9\u51fb|\u987a\u5e8f\u70b9\u51fb|click (on )?(the )?.{0,40}in (this |the following )?order|in the order shown/i;
  if (order.test(text) && document.body) {
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    var hint = null;
    while (walker.nextNode()) {
      var p = walker.currentNode.parentElement;
      if (p && order.test(walker.currentNode.textContent || '') && visible(p)) { hint = p; break; }
    }
    var box = hint, canvas = null;
    for (var j = 0; box && j < 6; j++, box = box.parentElement) {
      canvas = Array.from(box.querySelectorAll('img,canvas')).filter(function (el) { return visible(el) && el.getBoundingClientRect().width >= 150 && el.getBoundingClientRect().height >= 100; }).sort(function (a, b) { return area(b) - area(a); })[0] || null;
      if (canvas) break;
    }
    if (hint && canvas && (signal || widget(hint))) {
      canvas.setAttribute('data-agent-challenge-canvas', '1');
      var prompt = hint;
      while (prompt.parentElement && !prompt.parentElement.contains(canvas) && prompt.parentElement.getBoundingClientRect().height <= 90) prompt = prompt.parentElement;
      prompt.setAttribute('data-agent-challenge-prompt', '1');
      var chunks = [], pw = document.createTreeWalker(prompt, NodeFilter.SHOW_TEXT);
      while (pw.nextNode()) {
        var pe = pw.currentNode.parentElement, ctrl = pe ? pe.closest('button,a,[role="button"]') : null;
        if (pe && visible(pe) && (!ctrl || ctrl === prompt || !prompt.contains(ctrl))) chunks.push(pw.currentNode.textContent || '');
      }
      var full = chunks.join('').replace(/\s+/g, ' ').trim(), hit = full.match(order);
      var rawSaid = hit ? full.slice((hit.index || 0) + hit[0].length).trim() : '';
      var lead = /^(?:[\s:\uff1a,\uff0c]+|(?:\u4e0b\u56fe|\u56fe\u4e2d|\u56fe\u7247|\u4e0b\u9762|\u753b\u9762)(?:\u4e2d|\u91cc|\u5185|\u7684)?(?:\u7684)?(?:\u6587\u5b57|\u5b57\u7b26|\u6c49\u5b57|\u56fe\u6807|\u5185\u5bb9|\u76ee\u6807)?[\s:\uff1a,\uff0c]*)+/;
      var said = rawSaid.replace(lead, '').replace(/[\s.\u3002\uff01!]+$/, '');
      var quoteRe = /[\u3010\u300c\u201c"'\u300e]([^\u3011\u300d\u201d"'\u300f]{1,8})[\u3011\u300d\u201d"'\u300f]/g;
      var quoted = Array.from((said || full).matchAll(quoteRe), function (m) { return m[1]; });
      var words = said.split(/[\s,\uff0c\u3001]+/).filter(Boolean);
      var tokens = quoted.length ? quoted : words.length > 1 ? words : words[0] && /^[\u4e00-\u9fff]{2,6}$/.test(words[0]) ? Array.from(words[0]) : [];
      if (tokens.length > 6 || tokens.some(function (t) { return t.length > 8; })) tokens = [];
      var confirm = Array.from(box ? box.querySelectorAll('button,[role="button"],input[type="button"],input[type="submit"],a,div,span') : []).find(function (el) {
        var nativeBtn = el.matches('button,[role="button"],input[type="button"],input[type="submit"]');
        var label = (el instanceof HTMLInputElement ? el.value : el.textContent) || '';
        return visible(el) && (nativeBtn || el.children.length === 0) && /^\s*(\u786e\u5b9a|\u786e\u8ba4|\u63d0\u4ea4|\u9a8c\u8bc1|submit|confirm|verify|done|ok)\s*$/i.test(label);
      });
      if (confirm) confirm.setAttribute('data-agent-challenge-confirm', '1');
      return { kind: 'click_sequence', hasImage: true, hasInput: false, hasSubmit: !!confirm, detail: 'Ordered-click challenge detected', tokens: tokens };
    }
  }
  return null;
})
