import { execFile } from 'node:child_process';
import { isIP } from 'node:net';
import { promisify } from 'node:util';

export const egressUrls = ['https://myip.ipip.net/', 'https://api.ipify.org/?format=json'] as const;
export interface Egress { domestic: string | null; international: string | null; mismatch: boolean | null; observedAt: string }
export type ReadEcho = (url: string) => Promise<string>;
const exec = promisify(execFile);

const normalizeIp = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  switch (isIP(value)) {
    case 4: return value;
    case 6: return new URL(`http://[${value}]`).hostname.slice(1, -1);
    default: return null;
  }
};

export async function probeEgress(read: ReadEcho): Promise<Egress> {
  const [local, overseas] = await Promise.all(egressUrls.map(url => read(url).catch(() => '')));
  const domestic = normalizeIp(local.match(/\bIP\s*[:\uFF1A]\s*([\da-f:.]+)/i)?.[1]);
  let international: string | null = null;
  try { international = normalizeIp(JSON.parse(overseas).ip); } catch { /* missing or invalid echo */ }
  return { domestic, international, mismatch: domestic && international ? domestic !== international : null, observedAt: new Date().toISOString() };
}

export interface RouteEntry { prefix: string; family: string; adapter: string; metric: number }
const tunnel = /clash|mihomo|sing[- ]?box|\bmeta\b|\bmihomo\b|wireguard|wintun|\btun\d*\b|\butun\d+\b|\btap\d*\b/i;
const routeMasks = { IPv4: ['0.0.0.0/0', '0.0.0.0/1', '128.0.0.0/1'], IPv6: ['::/0', '::/1', '8000::/1'] };

export function detectTun(entries: RouteEntry[]): string[] {
  const matches = new Set<string>();
  for (const [family, prefixes] of Object.entries(routeMasks)) {
    for (const prefix of prefixes) {
      const selected = entries.filter(entry => entry.family === family && entry.prefix === prefix).sort((a, b) => a.metric - b.metric);
      for (const entry of selected) if (entry.metric === selected[0].metric && tunnel.test(entry.adapter)) matches.add(entry.adapter);
    }
  }
  return [...matches];
}

const winRoutes = `
$OutputEncoding = [Console]::OutputEncoding = [Text.Encoding]::UTF8
$ifaces = Get-NetIPInterface -ErrorAction Stop
@((Get-NetRoute -PolicyStore ActiveStore -ErrorAction Stop) | Where-Object { $_.DestinationPrefix -in @('0.0.0.0/0','0.0.0.0/1','128.0.0.0/1','::/0','::/1','8000::/1') } | ForEach-Object {
  $route = $_
  $iface = $ifaces | Where-Object { $_.InterfaceIndex -eq $route.InterfaceIndex -and $_.AddressFamily -eq $route.AddressFamily } | Select-Object -First 1
  if ($iface -and $iface.ConnectionState -eq 'Connected') {
    @{ prefix = $route.DestinationPrefix; family = [string]$route.AddressFamily; adapter = $iface.InterfaceAlias; metric = [int]$route.RouteMetric + [int]$iface.InterfaceMetric }
  }
}) | ConvertTo-Json -Compress -AsArray
`;

export async function systemTun(): Promise<string[]> {
  const options = { timeout: 5000, windowsHide: true };
  try {
    if (process.platform === 'win32') {
      // Windows PowerShell 5.1 has no -AsArray; wrap a single-object result here.
      const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', winRoutes.replace(' -AsArray', '')], options);
      const value = JSON.parse(stdout.trim() || '[]') as RouteEntry | RouteEntry[];
      return detectTun(Array.isArray(value) ? value : [value]);
    }
    const adapters = await Promise.all([4, 6].map(async family => {
      if (process.platform === 'darwin') {
        const { stdout } = await exec('/sbin/route', ['-n', 'get', family === 4 ? '-inet' : '-inet6', 'default'], options);
        return [stdout.match(/interface:\s+(\S+)/)?.[1] ?? ''];
      }
      const dest = family === 4 ? ['1.1.1.1', '208.67.222.222'] : ['2606:4700:4700::1111'];
      return await Promise.all(dest.map(async address => {
        const { stdout } = await exec('ip', [`-${family}`, 'route', 'get', address], options);
        return stdout.match(/\bdev\s+(\S+)/)?.[1] ?? '';
      }));
    }).map(p => p.catch(() => [])));
    return [...new Set(adapters.flat().filter(name => tunnel.test(name)))];
  } catch { return []; }
}
