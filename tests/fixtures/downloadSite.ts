import { createServer, type Server } from 'node:http';

/**
 * Every way a page starts a download when it is clicked, one button each. `/file/NAME` is an attachment, `/plain/NAME` a
 * file the browser would show, and `OTHER` is another site. The files are CSV with the name of the way in them.
 */
export const WAYS = {
  'download attribute': '<a id="GO" href="/plain/attribute.csv" download="attribute.csv">GO</a>',
  'link to an attachment': '<a id="GO" href="/file/attachment.csv">GO</a>',
  'new tab to an attachment': '<a id="GO" href="/file/blank.csv" target="_blank">GO</a>',
  'attachment of another site': '<a id="GO" href="OTHER/file/other.csv">GO</a>',
  'window.open': `<button id="GO" onclick="window.open('/file/opened.csv')">GO</button>`,
  'window.open after a request': `<button id="GO" onclick="fetch('/slow/x').then(() => window.open('/file/late-opened.csv'))">GO</button>`,
  'hidden frame': `<button id="GO" onclick="const f = document.createElement('iframe'); f.hidden = true; f.src = '/file/framed.csv'; document.body.append(f); setTimeout(() => f.remove(), 3000)">GO</button>`,
  'frame of another site': `<button id="GO" onclick="const f = document.createElement('iframe'); f.hidden = true; f.src = 'OTHER/file/other-framed.csv'; document.body.append(f)">GO</button>`,
  'blob in a temporary link': `<button id="GO" onclick="save(new Blob(['blob.csv']), 'blob.csv')">GO</button>`,
  'data address': `<button id="GO" onclick="const a = document.createElement('a'); a.href = 'data:text/csv,data.csv'; a.download = 'data.csv'; a.click()">GO</button>`,
  'request, then a blob': `<button id="GO" onclick="fetch('/slow/fetched.csv').then(r => r.blob()).then(b => save(b, 'fetched.csv'))">GO</button>`,
  'form that posts': '<form method="post" action="/file/posted.csv" target="_blank"><input type="hidden" name="month" value="2026 12"><button id="GO">GO</button></form>',
  'location': `<button id="GO" onclick="location.href = '/file/location.csv'">GO</button>`,
  'two at once': `<button id="GO" onclick="save(new Blob(['one.csv']), 'one.csv'); save(new Blob(['two.csv']), 'two.csv')">GO</button>`
} as const;
export type Way = keyof typeof WAYS;
/** What each way is to leave in the list. */
export const FILES: Record<Way, string[]> = {
  'download attribute': ['attribute.csv'], 'link to an attachment': ['attachment.csv'], 'new tab to an attachment': ['blank.csv'], 'attachment of another site': ['other.csv'],
  'window.open': ['opened.csv'], 'window.open after a request': ['late-opened.csv'], 'hidden frame': ['framed.csv'], 'frame of another site': ['other-framed.csv'],
  'blob in a temporary link': ['blob.csv'], 'data address': ['data.csv'], 'request, then a blob': ['fetched.csv'], 'form that posts': ['posted.csv'], 'location': ['location.csv'], 'two at once': ['one.csv', 'two.csv']
};
const SAVE = `function save(blob, name) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.style.display = 'none';
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href));
  }`;

export interface DownloadSite { url: string; server: Server; pageOf(way: Way): string; served: Array<{ method: string; path: string; type?: string; referer?: string; body: string }>; close(): void }

/** What a page waits for before it saves: well inside the 5 s in which a browser still counts the click. */
const ANSWER_MS = 900;

/** `slowMs`: the time between the two halves of a file below `/file/slow`. */
export async function downloadSite(slowMs = 3000, extra: Record<string, string> = {}): Promise<DownloadSite> {
  const ways = Object.keys(WAYS) as Way[], served: DownloadSite['served'] = [];
  const server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? '/').split('?')[0]), name = path.split('/').pop()!, { port } = server.address() as { port: number };
    const request: DownloadSite['served'][number] = { method: req.method ?? 'GET', path, type: req.headers['content-type'], referer: req.headers.referer, body: '' };
    served.push(request);
    req.on('data', part => { request.body += part; });
    const html = extra[path] ?? (path.startsWith('/way/') ? `<title>${ways[Number(name)]}</title><body><h1>Files</h1>${WAYS[ways[Number(name)]].replaceAll('GO', 'go')}<script>${SAVE}</script></body>` : undefined);
    if (html !== undefined) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">${html.replaceAll('OTHER', `http://localhost:${port}`)}`);
    }
    if (path.startsWith('/file/slow')) {
      res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': `attachment; filename="${name}"` });
      res.write('first half,'.padEnd(2000));
      return setTimeout(() => res.end(name), slowMs);
    }
    if (path.startsWith('/file/big')) { res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': `attachment; filename="${name}"` }); return res.end(Buffer.alloc(300_000, 'x')); }
    if (path.startsWith('/file/')) { res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': `attachment; filename="${name}"` }); return res.end(name); }
    if (path.startsWith('/plain/')) { res.writeHead(200, { 'content-type': 'text/csv' }); return res.end(name); }
    if (path.startsWith('/slow/')) return setTimeout(() => { res.writeHead(200, { 'content-type': 'text/csv' }); res.end(name); }, ANSWER_MS);
    res.writeHead(404); res.end();
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, server, served, pageOf: way => `${url}/way/${ways.indexOf(way)}`, close: () => { server.closeAllConnections(); server.close(); } };
}
