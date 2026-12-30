import { httpCall, type HttpReply } from './http.js';
import type { FormLogin } from './sites.js';

/**
 * The login of one site copy, held by the environment. Question: how does an attempt act as the benchmark's account
 * without the executor ever holding the account? Invariant: the environment logs in over HTTP, keeps every cookie the
 * site sets, and adds them to the requests of the labelled attempt; cookies marked HttpOnly (the session itself) are
 * never sent to the browser. Other cookies pass both ways, because page scripts read and write them. So the browser
 * starts empty, as for every other task, and nothing the model sees can carry the login out of the lease.
 */

interface Kept { value: string; path: string; http_only: boolean }

export class CookieJar {
  private readonly kept = new Map<string, Kept>();

  /** Takes the site's Set-Cookie lines; returns those the browser may see (not HttpOnly, without a Domain). */
  take(lines: readonly string[]): string[] {
    const visible: string[] = [];
    for (const line of lines) {
      const [pair, ...attributes] = line.split(';'), eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
      const attr = new Map(attributes.map(a => { const [k, ...v] = a.split('='); return [k.trim().toLowerCase(), v.join('=').trim()] as const; }));
      const expires = attr.has('max-age') ? Number(attr.get('max-age')) <= 0 : attr.has('expires') && Date.parse(attr.get('expires')!) <= Date.now();
      if (expires) this.kept.delete(name); else this.kept.set(name, { value, path: attr.get('path') || '/', http_only: attr.has('httponly') });
      if (!attr.has('httponly')) visible.push([pair, ...attributes.filter(a => !/^\s*(domain|secure)\b/i.test(a))].join(';'));
    }
    return visible;
  }

  /** The Cookie header for one request: the jar, with the browser's own value for every cookie that is not HttpOnly. */
  header(path: string, fromBrowser: string | undefined): string | undefined {
    const out = new Map([...this.kept].filter(([, c]) => path === c.path || path.startsWith(c.path.endsWith('/') ? c.path : `${c.path}/`)).map(([name, c]) => [name, c.value]));
    for (const part of (fromBrowser ?? '').split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const name = part.slice(0, eq).trim();
      if (!this.kept.get(name)?.http_only) out.set(name, part.slice(eq + 1).trim());
    }
    return out.size ? [...out].map(([n, v]) => `${n}=${v}`).join('; ') : undefined;
  }

  names(): string[] { return [...this.kept.keys()].sort(); }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeAttribute = (s: string) => s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (whole, dec, hex, name) => dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : ENTITIES[String(name).toLowerCase()] ?? whole);
const attribute = (tag: string, name: string): string | null => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? unescapeAttribute(m[1] ?? m[2] ?? m[3]) : null;
};

/** The form of a page that holds the named field: its address, method and hidden inputs. */
export function formWith(html: string, field: string): { action: string | null; method: string; hidden: Record<string, string> } | null {
  for (const m of html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/gi)) {
    const open = /^<form\b[^>]*>/i.exec(m[0])![0], inputs = [...m[0].matchAll(/<(?:input|textarea|select|button)\b[^>]*>/gi)].map(i => i[0]);
    if (!inputs.some(i => attribute(i, 'name') === field)) continue;
    const hidden = Object.fromEntries(inputs.filter(i => attribute(i, 'type')?.toLowerCase() === 'hidden' && attribute(i, 'name')).map(i => [attribute(i, 'name')!, attribute(i, 'value') ?? '']));
    return { action: attribute(open, 'action'), method: (attribute(open, 'method') ?? 'GET').toUpperCase(), hidden };
  }
  return null;
}

/** An HTTP client of one copy under its public address, with a jar. */
export class SiteClient {
  constructor(readonly upstream: string, readonly publicOrigin: string, readonly jar: CookieJar = new CookieJar()) {}

  async send(method: 'GET' | 'POST', path: string, form?: Record<string, string>, referer?: string): Promise<HttpReply> {
    const cookie = this.jar.header(path.split('?')[0], undefined);
    const body = form ? Buffer.from(new URLSearchParams(form).toString()) : undefined;
    const reply = await httpCall(this.upstream, {
      method, path, host: new URL(this.publicOrigin).host, body,
      headers: { accept: 'text/html,*/*', 'user-agent': 'waymark-ablation-environment', ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/x-www-form-urlencoded', origin: this.publicOrigin } : {}), ...(referer ? { referer: this.publicOrigin + referer } : {}) }
    });
    this.jar.take(reply.set_cookies);
    return reply;
  }

  /** GET with up to five redirects inside the site; returns the last reply and the path it came from. */
  async open(path: string): Promise<{ reply: HttpReply; path: string }> {
    let at = path;
    for (let hop = 0; hop < 6; hop++) {
      const reply = await this.send('GET', at);
      if (reply.status < 300 || reply.status >= 400 || !reply.headers.location) return { reply, path: at };
      const next = new URL(reply.headers.location, this.publicOrigin + at);
      if (next.origin !== this.publicOrigin && next.origin !== this.upstream) throw new Error(`${path} redirects to ${next.origin}, outside the site copy`);
      at = next.pathname + next.search;
    }
    throw new Error(`${path}: more than five redirects`);
  }
}

/**
 * Logs the account in through the site's own form and proves that it holds with the test of the official auto_login.py:
 * the check page answers 200 at its own address and shows its text. Throws otherwise; no attempt starts on a copy whose
 * principal was not shown. Error texts never contain the password.
 */
export async function logIn(client: SiteClient, login: FormLogin): Promise<string> {
  const page = await client.open(login.page);
  const form = page.reply.status === 200 ? formWith(page.reply.body.toString('utf8'), login.password_field) : null;
  if (!form) throw new Error(`login: ${login.page} answered HTTP ${page.reply.status} without a form that has the password field`);
  const target = new URL(form.action || page.path, client.publicOrigin + page.path);
  const sent = await client.send('POST', target.pathname + target.search, { ...form.hidden, ...login.extra, [login.username_field]: login.account.username, [login.password_field]: login.account.password }, page.path);
  if (sent.status >= 400) throw new Error(`login: the form was answered with HTTP ${sent.status}`);
  const check = await client.open(login.holds.path), text = check.reply.body.toString('utf8');
  if (check.reply.status !== 200 || check.path !== login.holds.path || (login.holds.contains && !text.includes(login.holds.contains))) {
    throw new Error(`login: not logged in as ${login.account.username} (${login.holds.path} answered HTTP ${check.reply.status} at ${check.path}${login.holds.contains && !text.includes(login.holds.contains) ? ', without its text' : ''})`);
  }
  return login.account.username;
}
