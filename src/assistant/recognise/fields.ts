import type { Spoken } from './values.js';

/** One provider as a text gave it, before it is known whose it is. `at`: its names in the file, the nearest last. */
export type Source = 'key' | 'env' | 'curl' | 'json' | 'toml' | 'yaml' | 'code' | 'url' | 'text';
export interface Raw {
  from: Source;
  address?: string;
  key?: string;
  /** The key is kept under this name somewhere else. */
  reference?: string;
  /** Only a mask of it was copied. */
  masked?: true;
  model?: string;
  models?: string[];
  api?: Spoken;
  name?: string;
  headers?: Record<string, string>;
  /** A word for the provider: the beginning of a variable, the name of a table. */
  word?: string;
  exact?: true;
  at?: string[];
}

export type Field = 'address' | 'key' | 'reference' | 'model' | 'models' | 'api' | 'name' | 'headers';

/** Names as every program writes them, without capitals, spaces and marks. */
export const plainName = (name: string): string => name.toLowerCase().replace(/[\s_.\-/]/g, '');

const EXACT: Readonly<Record<Field, readonly string[]>> = {
  address: ['url', 'api', 'base', 'host', 'server', 'domain', 'endpoint', 'endpoints', 'address', 'apiaddress', 'serveraddress', 'apiendpoint', 'endpointurl', 'apiserver', 'gateway',
    '地址', '接口地址', 'api地址', '默认api地址', '服务器地址', 'api基础地址', '基础地址', 'api端点', '端点', '接口', 'api主机', '主机', '代理地址', '请求地址', 'api请求地址', '中转地址', '反代地址', '域名', '网址', '链接', 'api接口', '接口url', 'api域名'],
  key: ['key', 'token', 'authtoken', 'bearertoken', 'experimentalbearertoken', 'accesstoken', 'apitoken', 'secret', 'secretkey', 'authorization', 'xapikey', 'xgoogapikey',
    '密钥', 'api密钥', '接口密钥', '秘钥', 'api秘钥', '令牌', 'api令牌', '钥匙', '密匙', '访问密钥', '专属密钥', '卡密'],
  reference: ['envkey', 'apikeyenv', 'apikeyenvvar', 'keyenv'],
  model: ['model', 'modelid', 'modelname', 'defaultmodel', 'selectedmodel', '模型', '模型名称', '模型名', '模型id', '默认模型'],
  models: ['models', 'availablemodels', 'enabledmodels', 'modellist', '模型列表', '可用模型', '支持模型'],
  api: ['type', 'protocol', 'protocols', 'apiformat', 'apiprovider', 'apiprotocol', 'provider', 'kind', 'wireapi', 'apibackend', 'npm', 'package', 'app', 'format', '协议', '接口类型', '类型'],
  name: ['name', 'title', 'displayname', 'label', '名称', '名字', '服务商', '供应商'],
  headers: ['headers', 'httpheaders', 'extraheaders', 'customheaders']
};
const ENDS: readonly [RegExp, Field][] = [
  [/(?:apikey|authtoken)env(?:var)?$/, 'reference'], [/(?:baseurl|baseuri|apibase|apihost|apiurl|baseaddress|基础地址|接口地址|api地址)s?$/, 'address'],
  [/(?:apikey|apitoken|api密钥)s?$/, 'key'], [/(?:model|modelid|modelname)$/, 'model']
];
/** Keys and addresses for something else than a chat: a query of the balance, a login of an account, the proxy itself. */
const OTHER = /^(?:usage|balance|subscription|icon|homepage|billing|proxy|website|docs?(?:url)?$|master|admin|refresh|idtoken|oauth|embedding|rerank|image|tts|stt|search|redis|database|db|webhook|small|fast|cheap|weak|editor|haiku|sonnet|opus|fable|subagent)/;

const byName = new Map(Object.entries(EXACT).flatMap(([field, names]) => names.map(name => [name, field as Field] as const)));

/** What a field of this name holds, or nothing when it says nothing about a provider. */
export function fieldOf(name: string): Field | undefined {
  const plain = plainName(name);
  return byName.get(plain) ?? (OTHER.test(plain) ? undefined : ENDS.find(([end]) => end.test(plain))?.[1]);
}
/** The words themselves, for finding them in a sentence; the longest first. */
export const spokenNames = (field: Field): string[] => [...EXACT[field]].sort((a, b) => b.length - a.length);

const PARTS: readonly [RegExp, 'key' | 'address' | 'model' | 'other'][] = [
  [/_?(?:ADMIN_KEY|OAUTH_TOKEN|ACCESS_KEY_ID|SECRET_ACCESS_KEY|DEFAULT_(?:OPUS|SONNET|HAIKU|FABLE)_MODEL(?:_\w+)?|SMALL_FAST_MODEL|SUBAGENT_MODEL|MODEL_PROVIDER)$/, 'other'],
  [/_?(?:API_KEYS?|AUTH_TOKEN|API_TOKEN|BEARER_TOKEN|TOKEN|KEY)$/, 'key'],
  [/_?(?:(?:API_)?BASE_URLS?|API_BASE(?:_URL)?S?|API_HOST|API_URL|PROXY_URL|API_ENDPOINT|ENDPOINT|BASE|URL|HOST)$/, 'address'],
  [/_?(?:DEFAULT_)?MODEL(?:_NAME|_ID)?$/, 'model']
];
/** `DEEPSEEK_API_KEY` is the key of DEEPSEEK. */
export function partOf(variable: string): { start: string; part: 'key' | 'address' | 'model' } | undefined {
  const found = PARTS.find(([end]) => end.test(variable));
  return !found || found[1] === 'other' ? undefined : { start: variable.replace(found[0], ''), part: found[1] };
}
