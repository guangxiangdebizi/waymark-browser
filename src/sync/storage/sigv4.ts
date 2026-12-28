import { createHash, createHmac } from 'node:crypto';

/**
 * AWS Signature Version 4 for one S3 request, from the rules in "Signature Calculations for the Authorization Header"
 * of the Amazon S3 API reference; tests/sync_storage.test.ts checks it against the examples given there.
 */
export interface SignInput { method: string; url: URL; headers: Record<string, string>; payloadHash: string; accessKeyId: string; secretAccessKey: string; region: string; at: Date }

export const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
const hmac = (key: Buffer | string, text: string): Buffer => createHmac('sha256', key).update(text).digest();
/** encodeURIComponent leaves !'()* alone; the signature wants them encoded. */
export const uriEncode = (text: string): string => encodeURIComponent(text).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/** The headers to send, the signature among them. */
export function signV4({ method, url, headers, payloadHash, accessKeyId, secretAccessKey, region, at }: SignInput): Record<string, string> {
  const stamp = at.toISOString().replace(/[-:]|\.\d+/g, ''), day = stamp.slice(0, 8), scope = `${day}/${region}/s3/aws4_request`;
  const all: Record<string, string> = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': stamp };
  for (const [name, value] of Object.entries(headers)) all[name.toLowerCase()] = value.trim().replace(/ +/g, ' ');
  const names = Object.keys(all).sort(), signed = names.join(';');
  const query = [...url.searchParams].map(([name, value]) => `${uriEncode(name)}=${uriEncode(value)}`).sort().join('&');
  const canonical = [method, url.pathname, query, ...names.map(name => `${name}:${all[name]}`), '', signed, payloadHash].join('\n');
  const key = ['s3', 'aws4_request'].reduce(hmac, hmac(hmac(`AWS4${secretAccessKey}`, day), region));
  const signature = createHmac('sha256', key).update(['AWS4-HMAC-SHA256', stamp, scope, sha256Hex(canonical)].join('\n')).digest('hex');
  const { host: _host, ...sent } = all;
  return { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope},SignedHeaders=${signed},Signature=${signature}` };
}
