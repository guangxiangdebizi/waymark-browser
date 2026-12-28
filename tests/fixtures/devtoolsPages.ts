import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { until } from './electronApp.js';

/**
 * The pages of a running app through bare DevTools, one call at a time. A second Playwright client would tell the browser
 * where downloads go, and the app under test would look for them in vain.
 */
export function devtoolsPages(profileFolder: string) {
  const port = readFileSync(join(profileFolder, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0];
  const list = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ url: string; type: string; webSocketDebuggerUrl: string }>).filter(({ type }) => type !== 'service_worker');
  const send = async (url: string, method: string, params: object): Promise<any> => {
    const socket = new WebSocket(url);
    try {
      return await new Promise((resolve, reject) => {
        // Long enough for a computer that starts browsers at the same time; an answer comes in milliseconds.
        const timer = setTimeout(() => reject(new Error(`${method} was not answered`)), 30_000);
        socket.addEventListener('open', () => socket.send(JSON.stringify({ id: 1, method, params })));
        socket.addEventListener('error', () => reject(new Error(`${method}: the page is gone`)));
        socket.addEventListener('message', event => { const reply = JSON.parse(String(event.data)); if (reply.id !== 1) return; clearTimeout(timer); if (reply.error) reject(new Error(reply.error.message)); else resolve(reply.result); });
      });
    } finally { socket.close(); }
  };
  const find = async (part: string) => (await list()).filter(({ url }) => url.includes(part)).map(({ webSocketDebuggerUrl: at }) => ({
    async run<T>(expression: string): Promise<T> {
      const { result, exceptionDetails } = await send(at, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    },
    move: (x: number, y: number) => send(at, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }),
    picture: async (): Promise<Buffer> => Buffer.from((await send(at, 'Page.captureScreenshot', { format: 'png' })).data, 'base64')
  }));
  return { find, page: (part: string) => until(`a page at ${part}`, async () => (await find(part))[0]) };
}
export type DevtoolsPage = Awaited<ReturnType<ReturnType<typeof devtoolsPages>['page']>>;
