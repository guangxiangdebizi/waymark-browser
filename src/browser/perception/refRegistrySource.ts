import { randomUUID } from 'node:crypto';

export const REFS = 'globalThis[Symbol.for("waymark.refs")]';

/** An event of this name tells the world about an element that DevTools found. Nobody else can know to listen for it. */
export const HEARD_EVENT = `wm-${randomUUID()}`;

/**
 * The registry of one document. `of` gives each element its ref, `at` finds it again and does not keep it alive. Copies
 * (cloneNode, markup a page saved and put back) are other nodes, so they are in neither. `look` lists the controls of
 * the document as it is now, named the way the last snapshot named them.
 */
export const REGISTRY_SOURCE = `
    const registry = ${REFS} ||= (() => {
      const made = { seq: 0, of: new WeakMap(), at: new Map(), heard: new WeakSet(), look: undefined, document: Math.random().toString(36).slice(2) };
      document.addEventListener(${JSON.stringify(HEARD_EVENT)}, event => { const el = event.composedPath()[0]; if (el) made.heard.add(el); }, true);
      return made;
    })();`;

/** `refFor(el)` keeps or assigns the ref of `el`. */
export const REF_SOURCE = `${REGISTRY_SOURCE}
    const refFor = el => {
      let ref = registry.of.get(el);
      if (!ref) { registry.of.set(el, ref = 'e' + (++registry.seq)); registry.at.set(ref, new WeakRef(el)); }
      return ref;
    };`;
