import { isIP } from 'node:net';

/**
 * Host patterns as proxy rules and direct hosts use them, and what each of the languages they have to be said in makes
 * of them: ours, Chromium's bypass list, its host resolver rules, and a PAC script. One pattern has to mean the same in
 * all of them, or an address takes one way and its lookup another.
 */

/** Whether a host matches a rule pattern: "*" every host, "example.com" only it, "*.example.com" it and its subdomains, or a glob with * and ?. */
export function hostMatches(pattern: string, host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (pattern === '*') return true;
  if (pattern.startsWith('*.') && !pattern.slice(2).includes('*') && !pattern.includes('?')) {
    const base = pattern.slice(2);
    return h === base || h.endsWith(`.${base}`);
  }
  if (pattern.includes('*') || pattern.includes('?')) return globRegex(pattern).test(h);
  return h === pattern;
}

function globRegex(pattern: string): RegExp {
  return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
}

/** Chromium's globs for a pattern. There "*.example.com" is the subdomains only, so the domain itself stands beside it. */
export const chromiumGlobs = (pattern: string): string[] => pattern.startsWith('*.') && !/[*?]/.test(pattern.slice(2)) ? [pattern.slice(2), pattern] : [pattern];

// ------------------------------------------------------------------------------------------------------ direct hosts
/** A range of IPv4 addresses, for addresses that are written as numbers. */
interface Range { net: number; bits: number }
const number = (address: string): number => address.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
const maskOf = (bits: number): number => bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
function rangeOf(entry: string): Range | undefined {
  const found = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(entry);
  if (!found || isIP(found[1]) !== 4) return undefined;
  const bits = Number(found[2]);
  return bits <= 32 ? { net: (number(found[1]) & maskOf(bits)) >>> 0, bits } : undefined;
}

/**
 * What is wrong with an entry of `directHosts`, in words. The list takes hosts out of the proxy, and whoever is on it
 * sees this computer's own address, so an entry has to name them: a host, `*.` and a domain, or a range of addresses.
 */
export function directHostProblem(entry: unknown): string | undefined {
  const value = typeof entry === 'string' ? entry.trim().toLowerCase() : '';
  if (/^[\d.]+\/\d*$/.test(value)) {
    const range = rangeOf(value);
    if (!range) return `${JSON.stringify(entry)} is no address range; write one such as "10.0.0.0/8"`;
    return range.bits < 8 ? `${JSON.stringify(entry)} is too wide; a range has at least 8 bits, such as "10.0.0.0/8"` : undefined;
  }
  const name = value.replace(/^\*\./, '');
  if (!/^(?:[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*$/.test(name) || value.startsWith('*.') && isIP(name)) return `${JSON.stringify(entry)} is no host; write "intranet.example.com", "*.corp.example.com" or a range such as "10.0.0.0/8" (no scheme, port or path)`;
  return undefined;
}

/** Whether a host of an address goes around the proxy. A range is for addresses written as numbers: no name is looked up to decide. */
export function goesDirect(entries: readonly string[], host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, ''), address = isIP(h) === 4 ? number(h) : undefined;
  return entries.some(entry => {
    const range = rangeOf(entry);
    return range ? address !== undefined && ((address & maskOf(range.bits)) >>> 0) === range.net : hostMatches(entry, h);
  });
}

/** The list as Chromium's --proxy-bypass-list and Electron's proxyBypassRules take it. */
export const bypassList = (entries: readonly string[]): string => entries.flatMap(entry => rangeOf(entry) ? [entry] : chromiumGlobs(entry)).join(';');

/**
 * The list as globs over what an address has for a host, for Chromium's host resolver rules. An address written as a
 * number passes these rules too, so a range becomes the first numbers of its addresses.
 */
export function resolverGlobs(entries: readonly string[]): string[] {
  return entries.flatMap(entry => {
    const range = rangeOf(entry);
    if (!range) return chromiumGlobs(entry);
    const whole = Math.ceil(range.bits / 8), span = 2 ** (whole * 8 - range.bits), first = range.net >>> (32 - whole * 8);
    return Array.from({ length: span }, (_, at) => {
      const parts = Array.from({ length: whole }, (_, index) => Math.floor((first + at) / 256 ** (whole - 1 - index)) % 256);
      return whole === 4 ? parts.join('.') : `${parts.join('.')}.*`;
    });
  });
}

/** The lines of a PAC script that send the list straight. `h` is the host there, `wmMatch` the pattern matcher (profiles.ts pacScript). */
export function pacDirectLines(entries: readonly string[]): string[] {
  if (!entries.length) return [];
  const ranges = entries.flatMap(entry => { const range = rangeOf(entry); return range ? [[range.net, maskOf(range.bits)]] : []; });
  return [
    `  var NAMES = ${JSON.stringify(entries.filter(entry => !rangeOf(entry)))}, RANGES = ${JSON.stringify(ranges)};`,
    '  for (var n = 0; n < NAMES.length; n++) if (wmMatch(NAMES[n], h)) return "DIRECT";',
    '  var parts = /^(\\d+)\\.(\\d+)\\.(\\d+)\\.(\\d+)$/.exec(h);',
    '  if (parts) for (var r = 0; r < RANGES.length; r++) if ((((+parts[1] * 16777216 + +parts[2] * 65536 + +parts[3] * 256 + +parts[4]) & RANGES[r][1]) >>> 0) === RANGES[r][0]) return "DIRECT";'
  ];
}
