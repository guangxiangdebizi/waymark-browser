/**
 * What a check is made of, found by what it does (#437): a grip that slides along a track, a picture with fields for
 * what it shows, a box to tick, pictures to choose from, a picture to click in an order. Classes and ids are not asked,
 * because half of the widgets have none that speak, and words only confirm, because pages write about checks as well.
 *
 * Runs in the page, as text (`pageScripts.ts`): nothing here may need anything from outside but its arguments.
 */
(function checkParts(words, visible, besideField, related) {
  const says = Object.fromEntries(Object.entries(words).map(([name, source]) => [name, new RegExp(source, 'i')]));
  /** The document and every open shadow root in it: a component keeps what it shows in one, and `document` does not look there. */
  const roots = [document];
  for (const root of roots) for (const el of root.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  const all = selector => roots.flatMap(root => Array.from(root.querySelectorAll(selector)));
  // A long page is searched for these once, and not once for each question. Nothing moves while this runs, so a box is
  // measured once as well.
  const things = all('input,textarea,img,canvas,svg,iframe,frame,[role]'), some = selector => things.filter(el => el.matches(selector));
  const rects = new Map(), rect = el => { let box = rects.get(el); if (!box) rects.set(el, box = el.getBoundingClientRect()); return box; };
  const above = el => el.parentElement || (el.parentNode instanceof ShadowRoot ? el.parentNode.host : null);
  /** Without the content of shadow roots, which is no part of `innerText`. */
  const plain = el => (el.innerText || '').replace(/\s+/g, ' ').trim();
  const text = roots.map(root => root === document ? (document.body && document.body.innerText) || '' : Array.from(root.children).filter(el => el.checkVisibility()).map(el => el.innerText || '').join('\n')).join('\n');
  const shown = el => { const box = rect(el); return box.width > 20 && box.height > 10 && visible(el); };
  const cursor = el => getComputedStyle(el).cursor;

  /** The words around an element: of the largest box around it that says no more than a widget does. */
  function around(el, most = 300) {
    let said = '', inside = '';
    for (let box = above(el); box; box = above(box)) {
      // The element that a shadow root hangs on has none of its words.
      if (box.shadowRoot) inside = said;
      const now = `${inside} ${plain(box)}`.trim();
      if (now.length > most) break;
      said = now;
    }
    return said;
  }

  const FILLED = 'input:not([type="hidden" i])', PRESSED = /^(?:button|submit|reset|image|checkbox|radio|file|range|color)$/;
  const fields = some(FILLED).filter(el => !el.disabled && !PRESSED.test((el.getAttribute('type') || el.type || 'text').toLowerCase()) && shown(el));

  /** What a field or a box is called: by its label, or by the few words it stands beside. */
  const nameOf = el => el.getAttribute('aria-label') || (el.labels && Array.from(el.labels).map(plain).join(' ')) || el.getAttribute('placeholder') || (el.closest('label') && plain(el.closest('label'))) || (above(el) && plain(above(el)).length <= 80 && plain(above(el))) || '';

  // ---- a picture to read, and the fields for what it shows ----
  /** A picture that asks to be read cannot say in its alternative text what it shows; a logo does. */
  const silent = el => { const said = [el.getAttribute('alt'), el.getAttribute('aria-label'), el.getAttribute('title')].filter(Boolean).join(' ').trim(); return !said || says.signal.test(said); };
  /** Characters in a row: wider than high, and about as high as a line or two. */
  const inRow = el => { const box = rect(el); return box.width >= 50 && box.width <= 420 && box.height >= 18 && box.height <= 90 && box.width >= 1.5 * box.height; };
  const painted = el => el.matches('img,canvas,svg') || getComputedStyle(el).backgroundImage.includes('url(');
  function reading() {
    if (!fields.length) return null;
    // A picture can be painted by the style sheet as well: looked for only where the words speak of one.
    const beside = says.read.test(text) ? fields.slice(0, 12).flatMap(field => { const group = above(field) && above(above(field)) || above(field); return group ? Array.from(group.querySelectorAll('*')).slice(0, 100).filter(el => inRow(el) && !el.matches('img,canvas,svg,input,button') && painted(el)) : []; }) : [];
    for (const picture of [...some('img,canvas,svg').slice(0, 200), ...beside]) {
      if (!inRow(picture) || picture.closest('a[href],button,[role="button" i]') || !silent(picture) || !shown(picture)) continue;
      const box = rect(picture), near = fields.filter(field => related(field, picture) && besideField(field, picture));
      if (!near.length) continue;
      // Boxes right under it, as many as fit its characters. Between a logo and the boxes for a code stands what they are for.
      const cells = near.filter(field => field.maxLength >= 1 && field.maxLength <= 4 && Math.abs(rect(field).top - rect(near[0]).top) < 5), signs = cells.reduce((sum, field) => sum + field.maxLength, 0), first = rect(near[0]);
      // A board of letters has more of them.
      const fits = cells.length >= 2 && fields.filter(field => field.maxLength === cells[0].maxLength).length <= cells.length + 8 && signs >= 4 && signs <= 8 && box.width / signs >= 0.35 * box.height && box.width / signs <= 1.3 * box.height;
      if (fits && Math.max(first.top - box.bottom, box.top - first.bottom) <= first.height) return { picture, field: cells[0] };
      // In the line of the field that asks for a code. The picture beside the code of a card shows where that is printed.
      const level = near.find(one => { const own = rect(one); return own.top < box.bottom - box.height / 2 && own.bottom > box.top + box.height / 2 && Math.max(box.left - own.right, own.left - box.right) <= 40 && !one.matches('[autocomplete^="cc-" i],[name*="cvv" i],[name*="cvc" i],[name*="csc" i]') && (says.code.test(nameOf(one)) || says.signal.test(nameOf(one))); });
      if (level) return { picture, field: level };
      const field = near.find(one => says.read.test(nameOf(one))) || (says.read.test(around(picture)) ? near.sort((a, b) => far(a, box) - far(b, box))[0] : undefined);
      if (field) return { picture, field };
    }
    return null;
  }
  const far = (el, box) => { const own = rect(el); return Math.max(0, own.top - box.bottom, box.top - own.bottom) + Math.max(0, own.left - box.right, box.left - own.right); };

  // ---- a grip in its track ----
  const NAMED_GRIP = '[class*="slid" i],[class*="drag" i],[class*="handle" i],[class*="knob" i],[class*="thumb" i],[id*="slid" i],[id*="drag" i],[role="slider" i]';
  const DRAGGED = /grab|move|(?:e|w|ew|col)-resize/;
  const size = el => { const box = rect(el); return box.width >= 16 && box.width <= 100 && box.height >= 16 && box.height <= 100; };
  /** The one thing to pull in a line of its own, still at its start. A range of prices has two, a gallery has many. */
  function grips(box) {
    const inside = Array.from(box.querySelectorAll('*'));
    if (inside.length > 300) return [];
    const loose = inside.filter(el => size(el) && !el.matches('img,input,a[href]') && (el.matches(`${NAMED_GRIP},button,[role="button" i]`) || /pointer/.test(cursor(el)) || DRAGGED.test(cursor(el))) && visible(el));
    return loose.flatMap(grip => {
      const own = rect(grip);
      let track = above(grip);
      while (track && box.contains(track) && rect(track).width < 2.5 * own.width) track = above(track);
      if (!track || !box.contains(track)) return [];
      const line = rect(track);
      if (line.width < 120 || line.width > 760 || line.height > own.height + 30 || own.left - line.left > Math.max(14, 0.12 * line.width)) return [];
      return loose.some(other => other !== grip && track.contains(other) && !grip.contains(other) && !other.contains(grip)) ? [] : [{ grip, line, track, sure: DRAGGED.test(cursor(grip)) || grip.matches(NAMED_GRIP) }];
    });
  }
  /** The track runs along a picture: about as wide as it, and close above or below. */
  const along = ({ line }, area) => line.width >= 0.6 * area.width && line.width <= 1.5 * area.width && Math.abs(line.left - area.left) <= 0.3 * area.width && (line.top > area.bottom - 4 && line.top - area.bottom <= 90 || line.bottom < area.top + 4 && area.top - line.bottom <= 90);
  const broad = el => { const box = rect(el); return box.width >= 120 && box.width <= 700 && box.height >= 50 && box.height <= 500; };
  /** A small picture that lies on the left part of a large one, about as wide as high. The mark on a map is a line of letters. */
  const on = (piece, big) => { const a = rect(piece), b = rect(big); return piece !== big && a.width >= 24 && a.width < 0.45 * b.width && a.width <= 2 * a.height && a.height <= 2 * a.width && a.height < b.height && a.top < b.bottom && a.bottom > b.top && a.left >= b.left - 4 && a.left <= b.left + 0.35 * b.width; };
  function slider() {
    const pictures = some('img,canvas,svg').slice(0, 400), large = pictures.filter(broad), small = pictures.filter(el => rect(el).width >= 16 && rect(el).width <= 160);
    const speaks = says.signal.test(text) || (text.match(new RegExp(says.strong.source, 'gi')) || []).some(hit => !says.pull.test(hit));
    // A picture with a piece on it and one thing to pull beside it, both at their start: that needs no words. Words that
    // say something else, such as the size of a photo, are enough against it, if they are in a language that is known here.
    // A script that writes the page anew leaves it without a root for a moment.
    const language = document.documentElement ? document.documentElement.lang : '', unread = !!language && !says.spoken.test(language);
    for (const big of large) {
      const piece = small.find(el => on(el, big) && visible(el));
      if (!piece || !visible(big)) continue;
      const area = rect(big);
      for (let box = above(big), up = 0; box && up < 6 && rect(box).height <= area.height + 260; box = above(box), up++) {
        const pulled = grips(box).find(found => found.sure && along(found, area) && Math.abs((rect(piece).left - area.left) - (rect(found.grip).left - found.line.left)) <= 14);
        if (pulled && (speaks || unread || !plain(box) || says.puzzle.test(plain(box)))) return { grip: pulled.grip, picture: big, piece };
      }
    }
    if (!says.puzzle.test(text) && !(speaks && says.pull.test(text))) return null;
    for (const hint of [...sayers(says.puzzle), ...(speaks ? sayers(says.pull) : [])]) {
      for (let box = hint, up = 0; box && up < 5 && box !== document.body; box = above(box), up++) {
        const pulled = grips(box);
        if (!pulled.length) continue;
        const picture = Array.from(box.querySelectorAll('*')).find(el => broad(el) && painted(el) && visible(el) && pulled.some(found => along(found, rect(el))));
        // Without a picture the page has to speak of a check: "slide to pay" is none. A button at the start of a line is
        // something to pull only if that line says so.
        const found = picture ? pulled.find(one => along(one, rect(picture))) : pulled.find(one => says.puzzle.test(plain(one.track)) || (speaks && (one.sure || says.pull.test(plain(one.track)))));
        if (found) return { grip: found.grip, picture, piece: undefined };
      }
    }
    return null;
  }
  /** The elements that hold the words, not those around them. */
  function sayers(pattern) {
    const found = [];
    for (const root of roots) {
      const walker = document.createTreeWalker(root === document ? document.body || document : root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode() && found.length < 10) { const el = walker.currentNode.parentElement; if (el && !el.matches('script,style,noscript') && pattern.test(walker.currentNode.data) && visible(el)) found.push(el); }
    }
    return found;
  }

  // ---- a box to tick ----
  function tick() {
    const boxes = some('input[type="checkbox" i],[role="checkbox" i]').filter(el => !el.disabled && el.getAttribute('aria-disabled') !== 'true' && (visible(el) || (el.labels && Array.from(el.labels).some(visible))));
    return boxes.find(el => !(el.checked || el.getAttribute('aria-checked') === 'true') && says.human.test(nameOf(el))) || null;
  }

  // ---- pictures to choose from ----
  function choosing() {
    if (!says.every.test(text)) return null;
    for (const hint of sayers(says.every)) for (let box = hint, up = 0; box && up < 5; box = above(box), up++) {
      const pictures = Array.from(box.querySelectorAll('*')).slice(0, 300).filter(el => { const own = rect(el); return own.width >= 40 && own.width <= 220 && own.height >= 40 && painted(el) && visible(el); }), first = pictures[0] && rect(pictures[0]);
      if (pictures.filter(el => Math.abs(rect(el).width - first.width) < 3 && Math.abs(rect(el).height - first.height) < 3).length >= 4) return box;
    }
    return null;
  }

  // ---- a picture to click in, one thing after the other ----
  const LEAD = /^(?:[\s:\uff1a,\uff0c]+|(?:\u4e0b\u56fe|\u56fe\u4e2d|\u56fe\u7247|\u4e0b\u9762|\u753b\u9762)(?:\u4e2d|\u91cc|\u5185|\u7684)?(?:\u7684)?(?:\u6587\u5b57|\u5b57\u7b26|\u6c49\u5b57|\u56fe\u6807|\u5185\u5bb9|\u76ee\u6807)?[\s:\uff1a,\uff0c]*)+/;
  const QUOTED = /[\u3010\u300c\u201c"'\u300e]([^\u3011\u300d\u201d"'\u300f]{1,8})[\u3011\u300d\u201d"'\u300f]/g;
  /** What to click, as far as the words around the picture say it. */
  function asked(prompt) {
    const chunks = [], walker = document.createTreeWalker(prompt, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement, control = el ? el.closest('button,a,[role="button"]') : null;
      if (el && visible(el) && (!control || control === prompt || !prompt.contains(control))) chunks.push(walker.currentNode.textContent || '');
    }
    const full = chunks.join('').replace(/\s+/g, ' ').trim(), hit = full.match(says.order), after = hit ? full.slice((hit.index || 0) + hit[0].length).trim() : '';
    const said = after.replace(/^[^:\uff1a]{0,24}[:\uff1a](?=.)/, '').replace(LEAD, '').replace(/[\s.\u3002\uff01!]+$/, '');
    const quoted = Array.from((said || full).matchAll(QUOTED), found => found[1]), parts = said.split(/[\s,\uff0c\u3001]+/).filter(Boolean);
    /** Named one by one. A run of signs is a word as well: "click the words in the right order". */
    const listed = quoted.length > 1 || parts.length > 1 || /[:\uff1a]/.test(after);
    const tokens = quoted.length ? quoted : parts.length > 1 ? parts : parts[0] && /^[\u4e00-\u9fff]{2,6}$/.test(parts[0]) ? Array.from(parts[0]) : [];
    return tokens.length > 6 || tokens.some(token => token.length > 8) ? { tokens: [], listed: false } : { tokens, listed: listed && tokens.length > 1 && tokens.every(token => token.length <= 2) };
  }
  function ordered(named) {
    if (!says.order.test(text)) return null;
    for (const hint of sayers(says.order)) {
      let box = hint, canvas;
      for (let up = 0; box && up < 6; up++, box = above(box)) {
        canvas = Array.from(box.querySelectorAll('img,canvas')).filter(el => rect(el).width >= 150 && rect(el).height >= 100 && visible(el)).sort((a, b) => rect(b).width * rect(b).height - rect(a).width * rect(a).height)[0];
        if (canvas) break;
      }
      if (!canvas) continue;
      let prompt = hint;
      while (above(prompt) && !above(prompt).contains(canvas) && rect(above(prompt)).height <= 90) prompt = above(prompt);
      const { tokens, listed } = asked(prompt);
      if (says.signal.test(text) || named(hint) || /pointer|crosshair/.test(cursor(canvas)) || listed) return { prompt, canvas, box, tokens };
    }
    return null;
  }

  // ---- a page that lets the visitor wait while it looks at the browser ----
  /** A title counts as a whole; a sign of Chinese or Japanese says as much as two or three letters. */
  const amount = said => said.length + 1.5 * (said.match(/[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/g) || []).length;
  function waiting() {
    const whole = new RegExp(`^\\s*(?:${words.wait})[\\s.!\u2026\u3002]*$`, 'i'), titled = whole.test(document.title || '');
    if (!titled && !all('h1,h2,p,[role="heading"],[role="status"]').slice(0, 60).some(el => whole.test(el.textContent || '') && visible(el))) return undefined;
    if (fields.length) return false;
    const rest = Array.from(document.links).reduce((left, link) => left.replace(link.innerText || '', ''), text).trim();
    // Before its script has run such a page has no more than its title and the name of the site.
    return amount(rest) <= 900 && says.proving.test(rest) || (titled && amount(rest.replace((document.title || '').trim(), '')) <= 30);
  }

  return { all, some, text, fields, shown, above, nameOf, says, reading, slider, tick, choosing, ordered, waiting };
})
