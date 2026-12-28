import net from 'node:net';

/** Error raised during RFC 1928 / RFC 1929 SOCKS5 tunnel negotiation (never contains credentials). */
export class Socks5Error extends Error {
  readonly authFailed: boolean;
  constructor(message: string, authFailed = false) {
    super(message);
    this.name = 'Socks5Error';
    this.authFailed = authFailed;
  }
}

export interface Socks5Upstream {
  host: string;
  port: number;
  username?: string;
  password?: string;
}

function assertPort(port: number, label: string): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Socks5Error(`Invalid ${label} port: ${port}`);
}

function encodeDomainHost(rawHost: string): Buffer {
  const host = rawHost.trim().replace(/^\[|\]$/g, '');
  if (!host || /[\s\r\n\0]/.test(host)) throw new Socks5Error('Invalid SOCKS5 target host');
  const bytes = Buffer.from(host, 'utf8');
  if (!bytes.length || bytes.length > 255) throw new Socks5Error('SOCKS5 target host exceeds 255 bytes');
  return bytes;
}

function remainingMs(deadline: number): number {
  const left = deadline - Date.now();
  if (left <= 0) throw new Socks5Error('SOCKS5 handshake timed out');
  return left;
}

function connectTcp(host: string, port: number, deadline: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let wait: number;
    try { wait = remainingMs(deadline); } catch (err) { reject(err); return; }
    const socket = net.connect({ host, port });
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('error', onError);
      socket.off('close', onClose);
      if (err) { socket.destroy(); reject(err); } else resolve(socket);
    };
    const onConnect = () => done();
    const onError = (err: Error) => done(new Socks5Error(`SOCKS5 upstream connect failed: ${err.message}`));
    const onClose = () => done(new Socks5Error('SOCKS5 upstream closed before connect'));
    const timer = setTimeout(() => done(new Socks5Error('SOCKS5 upstream connect timed out')), wait);
    timer.unref?.();
    socket.once('connect', onConnect);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

function writeAll(socket: net.Socket, payload: Buffer, deadline: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed || !socket.writable) { reject(new Socks5Error('SOCKS5 socket closed during write')); return; }
    let wait: number;
    try { wait = remainingMs(deadline); } catch (err) { reject(err); return; }
    let settled = false;
    const done = (err?: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(new Socks5Error(`SOCKS5 write failed: ${err.message}`)); else resolve();
    };
    const timer = setTimeout(() => done(new Socks5Error('SOCKS5 write timed out')), wait);
    timer.unref?.();
    socket.write(payload, done);
  });
}

/** Reads exactly `count` bytes without consuming any trailing application bytes buffered in `socket`. */
function readExact(socket: net.Socket, count: number, deadline: number): Promise<Buffer> {
  if (count === 0) return Promise.resolve(Buffer.alloc(0));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let got = 0;
    let settled = false;
    const drain = (): boolean => {
      while (got < count && socket.readableLength > 0) {
        const piece = socket.read(Math.min(count - got, socket.readableLength)) as Buffer | null;
        if (!piece || !piece.length) break;
        chunks.push(piece);
        got += piece.length;
      }
      return got === count;
    };
    if (drain()) { resolve(Buffer.concat(chunks, count)); return; }
    if (socket.destroyed || socket.readableEnded) { reject(new Socks5Error('SOCKS5 upstream closed unexpectedly')); return; }
    let wait: number;
    try { wait = remainingMs(deadline); } catch (err) { reject(err); return; }
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('readable', onReadable);
      socket.off('end', onEnd);
      socket.off('close', onClose);
      socket.off('error', onError);
      if (err) reject(err); else resolve(Buffer.concat(chunks, count));
    };
    const onReadable = () => { if (drain()) finish(); };
    const onEnd = () => { if (drain()) finish(); else finish(new Socks5Error('SOCKS5 upstream closed prematurely')); };
    const onClose = () => finish(new Socks5Error('SOCKS5 upstream socket closed'));
    const onError = (err: Error) => finish(new Socks5Error(`SOCKS5 read failed: ${err.message}`));
    const timer = setTimeout(() => finish(new Socks5Error('SOCKS5 read timed out')), wait);
    timer.unref?.();
    socket.on('readable', onReadable);
    socket.once('end', onEnd);
    socket.once('close', onClose);
    socket.once('error', onError);
  });
}

async function negotiateAuth(socket: net.Socket, upstream: Socks5Upstream, deadline: number): Promise<void> {
  const hasAuth = Boolean(upstream.username || upstream.password);
  const expectedMethod = hasAuth ? 0x02 : 0x00;
  // Strictly offer ONLY 0x02 when credentials exist (never 0x00 alongside 0x02).
  await writeAll(socket, Buffer.from([0x05, 0x01, expectedMethod]), deadline);
  const choice = await readExact(socket, 2, deadline);
  if (choice[0] !== 0x05) throw new Socks5Error(`Unexpected SOCKS version 0x${choice[0].toString(16)}`);
  if (choice[1] !== expectedMethod) throw new Socks5Error('SOCKS5 authentication method rejected', hasAuth);
  if (!hasAuth) return;
  const userBuf = Buffer.from(upstream.username ?? '', 'utf8');
  const passBuf = Buffer.from(upstream.password ?? '', 'utf8');
  if (userBuf.length > 255 || passBuf.length > 255) throw new Socks5Error('SOCKS5 credentials exceed 255 bytes', true);
  await writeAll(socket, Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]), deadline);
  const reply = await readExact(socket, 2, deadline);
  if (reply[0] !== 0x01 || reply[1] !== 0x00) throw new Socks5Error('SOCKS5 username/password authentication failed', true);
}

async function sendConnect(socket: net.Socket, hostBuf: Buffer, targetPort: number, deadline: number): Promise<void> {
  // Always use ATYP = 0x03 (DOMAINNAME) so DNS resolution happens remotely on the proxy, never locally.
  const req = Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff])]);
  await writeAll(socket, req, deadline);
  const head = await readExact(socket, 4, deadline);
  if (head[0] !== 0x05) throw new Socks5Error(`Unexpected SOCKS5 reply version 0x${head[0].toString(16)}`);
  if (head[1] !== 0x00) throw new Socks5Error(`SOCKS5 CONNECT failed (REP=0x${head[1].toString(16).padStart(2, '0')})`);
  if (head[3] === 0x01) await readExact(socket, 6, deadline);
  else if (head[3] === 0x04) await readExact(socket, 18, deadline);
  else if (head[3] === 0x03) { const [len] = await readExact(socket, 1, deadline); await readExact(socket, len + 2, deadline); }
  else throw new Socks5Error(`Unsupported SOCKS5 reply ATYP=0x${head[3].toString(16)}`);
}

/** Open a TCP tunnel through a SOCKS5 upstream (RFC 1928 / RFC 1929) without leaking credentials or local DNS. */
export async function openSocks5Tunnel(upstream: Socks5Upstream, targetHost: string, targetPort: number, timeoutMs = 15_000): Promise<net.Socket> {
  assertPort(upstream.port, 'SOCKS5 upstream');
  assertPort(targetPort, 'SOCKS5 target');
  const upstreamHost = upstream.host.trim().replace(/^\[|\]$/g, '');
  if (!upstreamHost) throw new Socks5Error('Missing SOCKS5 upstream host');
  const hostBuf = encodeDomainHost(targetHost);
  const deadline = Date.now() + Math.max(100, timeoutMs);
  const socket = await connectTcp(upstreamHost, upstream.port, deadline);
  try {
    await negotiateAuth(socket, upstream, deadline);
    await sendConnect(socket, hostBuf, targetPort, deadline);
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}
