import { BlockList, isIP } from 'node:net';

/**
 * Whether an IP address belongs to this computer or its network rather than to the internet: loopback, link-local (the
 * metadata services of clouds are there), the private ranges of RFC 1918 and RFC 4193, carrier NAT, multicast and
 * reserved ones. An IPv6 address that wraps an IPv4 one is judged by the one inside.
 *
 * 198.18.0.0/15 is not among them. It is set aside for benchmarks, and proxies in TUN mode answer every DNS question
 * with an address from it; refusing it would cut off everybody who has one.
 */
const V4 = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16', '224.0.0.0/4', '240.0.0.0/4'];
const V6 = ['::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'fec0::/10', 'ff00::/8'];
const PRIVATE = new BlockList();
for (const range of [...V4, ...V6]) { const [net, bits] = range.split('/'); PRIVATE.addSubnet(net, Number(bits), net.includes(':') ? 'ipv6' : 'ipv4'); }

/** The same for a program that filters by itself, as the proxy core does: with the two ways in which a route through IPv6 holds an IPv4 address, NAT64 and 6to4. */
export const PRIVATE_RANGES: readonly string[] = [...V4, ...V6, ...V4.flatMap(range => {
  const [net, bits] = range.split('/'), [a, b, c, d] = net.split('.').map(Number), words = [a * 256 + b, c * 256 + d].map(word => word.toString(16)).join(':');
  return [`64:ff9b::${words}/${96 + Number(bits)}`, `2002:${words}::/${16 + Number(bits)}`];
})];

/** Names that no public resolver has: one word, and the endings that RFC 6761, RFC 6762 (appendix G) and RFC 8375 keep for this computer and private networks. */
export const isPrivateName = (host: string): boolean => /^[^.]*$|\.(?:local|localdomain|localhost|internal|intranet|private|corp|home|lan|home\.arpa)$/i.test(host.replace(/\.$/, ''));

/** The IPv4 address inside one of ::ffff:0:0/96, ::/96, 64:ff9b::/96 (NAT64) or 2002::/16 (6to4). */
function embedded(address: string): string | undefined {
  const [head, tail = ''] = address.replace(/%.*$/, '').split('::'), dotted = /(?:^|:)(\d+\.\d+\.\d+\.\d+)$/.exec(address)?.[1];
  const words = (part: string) => part.split(':').filter(Boolean).flatMap(word => {
    if (!word.includes('.')) return [Number.parseInt(word, 16)];
    const [a, b, c, d] = word.split('.').map(Number);
    return [a * 256 + b, c * 256 + d];
  });
  const first = words(head), last = words(tail), all = address.includes('::') ? [...first, ...Array<number>(Math.max(0, 8 - first.length - last.length)).fill(0), ...last] : first;
  const v4 = (high: number, low: number) => `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  if (all[0] === 0x2002) return v4(all[1], all[2]);
  const nat64 = all[0] === 0x64 && all[1] === 0xff9b && all.slice(2, 6).every(word => word === 0), wrapped = all.slice(0, 5).every(word => word === 0) && (all[5] === 0xffff || all[5] === 0 && (all[6] !== 0 || Boolean(dotted)));
  return nat64 || wrapped ? v4(all[6], all[7]) : undefined;
}

export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, ''), family = isIP(bare);
  if (family === 4) return PRIVATE.check(bare, 'ipv4');
  // What is no address cannot be shown to be public.
  if (family !== 6) return true;
  const inner = embedded(bare);
  return PRIVATE.check(bare.replace(/%.*$/, ''), 'ipv6') || (inner !== undefined && PRIVATE.check(inner, 'ipv4'));
}
