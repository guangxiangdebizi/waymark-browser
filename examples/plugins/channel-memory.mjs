// Example Waymark channel: two windows that exist only in memory. It shows everything a channel has to do, and nothing else.
//
// Enable it in data/electron-settings.json (or config/electron.json):
//   { "capabilities": { "plugins": [{ "module": "./examples/plugins/channel-memory.mjs" }] } }
//
// An agent then finds it with discover {"query": "channels"} and works in it with the tools it knows:
//   snapshot {"page": "example.memory:window/notes"}
//   act      {"page": "example.memory:window/notes", "kind": "fill", "fields": {"e1": "Milk"}}
//
// Waymark reads the manifest, decides whether a call can go here, pauses, stops and writes the ledger. The channel only
// says what there is and does what it is told. The whole contract: docs/channels.md.

/** A refusal an agent can act on: Waymark passes the code on. */
const refuse = (code, message) => Object.assign(new Error(message), { code });

export function memoryChannel() {
  const windows = new Map([
    ['notes', { title: 'Notes', field: '', saved: [] }],
    ['about', { title: 'About', field: undefined, saved: [] }]
  ]);
  /** Refs are handed out once and never point at anything else. */
  let next = 1;
  const refs = new Map();
  const refFor = (window, part) => {
    for (const [ref, at] of refs) if (at.window === window && at.part === part) return ref;
    const ref = `e${next++}`;
    refs.set(ref, { window, part });
    return ref;
  };
  const windowOf = ({ id }) => windows.get(String(id)) ?? (() => { throw refuse('TARGET_NOT_FOUND', `There is no window ${id}.`); })();
  const partOf = (ref, target) => {
    const at = refs.get(ref);
    if (!at || at.window !== String(target.id)) throw refuse('STALE_REF', `Nothing in this window has the ref ${ref}. Take a snapshot.`);
    return at.part;
  };

  const channel = {
    /** What a test or a person sets, e.g. { code: 'DESKTOP_LOCKED', reason: 'the screen is locked' }. */
    unavailable: undefined,
    windows,
    manifest: {
      id: 'example.memory', version: '1.0.0', kind: 'channel', description: 'Two windows in memory, to show how a channel is written.',
      targets: ['window'], perceive: ['ax'], act: ['element', 'text'],
      background: 'yes', inputUnit: 'window', needs: [], dryRun: true, dataEgress: 'local-only'
    },
    state: () => channel.unavailable ? { ok: false, ...channel.unavailable } : { ok: true },
    targets: async () => [...windows].map(([id, { title }]) => ({ kind: 'window', id, title })),
    async snapshot({ target }) {
      const window = windowOf(target), id = String(target.id);
      const lines = window.field === undefined ? [] : [
        `[ref=${refFor(id, 'field')}] textbox "Note" ${window.field ? 'filled' : 'empty'}`,
        `[ref=${refFor(id, 'save')}] button "Save"`
      ];
      return { title: window.title, text: [`window "${window.title}"`, ...lines, ...window.saved.map(note => `listitem ${JSON.stringify(note)}`)].join('\n') };
    },
    async act({ target, input, signal }) {
      const window = windowOf(target);
      const steps = input.fields?.map(({ ref, value }) => ({ part: partOf(ref, target), value })) ?? [{ part: partOf(input.ref, target), value: input.value }];
      if (input.dryRun) return { wouldChange: steps.map(({ part }) => part) };
      signal?.throwIfAborted();
      for (const { part, value } of steps) {
        if (part === 'field') window.field = String(value ?? '');
        else if (window.field) { window.saved.push(window.field); window.field = ''; }
      }
      return { changes: await channel.snapshot({ target }) };
    }
  };
  return channel;
}

export default memoryChannel();
