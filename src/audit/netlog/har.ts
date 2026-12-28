import { readBody } from './read.js';
import { hasBody, type Body, type ExchangeRow, type NetRow, type VisitRow } from './rows.js';

const list = (headers: Record<string, string> | undefined) => Object.entries(headers ?? {}).map(([name, value]) => ({ name, value }));
const query = (url: string) => { try { return [...new URL(url).searchParams].map(([name, value]) => ({ name, value })); } catch { return []; } };

async function content(root: string, body: Body | undefined): Promise<{ text?: string; encoding?: 'base64' }> {
  const bytes = hasBody(body) ? await readBody(root, body) : undefined;
  if (!bytes || !hasBody(body)) return {};
  return body.text ? { text: bytes.toString('utf8') } : { text: bytes.toString('base64'), encoding: 'base64' };
}

/** The rows as HAR 1.2, which browsers' developer tools and most analysers open. What was masked stays masked. */
export async function toHar(root: string, rows: NetRow[], version: string): Promise<object> {
  const visits = rows.filter((row): row is VisitRow => row.k === 'v').sort((a, b) => a.at - b.at), known = new Set(visits.map(row => row.id));
  const entries = [];
  for (const row of rows.filter((item): item is ExchangeRow => item.k === 'x').sort((a, b) => a.at - b.at)) {
    const sent = await content(root, row.body), answer = await content(root, row.answer), time = row.ms ?? 0;
    entries.push({
      ...(row.visit && known.has(row.visit) ? { pageref: row.visit } : {}), startedDateTime: new Date(row.at).toISOString(), time,
      request: {
        method: row.method, url: row.url, httpVersion: row.protocol ?? '', cookies: [], headers: list(row.sent), queryString: query(row.url), headersSize: -1, bodySize: row.body?.size ?? 0,
        ...(sent.text !== undefined ? { postData: { mimeType: Object.entries(row.sent ?? {}).find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? '', text: sent.text, ...(sent.encoding ? { comment: 'base64' } : {}) } } : {})
      },
      response: {
        status: row.status ?? 0, statusText: '', httpVersion: row.protocol ?? '', cookies: [], headers: list(row.received), redirectURL: Object.entries(row.received ?? {}).find(([name]) => name.toLowerCase() === 'location')?.[1] ?? '', headersSize: -1, bodySize: row.bytes ?? -1,
        content: { size: row.answer?.size ?? row.bytes ?? 0, mimeType: row.mime ?? '', ...answer }
      },
      cache: {}, timings: { send: 0, wait: time, receive: 0 }, ...(row.ip ? { serverIPAddress: row.ip } : {}), _resourceType: row.type.toLowerCase(), _id: row.id, ...(row.error ? { _error: row.error } : {})
    });
  }
  return { log: {
    version: '1.2', creator: { name: 'Waymark', version },
    pages: visits.map(row => ({ id: row.id, title: row.url, startedDateTime: new Date(row.at).toISOString(), pageTimings: {} })), entries
  } };
}
