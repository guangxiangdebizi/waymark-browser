/**
 * Keep the native Chromium platform and version. Drop the products the embedder names: behind Chrome's token, and
 * before it, where Electron puts the name of the program as soon as its executable has another one than "Electron" (#247).
 */
export function chromiumUserAgent(fallback: string, version?: string): string {
  return fallback.replace(/(?<=\blike Gecko\) )(?:[^\s/]+\/\S+ )*?(Chrome\/\d+(?:\.\d+){3})\b.*?(\sSafari\/\d+(?:\.\d+)*)(?:\s.*)?$/, (_match, token, safari) =>
    `${version && /^\d+(?:\.\d+){3}$/.test(version) ? `Chrome/${version}` : token}${safari}`);
}
