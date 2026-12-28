import type { BrowserRuntime } from '../../browser/BrowserRuntime.js';
import type { PageRef } from '../../browser/PageRef.js';
import type { ExtractRequest } from '../../browser/perception/extractSpec.js';
import { insteadOf, type ReadOutcomeKind } from '../../browser/perception/readOutcome.js';
import type { TypedReadOptions } from '../../browser/perception/TypedRead.js';
import type { ChallengeBroker } from '../../challenge/ChallengeBroker.js';
import { assertAccess } from '../../core/auth/access.js';
import { toolNeed } from '../../core/auth/toolPolicy.js';
import { checkSaving } from '../../ecosystem/plaza/extractions.js';
import { plazaOf } from '../../ecosystem/plaza/service.js';
import { WaymarkError } from '../../errors.js';

/** The part of `read` that keeps what it took from a site under a name, and asks for it by that name (#186). */
export function savedValues(runtime: BrowserRuntime, challenges: ChallengeBroker) {
  /** Whoever reads a page learns what is saved for its site. */
  const withNames = <T extends { url: string }>(reply: T): T => {
    const names = plazaOf(runtime, challenges).extractions.of(reply.url).map(item => item.name);
    return names.length ? { ...reply, extractions: names } : reply;
  };

  const save = async (page: PageRef | undefined, as: string, request: ExtractRequest, options: TypedReadOptions) => {
    checkSaving(as, request);
    const reply = await runtime.extract(page, request, options);
    return { ...reply, saved: plazaOf(runtime, challenges).extractions.save(reply.url, as, request, reply.layout, options.url) };
  };

  const byName = async (page: PageRef | undefined, as: string, given: Partial<ExtractRequest>, options: TypedReadOptions) => {
    const address = options.url ?? runtime.pageLocation((await runtime.resolvePage(page, 'read')).id).origin ?? '';
    const { request: saved, name, pack, version, lastVerified } = plazaOf(runtime, challenges).extractions.find(address, as);
    const request = { ...saved, ...Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)) } as ExtractRequest, extraction = { name, pack, version, ...(lastVerified ? { lastVerified } : {}) };
    // The saved request may scroll, which the call itself does not show.
    assertAccess(toolNeed('read', undefined, { ...request }), { tool: 'read' });
    try { return { ...await runtime.extract(page, request, options), extraction }; }
    catch (error) {
      if (!(error instanceof WaymarkError) || error.code !== 'LAYOUT_CHANGED') throw error;
      // A page that is gone, or a sign-in, says nothing about what was saved.
      if (insteadOf((error.data.outcome ?? 'content') as ReadOutcomeKind, '', error.data.httpStatus as number | undefined)) throw new WaymarkError(error.code, error.message, { ...error.data, extraction });
      throw new WaymarkError(error.code, `${error.message} That is what was saved as ${JSON.stringify(name)} (version ${version}). Find the values again and read them with fields and as: ${JSON.stringify(name)}, which saves the next version.`, { ...error.data, extraction });
    }
  };

  /** Values from a page: with `as` and fields they are saved under that name, with `as` alone the saved ones are read. */
  const values = async (page: PageRef | undefined, as: string | undefined, given: Partial<ExtractRequest>, options: TypedReadOptions) => {
    if (as === undefined) return await runtime.extract(page, given as ExtractRequest, options);
    return given.fields ? await save(page, as, given as ExtractRequest, options) : await byName(page, as, given, options);
  };
  return { withNames, values };
}
