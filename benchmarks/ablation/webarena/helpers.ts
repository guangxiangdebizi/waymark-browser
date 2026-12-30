import { httpCall } from './http.js';
import type { OfficialPage } from './official.js';
import { SITE_SPECS } from './sites.js';

/**
 * The official helpers that ask a live site (helper_functions.py lines 25-94 and 116-143 of web-arena-x/webarena@
 * dce04686a56253aefba7b18a4fa0937cf1dc987b, Apache License 2.0): ported statement by statement; changes from the
 * original: TypeScript, the shop address is a parameter, a Python exception is a HelperError (the original evaluation
 * stops there, so the score is unavailable, not 0). shopping_* are plain HTTP to the shop's REST interface and are
 * compared with the original Python code against the same local shop interface (test/ablation_webarena_helpers.test.ts);
 * no real shop has been asked yet. gitlab_get_project_memeber_role reads the page it is given, in the browser.
 */

export class HelperError extends Error {}

export interface LiveHelpers { call(name: string, args: readonly string[], page: OfficialPage): Promise<string> }

const JSON_HEADERS = { 'content-type': 'application/json' };
const admin = SITE_SPECS.shopping_admin.login!.account; // ACCOUNTS["shopping_site_admin"] is the same account

async function shopJson(shop: string, path: string, init: { method?: string; headers: Record<string, string>; body?: Buffer }): Promise<{ status: number; value: unknown }> {
  let reply;
  try { reply = await httpCall(shop, { ...init, path, timeout_ms: 120_000 }); } catch (err) { throw new HelperError(`the shop did not answer ${path}: ${(err as Error).message}`); }
  const status = reply.status;
  try { return { status, value: JSON.parse(reply.body.toString('utf8')) }; } catch { throw new HelperError(`${path} answered HTTP ${status} without JSON`); }
}

/** shopping_get_auth_token: the token as the shop returns it (the original does not check the status). */
async function authToken(shop: string): Promise<string> {
  const { value } = await shopJson(shop, '/rest/default/V1/integration/admin/token', { method: 'POST', headers: JSON_HEADERS, body: Buffer.from(JSON.stringify(admin)) });
  return typeof value === 'string' ? value : JSON.stringify(value);
}

async function withToken(shop: string, path: string): Promise<unknown> {
  const { status, value } = await shopJson(shop, path, { headers: { authorization: `Bearer ${await authToken(shop)}`, ...JSON_HEADERS } });
  if (status !== 200) throw new HelperError(`assert response.status_code == 200: ${path.split('?')[0]} answered ${status}`);
  return value;
}

type Review = { nickname?: unknown; ratings?: Array<{ rating_name?: unknown; percent?: unknown }> };
/** requests puts the sku into the address as it is; requests' own quoting leaves these skus (letters and digits) alone. */
const reviews = async (shop: string, sku: string) => {
  const value = await withToken(shop, `/rest/V1/products/${encodeURI(sku)}/reviews`);
  if (!Array.isArray(value)) throw new HelperError('the review list is not a list');
  return value as Review[];
};

export const SHOP_HELPERS: Record<string, (shop: string, ...args: string[]) => Promise<string>> = {
  shopping_get_latest_order_url: async shop => {
    const query = new URLSearchParams([['searchCriteria[sortOrders][0][field]', 'created_at'], ['searchCriteria[sortOrders][0][direction]', 'DESC'], ['searchCriteria[pageSize]', '1']]);
    const value = await withToken(shop, `/rest/V1/orders?${query}`) as { items?: Array<{ increment_id?: unknown }> };
    const id = /^\s*0*(\d+)\s*$/.exec(String(value.items?.[0]?.increment_id ?? ''))?.[1]; // int(): without leading zeros
    if (!id) throw new HelperError('the shop lists no order');
    return `${shop}/sales/order/view/order_id/${id}/`;
  },
  shopping_get_sku_latest_review_author: async (shop, sku) => {
    const list = await reviews(shop, sku);
    if (!list.length) return '';
    const author = list.at(-1)!.nickname;
    if (typeof author !== 'string') throw new HelperError('the latest review has no nickname');
    return author;
  },
  shopping_get_sku_latest_review_rating: async (shop, sku) => {
    const list = await reviews(shop, sku);
    if (!list.length) return '';
    if (list[0].ratings?.[0]?.rating_name !== 'Rating') throw new HelperError('assert response_obj[0]["ratings"][0]["rating_name"] == "Rating"');
    const percent = list.at(-1)!.ratings?.[0]?.percent;
    if (percent === undefined) throw new HelperError('the latest review has no rating');
    return percent === null ? 'None' : String(percent); // str()
  }
};

/** gitlab_get_project_memeber_role(page, account_name): any failure is "" as in the original. */
export async function gitlabMemberRole(page: OfficialPage, account: string): Promise<string> {
  try {
    const index = await page.evaluate(`(() => {
                const elements = document.querySelectorAll("td[data-label='Account'] span.gl-avatar-labeled-sublabel");
                let index = -1;  // Default value if not found

                for(let i = 0; i < elements.length; i++) {
                    if(elements[i].outerText === '@${account}') {
                        index = i;
                        break;
                    }
                }

                return index;
            })()`);
    const role = await page.evaluate(`(() => {
                return document.querySelectorAll("td.col-max-role span")[${String(index)}].outerText;
            })()`);
    return String(role);
  } catch (err) {
    if ((err as { not_recorded?: boolean }).not_recorded) throw err;
    return '';
  }
}

/** The helpers on a real (frozen) copy: shop is the address the eval spec was compiled for. */
export function liveHelpers(shop: string): LiveHelpers {
  return {
    call: async (name, args, page) => {
      if (name === 'gitlab_get_project_memeber_role') return await gitlabMemberRole(page, args[0]);
      const helper = SHOP_HELPERS[name];
      if (!helper) throw new HelperError(`${name} is not a helper of the pinned evaluator`);
      return await helper(shop, ...args);
    }
  };
}
