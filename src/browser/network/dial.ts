import dns, { type LookupAddress } from 'node:dns';
import { once } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';

/*
 * Hosts with several addresses that are far away. Node tries one address after the other and lets go of each but the last
 * after a quarter of a second. A handshake with the other side of the world takes longer than that, and where the last
 * address is one that this computer cannot reach, such as IPv6 without a line for it, the host was not reached at all.
 */

/**
 * What Chrome gives its own connections, one of which this stands for: small packets go at once instead of waiting a round
 * trip for each other, and an idle tunnel is heard from before a router on the way forgets it.
 */
const LIKE_CHROME = { noDelay: true, keepAlive: true, keepAliveInitialDelay: 45_000 };
/** How much later the next address is tried (RFC 8305), beside the ones before it. */
const BESIDE_MS = 250;
/** For what Node connects by itself, fetch above all, where one address still waits for the other. */
const FAR_MS = 1500;
export const giveFarHostsTime = (): void => net.setDefaultAutoSelectFamilyAttemptTimeout(Math.max(FAR_MS, net.getDefaultAutoSelectFamilyAttemptTimeout()));

/** The two kinds of addresses by turns, beginning with the one the system puts first. */
function byTurns(found: LookupAddress[]): string[] {
  const [one, other] = [true, false].map(first => found.filter(({ family }) => (family === found[0].family) === first).map(({ address }) => address));
  return Array.from({ length: Math.max(one.length, other.length) }, (_, i) => [one[i], other[i]]).flat().filter(address => address !== undefined);
}

/** A connection to whichever address of the host answers first. */
export function dial(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const trying = new Set<net.Socket>();
    let left: string[] = [], later: NodeJS.Timeout | undefined;
    const end = (error?: Error, reached?: net.Socket) => {
      clearTimeout(limit);
      clearTimeout(later);
      left = [];
      for (const socket of trying) if (socket !== reached) socket.destroy();
      if (reached) resolve(reached); else reject(error);
    };
    const limit = setTimeout(() => end(new Error('no answer in time')), timeoutMs);
    const next = () => {
      clearTimeout(later);
      const address = left.shift();
      if (address === undefined) return;
      const socket = net.connect({ host: address, port, ...LIKE_CHROME }), failed = (error: Error) => { trying.delete(socket); if (left.length) next(); else if (!trying.size) end(error); };
      trying.add(socket);
      socket.once('error', failed).once('connect', () => { socket.off('error', failed); end(undefined, socket); });
      if (left.length) later = setTimeout(next, BESIDE_MS);
    };
    if (net.isIP(host)) { left = [host]; next(); return; }
    dns.lookup(host, { all: true }, (error, found) => { if (error) end(error); else { left = byTurns(found); next(); } });
  });
}

/** The same with TLS on it, for a proxy that is spoken to over https. */
export async function dialTls(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  const until = performance.now() + timeoutMs, socket = await dial(host, port, timeoutMs);
  const secure = tls.connect({ socket, ...(net.isIP(host) ? {} : { servername: host }) });
  const late = setTimeout(() => secure.destroy(new Error('no answer in time')), until - performance.now());
  try { await once(secure, 'secureConnect'); return secure; }
  catch (error) { secure.destroy(); throw error; }
  finally { clearTimeout(late); }
}
