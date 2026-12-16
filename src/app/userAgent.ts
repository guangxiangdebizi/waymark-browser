/** Keep the native Chromium platform and version. Drop embedder product tokens from the fallback. */
export function chromiumUserAgent(fallback: string, version?: string): string {
  return fallback.replace(/(\bChrome\/\d+(?:\.\d+){3})\b.*?(\sSafari\/\d+(?:\.\d+)*)(?:\s.*)?$/, (_match, token, safari) =>
    `${version && /^\d+(?:\.\d+){3}$/.test(version) ? `Chrome/${version}` : token}${safari}`);
}
