import { inUnit, objectOf, priceOf } from './values.js';

type Data = Record<string, unknown>;
interface Quote { product: Data; variant: Data; offer: Data }
const objects = (value: unknown): Data[] => (Array.isArray(value) ? value : [value]).filter(objectOf);

/**
 * Whether a page shows a price in its own words: 1299 as 1,299.00, 1.299 € or 1 299. Some shops tell search engines
 * another price than the one that people see.
 */
export function showsPrice(text: string, price: number): boolean {
  const [whole, cents] = price.toFixed(2).split('.'), grouped = whole.replace(/\B(?=(?:\d{3})+$)/g, "[\\s.,'’]?");
  return new RegExp(cents === '00' ? `(?<![\\d.,])${grouped}(?:[.,]00)?(?!\\d|[.,]\\d)` : `(?<![\\d.,])${grouped}[\\s.,]{0,3}${cents.endsWith('0') ? `${cents[0]}0?` : cents}(?!\\d)`, 'u').test(text);
}

/** Every price a shop names for a product in schema.org, each with the stock and the currency that belong to it. */
function quotesOf({ hasVariant, offers, ...product }: Data): Quote[] {
  const variants = objects(hasVariant).filter(variant => objects(variant.offers).length);
  return (variants.length ? variants : [{ offers }]).flatMap(({ offers: own, ...variant }: Data) => objects(own).flatMap(offer => {
    const sellers = objects(offer.offers);
    // The range of a list of sellers is no price of any of them.
    return (sellers.length && offer.price == null && offer.lowPrice == null ? sellers : [offer]).map(({ offers: _rest, priceSpecification, ...quote }) => {
      const said = objects(priceSpecification), low = priceOf(quote.lowPrice), high = priceOf(quote.highPrice);
      if (quote.price == null && quote.lowPrice == null && said.length === 1) Object.assign(quote, { price: said[0].price, priceCurrency: quote.priceCurrency ?? said[0].priceCurrency });
      return { product, variant, offer: { ...quote, from: quote.price == null && low !== undefined && high !== undefined && high > low } };
    });
  }));
}

/** Whether a quote is the one of this page: undefined where nothing says so, -1 where it is another colour or size, else how much of the link it has. */
function nearness({ offer, variant, product }: Quote, page: URL): number | undefined {
  let near: number | undefined;
  for (const address of [offer.url, variant.url, product.url]) {
    if (typeof address !== 'string' || !address || !URL.canParse(address, page)) continue;
    const url = new URL(address, page), pathOf = ({ pathname }: URL) => pathname.replace(/\/$/, '');
    if (url.host !== page.host || pathOf(url) !== pathOf(page)) continue;
    // What else a link has, where it was clicked for one, names no variant: only what both have is compared.
    const both = [...url.searchParams].filter(([key]) => page.searchParams.has(key)), hashes = Boolean(url.hash && page.hash);
    if (hashes && url.hash !== page.hash || both.some(([key, value]) => !page.searchParams.getAll(key).includes(value))) return -1;
    near = Math.max(near ?? 0, both.length + Number(hashes));
  }
  return near;
}

const priceIn = ({ offer }: Quote) => priceOf(offer.price ?? offer.lowPrice);

/**
 * The offer of a page about one product, with its price, currency and stock from one and the same quote. A shop lists each
 * colour and size by itself, and a link that names one means that one. Where it names none the cheapest stands for all, as
 * the order of a list changes and its lowest price does not; `from` says that others cost more, `inStock` and `offered`
 * how many of them are there. Null: the link names one
 * that is not there, or the prices are in several currencies. Undefined: the page has no such data.
 */
export function offerAt(products: unknown[], here: string): Data | null | undefined {
  const page = new URL(here), all = products.filter(objectOf).map(quotesOf).filter(({ length }) => length);
  if (!all.length) return undefined;
  const placed = all.flat().map(quote => ({ quote, near: nearness(quote, page) })), living = placed.filter(({ near }) => near !== undefined);
  // Where no address says which product lives here, the first one is the page's own.
  const meant = (living.length ? living : all[0].map(quote => ({ quote, near: 0 }))).filter(({ near }) => near! >= 0), best = Math.max(...meant.map(({ near }) => near!));
  const choices = meant.filter(({ near }) => near === best).map(({ quote }) => quote);
  if (!choices.length) return null;
  if (choices.length === 1) { const [{ product, variant, offer }] = choices; return { ...product, ...variant, offers: offer }; }
  const priced = choices.filter(choice => priceIn(choice) !== undefined), cheapest = [...priced].sort((a, b) => priceIn(a)! - priceIn(b)!)[0] ?? choices[0];
  if (new Set(priced.map(({ offer }) => offer.priceCurrency)).size > 1) return null;
  const stocks = choices.map(({ offer }) => inUnit(offer.availability, 'stock')), known = stocks.filter(stock => stock !== undefined);
  const { product, variant, offer } = cheapest;
  return { ...variant, ...product, offers: { ...offer, availability: known.length ? known.includes(true) ? 'InStock' : 'OutOfStock' : undefined, ...(known.length > 1 ? { inStock: known.filter(Boolean).length, offered: known.length } : {}), from: offer.from === true || priced.some(choice => priceIn(choice) !== priceIn(cheapest)) } };
}
