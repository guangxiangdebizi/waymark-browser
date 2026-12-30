import type { Wanted } from './draft.js';

/**
 * What a script says of itself in comments, for whoever wants to say it exactly (docs/mounting.md):
 *
 *   # waymark name: Stock of the shops
 *   # waymark about: Looks at three shops and tells of what runs out.
 *   # waymark input days (number, --days) = 7: How far to look back
 *   # waymark when: every day 08:30
 *
 * The same words after //, REM, :: or -- in other languages. What stands here goes before what was recognised.
 */
export interface Header { name?: string; about?: string; when?: string; limitMinutes?: number; effect?: 'draft' | 'publish' | 'delete' | 'pay'; inputs: Wanted[] }

const LINE = /^\s*(?:#|\/\/|--|::|;|\*|REM\b)?\s*@?waymark[ .]+(name|about|input|when|limit|effect)\b\s*(.*)$/i;
/** Beyond this a script is at work, and no longer says what it is. */
const LINES = 120;
const TYPES: Readonly<Record<string, Partial<Wanted>>> = {
  text: { type: 'string' }, string: { type: 'string' }, number: { type: 'number' }, integer: { type: 'integer' }, int: { type: 'integer' }, 'yes/no': { type: 'boolean' }, boolean: { type: 'boolean' }, bool: { type: 'boolean' },
  list: { list: true }, secret: { format: 'secret' }, password: { format: 'secret' }, file: { format: 'file' }, url: { format: 'url' }, multiline: { format: 'multiline' }, required: { required: true },
  文字: { type: 'string' }, 数字: { type: 'number' }, 整数: { type: 'integer' }, 是否: { type: 'boolean' }, 列表: { list: true }, 密码: { format: 'secret' }, 文件: { format: 'file' }, 网址: { format: 'url' }, 多行: { format: 'multiline' }, 必填: { required: true }
};

/**
 * `days (number, --days) = 7: How far to look back`. Without a flag the script reads it from its environment. The colon of
 * an address, a path or a time (`= https://shop.example: Address of the shop`) belongs to the value.
 */
function inputOf(said: string): Wanted | undefined {
  const found = /^([A-Za-z]\w*)\s*(?:[(（]([^)）]*)[)）])?\s*(?:=\s*("[^"]*"|(?:[^:：]|:(?=[\\/\d]))*?))?\s*(?:(?::(?![\\/\d])|：)\s*(.*))?$/.exec(said.trim());
  if (!found) return undefined;
  const [, name, kinds = '', usual, help] = found, wanted: Wanted = { name, flag: '' };
  for (const kind of kinds.split(/[,，]/).map(word => word.trim()).filter(Boolean)) {
    if (/^-{1,2}[^\s-]/.test(kind)) wanted.flag = kind;
    else if (kind === '$' || kind === 'argument' || kind === '参数') delete wanted.flag;
    else if (kind.includes('|')) wanted.choices = kind.split('|').map(word => word.trim()).filter(Boolean);
    else Object.assign(wanted, TYPES[kind.toLowerCase()]);
  }
  const value = usual?.replace(/^"|"$/g, '').trim();
  if (value) wanted.default = wanted.type === 'boolean' ? /^(?:yes|true|1|是)$/i.test(value) : wanted.list ? value.split(/[|，]/).map(word => word.trim()) : value;
  return { ...wanted, ...(help?.trim() ? { help: help.trim() } : {}) };
}

export function headerOf(script: string): Header {
  const header: Header = { inputs: [] };
  for (const line of script.split(/\r?\n/, LINES)) {
    const [, key, rest] = LINE.exec(line) ?? [];
    if (!key) continue;
    const said = rest.replace(/^\s*[:：]\s*/, '').replace(/\s*(?:\*\/|-->|#>)\s*$/, '').trim();
    if (!said) continue;
    switch (key.toLowerCase()) {
      case 'name': header.name = said; break;
      case 'about': header.about = header.about ? `${header.about} ${said}` : said; break;
      case 'when': header.when = said; break;
      case 'limit': { const [, count, unit = ''] = /^(\d+(?:\.\d+)?)\s*(.*)$/.exec(said) ?? []; if (count) header.limitMinutes = Math.max(1, Math.ceil(Number(count) * (/^(?:h|hour|小时)/i.test(unit) ? 60 : 1))); break; }
      case 'effect': if (['draft', 'publish', 'delete', 'pay'].includes(said.toLowerCase())) header.effect = said.toLowerCase() as Header['effect']; break;
      default: { const wanted = inputOf(said); if (wanted) header.inputs.push(wanted); }
    }
  }
  return header;
}
