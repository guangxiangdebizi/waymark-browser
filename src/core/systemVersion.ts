import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';

/**
 * The version of this computer's system as Chrome names it in `Sec-CH-UA-Platform-Version` (#316). On Windows that is
 * not the version Windows gives itself but the one of its app interface, major number in the upper half
 * (GetUniversalApiContractVersion): 15.0.0 for 22H2, 19.0.0 for 24H2.
 */
export function windowsVersion(printed: string): string | undefined {
  const value = Number(/UniversalApiContract\s+REG_DWORD\s+(0x[0-9a-f]+)/i.exec(printed)?.[1] ?? 0);
  return value ? `${value >>> 16}.${value & 0xffff}.0` : undefined;
}

/** Chrome always names three numbers, where the system leaves out a last zero. */
export function macVersion(plist: string): string | undefined {
  const [, version] = /<key>ProductVersion<\/key>\s*<string>(\d+(?:\.\d+){0,2})<\/string>/.exec(plist) ?? [];
  return version && [...version.split('.'), '0', '0'].slice(0, 3).join('.');
}

const READERS: Partial<Record<NodeJS.Platform, () => Promise<string | undefined>>> = {
  win32: async () => windowsVersion(await new Promise((resolve, reject) => {
    execFile('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\WindowsRuntime\\WellKnownContracts', '/v', 'Windows.Foundation.UniversalApiContract'],
      { windowsHide: true, timeout: 5000 }, (error, stdout) => error ? reject(error) : resolve(stdout));
  })),
  darwin: async () => macVersion(await readFile('/System/Library/CoreServices/SystemVersion.plist', 'utf8'))
};

let known: string | undefined;
/** Undefined on Linux, where Chrome names none, and where it cannot be told. No system changes it without a restart. */
export async function systemVersion(platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  if (platform !== process.platform) return undefined;
  return known ??= await READERS[platform]?.().catch(() => undefined);
}
