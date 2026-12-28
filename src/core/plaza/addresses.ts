import { routesFor, type SitePackRef, type SiteRoute } from './sitePack.js';
import { inAddress } from './values.js';

/**
 * What people paste is a link, not an id (#330): of a profile, a channel, a tag, a post, a product, often inside the words
 * an app puts around it ("3.56 复制打开抖音，看看… https://v.douyin.com/abc/"). The packs know the links of their sites.
 */
export interface Target {
  /** What tells it apart from every other target, whoever asks for it: the site, the purpose and its inputs. */
  key: string;
  site: string;
  pack: string;
  purpose: string;
  inputs: Record<string, string>;
  /** What it is called until the site says its name. */
  label: string;
  /** The link as it was given. */
  url?: string;
  /** A short link: only the site knows what it leads to. */
  short?: true;
}

export const siteOfPack = (id: string) => id.replace(/^site\./, '');
/** Knows how to read a page of a site that has no pack: a product, a feed, a text. */
export const ANY_PAGE = 'site.any-page';
const targetKey = (site: string, purpose: string, inputs: Record<string, string>) => [site, purpose, ...Object.keys(inputs).sort().map(name => `${name}=${inputs[name]}`)].join(' ');
/** `site`: whose page it is, where the pack does not say so. */
export function targetOf(pack: Pick<SitePackRef, 'id'>, purpose: string, inputs: Record<string, string>, label: string, url?: string, site = siteOfPack(pack.id)): Target {
  return { key: targetKey(site, purpose, inputs), site, pack: pack.id, purpose, inputs, label, ...(url ? { url } : {}) };
}

const count = (text: string, sign: string) => text.split(sign).length - 1;
/** Without the punctuation of the sentence it stands in. A bracket that was opened in the link belongs to it: `/wiki/Mercury_(planet)`. */
function bare(link: string): string {
  let text = link;
  for (let last = text.at(-1); last && '.,;:!?)]'.includes(last); last = text.at(-1)) {
    if (last === ')' && count(text, '(') >= count(text, ')') || last === ']' && count(text, '[') >= count(text, ']')) break;
    text = text.slice(0, -1);
  }
  return text;
}
const BEGINS = '(?:https?:\\/\\/|(?<![\\w@.\\/-])(?:[a-z0-9-]+\\.)+[a-z]{2,}\\/)';
const LINK = new RegExp(`${BEGINS}[^\\s"'<>，。！？；、）】」]*`, 'iu'), NEXT = new RegExp(`(?<=[\\s,，、;；])(?=${BEGINS})`, 'iu');
/** The first link in a line. */
export function linkIn(line: string): URL | undefined {
  const text = bare(LINK.exec(line)?.[0] ?? '');
  if (!text) return undefined;
  const whole = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  return URL.canParse(whole) ? new URL(whole) : undefined;
}

/**
 * A line with several links, taken apart so that each part has one: somebody typed them with commas, as in any other list,
 * and only the first was read. A link inside another one (`?to=https://…`) is a piece of it, and words before the first
 * link stay with that one.
 */
export function linesWithOneLink(line: string): string[] {
  const parts: string[] = [];
  for (const part of line.split(NEXT)) if (parts.length && !linkIn(parts[parts.length - 1])) parts[parts.length - 1] += part; else parts.push(part);
  return parts.map(part => part.trim()).filter(Boolean);
}

const covers = (hosts: readonly string[] | undefined, name: string) => hosts?.some(host => name === host || name.endsWith(`.${host}`)) ?? false;
const hostsOf = ({ sitePack }: SitePackRef) => sitePack.hosts ?? sitePack.origins.map(origin => new URL(origin).hostname.replace(/^www\./, ''));
/** Whether a pack names the site of an address among its own, which is what a person agreed to. A page they gave themselves is open to the pack for any page. */
export const mayOpen = (pack: SitePackRef, url: string, given?: string): boolean => {
  if (!URL.canParse(url)) return false;
  const name = new URL(url).hostname.toLowerCase();
  return pack.id === ANY_PAGE ? url === given : covers([...hostsOf(pack), ...pack.sitePack.short ?? []], name) || pack.sitePack.origins.some(origin => new URL(origin).hostname === name);
};
const decoded = (text: string) => { try { return decodeURIComponent(text); } catch { return text; } };

/**
 * The target a link leads to, among the purposes that are asked for. A pack for any page (`anywhere`) takes what no other
 * one knows. Undefined: there is no link, or nobody can read what it leads to.
 */
export function targetOfLink(line: string, packs: readonly SitePackRef[], purposes: readonly string[], anywhere?: SitePackRef): Target | undefined {
  const url = linkIn(line);
  if (!url) return undefined;
  const name = url.hostname.toLowerCase(), rest = `${url.host}${url.pathname}${url.search}`;
  const pack = packs.find(item => covers(hostsOf(item), name) || covers(item.sitePack.short, name));
  if (pack && covers(pack.sitePack.short, name)) return { ...targetOf(pack, purposes[0], { url: url.href }, url.href, url.href), short: true };
  for (const address of pack?.sitePack.addresses ?? []) {
    const found = new RegExp(address.match, 'iu').exec(rest);
    if (!found || !purposes.includes(address.purpose)) continue;
    const put = (text: string) => text.replace(/\$(\d)/g, (_all, group: string) => decoded(found[Number(group)] ?? ''));
    const inputs = Object.fromEntries(Object.entries(address.inputs).map(([key, text]) => [key, put(text)]));
    return targetOf(pack!, address.purpose, inputs, address.label ? put(address.label) : Object.values(inputs)[0] ?? url.href, url.href);
  }
  const any = anywhere && purposes.find(purpose => anywhere.sitePack.purposes?.[purpose]);
  const site = name.replace(/^www\./, '');
  return any ? targetOf(anywhere, any, { url: url.href }, `${site}${url.pathname === '/' ? '' : url.pathname}`.slice(0, 80), url.href, site) : undefined;
}

const asked = (open: string) => [...open.matchAll(/\{(\w+)\}/g)].map(([, name]) => name);
/** The page of a route for these inputs. A target that is a page of its own (`{url}`) is opened as it was given. */
export const addressOf = (open: string, inputs: Record<string, string>): string => open === '{url}' ? inputs.url : open.replace(/\{(\w+)\}/g, (_all, name: string) => inAddress(inputs[name] ?? ''));
/** The ways of a visitor to a target that are on, are meant for it and need nothing that is not known of it, in the pack's order. */
export const waysTo = (pack: SitePackRef, { purpose, inputs }: Pick<Target, 'purpose' | 'inputs'>): SiteRoute[] => {
  const boards = purpose === 'hot.list' ? pack.sitePack.boards : undefined;
  const named = boards?.[inputs.board], scoped = Object.values(boards ?? {}).flatMap(item => 'route' in item ? [item.route] : []);
  const intended = (id: string) => boards && inputs.board ? named && 'route' in named && named.route === id : !scoped.includes(id);
  return routesFor(pack, purpose, true).filter(({ route, enabled }) => enabled && intended(route.id) && asked(route.open).every(name => inputs[name]) && Object.entries(route.when ?? {}).every(([name, looks]) => new RegExp(looks, 'u').test(inputs[name] ?? ''))).map(({ route }) => route);
};
