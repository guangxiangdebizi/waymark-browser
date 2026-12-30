/**
 * What Chrome of this version sends on this system. Drops the products the embedder names: behind Chrome's token, and before
 * it, where Electron puts the name of the program as soon as its executable has another one than "Electron" (#247). Only
 * the major version is real, as in Chrome: this is what a service worker says and what its script is asked for with, and no
 * DevTools session can change that (#416).
 */
export function chromiumUserAgent(fallback: string): string {
  return fallback.replace(/(?<=\blike Gecko\) )(?:[^\s/]+\/\S+ )*?(Chrome\/\d+)(?:\.\d+){3}\b.*?(\sSafari\/\d+(?:\.\d+)*)(?:\s.*)?$/, '$1.0.0.0$2');
}
