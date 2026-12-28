import cp from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Invented people of an invented site. */
export const ANNA = { user: 'anna.fixture@example.test', secret: 'Kestrel-41-violet' };
export const BEN = { user: 'ben.fixture@example.test', secret: 'Marmot-77-saffron' };

const field = (type: string, name: string, more = '') => `<label>${name} <input type="${type}" name="${name}" ${more}></label>`;
const fetchForm = (after: string) => `
  document.querySelector('#go').onclick = async () => {
    const values = Object.fromEntries([...document.querySelectorAll('input')].map(el => [el.name, el.value]));
    document.querySelector('#say').textContent = 'Checking…';
    const reply = await fetch('/api/session', { method: 'POST', body: JSON.stringify(values) });
    if (reply.ok) { ${after} } else document.querySelector('#say').textContent = 'Incorrect email or password.';
  };`;

/** Pages that ask for an account the ways today's sites do. `/who` says who is signed in. */
const PAGES: Record<string, string> = {
  '/classic': `<h1>Welcome back</h1><form method="post" action="/session?from=classic">${field('email', 'email', 'autocomplete="username"')}${field('password', 'password', 'autocomplete="current-password"')}<button>Sign in</button></form><a href="/public">Read as a guest</a>`,
  // No <form>, a disabled button until something is typed, and nothing left of the form afterwards.
  '/spa': `<div id="app"><h2>Log in to Fixture</h2>${field('text', 'email', 'placeholder="Email"')}${field('password', 'password')}<button id="show" type="button">Show password</button><button id="go" type="button" disabled>Log in</button><p id="say" role="alert"></p></div>
    <script>document.addEventListener('input', () => { document.querySelector('#go').disabled = ![...document.querySelectorAll('input')].every(el => el.value); });
    document.querySelector('#show').onclick = () => { document.querySelector('[name=password]').type = 'text'; };
    ${fetchForm("document.querySelector('#app').innerHTML = '<h2>Your orders</h2><button>Order again</button>';")}</script>`,
  '/two': `<div id="app"><h2>Sign in</h2>${field('email', 'email', 'autocomplete="username"')}<button id="next">Next</button><p id="say" role="alert"></p></div>
    <script>document.querySelector('#next').onclick = () => { const email = document.querySelector('[name=email]').value; setTimeout(() => {
      document.querySelector('#app').innerHTML = '<h2>Hello</h2><p>' + email + '</p><input type="hidden" name="email" value="' + email + '"><label>Password <input type="password" name="password"></label><button id="go">Sign in</button><p id="say" role="alert"></p>';
      ${fetchForm("location.href = '/home';")} }, 300); };</script>`,
  '/code': `<div id="app"><h2>Sign in</h2>${field('email', 'email')}${field('password', 'password')}<button id="go">Sign in</button><p id="say" role="alert"></p></div>
    <script>${fetchForm(`document.querySelector('#app').innerHTML = '<h2>Check your phone</h2><label>Verification code <input name="otp" autocomplete="one-time-code"></label><button>Go on</button>';`)}</script>`,
  '/signup': `<h1>Create your account</h1><form method="post" action="/register">${field('email', 'email')}${field('password', 'password', 'autocomplete="new-password"')}${field('password', 'repeat', 'autocomplete="new-password"')}<button>Sign up</button></form>`,
  '/public': `<h1>Prices</h1><button onclick="document.title='added'">Add to list</button><aside>${field('email', 'email')}${field('password', 'password')}<button id="go">Sign in</button><p id="say"></p></aside><script>${fetchForm("location.href = '/home';")}</script>`
};

export interface SignInSite {
  url: string;
  /** Every body somebody sent to sign in, in order. */
  attempts: Array<{ email: string; password: string }>;
  passwords: Map<string, string>;
  close(): void;
}

const git = 'C:/Program Files/Git/usr/bin/openssl.exe';

/** An https site with a certificate of its own, which every browser that this process starts from now on trusts. */
export async function signInSite(): Promise<SignInSite> {
  const folder = mkdtempSync(join(tmpdir(), 'wm-signin-cert-')), file = join(folder, 'site.crt');
  const key = cp.execFileSync(existsSync(git) ? git : 'openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', '-', '-out', file, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const cert = readFileSync(file);
  rmSync(folder, { recursive: true, force: true });
  trust(createHash('sha256').update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64'));
  const attempts: SignInSite['attempts'] = [], passwords = new Map([ANNA, BEN].map(({ user, secret }) => [user, secret]));
  const signIn = (values: Record<string, string>, res: ServerResponse): boolean => {
    attempts.push({ email: values.email, password: values.password });
    const ok = passwords.get(values.email) === values.password;
    if (ok) res.setHeader('set-cookie', `session=${attempts.length}-${encodeURIComponent(values.email)}; HttpOnly; Secure; Path=/; SameSite=Lax`);
    return ok;
  };
  const body = async (req: IncomingMessage) => { let text = ''; for await (const part of req) text += part; return text; };
  const html = (res: ServerResponse, page: string) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(`<!doctype html><title>Fixture</title><body>${page}`); };
  const server = createServer({ key, cert }, async (req, res) => {
    const url = new URL(req.url ?? '/', 'https://localhost');
    res.setHeader('cache-control', 'no-store');
    if (url.pathname === '/session') {
      if (signIn(Object.fromEntries(new URLSearchParams(await body(req))), res)) { res.writeHead(303, { location: '/home' }).end(); return; }
      html(res, `<p role="alert">Wrong password. Try again.</p>${PAGES['/classic']}`); return;
    }
    if (url.pathname === '/api/session') { const ok = signIn(JSON.parse(await body(req)), res); setTimeout(() => res.writeHead(ok ? 200 : 401).end('{}'), 200); return; }
    if (url.pathname === '/register') { await body(req); res.writeHead(303, { location: '/home', 'set-cookie': 'session=new; HttpOnly; Secure; Path=/' }).end(); return; }
    if (url.pathname === '/home') { const who = /session=\d+-([^;]+)/.exec(req.headers.cookie ?? '')?.[1]; html(res, `<h1>${who ? 'Signed in' : 'Nobody'}</h1><p>${who ? decodeURIComponent(who) : ''}</p><button>Orders</button>`); return; }
    const page = PAGES[url.pathname];
    if (page) html(res, page); else res.writeHead(404).end();
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return { url: `https://localhost:${(server.address() as { port: number }).port}`, attempts, passwords, close: () => { server.closeAllConnections(); server.close(); } };
}

let trusted: string[] | undefined;
/** For a browser that is started another way. */
export const trustedPrint = () => trusted!.join(',');
function trust(print: string): void {
  if (trusted) { trusted.push(print); return; }
  trusted = [print];
  const spawn = cp.spawn;
  cp.spawn = ((program: string, args?: readonly string[], options?: object) =>
    spawn(program, args?.some(arg => String(arg).startsWith('--user-data-dir=')) ? [`--ignore-certificate-errors-spki-list=${trusted!.join(',')}`, ...args] : args as string[], options as object)) as typeof cp.spawn;
  syncBuiltinESMExports();
}
