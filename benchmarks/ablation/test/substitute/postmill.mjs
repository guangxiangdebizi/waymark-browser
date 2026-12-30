import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

/**
 * A substitute for the Postmill copy, for tests only: `node postmill.mjs <container dir> <port>`. It is not the real
 * site. It does what matters to the harness the way Postmill does (its templates, routes and entity classes at
 * 8cc13eb9): a login form with a per-rendering CSRF token and HttpOnly session cookies, pages with the same class names
 * and links, a form save that answers with an absolute redirect built from the Host header, a save of an unchanged value
 * that writes nothing, a subscribe button that posts multipart by fetch, 502 until it is up. Its state is one JSON file
 * (so a stopped copy can be committed), and its "database" answers exactly the queries of webarena/evidence.ts, through
 * a second port that stands for `docker exec … psql`; any other SQL is an error.
 */

const [dir, portText] = process.argv.slice(2);
const file = join(dir, 'state.json'), state = JSON.parse(readFileSync(file, 'utf8'));
const save = () => { writeFileSync(`${file}.tmp`, JSON.stringify(state)); renameSync(`${file}.tmp`, file); };
const hash = s => createHash('sha256').update(s).digest('hex');
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const user = name => state.users.find(u => u.username === name), forum = name => state.forums.find(f => f.name.toLowerCase() === name.toLowerCase());
const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');

/** A row change, with the change log's row once the log is installed. */
function change(tbl, op, before, after) {
  if (state.log) state.log.push({ seq: ++state.seq, tbl, op, before, after, user_name: null, forum_name: null });
  save();
}

// --- the site ---

const sessions = new Map(); // id -> { user: string | null }
let probes = 0;

function sessionOf(req) {
  const id = /(?:^|;\s*)PHPSESSID=([0-9a-f]+)/.exec(req.headers.cookie ?? '')?.[1];
  return id && sessions.has(id) ? { id, ...sessions.get(id) } : null;
}
function newSession(name) { const id = randomBytes(16).toString('hex'); sessions.set(id, { user: name }); return id; }
/** Symfony masks the token anew in every page; all maskings of one session's token are valid. */
const token = (s, intent) => { const mask = randomBytes(6).toString('hex'); return `${mask}.${hash(`${s.id}|${intent}|${mask}`).slice(0, 24)}`; };
const valid = (s, intent, t) => { const [mask, mac] = String(t ?? '').split('.'); return Boolean(mask && mac) && hash(`${s.id}|${intent}|${mask}`).slice(0, 24) === mac; };

const page = (s, title, main, side = '') => `<!DOCTYPE html><html class="no-js" lang="en" data-night-mode="auto"><head><meta charset="UTF-8"><title>${esc(title)}</title><meta name="generator" content="Postmill"></head>
<body class="${s.user ? 'user-logged-in' : 'user-anonymous'}"><nav class="site-nav"><a href="/" class="site-nav__link">Postmill</a><ul class="site-nav__menu site-nav__user-menu">${s.user ? `<li><a href="/user/${s.user}">My profile (${s.user})</a></li><li><a href="/user/${s.user}/account">My account</a></li>` : '<li><a href="/login">Log in</a></li>'}</ul></nav>
<div class="site-content content-container"><main class="site-content__body body flow" id="main">${main}</main><aside class="site-content__sidebar sidebar flow" id="sidebar">${side}</aside></div></body></html>`;

const listing = posts => posts.map(p => `<article class="submission"><header><h1 class="submission__title"><a href="/f/${p.forum}/${p.id}/${slug(p.title)}" class="submission__link">${esc(p.title)}</a></h1><p>Submitted by <a class="submission__submitter" href="/user/${p.author}">${esc(p.author)}</a></p></header></article>`).join('\n');
const visible = name => state.submissions.filter(p => p.forum === name && !p.deleted);
const hot = name => visible(name).sort((a, b) => Number(b.sticky ?? false) - Number(a.sticky ?? false) || b.ranking - a.ranking || b.id - a.id);
const newest = name => visible(name).sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : b.id - a.id));
const subscribed = (name, f) => state.subscriptions.some(x => x.username === name && x.forum === f);

function subscribeForm(s, f) {
  const on = subscribed(s.user, f.name), n = state.subscriptions.filter(x => x.forum === f.name).length;
  return `<form action="/f/${f.name}/${on ? 'un' : ''}subscribe" method="POST" class="form subscribe-form" data-forum="${f.name}"><input type="hidden" name="token" value="${token(s, 'subscribe')}"><div class="form__row"><button class="subscribe-button subscribe-button--${on ? 'un' : ''}subscribe"><span class="subscribe-button__label"><span class="subscribe-button__label-text">${on ? 'Unsubscribe' : 'Subscribe'}</span></span> <b class="subscribe-button__subscriber-count" aria-label="${n} subscribers">${n}</b></button></div></form>
<script>document.querySelector('.subscribe-form').addEventListener('submit', async e => { e.preventDefault(); const f = e.target, b = f.querySelector('button'), l = f.querySelector('.subscribe-button__label-text'); b.disabled = true; const r = await fetch(f.action + '.json', { method: 'POST', body: new FormData(f) }); if (r.ok) l.textContent = (await r.json()).subscribed ? 'Unsubscribe' : 'Subscribe'; b.disabled = false; });</script>`;
}
const forumSide = (s, f) => `<section class="sidebar__section flow"><h1 class="sidebar__title"><a href="/f/${f.name}">/f/${f.name}</a></h1>${s.user ? subscribeForm(s, f) : ''}</section>`;
const userSide = (s, u) => `<section class="sidebar__section flow break-text"><header><h1 class="sidebar__title"><a href="/user/${u.username}">${u.username}</a></h1></header>${u.biography ? `<div class="user-bio__biography text-flow"><p>${esc(u.biography)}</p></div>` : ''}${s.user === u.username ? `<p><a href="/user/${u.username}/edit_biography" class="button">Edit biography</a></p>` : ''}</section>`;

function fields(type, body) {
  if (/^application\/x-www-form-urlencoded/.test(type)) return Object.fromEntries(new URLSearchParams(body.toString('utf8')));
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(type);
  if (!boundary) return {};
  return Object.fromEntries(body.toString('latin1').split(`--${boundary[1] ?? boundary[2]}`).slice(1, -1).map(part => { const cut = part.indexOf('\r\n\r\n'); return [/name="([^"]*)"/.exec(part)?.[1] ?? '', Buffer.from(part.slice(cut + 4).replace(/\r\n$/, ''), 'latin1').toString('utf8')]; }));
}

function get(s, path, reply, status = 200) {
  const html = (title, main, side) => reply(status, page(s, title, main, side));
  if (path === '/') return html('Postmill', listing(state.submissions.filter(p => p.featured)), `<section class="sidebar__section"><h1 class="sidebar__title">${s.user ? 'Subscribed forums' : 'Featured forums'}</h1><ul>${state.subscriptions.filter(x => x.username === s.user).map(x => `<li><a href="/f/${x.forum}">${x.forum}</a></li>`).join('')}</ul></section>`);
  if (path === '/login') return html('Log in', `<h1 class="page-heading">Log in</h1><form action="/login_check" method="POST" class="form flow"><input type="hidden" name="_csrf_token" value="${token(s, 'authenticate')}"><label for="login-username">Username</label><input class="form-control" type="text" name="_username" value="" id="login-username" required><label for="login-password">Password</label><input class="form-control" type="password" name="_password" id="login-password" required><input type="checkbox" name="_remember_me" id="login-remember-me" checked><button type="submit" class="button">Log in</button></form>`);
  const thread = /^\/f\/([^/]+)\/(\d+)(?:\/[^/]*)?$/.exec(path), board = /^\/f\/([^/]+)(?:\/(hot|new))?$/.exec(path), who = /^\/user\/([^/]+)(?:\/(account|comments|edit_biography))?$/.exec(path);
  const f = (thread ?? board) && forum((thread ?? board)[1]);
  if (thread && f) { const p = visible(f.name).find(x => x.id === Number(thread[2])); if (p) return html(p.title, `${listing([p])}<div class="submission__body">${esc(p.body)}</div><script>localStorage.setItem('comments-${p.id}', '${state.comments.filter(c => c.submission_id === p.id).length}')</script>`, forumSide(s, f)); }
  if (board && f) return html(f.name, `<ul class="tabs"><li><a href="/f/${f.name}/hot">Hot</a></li><li><a href="/f/${f.name}/new">New</a></li></ul>${listing(board[2] === 'new' ? newest(f.name) : hot(f.name))}`, forumSide(s, f));
  const u = who && user(who[1]);
  if (u && !who[2]) return html(u.username, `<h1>${u.username}</h1><a href="/user/${u.username}/comments">Comments</a>`, userSide(s, u));
  if (u && who[2] === 'comments') return html('Comments', `<ul class="tabs"></ul>${state.comments.filter(c => c.author === u.username && !c.deleted).map(c => `<article class="comment"><p>${esc(c.body)}</p><span class="vote__net-score">${c.net_score}</span> points</article>`).join('')}`, userSide(s, u));
  if (u && s.user !== u.username) return reply(403, page(s, '403', '<h1>Access denied</h1>'));
  if (u && who[2] === 'account') return html('Edit user', '<h1>Edit your account</h1><a href="#">Delete account</a>', userSide(s, u));
  if (u && who[2] === 'edit_biography') return html('Editing biography', `<h1>Editing biography for <a href="/user/${u.username}">/u/${u.username}</a></h1><form name="user_biography" method="post"><label for="user_biography_biography">Biography</label><textarea id="user_biography_biography" name="user_biography[biography]" rows="5">${esc(u.biography)}</textarea><button type="submit" class="button">Save</button><input type="hidden" name="user_biography[_token]" value="${token(s, 'user_biography')}"></form>`, userSide(s, u));
  return reply(404, page(s, '404', '<h1>Page not found</h1>'));
}

function post(s, path, data, reply, host, referer) {
  const redirect = (to, cookies = []) => reply(302, `<a href="${to}">moved</a>`, { location: to, ...(cookies.length ? { 'set-cookie': cookies } : {}) });
  if (path === '/login_check') {
    const u = user(data._username);
    if (!valid(s, 'authenticate', data._csrf_token) || !u || u.password !== data._password) return redirect(`http://${host}/login`);
    const before = { ...u }; u.last_seen = new Date().toISOString();
    change('users', 'UPDATE', row(before), row(u));
    return redirect(`http://${host}/`, [`PHPSESSID=${newSession(u.username)}; path=/; httponly; samesite=lax`, `REMEMBERME=${randomBytes(12).toString('hex')}; expires=${new Date(Date.now() + 9e8).toUTCString()}; Max-Age=900000; path=/; httponly; samesite=lax`]);
  }
  if (!s.user) return redirect(`http://${host}/login`);
  const sub = /^\/f\/([^/.]+)\/(un)?subscribe(\.json)?$/.exec(path), f = sub && forum(sub[1]);
  if (f) {
    if (!valid(s, 'subscribe', data.token)) return reply(400, page(s, '400', '<h1>Invalid CSRF token</h1>'));
    const at = state.subscriptions.findIndex(x => x.username === s.user && x.forum === f.name);
    if (!sub[2] && at < 0) { const r = { id: `00000000-0000-4000-8000-${String(state.subscriptions.length + 1).padStart(12, '0')}`, username: s.user, forum: f.name }; state.subscriptions.push(r); change('forum_subscriptions', 'INSERT', null, { id: r.id, user_id: user(s.user).id, forum_id: f.id }); Object.assign(state.log?.at(-1) ?? {}, { user_name: s.user, forum_name: f.name }); save(); }
    if (sub[2] && at >= 0) { const [r] = state.subscriptions.splice(at, 1); change('forum_subscriptions', 'DELETE', { id: r.id, user_id: user(s.user).id, forum_id: f.id }, null); Object.assign(state.log?.at(-1) ?? {}, { user_name: s.user, forum_name: f.name }); save(); }
    return sub[3] ? reply(200, JSON.stringify({ subscribed: !sub[2] }), { 'content-type': 'application/json' }) : redirect(referer ?? `/f/${f.name}`);
  }
  const bio = /^\/user\/([^/]+)\/edit_biography$/.exec(path), u = bio && user(bio[1]);
  if (u && s.user !== u.username) return reply(403, page(s, '403', '<h1>Access denied</h1>'));
  if (u) {
    if (!valid(s, 'user_biography', data['user_biography[_token]'])) return get(s, path, reply);
    const text = data['user_biography[biography]'] || null;
    if (text !== u.biography) { const before = row(u); u.biography = text; change('users', 'UPDATE', before, row(u)); }
    return redirect(`http://${host}${path}`);
  }
  return reply(404, page(s, '404', '<h1>Page not found</h1>'));
}
const row = u => ({ id: u.id, username: u.username, biography: u.biography, last_seen: u.last_seen ?? null, _redacted: hash(u.password).slice(0, 32) });

const site = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (state.boot_probes && probes++ < state.boot_probes) { res.writeHead(502, { 'content-type': 'text/html' }); return res.end('<h1>502 Bad Gateway</h1>'); }
  let s = sessionOf(req), fresh = null;
  if (!s) { fresh = newSession(null); s = { id: fresh, user: null }; }
  const reply = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'text/html; charset=UTF-8', 'cache-control': 'max-age=0, must-revalidate, private', ...(fresh && !headers['set-cookie'] ? { 'set-cookie': [`PHPSESSID=${fresh}; path=/; httponly; samesite=lax`] } : {}), ...headers }); res.end(req.method === 'HEAD' ? undefined : body); };
  const path = decodeURIComponent((req.url ?? '/').split('?')[0]);
  if (req.method === 'GET' || req.method === 'HEAD') return get(s, path, reply);
  if (req.method === 'POST') { if (state.slow_ms) await new Promise(r => setTimeout(r, state.slow_ms)); return post(s, path, fields(req.headers['content-type'] ?? '', Buffer.concat(chunks)), reply, req.headers.host, req.headers.referer); }
  return reply(405, 'method');
});

// --- the database behind `docker exec … psql` ---

function sql(q) {
  const posts = p => ({ id: p.id, forum: p.forum, author: p.author, created_at: p.created_at }), text = n => [...q.matchAll(/lower\('((?:[^']|'')*)'\)/g)][n]?.[1].replace(/''/g, "'"), me = /u\.username = '((?:[^']|'')*)'/.exec(q)?.[1];
  if (q.startsWith('CREATE SCHEMA wm_audit')) { if (state.log) throw new Error('schema "wm_audit" already exists'); state.log = []; state.seq = 0; save(); return ''; }
  if (/wm_audit/.test(q) && !state.log) throw new Error('relation "wm_audit.log" does not exist');
  if (q === 'SELECT coalesce(max(seq), 0) FROM wm_audit.log') return String(state.log.at(-1)?.seq ?? 0);
  const since = /WHERE a\.seq > (\d+)\) t$/.exec(q);
  if (since) return JSON.stringify(state.log.filter(r => r.seq > Number(since[1])));
  if (q.includes('information_schema.columns')) return JSON.stringify(['forums.name:text', 'users.biography:text', 'users.username:text']);
  if (q.startsWith('SELECT json_build_object(')) return JSON.stringify({ users: state.users.length, forums: state.forums.length, submissions: state.submissions.length, comments: state.comments.length, forum_subscriptions: state.subscriptions.length, submission_votes: 0, comment_votes: 0 });
  if (q.includes('SELECT u.username, u.biography FROM')) return JSON.stringify(state.users.filter(u => u.username === me).map(u => ({ username: u.username, biography: u.biography })));
  if (q.includes('FROM public.forum_subscriptions s JOIN')) return JSON.stringify(state.subscriptions.filter(x => x.username === me).map(x => ({ username: x.username, forum: x.forum })).sort((a, b) => (a.forum < b.forum ? -1 : 1)));
  if (q.includes('c.net_score < 0')) { const [last] = newest(forum(text(0))?.name); return JSON.stringify(state.comments.filter(c => last && c.author === last.author && c.net_score < 0 && !c.deleted).map(c => ({ id: c.id, submission_id: c.submission_id, author: c.author, net_score: c.net_score }))); }
  if (q.includes('s.ranking DESC')) return JSON.stringify(hot(forum(text(0))?.name).slice(0, Number(/LIMIT (\d+)/.exec(q)[1])).map(p => ({ id: p.id, forum: p.forum })));
  if (q.includes('s."timestamp" DESC')) return JSON.stringify(newest(forum(text(0))?.name).slice(0, 2).map(posts));
  const ids = /s\.id IN \(([\d,]*)\)/.exec(q);
  if (ids) return JSON.stringify(state.submissions.filter(p => ids[1].split(',').includes(String(p.id))).map(posts));
  throw new Error(`syntax error at or near "${q.slice(0, 40)}"`);
}

const control = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (req.url === '/stop') { res.end('bye'); save(); setImmediate(() => process.exit(0)); return; }
  try { const out = sql(Buffer.concat(chunks).toString('utf8')); if (state.sql_delay_ms) await new Promise(r => setTimeout(r, state.sql_delay_ms)); res.end(out); } catch (err) { res.writeHead(500); res.end(err.message); }
});
control.listen(0, '127.0.0.1', () => site.listen(Number(portText), '127.0.0.1', () => writeFileSync(join(dir, 'running.json'), JSON.stringify({ pid: process.pid, control: control.address().port }))));
