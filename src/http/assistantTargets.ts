import { runAs, type Actor } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { PageRef } from '../browser/PageRef.js';
import { runtimeStateOf } from '../browser/session/profileCookieJar.js';
import type { RuntimeState } from '../browser/session/RuntimeState.js';
import type { About } from '../assistant/parts.js';
import { withAccess } from '../core/auth/access.js';
import type { Principal } from '../core/auth/policy.js';
import { isWriteCall } from '../mcp/pipeline.js';

type Input = Record<string, unknown>;
/** `shown`: the call for the person who is asked, and `about` what it is about. `input`: the call as it then goes out. `site`: where its tab is. */
export interface Aimed { shown: Input; input: Input; site?: string; about?: About }

/** These work in the tab of the conversation, or look at the one in the window, when a call names none. */
const ON_A_PAGE = new Set(['snapshot', 'read', 'grep', 'diff', 'screenshot', 'act', 'batch', 'wait', 'pdf', 'upload']);
const LONGEST_NAME = 120;
const short = (text = ''): string => text.replace(/\s+/g, ' ').trim().slice(0, LONGEST_NAME);
const stringsIn = (value: unknown): string[] => typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(stringsIn) : [];

/**
 * What a call is aimed at, in words for whoever has to allow it: "e12" on page 3 is `button "Delete account"` on a site.
 * A call that leaves the page to Waymark is tied to the one it would be now, because the person may be at another one by
 * the time they answer.
 */
export async function aimed(runtime: BrowserRuntime, principal: Principal, actor: () => Actor, tool: string, input: Input): Promise<Aimed> {
  if (input.page === undefined && (!ON_A_PAGE.has(tool) || input.url)) return { shown: input, input };
  const intent = isWriteCall(tool, input.action as string | undefined, input) ? 'write' : 'read';
  // One that cannot be told is refused by the tool itself, with what to do.
  const page = await withAccess({ principal }, () => runAs(actor(), () => runtime.resolvePage(input.page as PageRef | undefined, intent))).then(({ id }) => id, () => undefined);
  if (page === undefined) return { shown: input, input };
  const { origin, title } = runtime.pageLocation(page), refs = runtimeStateOf<RuntimeState>(runtime)?.refs.get(page);
  const named = [...new Set(stringsIn(input))].flatMap(ref => { const found = refs?.get(ref); return found ? [`${ref} = ${found.role} "${short(found.name)}"`] : []; });
  const control = short(refs?.get(String(input.ref))?.name);
  return { site: origin, about: { ...origin && URL.canParse(origin) && { site: new URL(origin).hostname.replace(/^www\./, '') }, ...title && { title: short(title) }, ...control && { name: control } }, input: { ...input, page }, shown: { ...input, page: [short(title), origin, `(${page})`].filter(Boolean).join(' '), ...(named.length ? { target: named.join(', ') } : {}) } };
}
