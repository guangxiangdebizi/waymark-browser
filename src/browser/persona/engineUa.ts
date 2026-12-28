/**
 * The Chrome version a page sees is a property of the engine that renders it, not of the device (issue #15). These
 * helpers derive every version-bearing field (User-Agent, UA-CH brands and full version list) from the engine's real
 * Chromium version, with the brand list Chrome itself would send for that major version.
 */
/** What Chrome puts into `formFactors`: it goes by the `mobile` bit alone (GetFormFactorsClientHint, Chromium 159). */
export type FormFactor = 'Desktop' | 'Mobile';
export interface BrandVersion { brand: string; version: string }
export interface UaMetadata {
  brands: BrandVersion[];
  fullVersionList: BrandVersion[];
  fullVersion: string;
  platform: string;
  platformVersion: string;
  architecture: string;
  model: string;
  mobile: boolean;
  bitness: string;
  wow64: boolean;
  /** Sec-CH-UA-Form-Factors. Left out, Chrome answers an empty list, which no real one does (#144). */
  formFactors: FormFactor[];
}
export interface UserAgentOverride { userAgent: string; platform: string; acceptLanguage?: string; userAgentMetadata: UaMetadata }
/** An empty User-Agent leaves the engine's own, with its client hints; only the languages change. */
export interface LanguageOverride { userAgent: ''; acceptLanguage?: string }

const FULL_VERSION = /^\d+\.\d+\.\d+\.\d+$/;
// Chromium's GREASE (components/embedder_support/user_agent_utils.cc, GenerateBrandVersionList): seeded by the major version.
const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const GREASE_VERSIONS = ['8', '99', '24'];
const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

export function isChromeFullVersion(version: unknown): version is string { return typeof version === 'string' && FULL_VERSION.test(version); }

/** Brands and full version list Chrome `fullVersion` sends: GREASE brand, Chromium, `brand`, in Chrome's seeded order. */
export function chromeBrandLists(fullVersion: string, brand = 'Google Chrome'): { brands: BrandVersion[]; fullVersionList: BrandVersion[] } {
  const major = fullVersion.split('.')[0];
  const seed = Number(major) || 0;
  const grease = `Not${GREASE_CHARS[seed % GREASE_CHARS.length]}A${GREASE_CHARS[(seed + 1) % GREASE_CHARS.length]}Brand`;
  const greaseVersion = GREASE_VERSIONS[seed % GREASE_VERSIONS.length];
  const order = ORDERS[seed % ORDERS.length];
  const place = (items: BrandVersion[]) => { const out: BrandVersion[] = new Array(3); items.forEach((item, i) => { out[order[i]] = item; }); return out; };
  return {
    brands: place([{ brand: grease, version: greaseVersion }, { brand: 'Chromium', version: major }, { brand, version: major }]),
    fullVersionList: place([{ brand: grease, version: `${greaseVersion}.0.0.0` }, { brand: 'Chromium', version: fullVersion }, { brand, version: fullVersion }])
  };
}

/**
 * A User-Agent string as Chrome `fullVersion` sends it: only the major version is real, the rest is zeros (User-Agent
 * reduction). The full version is in the client hints alone (#144).
 */
export function withChromeVersion(userAgent: string, fullVersion: string): string {
  return userAgent.replace(/\bChrome\/\d+(?:\.\d+){3}\b/, `Chrome/${fullVersion.split('.')[0]}.0.0.0`);
}

/** The host's own identity as Chrome on this machine: embedder tokens (Electron, waymark-browser) removed, Google Chrome brands. */
export function hostUserAgentOverride(rawUa: string, fullVersion?: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): UserAgentOverride | undefined {
  const match = /\bChrome\/(\d+\.\d+\.\d+\.\d+)\b/.exec(rawUa);
  const full = isChromeFullVersion(fullVersion) ? fullVersion : match?.[1];
  if (!full) return undefined;
  const userAgent = withChromeVersion(rawUa.replace(/\s+(?:Electron|waymark-browser)\/\S+/gi, ''), full);
  return {
    userAgent,
    platform: platform === 'win32' ? 'Win32' : platform === 'darwin' ? 'MacIntel' : 'Linux x86_64',
    userAgentMetadata: {
      ...chromeBrandLists(full), fullVersion: full,
      platform: platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : 'Linux',
      platformVersion: platform === 'win32' ? '15.0.0' : platform === 'darwin' ? '14.0.0' : '',
      architecture: arch === 'arm64' ? 'arm' : 'x86', model: '', mobile: false, bitness: '64', wow64: false, formFactors: ['Desktop']
    }
  };
}

/** The low-entropy client hints Chrome sends on every secure request (Sec-CH-UA, -Mobile, -Platform). */
export function lowEntropyClientHints(metadata: Pick<UaMetadata, 'brands' | 'mobile' | 'platform'>): Record<string, string> {
  return {
    'sec-ch-ua': metadata.brands.map(item => `"${item.brand}";v="${item.version}"`).join(', '),
    'sec-ch-ua-mobile': metadata.mobile ? '?1' : '?0',
    'sec-ch-ua-platform': `"${metadata.platform}"`
  };
}

/** Whether Chrome would send client hints to this address: HTTPS/WSS, or a loopback host (a potentially trustworthy origin). */
export function sendsClientHints(address: string): boolean {
  try {
    const url = new URL(address);
    if (url.protocol === 'https:' || url.protocol === 'wss:') return true;
    if (url.protocol !== 'http:' && url.protocol !== 'ws:') return false;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host);
  } catch { return false; }
}
