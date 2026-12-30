/**
 * The fields of what a page sent (b79): their names, what kind of thing is in each, and whether it is empty. The values are
 * those of the network record, where secrets are masked already (src/audit/netlog/redact.ts).
 */
export type FieldKind = 'text' | 'number' | 'yes_no' | 'nothing' | 'list' | 'group' | 'file';
export interface SentField { name: string; kind: FieldKind; empty?: true; value?: string; /** It is in the address. */ address?: true }

/** So much of a value fits beside its name; `waymark requests show <id>` has all of it. */
const VALUE_SIGNS = 200;
const plain = (text: string): string => { try { return decodeURIComponent(text.replaceAll('+', ' ')); } catch { return text; } };
const textField = (name: string, value: string): SentField => ({ name, kind: 'text', ...(value === '' ? { empty: true as const } : { value: value.length > VALUE_SIGNS ? `${value.slice(0, VALUE_SIGNS)}…` : value }) });

function pairsOf(text: string): SentField[] {
  return text.split('&').filter(Boolean).map(pair => { const cut = pair.indexOf('='); return textField(plain(cut < 0 ? pair : pair.slice(0, cut)), cut < 0 ? '' : plain(pair.slice(cut + 1))); });
}

export function fieldsOfAddress(url: string): SentField[] {
  const query = /\?([^#]*)/.exec(url)?.[1];
  return query ? pairsOf(query).map(field => ({ ...field, address: true as const })) : [];
}

/** `a.b.0.c`, as `waymark requests show --path` takes it. */
function fieldsIn(value: unknown, name: string, found: SentField[]): SentField[] {
  const inner = value && typeof value === 'object' ? Object.entries(value) : undefined;
  if (inner?.length) for (const [key, item] of inner) fieldsIn(item, name ? `${name}.${key}` : key, found);
  else if (inner) found.push({ name, kind: Array.isArray(value) ? 'list' : 'group', empty: true });
  else if (value === null) found.push({ name, kind: 'nothing', empty: true });
  else if (typeof value === 'string') found.push(textField(name, value));
  else found.push({ name, kind: typeof value === 'number' ? 'number' : 'yes_no', value: String(value) });
  return found;
}

function fieldsOfParts(text: string, boundary: string): SentField[] {
  return text.split(`--${boundary}`).flatMap(part => {
    const cut = part.indexOf('\r\n\r\n'), head = part.slice(0, Math.max(0, cut)), [, name] = /\bname="([^"]*)"/i.exec(head) ?? [], [, file] = /\bfilename="([^"]*)"/i.exec(head) ?? [];
    if (name === undefined) return [];
    const utf8 = (latin: string) => Buffer.from(latin, 'latin1').toString('utf8'), content = part.slice(cut + 4).replace(/\r\n$/, '');
    return [file === undefined ? textField(utf8(name), utf8(content)) : { name: utf8(name), kind: 'file' as const, ...(file ? { value: utf8(file) } : { empty: true as const }) }];
  });
}

/** Undefined where nobody can tell: packed, encrypted, cut short, or words without names. */
export function fieldsOfBody(body: Buffer, type = ''): SentField[] | undefined {
  const boundary = /boundary="?([^";]+)/i.exec(type)?.[1];
  if (boundary) { const parts = fieldsOfParts(body.toString('latin1'), boundary); return parts.length ? parts : undefined; }
  const text = body.toString('utf8');
  try {
    const data = JSON.parse(text) as unknown;
    return data && typeof data === 'object' ? fieldsIn(data, '', []).map(field => ({ ...field, name: field.name || '[]' })) : undefined;
  } catch { /* no JSON */ }
  return /x-www-form-urlencoded/i.test(type) || /^[\w.%[\]~-]+=[^\s<>]*$/.test(text) ? pairsOf(text) : undefined;
}
