import type { ModelApi, Reason } from './types.js';

/**
 * Who runs models, as a table: a new provider is a new line here and no code. Addresses, key pages and forms of keys were
 * read in the providers' own documentation in December 2026; docs/assistant.md says where. No names of models: they
 * change every few weeks, and the provider is asked for its list instead.
 */

export interface Provider {
  id: string;
  name: string;
  api: ModelApi;
  /** Its address for the OpenAI protocols, and the one for Anthropic's, where it has one. */
  openai?: string;
  anthropic?: string;
  /** Ends of host names that are its own, or `:port` of a program on this computer. The longest that fits decides. */
  hosts: readonly string[];
  /** Beginnings of the names of variables its settings are kept in: DEEPSEEK for DEEPSEEK_API_KEY. */
  env: readonly string[];
  /** Other words people write for it. */
  words?: readonly string[];
  /** Whose key it certainly is. `mayBe`: a form that others use as well, so a person is asked. */
  keys?: RegExp;
  mayBe?: RegExp;
  /** Keys of a subscription that work at an address of their own only. */
  plans?: readonly { keys: RegExp; openai: string; anthropic?: string }[];
  /** Where it lists its models, when that is not `<address>/models`; from the root of the host if it begins with a slash. Null: it has no list. */
  list?: string | null;
  /** What its requests need beside what everybody takes. */
  sends?: { body?: Record<string, unknown>; tool?: Record<string, unknown> };
  /** Its own numbers and names for a refusal, where they say more than the status. */
  codes?: Partial<Record<Reason, RegExp>>;
  keyPage?: string;
  creditPage?: string;
  region: 'cn' | 'world' | 'local';
}

/** Two of them give their keys as `sk-` and a hash: nobody can tell from the key alone whose it is. */
const HASHED = /^sk-[0-9a-f]{32}$/;
const LONG = /^sk-[A-Za-z0-9]{48}$/;

/** The same service in two parts of the world refuses in the same words. `insufficient_quota` of Qwen is a limit for each minute, and elsewhere it is money. */
const QWEN = { TOO_FAST: /^(?:insufficient_quota|limit_\w+|Throttling.*)$/, NO_CREDIT: /^(?:Arrearage|AllocationQuota\.FreeTierOnly)$/, DECLINED: /^data_?inspection_?failed$/i };
const GLM = { KEY_REFUSED: /^100[0-5]$/, NO_CREDIT: /^(?:1113|1308|1309|1310|131[3-9]|132[01])$/, TOO_FAST: /^130[25]$/, MODEL_GONE: /^(?:1211|1311)$/, TOO_LONG: /^1261$/, DECLINED: /^1301$/ };
const MINIMAX = { KEY_REFUSED: /^(?:1004|2049)$/, NO_CREDIT: /^(?:1008|2053|2056|2067)$/, TOO_FAST: /^(?:1002|1039|1041|204[567]|206[24])$/, PROVIDER_DOWN: /^(?:1000|1001|1013|1024|1033)$/, DECLINED: /^102[67]$/ };
const ARK_CODES = { NO_CREDIT: /^(?:AccountOverdueError|QuotaExceeded|AccountQuotaExceeded|SetLimitExceeded)$/, MODEL_GONE: /^(?:InvalidEndpointOrModel.*|ModelNotOpen|UnsupportedModel)$/, DECLINED: /SensitiveContentDetected/ };
/** Its answers end after 4,096 tokens when nothing is said about it. */
const ARK = { body: { max_tokens: 32_768 } };
/** It holds schemas to its own dialect unless it is told not to. */
const KIMI = { tool: { strict: false } };

export const PROVIDERS: readonly Provider[] = [
  { id: 'deepseek', name: 'DeepSeek', api: 'openai-chat', openai: 'https://api.deepseek.com', anthropic: 'https://api.deepseek.com/anthropic', hosts: ['deepseek.com'], env: ['DEEPSEEK'],
    words: ['深度求索'], mayBe: HASHED, keyPage: 'https://platform.deepseek.com/api_keys', creditPage: 'https://platform.deepseek.com/top_up', region: 'cn' },
  { id: 'qwen', name: 'Qwen · 阿里云百炼', api: 'openai-chat', openai: 'https://dashscope.aliyuncs.com/compatible-mode/v1', anthropic: 'https://dashscope.aliyuncs.com/apps/anthropic',
    hosts: ['aliyuncs.com'], env: ['DASHSCOPE', 'BAILIAN', 'BAILIAN_CODING_PLAN', 'ALIBABA_CODING_PLAN', 'QWEN'], words: ['dashscope', 'bailian', '通义', '千问', '百炼', '阿里云'], mayBe: HASHED, codes: QWEN,
    plans: [{ keys: /^sk-sp-/, openai: 'https://coding.dashscope.aliyuncs.com/v1', anthropic: 'https://coding.dashscope.aliyuncs.com/apps/anthropic' }],
    list: '/api/v1/models?page_size=100&capabilities=TG', keyPage: 'https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key', region: 'cn' },
  { id: 'moonshot', name: 'Kimi · 月之暗面', api: 'openai-chat', openai: 'https://api.moonshot.cn/v1', anthropic: 'https://api.moonshot.cn/anthropic', hosts: ['moonshot.cn', 'kimi.com'],
    env: ['MOONSHOT', 'KIMI', 'KIMI_MODEL'], words: ['kimi', '月之暗面'], keys: /^sk-ms-/, mayBe: LONG, sends: KIMI, plans: [{ keys: /^sk-kimi-/, openai: 'https://api.kimi.com/coding/v1' }],
    keyPage: 'https://platform.kimi.com/console/api-keys', region: 'cn' },
  { id: 'zhipu', name: '智谱 · BigModel', api: 'openai-chat', openai: 'https://open.bigmodel.cn/api/paas/v4', anthropic: 'https://open.bigmodel.cn/api/anthropic', hosts: ['bigmodel.cn'],
    env: ['ZHIPUAI', 'ZHIPU', 'BIGMODEL', 'GLM'], words: ['glm', 'bigmodel', '智谱'], mayBe: /^[0-9a-f]{32}\.[A-Za-z0-9]{8,}$/, list: null, codes: GLM, keyPage: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys', region: 'cn' },
  { id: 'volcengine', name: '火山方舟 · 豆包', api: 'openai-chat', openai: 'https://ark.cn-beijing.volces.com/api/v3', anthropic: 'https://ark.cn-beijing.volces.com/api/coding', hosts: ['volces.com'],
    env: ['ARK', 'VOLCENGINE', 'VOLC', 'DOUBAO'], words: ['ark', 'doubao', '火山', '方舟', '豆包'], mayBe: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
    sends: ARK, codes: ARK_CODES, keyPage: 'https://ark.volcengine.com/region:cn-beijing/apiKey', region: 'cn' },
  { id: 'minimax-cn', name: 'MiniMax · 中国', api: 'openai-chat', openai: 'https://api.minimax.cn/v1', anthropic: 'https://api.minimax.cn/anthropic', hosts: ['minimax.cn', 'minimaxi.com'], env: [],
    mayBe: /^sk-(?:api|cp)-/, codes: MINIMAX, keyPage: 'https://platform.minimax.cn/user-center/basic-information/interface-key', region: 'cn' },
  { id: 'siliconflow', name: '硅基流动 · SiliconFlow', api: 'openai-chat', openai: 'https://api.siliconflow.cn/v1', anthropic: 'https://api.siliconflow.cn', hosts: ['siliconflow.cn'],
    env: ['SILICONFLOW', 'SILICONFLOW_CN', 'SILICON'], words: ['silicon', 'siliconcloud', '硅基'], mayBe: /^sk-[a-z]{48}$/, list: 'models?sub_type=chat', keyPage: 'https://cloud.siliconflow.cn/account/ak', region: 'cn' },
  { id: 'openai', name: 'OpenAI', api: 'openai-responses', openai: 'https://api.openai.com/v1', hosts: ['api.openai.com'], env: ['OPENAI'], keys: /^sk-(?:proj|svcacct|None)-/, mayBe: LONG,
    keyPage: 'https://platform.openai.com/settings/organization/api-keys', region: 'world' },
  { id: 'anthropic', name: 'Anthropic · Claude', api: 'anthropic', anthropic: 'https://api.anthropic.com', hosts: ['anthropic.com', 'claude.com'], env: ['ANTHROPIC', 'CLAUDE'], words: ['claude'],
    keys: /^sk-ant-api/, keyPage: 'https://platform.claude.com/settings/keys', region: 'world' },
  { id: 'gemini', name: 'Google Gemini', api: 'openai-chat', openai: 'https://generativelanguage.googleapis.com/v1beta/openai', hosts: ['generativelanguage.googleapis.com'],
    env: ['GEMINI', 'GOOGLE', 'GOOGLE_GEMINI', 'GOOGLE_GENERATIVE_AI'], words: ['google', 'gemini'], keys: /^(?:AIza[\w-]{30,}|AQ\.[\w-]{20,})$/, list: '/v1beta/models?pageSize=1000',
    keyPage: 'https://aistudio.google.com/apikey', region: 'world' },
  { id: 'openrouter', name: 'OpenRouter', api: 'openai-chat', openai: 'https://openrouter.ai/api/v1', anthropic: 'https://openrouter.ai/api', hosts: ['openrouter.ai'], env: ['OPENROUTER'], keys: /^sk-or-/,
    list: 'models/user', keyPage: 'https://openrouter.ai/keys', region: 'world' },
  { id: 'xai', name: 'xAI · Grok', api: 'openai-chat', openai: 'https://api.grok.com/v1', hosts: ['api.grok.com', 'api.x.ai'], env: ['XAI', 'GROK', 'GROK_MODELS'], words: ['grok'], keys: /^xai-/,
    keyPage: 'https://console.x.ai/team/default/api-keys', region: 'world' },
  { id: 'mistral', name: 'Mistral', api: 'openai-chat', openai: 'https://api.mistral.ai/v1', hosts: ['mistral.ai'], env: ['MISTRAL'], keyPage: 'https://console.mistral.ai/api-keys', region: 'world' },
  { id: 'groq', name: 'Groq', api: 'openai-chat', openai: 'https://api.groq.com/openai/v1', hosts: ['groq.com'], env: ['GROQ'], keys: /^gsk_/, keyPage: 'https://console.groq.com/keys', region: 'world' },
  { id: 'moonshot-intl', name: 'Kimi · Moonshot AI', api: 'openai-chat', openai: 'https://api.moonshot.ai/v1', anthropic: 'https://api.moonshot.ai/anthropic', hosts: ['moonshot.ai', 'kimi.ai'], env: [], mayBe: LONG, sends: KIMI,
    plans: [{ keys: /^sk-kimi-/, openai: 'https://api.kimi.ai/coding/v1' }], keyPage: 'https://platform.kimi.ai/console/api-keys', region: 'world' },
  { id: 'zai', name: 'Z.ai · GLM', api: 'openai-chat', openai: 'https://api.z.ai/api/paas/v4', anthropic: 'https://api.z.ai/api/anthropic', hosts: ['z.ai'], env: ['ZAI'], words: ['z.ai', 'z-ai'],
    mayBe: /^[0-9a-f]{32}\.[A-Za-z0-9]{8,}$/, list: null, codes: GLM, keyPage: 'https://z.ai/manage-apikey/apikey-list', region: 'world' },
  { id: 'minimax', name: 'MiniMax', api: 'openai-chat', openai: 'https://api.minimax.io/v1', anthropic: 'https://api.minimax.io/anthropic', hosts: ['minimax.io'], env: ['MINIMAX'], mayBe: /^sk-(?:api|cp)-/, codes: MINIMAX,
    keyPage: 'https://platform.minimax.io/user-center/basic-information/interface-key', region: 'world' },
  { id: 'qwen-intl', name: 'Qwen · Alibaba Cloud Model Studio', api: 'openai-chat', openai: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', anthropic: 'https://dashscope-intl.aliyuncs.com/apps/anthropic',
    hosts: ['dashscope-intl.aliyuncs.com', 'dashscope-us.aliyuncs.com', 'coding-intl.dashscope.aliyuncs.com', 'ap-southeast-1.maas.aliyuncs.com'], env: [], mayBe: HASHED, codes: QWEN,
    plans: [{ keys: /^sk-sp-/, openai: 'https://coding-intl.dashscope.aliyuncs.com/v1', anthropic: 'https://coding-intl.dashscope.aliyuncs.com/apps/anthropic' }],
    list: '/api/v1/models?page_size=100&capabilities=TG', keyPage: 'https://modelstudio.console.alibabacloud.com/ap-southeast-1/settings/api-key', region: 'world' },
  { id: 'byteplus', name: 'BytePlus ModelArk', api: 'openai-chat', openai: 'https://ark.ap-southeast.bytepluses.com/api/v3', hosts: ['bytepluses.com'], env: ['BYTEPLUS'],
    mayBe: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, sends: ARK, codes: ARK_CODES, keyPage: 'https://ai.byteplus.com/ark/region:ap-southeast-1/apiKey', region: 'world' },
  { id: 'siliconflow-intl', name: 'SiliconFlow', api: 'openai-chat', openai: 'https://api.siliconflow.com/v1', anthropic: 'https://api.siliconflow.com', hosts: ['siliconflow.com'], env: [], mayBe: /^sk-[a-z]{48}$/,
    list: 'models?sub_type=chat', keyPage: 'https://cloud.siliconflow.com/account/ak', region: 'world' },
  { id: 'ollama', name: 'Ollama', api: 'openai-chat', openai: 'http://localhost:11434/v1', anthropic: 'http://localhost:11434', hosts: [':11434'], env: ['OLLAMA'], list: '/api/tags', region: 'local' },
  { id: 'lmstudio', name: 'LM Studio', api: 'openai-chat', openai: 'http://localhost:1234/v1', anthropic: 'http://localhost:1234', hosts: [':1234'], env: ['LMSTUDIO', 'LM', 'LM_STUDIO'], words: ['lm-studio', 'lm studio'],
    list: '/api/v1/models', region: 'local' }
];

export const provider = (id: string | undefined): Provider | undefined => PROVIDERS.find(one => one.id === id);

/** Those a person of this language is likely to have come first; programs on their own computer come last. */
export function providersFor(language: string): Provider[] {
  const first = language === 'zh-CN' ? 'cn' : 'world';
  return [...PROVIDERS].sort((a, b) => rank(a, first) - rank(b, first));
}
const rank = (one: Provider, first: string) => one.region === first ? 0 : one.region === 'local' ? 2 : 1;

export function providerAt(address: string): Provider | undefined {
  let url: URL;
  try { url = new URL(address); } catch { return undefined; }
  const host = url.hostname.toLowerCase();
  const fits = (end: string) => end.startsWith(':') ? end === `:${url.port}` : host === end || host.endsWith(`.${end}`);
  return PROVIDERS.map(one => ({ one, length: Math.max(0, ...one.hosts.filter(fits).map(end => end.length)) }))
    .filter(({ length }) => length).sort((a, b) => b.length - a.length)[0]?.one;
}

export const providerOfVariables = (start: string): Provider | undefined => PROVIDERS.find(one => one.env.includes(start.toUpperCase()));

/** By its name, as a file or a sentence has it: `deepseek`, `智谱`, `LM Studio`. */
export function providerNamed(word: string): Provider | undefined {
  const plain = word.trim().toLowerCase();
  return PROVIDERS.find(one => one.id === plain || one.name.toLowerCase() === plain || one.words?.includes(plain) || one.env.includes(plain.toUpperCase()));
}

/** Whose key it is by its look: one when that is certain, several when they give keys of the same form. */
export function providersOfKey(key: string): Provider[] {
  const certain = PROVIDERS.filter(one => one.keys?.test(key) || one.plans?.some(plan => plan.keys.test(key)));
  return certain.length ? certain : PROVIDERS.filter(one => one.mayBe?.test(key));
}

/** Whether it is a key to its last letter, where a provider gives them in one length: with one letter less it would be none. */
export const wholeKey = (key: string): boolean => PROVIDERS.some(({ keys, mayBe }) => [keys, mayBe].some(form => form?.test(key) && !form.test(key.slice(0, -1))));

/** The address for a key: that of its subscription, if it belongs to one. */
export function addressFor(one: Provider, api: ModelApi, key?: string): string | undefined {
  const plan = key ? one.plans?.find(({ keys }) => keys.test(key)) : undefined;
  return api === 'anthropic' ? plan ? plan.anthropic : one.anthropic : plan?.openai ?? one.openai;
}
