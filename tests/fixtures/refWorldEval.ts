import type { Frame } from 'playwright-core';
import { DEEP_DOM_SOURCE } from '../../src/browser/perception/deepDom.js';
import { evalInRefWorld, REGISTRY_SOURCE } from '../../src/browser/perception/refWorld.js';
import { TARGET_POOL_SOURCE } from '../../src/browser/perception/targetPool.js';

/** What a target query finds, as the safety gate sees it: for each match, whether it is the element of `ref`, holds it, is a part of it, or is joined to it by a label. */
export const refWorldEval = <T>(frame: Frame, ref: string, query: object) => evalInRefWorld<T>(frame, `(() => { ${REGISTRY_SOURCE} ${DEEP_DOM_SOURCE}
  const el = registry.at.get(${JSON.stringify(ref)}).deref(), near = (a, b) => inside(a, b) || inside(b, a);
  const joined = (a, b) => Array.from(a.labels || []).some(label => near(label, b));
  return (${TARGET_POOL_SOURCE})(${JSON.stringify(query)}).map(hit => near(el, hit.el) || joined(el, hit.el) || joined(hit.el, el));
})()`);
