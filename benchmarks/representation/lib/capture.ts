/**
 * Browser side of the representation benchmark: a local fixture server, the released runtime booted in-process
 * with its MCP server (the same createMcpServer the HTTP endpoint uses), and one function that captures every
 * representation of one freshly loaded page in one page state.
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Page } from 'playwright-core';
import { AuditLog } from '../../../src/audit/AuditLog.js';
import type { Actor } from '../../../src/audit/Actor.js';
import { BrowserRuntime } from '../../../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../../../src/capabilities/local.js';
import { ChallengeBroker } from '../../../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../../../src/config.js';
import { createMcpServer } from '../../../src/mcp/server.js';
import type { AXNode } from './axSerialize.js';
import type { DeclaredRead } from './truth.js';

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export interface ServedRequest { at: string; method: string; path: string; status: number; bytes: number; sha256?: string }
export interface FixtureServer { origin: string; port: number; log: ServedRequest[]; close(): Promise<void> }

/** Serves each fixture's bytes unchanged at /fixtures/<name>; everything else is 404. Prefers a fixed port. */
export async function startFixtureServer(files: Map<string, Buffer>, preferredPort = 47156): Promise<FixtureServer> {
  const log: ServedRequest[] = [];
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://local').pathname;
    const name = path.startsWith('/fixtures/') ? decodeURIComponent(path.slice('/fixtures/'.length)) : '';
    const body = files.get(name);
    if (!body) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('not found');
      log.push({ at: new Date().toISOString(), method: req.method ?? '', path, status: 404, bytes: 9 });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': body.length });
    res.end(body);
    log.push({ at: new Date().toISOString(), method: req.method ?? '', path, status: 200, bytes: body.length, sha256: sha256(body) });
  });
  const listen = (port: number) => new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => { server.off('error', fail); ok(); });
  });
  try { await listen(preferredPort); } catch { await listen(0); }
  const port = (server.address() as AddressInfo).port;
  return { origin: `http://127.0.0.1:${port}`, port, log, close: () => new Promise<void>(done => server.close(() => done())) };
}

/** Configuration changes from the release defaults, applied to every run and recorded in the manifest. */
export const CONFIG_OVERRIDES = {
  'browser.headless': true,
  'browser.userDataDir': '<fresh temporary directory per round>',
  'browser.persona': 'off (host identity: no generated persona, so viewport, fonts and user agent are the host browser\'s)',
  'browser.ambientMouse.enabled': false,
  'network.checkEgress': false,
  'audit.directory': '<fresh temporary directory per round>',
  'audit.captureScreenshots': false,
  'challenge.ocrPrewarm': 'off (no OCR worker is started; challenge detection itself stays on)',
  settingsFile: '<fresh temporary directory per round>/settings.json (absent)',
} as const;

export interface Harness {
  runtime: BrowserRuntime;
  client: Client;
  workDir: string;
  config: ReturnType<typeof loadConfig>;
  close(): Promise<void>;
}

/** One MCP session, as the HTTP endpoint would identify a connected client (a fresh object per call, as server.ts does). */
const actor = (): Actor => ({ agent: 'representation-bench', source: 'mcp-client', session: 'representation-bench', sessionSource: 'mcp-session', client: { name: 'representation-bench', version: '1.0.0' }, transport: 'mcp-session', isolation: 'per-connection' });

export async function startHarness(repoRoot: string): Promise<Harness> {
  const workDir = mkdtempSync(join(tmpdir(), 'wm-repr-bench-'));
  const config = loadConfig('server', {
    quiet: true,
    defaults: resolve(repoRoot, 'config/default.json'),
    form: resolve(repoRoot, 'config/development.json'),
    local: join(workDir, 'local.json'),
  });
  config.browser.headless = true;
  config.browser.userDataDir = join(workDir, 'profile');
  (config.browser as { persona?: string }).persona = 'off';
  config.browser.ambientMouse.enabled = false;
  if (config.network) config.network.checkEgress = false;
  config.audit.directory = join(workDir, 'audit');
  config.audit.captureScreenshots = false;
  (config.challenge as { ocrPrewarm?: string }).ocrPrewarm = 'off';
  config.settingsFile = join(workDir, 'settings.json');
  const audit = new AuditLog(config.audit.directory);
  const capabilities = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, audit, capabilities);
  const challenges = new ChallengeBroker(runtime, config, capabilities);
  await runtime.launch();
  const server = createMcpServer(runtime, challenges, { actor });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'representation-bench', version: '1.0.0' });
  await client.connect(clientSide);
  return {
    runtime, client, workDir, config,
    close: async () => {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
      await runtime.close().catch(() => undefined);
      // The browser may still hold profile files for a moment after it exits (Windows): retry, then leave it.
      for (let attempt = 0; attempt < 20; attempt++) {
        try { rmSync(workDir, { recursive: true, force: true }); return; } catch { await new Promise(r => setTimeout(r, 500)); }
      }
      process.stderr.write(`could not remove ${workDir}; left in place\n`);
    },
  };
}

export interface ToolResult { text: string; contentItems: number; isError: boolean; payload: any }

/** The exact text content of an MCP tool result, as an MCP client hands it to the model. */
export async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const result = await client.callTool({ name, arguments: args });
  const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
  const text = content.filter(item => item.type === 'text').map(item => item.text ?? '').join('\n');
  const start = text.indexOf('\n') + 1, end = text.lastIndexOf('\n[END_UNTRUSTED_PAGE_CONTENT');
  let payload: unknown;
  try { payload = JSON.parse(text.slice(start, end)); } catch { payload = undefined; }
  return { text, contentItems: content.length, isError: Boolean(result.isError), payload };
}

export interface BrowserProduct { product?: string; revision?: string; userAgent?: string; protocolVersion?: string; jsVersion?: string; playwrightVersion?: string; executablePath?: string; error?: string }

export async function browserProduct(runtime: BrowserRuntime, page: Page): Promise<BrowserProduct> {
  const out: BrowserProduct = { executablePath: runtime.resolveExecutable() };
  try {
    const browser = page.context().browser();
    out.playwrightVersion = browser?.version();
    if (browser) {
      const session = await browser.newBrowserCDPSession();
      Object.assign(out, await session.send('Browser.getVersion'));
      await session.detach().catch(() => undefined);
    }
  } catch (error) { out.error = error instanceof Error ? error.message : String(error); }
  return out;
}

export interface AxFrameCapture { frameId: string; url: string; nodes?: AXNode[]; error?: string }
export interface LoadCapture {
  url: string;
  pageId?: number;
  navigate: { isError: boolean; text: string };
  env?: Record<string, unknown>;
  dom_rendered?: string;
  ax?: AxFrameCapture[];
  l0?: ToolResult;
  reads: Array<{ args: Record<string, unknown>; result?: ToolResult; error?: string }>;
  state?: { beforeSha256: string; afterSha256: string; afterStrippedSha256: string; refAttributesStripped: number; identical: boolean };
  platformFonts?: unknown;
  errors: Record<string, string>;
  timingsMs: Record<string, number>;
}

const READY = `(async () => {
  if (document.readyState !== 'complete') await new Promise(r => addEventListener('load', r, { once: true }));
  await document.fonts.ready;
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  return document.readyState;
})()`;
const ENV = `(() => ({
  readyState: document.readyState, fontsStatus: document.fonts.status,
  innerWidth, innerHeight, outerWidth, outerHeight, devicePixelRatio, scrollX, scrollY,
  screen: { width: screen.width, height: screen.height },
  documentHeight: document.documentElement.scrollHeight,
  userAgent: navigator.userAgent, language: navigator.language,
  bodyFontFamily: getComputedStyle(document.body).fontFamily, bodyFontSize: getComputedStyle(document.body).fontSize,
  resourceRequests: performance.getEntriesByType('resource').map(entry => entry.name)
}))()`;
const errorText = (error: unknown) => error instanceof Error ? error.message.split('\n')[0] : String(error);

async function captureAx(page: Page): Promise<AxFrameCapture[]> {
  const session = await page.context().newCDPSession(page);
  try {
    const { frameTree } = await session.send('Page.getFrameTree') as { frameTree: FrameNode };
    const frames: Array<{ id: string; url: string }> = [];
    const walk = (node: FrameNode) => { frames.push({ id: node.frame.id, url: node.frame.url }); (node.childFrames ?? []).forEach(walk); };
    walk(frameTree);
    const out: AxFrameCapture[] = [];
    for (const frame of frames) {
      try {
        const { nodes } = await session.send('Accessibility.getFullAXTree', { frameId: frame.id }) as { nodes: AXNode[] };
        out.push({ frameId: frame.id, url: frame.url, nodes });
      } catch (error) { out.push({ frameId: frame.id, url: frame.url, error: errorText(error) }); }
    }
    return out;
  } finally { await session.detach().catch(() => undefined); }
}
interface FrameNode { frame: { id: string; url: string }; childFrames?: FrameNode[] }

/** Platform fonts Chromium actually used for the text of the first h1, p, a, button and label (CSS.getPlatformFontsForNode). */
async function platformFonts(page: Page): Promise<unknown> {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('DOM.enable');
    await session.send('CSS.enable');
    const { root } = await session.send('DOM.getDocument', { depth: 0 }) as { root: { nodeId: number } };
    const out: Record<string, unknown> = {};
    for (const selector of ['h1', 'p', 'a', 'button', 'label']) {
      const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector }) as { nodeId: number };
      if (!nodeId) continue;
      out[selector] = (await session.send('CSS.getPlatformFontsForNode', { nodeId }) as { fonts: unknown }).fonts;
    }
    return out;
  } catch (error) { return { error: errorText(error) }; } finally { await session.detach().catch(() => undefined); }
}

/**
 * One load: open the URL in a new tab through the MCP navigate tool (as an agent does), wait for the frozen
 * readiness condition (load event, document.fonts.ready, two animation frames; no scrolling), then in this order:
 * environment, rendered DOM, full AX tree (all frames), MCP snapshot, declared MCP reads, rendered DOM again (to
 * confirm the page state did not change), platform fonts.
 */
export async function captureLoad(h: Harness, url: string, reads: DeclaredRead[]): Promise<LoadCapture> {
  const errors: Record<string, string> = {}, timingsMs: Record<string, number> = {};
  const timed = async <T>(key: string, work: () => Promise<T>): Promise<T | undefined> => {
    const started = Date.now();
    try { return await work(); } catch (error) { errors[key] = errorText(error); return undefined; } finally { timingsMs[key] = Date.now() - started; }
  };
  const nav = await timed('navigate', () => callTool(h.client, 'navigate', { url, newTab: true }));
  const capture: LoadCapture = { url, navigate: { isError: nav?.isError ?? true, text: nav?.text ?? '' }, reads: [], errors, timingsMs };
  const pageId = nav?.payload?.page ?? nav?.payload?.pageId;
  if (!nav || nav.isError || typeof pageId !== 'number') { errors.navigate ??= 'navigate failed: ' + (nav?.text ?? ''); return capture; }
  capture.pageId = pageId;
  const page = await h.runtime.getPage(pageId);
  try {
    await timed('ready', () => page.evaluate(READY));
    capture.env = await timed('env', () => page.evaluate(ENV) as Promise<Record<string, unknown>>);
    capture.dom_rendered = await timed('dom_rendered', () => page.evaluate('document.documentElement.outerHTML') as Promise<string>);
    capture.ax = await timed('ax', () => captureAx(page));
    capture.l0 = await timed('l0_snapshot', () => callTool(h.client, 'snapshot', { page: pageId }));
    if (capture.l0?.isError) errors.l0_snapshot = 'snapshot returned isError';
    for (const [index, read] of reads.entries()) {
      const result = await timed(`read_${index + 1}`, () => callTool(h.client, read.tool, { ...read.args, page: pageId }));
      capture.reads.push({ args: read.args, ...(result ? { result } : { error: errors[`read_${index + 1}`] }) });
      if (result?.isError) errors[`read_${index + 1}`] = 'read returned isError';
    }
    const after = await timed('dom_after', () => page.evaluate('document.documentElement.outerHTML') as Promise<string>);
    if (capture.dom_rendered !== undefined && after !== undefined) {
      const pattern = / data-agent-ref="e\d+"/g;
      const stripped = after.replace(pattern, '');
      capture.state = {
        beforeSha256: sha256(capture.dom_rendered), afterSha256: sha256(after), afterStrippedSha256: sha256(stripped),
        refAttributesStripped: (after.match(pattern) ?? []).length, identical: after === capture.dom_rendered,
      };
    }
    capture.platformFonts = await timed('platform_fonts', () => platformFonts(page));
  } finally {
    await timed('close_tab', () => h.runtime.tabs('close', pageId));
  }
  return capture;
}
