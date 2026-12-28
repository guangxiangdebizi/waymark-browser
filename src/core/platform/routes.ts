import { access } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { askTool, type Adapters, type AskTool } from './HostPlatform.js';
interface Route { name: string; prefix: string; metric: number }
const interfaces = () => Object.keys(networkInterfaces());
const numberOf = (ip: string) => ip.split('.').reduce((n, octet) => (n << 8) | Number(octet), 0);

/** A tunnel can take the default in pieces. Compare broad public routes, not private LANs or individual exceptions. */
export function adaptersFor(routes: Route[], physical: string[], names = routes.map(r => r.name)): Adapters {
  const candidates = routes.map(r => {
    const [ip, length] = r.prefix.split('/');
    return { ...r, ip: numberOf(ip), bits: Number(length) };
  }).filter(r => r.bits >= 0 && r.bits <= 8 && names.includes(r.name)).sort((a, b) => b.bits - a.bits || a.metric - b.metric);
  const counts = new Map<string, number>();
  for (let octet = 1; octet < 224; octet++) {
    if ([10, 127, 169, 172, 192].includes(octet)) continue;
    const best = candidates.find(r => !r.bits || (r.ip >>> (32 - r.bits)) === (octet >>> (8 - r.bits)));
    if (best) counts.set(best.name, (counts.get(best.name) ?? 0) + 1);
  }
  const system = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  const direct = candidates.find(r => !r.bits && physical.includes(r.name))?.name;
  const addresses = networkInterfaces();
  const choices = names.filter(name => addresses[name]?.some(a => !a.internal && a.family === 'IPv4' && !a.address.startsWith('169.254.')))
    .map(name => ({ name, virtual: !physical.includes(name) }));
  return { interfaces: [...new Set(names)], choices, physical: direct, system, virtual: system ? !physical.includes(system) : undefined };
}

const hardwareCache = new Map<string, boolean>();

export async function windowsAdapters(ask: AskTool, shell: string) {
  const addresses = networkInterfaces(), names = Object.keys(addresses);
  if (names.some(name => !hardwareCache.has(name))) {
    const script = [
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
      '$ErrorActionPreference="Stop"',
      'Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetAdapter -Filter "HardwareInterface=True" | ForEach-Object Name'
    ].join(';');
    const physical = new Set((await ask(shell, ['-NoProfile', '-NonInteractive', '-Command', script], 20000)).trim().split(/\r?\n/));
    for (const name of names) hardwareCache.set(name, physical.has(name));
  }
  const route = shell.replace(/WindowsPowerShell\\v1\.0\\powershell\.exe$/i, 'route.exe');
  const raw = await ask(route, ['print', '-4']);
  const routes = raw.split(/\r?\n/).flatMap(line => {
    const [ip, mask, , local, cost] = line.trim().split(/\s+/);
    if (!cost || !/^\d+$/.test(cost) || !/^[\d.]+$/.test(mask)) return [];
    const name = names.find(n => addresses[n]?.some(a => a.address === local));
    return name ? [{ name, prefix: ip + '/' + Math.clz32(~numberOf(mask)), metric: Number(cost) }] : [];
  });
  return adaptersFor(routes, names.filter(n => hardwareCache.get(n)), names);
}

export async function linuxAdapters() {
  const names = interfaces();
  const hardware = (await Promise.all(names.map(async name => {
    try { await access('/sys/class/net/' + name + '/device'); return name; } catch { return ''; }
  }))).filter(Boolean);
  const routes = JSON.parse(await askTool('ip', ['-j', '-4', 'route', 'show'])) as { dst: string; dev: string; metric?: number }[];
  const rows = routes.map(({ dst, dev, metric }) => ({ name: dev, prefix: dst === 'default' ? '0.0.0.0/0' : dst, metric: metric ?? 0 }));
  // Policy routing may use a different table. "get" is a kernel lookup, not a packet.
  const view = adaptersFor(rows, hardware, names);
  const via = JSON.parse(await askTool('ip', ['-j', '-4', 'route', 'get', '1.1.1.1']))[0]?.dev;
  return via ? { ...view, system: via, virtual: !hardware.includes(via) } : view;
}

export async function macAdapters(ask: AskTool) {
  const ports = await ask('/usr/sbin/networksetup', ['-listallhardwareports']);
  const hardware = [...ports.matchAll(/^Device:\s*(\S+)/gm)].map(m => m[1]);
  const rows = (await ask('/usr/sbin/netstat', ['-rn', '-f', 'inet'])).split('\n').flatMap((line, metric) => {
    const [dest, , flags, name] = line.trim().split(/\s+/);
    if (!name || !flags?.includes('U')) return [];
    return [{ name, prefix: dest === 'default' ? '0.0.0.0/0' : dest.replace(/^(\d+)\//, '$1.0.0.0/'), metric }];
  });
  return adaptersFor(rows, hardware, interfaces());
}
