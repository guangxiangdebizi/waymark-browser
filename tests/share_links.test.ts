import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shareLink } from '../src/browser/network/shareLinks.js';
import { distinctNodes, ownNodes, parseFeed, parseSubscription, pastedNodes } from '../src/browser/network/subscriptions.js';

// #391: a link that asks for something the node then does not have never connects, and `add` had reported success.
// Whatever a link says is either in the node or named; nothing is dropped without a word.

const UUID = '9f3b1c62-7c1d-4a7e-9a51-0d1e2f3a4b5c', KEY = Buffer.alloc(32, 0xab).toString('base64url'), PIN = 'ab'.repeat(32);
const ENC = `mlkem768x25519plus.native.0rtt.${KEY}`;
const vmess = (more: object) => `vmess://${Buffer.from(JSON.stringify({ v: '2', ps: 'N', add: 'a.example', port: '443', id: UUID, aid: '0', scy: 'auto', net: 'ws', type: 'none', host: 'h', path: '/x', tls: 'tls', sni: 's', fp: 'chrome', ...more })).toString('base64')}`;
const extra = (value: object) => encodeURIComponent(JSON.stringify(value));

/** Per protocol everything that programs write into such a link, and what the core is told for it. */
const LINKS: Record<string, [link: string, options: Record<string, unknown>]> = {
  'vless, encrypted, over XHTTP': [`vless://${UUID}@a.example:443?encryption=${ENC}&security=tls&sni=s&fp=chrome&alpn=h2&type=xhttp&path=%2Fc&host=h&mode=auto&insecure=1&extra=${extra({ xPaddingBytes: '100-1000', scMinPostsIntervalMs: { from: 10, to: 30 }, noSSEHeader: true, xmux: { maxConcurrency: '16-32' }, headers: { 'X-A': 'b' } })}#N`,
    { encryption: ENC, tls: true, servername: 's', 'client-fingerprint': 'chrome', alpn: ['h2'], 'skip-cert-verify': true, 'xhttp-opts': { path: '/c', 'x-padding-bytes': '100-1000', 'sc-min-posts-interval-ms': '10-30', headers: { 'X-A': 'b' }, 'reuse-settings': { 'max-concurrency': '16-32' }, host: 'h', mode: 'auto' } }],
  'vless, reality': [`vless://${UUID}@a.example:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=s&fp=chrome&pbk=pk&sid=ab&spx=%2F&type=tcp&headerType=none&packetEncoding=xudp#N`,
    { flow: 'xtls-rprx-vision', 'packet-encoding': 'xudp', 'reality-opts': { 'public-key': 'pk', 'short-id': 'ab' } }],
  vmess: [vmess({ alpn: 'h2,http/1.1', allowInsecure: 1 }), { alpn: ['h2', 'http/1.1'], 'skip-cert-verify': true, 'ws-opts': { path: '/x', headers: { Host: 'h' } } }],
  trojan: ['trojan://pw@a.example:443?security=tls&sni=s&alpn=http%2F1.1&fp=chrome&type=ws&path=%2Fx&host=h&allowInsecure=1#N', { alpn: ['http/1.1'], 'skip-cert-verify': true, sni: 's' }],
  hysteria2: [`hysteria2://pw@a.example:443?sni=s&obfs=salamander&obfs-password=o&insecure=1&mport=20000-50000&alpn=h3#N`, { sni: 's', obfs: 'salamander', 'obfs-password': 'o', ports: '20000-50000', alpn: ['h3'], 'skip-cert-verify': true }],
  'hysteria2 with a pin': [`hy2://pw@a.example:443?insecure=1&pinSHA256=${PIN.replace(/(..)(?!$)/g, '$1:')}#N`, { fingerprint: PIN }],
  tuic: [`tuic://${UUID}:pw@a.example:443?congestion_control=bbr&udp_relay_mode=native&alpn=h3&sni=s&allow_insecure=1&disable_sni=1#N`, { 'congestion-controller': 'bbr', 'udp-relay-mode': 'native', alpn: ['h3'], 'disable-sni': true, 'skip-cert-verify': true }],
  anytls: ['anytls://pw@a.example:443?security=tls&type=tcp&sni=s&fp=chrome&alpn=h2&insecure=1#N', { sni: 's', 'client-fingerprint': 'chrome', alpn: ['h2'], 'skip-cert-verify': true }],
  'ss with the V2Ray plugin': [`ss://${Buffer.from('aes-128-gcm:pw').toString('base64url')}@a.example:8388?plugin=${encodeURIComponent('v2ray-plugin;tls;mode=websocket;host=h')}#N`, { plugin: 'v2ray-plugin', 'plugin-opts': { tls: true, mode: 'websocket', host: 'h' } }],
  wireguard: ['wireguard://cHJpdg%3D%3D@203.0.113.7:2408?publickey=cHVi&address=172.16.0.2/32&presharedkey=cHNr&reserved=1,2,3&mtu=1280&allowedips=0.0.0.0/0#N', { 'public-key': 'cHVi', 'pre-shared-key': 'cHNr', reserved: [1, 2, 3], mtu: 1280 }],
  socks: ['socks5://me:pw@203.0.113.9:1080#N', { username: 'me', password: 'pw' }]
};

test('#391 what a link says is in the node, protocol by protocol', () => {
  for (const [what, [link, options]] of Object.entries(LINKS)) {
    const [{ node, ignored }] = pastedNodes(link);
    assert.deepEqual(ignored, [], what);
    for (const [key, value] of Object.entries(options)) assert.deepEqual(node.proxy[key], value, `${what}: ${key}`);
    if (!('skip-cert-verify' in options)) assert.equal('skip-cert-verify' in node.proxy, false, what);
  }
});

test('#391 a parameter nobody has a use for is named, protocol by protocol; one that says nothing is not', () => {
  for (const [what, [link]] of Object.entries(LINKS)) {
    const odd = link.startsWith('vmess://') ? vmess({ quantum: 'yes', quiet: '' }) : link.replace(/(\?|#)/, (at: string) => at === '?' ? '?quantum=yes&quiet=&' : '?quantum=yes&quiet=#');
    assert.deepEqual(shareLink(odd)?.ignored, ['quantum'], what);
  }
  assert.deepEqual(shareLink(`vless://${UUID}@a.example:443?type=xhttp&extra=${extra({ downloadSettings: { address: 'b.example' }, xmux: { odd: 1 } })}`)?.ignored, ['extra.downloadSettings', 'extra.xmux.odd']);
  assert.deepEqual(shareLink(`vless://${UUID}@a.example:443?type=xhttp&extra=%7Bbroken`)?.ignored, ['extra']);
  assert.deepEqual(shareLink(`vless://${UUID}@a.example:443?type=grpc&mode=multi&serviceName=s&security=tls&headerType=http`)?.ignored, ['headerType', 'mode']);
  assert.deepEqual(shareLink('anytls://pw@a.example:443?security=reality&pbk=k')?.ignored, ['pbk', 'security'], 'a kind of TLS that this protocol does not have here');
  assert.deepEqual(pastedNodes(JSON.stringify({ proxies: [{ name: 'N', type: 'vless', server: 'a.example', port: 443, uuid: UUID, 'dialer-proxy': 'other', smux: { enabled: true }, tfo: true, 'ech-opts': '' }] }))[0].ignored, ['dialer-proxy', 'smux']);
});

test('#391 an encryption the core does not know is named; a word that is none is left out, as before', () => {
  assert.deepEqual(shareLink(`vless://${UUID}@a.example:443?encryption=other768.native.0rtt.${KEY}`)?.ignored, ['encryption']);
  assert.deepEqual(shareLink(`vless://${UUID}@a.example:443?encryption=auto`), { proxy: { ...shareLink(`vless://${UUID}@a.example:443`)!.proxy, name: shareLink(`vless://${UUID}@a.example:443?encryption=auto`)!.proxy.name }, ignored: [] });
  const [odd] = parseSubscription(JSON.stringify([{ name: 'N', type: 'vless', server: 'a.example', port: 443, uuid: UUID, encryption: 'auto', fingerprint: 'chrome' }]));
  assert.deepEqual([odd.proxy.encryption, odd.proxy.fingerprint], [undefined, undefined], 'the core would refuse the node for them');
  const [real] = parseSubscription(JSON.stringify([{ name: 'N', type: 'vless', server: 'a.example', port: 443, uuid: UUID, encryption: ENC, fingerprint: PIN }]));
  assert.deepEqual([real.proxy.encryption, real.proxy.fingerprint], [ENC, PIN], 'the same node as a Clash list');
});

test('#391 a feed never switches the check of certificates off, and its node says that it was asked for', () => {
  const clash = JSON.stringify({ proxies: [{ name: 'A', type: 'trojan', server: 'a.example', port: 443, password: 'p', 'skip-cert-verify': true }, { name: 'B', type: 'trojan', server: 'b.example', port: 443, password: 'p', 'skip-cert-verify': false }, { name: 'C', type: 'hysteria2', server: 'c.example', port: 443, password: 'p', 'skip-cert-verify': true, fingerprint: PIN }] });
  for (const anyones of [false, true]) {
    const nodes = distinctNodes(parseFeed(clash, {}, anyones).nodes);
    assert.deepEqual(nodes.map(node => [node.base ?? node.name, node.proxy['skip-cert-verify'], node.asksUnchecked]), [['A', undefined, true], ['B', undefined, undefined], ['C', undefined, undefined]]);
  }
  const links = Object.values(LINKS).map(([link]) => link).join('\n');
  assert.equal(parseFeed(links).nodes.some(node => 'skip-cert-verify' in node.proxy), false);
  assert.equal(ownNodes(clash)[0].proxy['skip-cert-verify'], true, 'one that a person added and agreed to keeps it');
});
