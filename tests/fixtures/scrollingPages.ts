import type { Site } from './perception.js';

/**
 * Pages that hold only what is in view, built the way list and grid components do it, each with the text it stands for.
 * The text is computed here and by the page from the same formulas, so it is the ground truth.
 */
const WORDS = 'harbour kettle ladder meadow needle orchard pencil quarry ribbon saddle timber velvet'.split(' ');
const words = (n: number, count: number) => Array.from({ length: count }, (_, i) => WORDS[(n * 7 + i * 5 + (n * i) % 11) % WORDS.length]).join(' ');

export const ROWS = 5000;
/** Five rows in a row that read the same, again and again: real duplicates, side by side and far apart. */
export const rowText = (n: number) => n % 25 >= 3 && n % 25 < 8 ? 'No comment' : `Row ${n} ${words(n, 2 + n % 9)}`;
export const rows = (count = ROWS) => Array.from({ length: count }, (_, n) => rowText(n));

const shared = `const WORDS = ${JSON.stringify(WORDS)}, words = (n, count) => Array.from({ length: count }, (_, i) => WORDS[(n * 7 + i * 5 + (n * i) % 11) % WORDS.length]).join(' ');
  const rowText = ${rowText.toString()};`;

/**
 * A list whose elements are used again for other rows, so their order in the document is no order at all. Heights differ:
 * known beforehand, or `measured` after a row is drawn, which moves everything below it.
 */
const list = (count: number, measured: boolean) => `<title>List</title><body style="margin:0"><h1>Entries</h1><nav>Home</nav>
  <div id="list" style="height:480px;width:420px;overflow:auto;border:1px solid"><div id="inner" style="position:relative"></div></div><footer>About this list</footer><script>
  ${shared}
  const box = document.getElementById('list'), inner = document.getElementById('inner'), measured = ${measured}, count = ${count};
  const size = Array.from({ length: count }, (_, n) => measured ? 40 : 22 + (n * 37 % 5) * 9), pool = [];
  const topOf = n => { let y = 0; for (let i = 0; i < n; i++) y += size[i]; return y; };
  const draw = () => {
    let first = 0, y = 0;
    while (first < count - 1 && y + size[first] < box.scrollTop) y += size[first++];
    first = Math.max(0, first - 3);
    let last = first, end = topOf(first);
    const start = end;
    while (last < count && end < box.scrollTop + box.clientHeight + 90) end += size[last++];
    while (pool.length < last - first) pool.push(inner.appendChild(Object.assign(document.createElement('div'), { className: 'row' })));
    pool.forEach(node => { node.hidden = true; });
    let at = start, changed = false;
    for (let n = first; n < last; n++) {
      const node = pool[n % pool.length];
      node.hidden = false;
      node.textContent = rowText(n);
      node.style.cssText = 'position:absolute;left:0;width:100%;transform:translateY(' + at + 'px);' + (measured ? 'padding:5px 0' : 'overflow:hidden;white-space:nowrap;height:' + size[n] + 'px');
      if (measured && node.offsetHeight !== size[n]) { size[n] = node.offsetHeight; changed = true; }
      at += size[n];
    }
    inner.style.height = topOf(count) + 'px';
    if (changed) requestAnimationFrame(draw);
  };
  let due = 0;
  box.addEventListener('scroll', () => { cancelAnimationFrame(due); due = requestAnimationFrame(draw); });
  draw();</script></body>`;

export const BLOCKS = 700;
/** A block of the document: a heading, a paragraph, or a row of a small table. */
const block = (n: number) => n % 40 === 0 ? `Chapter ${n / 40 + 1}` : n % 40 >= 20 && n % 40 < 24 ? `${words(n, 1)}\t${n}\t${n * 3}` : n % 7 === 0 ? 'See above.' : `${n}. ${words(n, 12 + n * 13 % 70)}.`;
export const documentLines = () => Array.from({ length: BLOCKS }, (_, n) => block(n));
/** Blocks come and go with new elements each time; what is above and below is one empty box of that height. */
const documentBody = `<title>Body</title><body style="margin:0"><div id="scroll" style="height:100vh;overflow:auto;overflow-anchor:none"><div style="position:sticky;top:0;background:#eee">Shared document</div><div id="above"></div><div id="page" style="width:560px"></div><div id="below"></div></div><script>
  const lines = ${JSON.stringify(documentLines())}, scroll = document.getElementById('scroll'), page = document.getElementById('page');
  const make = (text, n) => {
    if (text.includes('\\t')) { const table = document.createElement('table'); table.innerHTML = '<tr>' + text.split('\\t').map(cell => '<td>' + cell + '</td>').join('') + '</tr>'; return table; }
    return Object.assign(document.createElement(n % 40 ? 'div' : 'h2'), { textContent: text });
  };
  // The heights are known to the component, as an editor knows its layout.
  const heights = lines.map((text, n) => { const el = make(text, n); page.replaceChildren(el); return page.offsetHeight + (n % 40 ? 0 : 0); }), tops = [0];
  heights.forEach((h, n) => tops.push(tops[n] + h));
  const draw = () => {
    const from = scroll.scrollTop - 250, to = scroll.scrollTop + scroll.clientHeight + 250;
    const first = Math.max(0, tops.findIndex(y => y > from) - 1), until = tops.findIndex(y => y > to), last = until < 0 ? lines.length : until;
    document.getElementById('above').style.height = tops[first] + 'px';
    page.replaceChildren(...lines.slice(first, last).map((text, i) => { const box = document.createElement('div'); box.style.cssText = 'height:' + heights[first + i] + 'px;overflow:hidden'; box.append(make(text, first + i)); return box; }));
    document.getElementById('below').style.height = tops[lines.length] - tops[last] + 'px';
  };
  let due; scroll.addEventListener('scroll', () => { clearTimeout(due); due = setTimeout(draw, 16); });
  draw();</script></body>`;

export const GRID = { rows: 260, columns: 45 };
export const cellText = (row: number, column: number) => (row * column) % 9 === 0 ? '0' : (row + column) % 13 === 0 ? '' : `r${row}c${column}`;
export const gridLines = () => Array.from({ length: GRID.rows }, (_, row) => Array.from({ length: GRID.columns }, (_, column) => cellText(row, column)).join('\t'));
export const gridHeader = () => Array.from({ length: GRID.columns }, (_, column) => `Column ${column}`).join('\t');
/** Only the cells in view exist, in both directions, and are used again. `named`: with the roles of a grid; without, bare boxes. */
const grid = (named: boolean) => `<title>Grid</title><body style="margin:0"><p>Quarterly figures</p>
  <div ${named ? 'role="grid"' : ''} style="width:640px"><div style="overflow:hidden;height:24px;position:relative" id="head" ${named ? 'role="row"' : ''}></div>
  <div id="body" style="height:400px;overflow:auto;position:relative"><div id="inner" style="position:relative"></div></div></div><script>
  const cellText = ${cellText.toString()}, R = ${GRID.rows}, C = ${GRID.columns}, H = 26, body = document.getElementById('body'), inner = document.getElementById('inner'), head = document.getElementById('head');
  const width = c => 60 + c * 17 % 50, left = [0]; for (let c = 0; c < C; c++) left.push(left[c] + width(c));
  inner.style.cssText += ';height:' + R * H + 'px;width:' + left[C] + 'px';
  const pool = new Map(), take = (key, parent, role) => { let el = pool.get(key); if (!el) { pool.set(key, el = parent.appendChild(document.createElement('div'))); ${named ? "el.setAttribute('role', role);" : ''} } el.hidden = false; return el; };
  const draw = () => {
    for (const el of pool.values()) el.hidden = true;
    const top = Math.max(0, Math.floor(body.scrollTop / H) - 2), bottom = Math.min(R, Math.ceil((body.scrollTop + body.clientHeight) / H) + 2);
    const from = Math.max(0, left.findIndex(x => x > body.scrollLeft) - 2), edge = left.findIndex(x => x > body.scrollLeft + body.clientWidth), to = edge < 0 ? C : Math.min(C, edge + 1);
    for (let c = from; c < to; c++) { const cell = take('h' + c % 24, head, 'columnheader'); cell.textContent = 'Column ' + c; cell.style.cssText = 'position:absolute;top:0;height:24px;overflow:hidden;width:' + width(c) + 'px;left:' + (left[c] - body.scrollLeft) + 'px'; }
    for (let r = top; r < bottom; r++) {
      const row = ${named} ? take('r' + r % 40, inner, 'row') : inner, y = r * H;
      if (row !== inner) row.style.cssText = 'position:absolute;height:26px;width:100%;transform:translateY(' + y + 'px)';
      for (let c = from; c < to; c++) { const cell = take('c' + r % 40 + '/' + c % 24, row, 'gridcell'); cell.textContent = cellText(r, c); cell.style.cssText = 'position:absolute;height:26px;overflow:hidden;width:' + width(c) + 'px;left:' + left[c] + 'px;top:' + (row === inner ? y : 0) + 'px'; }
    }
  };
  let due = 0; body.addEventListener('scroll', () => { cancelAnimationFrame(due); due = requestAnimationFrame(draw); });
  draw();</script></body>`;

export const FEED = { posts: 90, atOnce: 15 };
export const postText = (n: number) => n % 6 === 2 || n % 6 === 3 ? 'Thank you!' : `Post ${n}: ${words(n, 6 + n % 20)}`;
export const posts = (count = FEED.posts) => Array.from({ length: count }, (_, n) => postText(n));
/** The page itself scrolls, and near its end it asks the server for more. */
const feed = (query: string) => `<title>Feed</title><body style="margin:0"><header style="position:sticky;top:0;background:#fff">My feed</header><main id="feed"></main><p id="state">Loading more</p><script>
  const feed = document.getElementById('feed'); let at = 0, busy = false, done = false;
  const more = async () => {
    if (busy || done) return; busy = true;
    const { posts, last } = await (await fetch('/api/feed?after=' + at + '${query}')).json();
    for (const text of posts) feed.append(Object.assign(document.createElement('article'), { textContent: text, style: 'padding:14px 0;border-bottom:1px solid' }));
    at += posts.length; done = last; busy = false; if (done) document.getElementById('state').textContent = 'That is all';
    if (document.documentElement.scrollHeight <= innerHeight + 300) more();
  };
  addEventListener('scroll', () => { if (scrollY + innerHeight > document.documentElement.scrollHeight - 300) more(); });
  more();</script></body>`;

export const BOARD = { groups: 12, each: 40 };
export const boardLine = (group: number, n: number) => n % 5 === 4 ? 'untitled' : `Card ${group}-${n} ${words(group * 50 + n, 3 + n % 6)}`;
/** Two groups in a row have the same name. */
export const groupName = (group: number) => `Week ${Math.floor(group / 2)}`;
export const boardLines = () => Array.from({ length: BOARD.groups }, (_, g) => [groupName(g), ...Array.from({ length: BOARD.each }, (_x, n) => boardLine(g, n))]).flat();
/** The page scrolls, beside a menu that keeps its place. Groups are mounted when they come near and keep their heading at the top; their cards come from the server. */
const board = `<title>Board</title><body style="margin:0;display:flex;scroll-behavior:smooth"><nav style="position:sticky;top:0;height:100vh;width:160px;overflow:hidden">Menu<div>Reports</div><div>Settings</div></nav>
  <main id="main" style="flex:1"></main><aside style="position:sticky;top:0;height:100vh;width:120px">Help</aside><script>
  document.documentElement.style.scrollBehavior = 'smooth';
  const main = document.getElementById('main');
  for (let g = 0; g < ${BOARD.groups}; g++) {
    const box = main.appendChild(Object.assign(document.createElement('section'), { style: 'height:' + (30 + ${BOARD.each} * 34) + 'px' }));
    let state = 0;
    new IntersectionObserver(async entries => {
      const near = entries.at(-1).isIntersecting;
      if (!near) { state = 0; box.replaceChildren(); return; }
      if (state) return; state = 1;
      const head = Object.assign(document.createElement('h3'), { textContent: 'Week ' + Math.floor(g / 2), style: 'position:sticky;top:0;margin:0;height:30px;background:#fff' });
      box.replaceChildren(head, ...Array.from({ length: ${BOARD.each} }, () => Object.assign(document.createElement('div'), { className: 'card', textContent: 'Loading', style: 'height:34px;overflow:hidden' })));
      const { cards } = await (await fetch('/api/cards?group=' + g)).json();
      if (state) box.querySelectorAll('.card').forEach((card, n) => { card.textContent = cards[n]; });
    }, { rootMargin: '200px' }).observe(box);
  }</script></body>`;

export const CHAT = { messages: 160, atOnce: 20 };
export const messageText = (n: number) => n % 7 === 3 ? 'ok' : `${n % 2 ? 'Ann' : 'Bob'}: message ${n} ${words(n, 1 + n % 14)}`;
export const messages = () => Array.from({ length: CHAT.messages }, (_, n) => messageText(n));
/** A conversation that begins at its end, and asks for older messages when one scrolls up. */
const chat = `<title>Chat</title><body style="margin:0"><h2>Conversation</h2><div id="chat" style="height:420px;width:400px;overflow:auto;display:flex;flex-direction:column-reverse"></div><script>
  const chat = document.getElementById('chat'); let oldest = ${CHAT.messages}, busy = false;
  const older = async () => { if (busy || !oldest) return; busy = true; const { list, from } = await (await fetch('/api/chat?before=' + oldest)).json(); for (const text of list.reverse()) chat.append(Object.assign(document.createElement('div'), { textContent: text, style: 'padding:6px 0;flex:none' })); oldest = from; busy = false; };
  chat.addEventListener('scroll', () => { if (chat.scrollHeight - chat.clientHeight + chat.scrollTop < 120) older(); });
  older();</script></body>`;

/** A table that keeps the height of its missing rows in an empty row above and one below, in a shadow root. */
const table = `<title>Table</title><body><x-table></x-table><script>
  ${shared}
  const root = document.querySelector('x-table').attachShadow({ mode: 'open' }), count = 900, H = 28;
  root.innerHTML = '<div style="height:380px;overflow:auto;width:500px"><table style="border-spacing:0"><thead style="position:sticky;top:0;background:#fff"><tr><th>No</th><th>Text</th><th>Sum</th></tr></thead><tbody></tbody></table></div>';
  const box = root.firstElementChild, body = root.querySelector('tbody');
  const draw = () => { const first = Math.max(0, Math.floor(box.scrollTop / H) - 4), last = Math.min(count, first + 24);
    body.innerHTML = '<tr style="height:' + first * H + 'px"></tr>' + Array.from({ length: last - first }, (_, i) => '<tr style="height:' + H + 'px"><td>' + (first + i) + '</td><td>' + (i + first) % 3 + '</td><td>' + ((first + i) % 4 ? '' : 'x') + '</td></tr>').join('') + '<tr style="height:' + (count - last) * H + 'px"></tr>'; };
  box.addEventListener('scroll', () => requestAnimationFrame(draw)); draw();</script></body>`;
export const tableLines = () => ['No\tText\tSum', ...Array.from({ length: 900 }, (_, n) => `${n}\t${n % 3}\t${n % 4 ? '' : 'x'}`)];

const unlaid = `<body>${Array.from({ length: 200 }, (_, n) => `<section style="content-visibility:auto;contain-intrinsic-size:auto 300px"><h2>Part ${n}</h2><p>${words(n, 20)}</p></section>`).join('')}</body>`;

const PAGES: Record<string, string> = {
  '/board': board, '/chat': chat, '/table': table, '/leaves': list(400, false).replace('</body>', `<script>document.getElementById('list').addEventListener('scroll', event => { if (event.target.scrollTop > 2000) location.href = '/still'; });</script></body>`),
  '/list': list(ROWS, false), '/list-measured': list(1200, true), '/list-short': list(400, false),
  '/document': `<title>Document</title><body style="margin:0"><p>Workspace</p><iframe src="/document-body" style="width:640px;height:520px;border:0"></iframe><p>Comments</p></body>`,
  '/document-body': documentBody, '/grid': grid(true), '/grid-bare': grid(false),
  '/feed': feed(''), '/feed-slow': feed('&slow=1'), '/feed-endless': feed('&endless=1'),
  '/article': `<title>Article</title><body><h1>Plain</h1>${Array.from({ length: 300 }, (_, n) => `<p>${n}. ${words(n, 40)}</p>`).join('')}</body>`,
  // The late one is not drawn before its style is there, and until then it has no text.
  '/unlaid': `<title>Unlaid</title>${unlaid}`, '/unlaid-late': `<title>Unlaid</title><link rel="stylesheet" href="/late.css">${unlaid}`,
  '/two': `<title>Two</title><body><div id="big" style="height:400px;overflow:auto"><div style="height:9000px"><p>Top of the big one</p></div></div><div id="side" style="height:120px;width:200px;overflow:auto"><div style="height:900px"><p>Top of the side</p></div></div><div id="small" style="height:80px;width:200px;overflow:auto">${Array.from({ length: 30 }, (_, n) => `<p>line ${n}</p>`).join('')}</div></body>`,
  '/still': '<title>Still</title><body><h1>Short</h1><p>Nothing to scroll.</p></body>'
};

export const scrollingSite: Site = ({ url }) => {
  const at = new URL(url, 'http://local');
  if (at.pathname === '/late.css') return { html: '', delayMs: 600, headers: { 'content-type': 'text/css' } };
  if (at.pathname === '/api/cards') { const group = Number(at.searchParams.get('group')); return { json: { cards: Array.from({ length: BOARD.each }, (_, n) => boardLine(group, n)) }, delayMs: 250 }; }
  if (at.pathname === '/api/chat') { const before = Number(at.searchParams.get('before')), from = Math.max(0, before - CHAT.atOnce); return { json: { list: Array.from({ length: before - from }, (_, i) => messageText(from + i)), from }, delayMs: 150 }; }
  if (at.pathname !== '/api/feed') return { html: PAGES[at.pathname] ?? '<body></body>' };
  const after = Number(at.searchParams.get('after')), endless = at.searchParams.has('endless'), end = endless ? after + FEED.atOnce : Math.min(FEED.posts, after + FEED.atOnce);
  return { json: { posts: Array.from({ length: end - after }, (_, i) => postText(after + i)), last: end >= FEED.posts && !endless }, delayMs: at.searchParams.has('slow') && after === FEED.atOnce * 2 ? 3800 : 120 };
};
