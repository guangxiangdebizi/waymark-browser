import { isIP } from 'node:net';

/** The eight words of an IPv6 address. */
export function expandIpv6(ip: string): string[] {
  const [head, tail] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  return tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
}

/** The network an address is in, as those who know places know it: IPv4 /24, IPv6 /48. */
export const networkOf = (ip: string) => isIP(ip) === 6 ? `${expandIpv6(ip).slice(0, 3).join(':')}::/48` : `${ip.split('.').slice(0, 3).join('.')}.0/24`;
