import { networkInterfaces } from 'node:os';
import { WaymarkError } from '../errors.js';
import { createTranslator } from '../i18n.js';
import type { Translate } from './export.js';
import { ScheduleError } from './plan.js';

/**
 * Why a page could not be read (#276): a code for tables and a sentence for people, so that a site that is down, an
 * address that does not exist and a computer without a connection are told apart. What failed is taken from what the
 * browser says of the navigation (browser/network/navError.ts): the status the site answered with, or the layer.
 */
export class PageFailed extends ScheduleError {
  constructor(readonly code: string, /** The browser's own code, such as ERR_NAME_NOT_RESOLVED. */ readonly netError?: string) {
    super(failureText(createTranslator('en').t, { code, netError })!);
  }
}

export interface NavigationFacts { httpStatus?: unknown; layer?: unknown; netError?: unknown }

/** This computer has no network at all; nothing was asked of any site. */
const NO_NETWORK = new Set(['ERR_INTERNET_DISCONNECTED', 'ERR_NETWORK_CHANGED', 'ERR_NETWORK_IO_SUSPENDED']);
const BY_LAYER: Readonly<Record<string, string>> = { dns: 'NAME_NOT_RESOLVED', proxy: 'PROXY_FAILED', tls: 'TLS_FAILED', connect: 'UNREACHABLE' };
/** Whether any adapter has an address to leave from. One that the computer gave itself leads nowhere. A system that does not tell is taken for connected. */
export function hasNetwork(): boolean {
  try { return Object.values(networkInterfaces()).flat().some(item => item && !item.internal && !/^(?:169\.254\.|fe80:)/i.test(item.address)); } catch { return true; }
}

/** What a navigation or a read says about the way to the site, as a failure; nothing when it says that all went well. */
export function pageFailure({ httpStatus, layer, netError }: NavigationFacts): PageFailed | undefined {
  if (typeof httpStatus === 'number' && httpStatus >= 400) return new PageFailed(`HTTP_${httpStatus}`);
  if (typeof netError !== 'string') return undefined;
  // Behind a proxy the browser cannot know: it hears that the proxy, which is on this computer, got nowhere.
  return new PageFailed(NO_NETWORK.has(netError) || layer === 'proxy' && !hasNetwork() ? 'OFFLINE' : BY_LAYER[String(layer)] ?? 'NOT_OPENED', netError);
}

/** The same for a navigation that threw. Trouble of another kind, such as a computer that is too slow, keeps its own name. */
export function thrownFailure(error: unknown): PageFailed | undefined {
  if (!(error instanceof WaymarkError)) return undefined;
  if (error.code === 'NAVIGATION_FAILED' || error.code === 'TIMEOUT') return pageFailure(error.data);
  // A way out that is left alone after its failures says so itself, unless they were those of this computer.
  const before = error.code === 'EGRESS_DEGRADED' ? pageFailure(error.data) : undefined;
  return before?.code === 'OFFLINE' ? before : undefined;
}

/** The browser's own code when a run failed because this computer is not connected, in whatever words the run says it. */
export const offlineBy = (error: unknown): string | undefined => { const failed = thrownFailure(error); return failed?.code === 'OFFLINE' ? failed.netError : undefined; };

/** The console says the same beside its pills (`reasons` in app/shell/console-schedules.js); tests/issue_276_regression.test.ts holds the two together. */
export const FAILURES: Readonly<Record<string, string>> = {
  OFFLINE: '这台电脑没有联网，所以没有打开网页（{0}）。',
  NAME_NOT_RESOLVED: '查不到这个网址的服务器。可能是网址写错了，也可能是域名解析出了问题（{0}）。',
  PROXY_FAILED: '代理没有连通，所以没有打开网页（{0}）。',
  TLS_FAILED: '和网站的加密连接没有建立，可能是网站的证书有问题（{0}）。',
  UNREACHABLE: '连不上这个网站（{0}）。',
  NOT_OPENED: '网页没有打开（{0}）。',
  NOTHING_READ: '这次一个都没读到。每一个为什么没读到，在运行记录里。',
  ENGINE_BUSY: '失败原因是这台电脑资源不足，不是网页的问题。',
  HOST_STARVED: '失败原因是这台电脑资源不足，不是网页的问题。'
};
export const SITE_BROKEN = '网站返回了 {0}：网站那边出了错。', PAGE_REFUSED = '网站返回了 {0}，没有给出这个网页。';

/** A failed run in the language of whoever is told, or nothing when its code is none of these. */
export function failureText(t: Translate, { code = '', netError }: { code?: string; netError?: string }): string | undefined {
  const status = /^HTTP_([1-9]\d\d)$/.exec(code)?.[1];
  if (status) return t(Number(status) >= 500 ? SITE_BROKEN : PAGE_REFUSED, [status]);
  return Object.hasOwn(FAILURES, code) ? t(FAILURES[code], [netError ?? code]) : undefined;
}
