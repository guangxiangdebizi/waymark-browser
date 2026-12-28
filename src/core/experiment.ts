import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * The layers Waymark puts between a site and a plain browser, each with its own switch (#199). They exist so that a
 * difference a site makes can be traced to one of them. A run sets them through WAYMARK_EXPERIMENT, and only in a data
 * folder that the runner made (src/app/experiment/): no setting turns a layer off for a person or an agent.
 */
export interface Factor {
  id: string;
  /** The part of Waymark it belongs to. */
  layer: 'launch' | 'devtools' | 'persona' | 'page' | 'input' | 'challenge' | 'engine' | 'release' | 'record';
  values: readonly string[];
  /** What Waymark does without an experiment. */
  usual: string;
  /** What a browser that a person starts does, where one of the values is that. */
  plain?: string;
  about: string;
  /** Values that are named here and cannot be run yet, with the reason. */
  waiting?: Readonly<Record<string, string>>;
  /** Settings a value stands for; the others are read where the layer is, with layer(). */
  settings?: Readonly<Record<string, object>>;
}

const toggle = (id: string, layer: Factor['layer'], about: string): Factor => ({ id, layer, values: ['on', 'off'], usual: 'on', plain: 'off', about });

/** Start options by the factor that leaves them out. A feature is one name in the list of --disable-features. */
export const LAUNCH_FLAGS: Readonly<Record<string, string>> = {
  'launch.backgrounding-occluded-windows': '--disable-backgrounding-occluded-windows',
  'launch.renderer-backgrounding': '--disable-renderer-backgrounding',
  'launch.service-autorun': '--no-service-autorun',
  'launch.sync': '--disable-sync',
  'launch.background-networking': '--disable-background-networking',
  'launch.component-update': '--disable-component-update',
  'launch.password-store': '--password-store',
  'launch.mock-keychain': '--use-mock-keychain',
  'launch.window-size': '--window-size',
  'launch.scale-factor': '--force-device-scale-factor'
};
export const LAUNCH_FEATURES: Readonly<Record<string, string>> = {
  'launch.feature.occlusion': 'CalculateNativeWinOcclusion',
  'launch.feature.wake-up-throttling': 'IntensiveWakeUpThrottling'
};

export const FACTORS: readonly Factor[] = [
  ...Object.entries(LAUNCH_FLAGS).map(([id, flag]) => toggle(id, 'launch', `Start option ${flag}`)),
  ...Object.entries(LAUNCH_FEATURES).map(([id, feature]) => toggle(id, 'launch', `Feature ${feature} turned off at the start`)),
  { id: 'cdp.proxy', layer: 'devtools', values: ['on', 'off'], usual: 'on', about: 'The DevTools proxy, which keeps the Runtime domain off; off: Playwright talks to the browser as it does by itself' },
  { id: 'persona', layer: 'persona', values: ['on', 'off'], usual: 'on', plain: 'off', about: 'The whole Persona', settings: { on: { browser: { persona: 'on' } }, off: { browser: { persona: 'off' } } } },
  toggle('persona.user-agent', 'persona', 'User-Agent, client hints and Accept-Language'),
  toggle('persona.timezone', 'persona', 'Time zone'),
  toggle('persona.locale', 'persona', 'Locale'),
  toggle('persona.cores', 'persona', 'Processor cores'),
  toggle('persona.geolocation', 'persona', 'Position'),
  toggle('persona.screen', 'persona', 'Screen size'),
  { id: 'persona.webgl', layer: 'persona', values: ['on', 'off'], usual: 'off', plain: 'off', about: 'Another graphics card than the computer\'s, by a Proxy around getParameter (device.gpu: "random")' },
  toggle('focus.emulation', 'page', 'The page takes itself for the focused one while it is worked on'),
  toggle('background.painting', 'page', 'A tab behind another one goes on drawing while an agent uses it'),
  { id: 'input.route', layer: 'input', values: ['devtools', 'system'], usual: 'devtools', plain: 'system', about: 'How input reaches the browser', waiting: { system: 'needs the system input channel (OS-05)' } },
  { id: 'input.model', layer: 'input', values: ['curve', 'jump', 'replay'], usual: 'curve', about: 'The way of the pointer: a drawn curve, straight to the target, or what a person once did',
    waiting: { replay: 'needs recordings of a person: matrix field "recordings"' }, settings: { jump: { capabilities: { pointer: 'experiment.pointer.jump' } }, replay: { capabilities: { pointer: 'experiment.pointer.replay' } } } },
  { id: 'input.typing', layer: 'input', values: ['human', 'fast'], usual: 'human', about: 'The rhythm of the keys', settings: { fast: { capabilities: { keyboard: 'action.keyboard.fast' } } } },
  { id: 'input.idle', layer: 'input', values: ['on', 'off'], usual: 'on', plain: 'off', about: 'Pointer movement between the steps', settings: { on: { browser: { ambientMouse: { enabled: true } } }, off: { browser: { ambientMouse: { enabled: false } } } } },
  { id: 'takeover.route', layer: 'input', values: ['drawn', 'raw'], usual: 'drawn', plain: 'raw', about: 'A person who takes over from a phone: a drawn way, or the person\'s own', waiting: { raw: 'needs raw take-over input (OS-02)' } },
  { id: 'challenge.first', layer: 'challenge', values: ['ai', 'person'], usual: 'ai', plain: 'person', about: 'Who tries a challenge first', settings: { person: { challenge: { maxOcrAttempts: 0, maxAiAttempts: 0 } } } },
  { id: 'engine', layer: 'engine', values: ['chrome', 'edge'], usual: 'chrome', about: 'The installed browser', settings: { chrome: { browser: { engine: 'chrome' } }, edge: { browser: { engine: 'edge' } } } },
  { id: 'window', layer: 'engine', values: ['shown', 'headless'], usual: 'shown', plain: 'shown', about: 'With a window or without one', settings: { shown: { browser: { headless: false } }, headless: { browser: { headless: true } } } },
  { id: 'release', layer: 'release', values: ['this'], usual: 'this', about: 'Another release of Waymark: matrix field "releases" names folders' },
  { id: 'record', layer: 'record', values: ['on', 'off'], usual: 'on', plain: 'off', about: 'The network record; the site tells what it saw either way', settings: { on: { netlog: { enabled: true } }, off: { netlog: { enabled: false } } } }
];

export const EXPERIMENT_MARK = 'waymark-experiment.json';
export interface Experiment { factors: Readonly<Record<string, string>>; seed?: number; /** Recorded pointer movement for input.model=replay. */ recordings?: string }

let current: Experiment | undefined | null = null;

/** The switches of this process, or undefined for a Waymark that someone uses. */
export function experiment(): Experiment | undefined {
  if (current !== null) return current;
  const given = process.env.WAYMARK_EXPERIMENT;
  if (!given) return current = undefined;
  const { factors = {}, seed, recordings } = JSON.parse(given) as Partial<Experiment>;
  for (const [id, value] of Object.entries(factors)) {
    const factor = FACTORS.find(item => item.id === id);
    if (!factor?.values.includes(value) && id !== 'release') throw new Error(`WAYMARK_EXPERIMENT: ${id}=${value} is not in the table of factors (src/core/experiment.ts).`);
  }
  return current = { factors, ...(seed === undefined ? {} : { seed }), ...(recordings ? { recordings } : {}) };
}

/** For tests: read the switches anew. */
export const resetExperiment = (): void => { current = null; };

/** Whether a layer that can be left out is in place. */
export const layer = (id: string): boolean => experiment()?.factors[id] !== 'off';

/** Refuses switches outside a folder made for a run, and gives chance its seed. */
export function startExperiment(config: { settingsFile: string }): void {
  const run = experiment();
  if (!run) return;
  const home = dirname(resolve(config.settingsFile));
  if (!existsSync(join(home, EXPERIMENT_MARK))) throw new Error(`WAYMARK_EXPERIMENT turns off layers that protect a signed-in browser. It works only in a data folder that \`waymark experiment\` made; ${home} is not one.`);
  // Everything drawn in this process, whoever draws it, now and in what is added later.
  if (run.seed !== undefined) Math.random = randomFrom(run.seed);
  console.log(`Waymark experiment: ${Object.entries(run.factors).map(([id, value]) => `${id}=${value}`).join(' ') || 'all layers as usual'}, seed ${run.seed ?? 'none'}`);
}

/** Mulberry32: the same numbers for the same seed, on every computer. */
export function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = state + 0x6D2B79F5 | 0;
    let t = Math.imul(state ^ state >>> 15, 1 | state);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/** A number for what a script draws inside the page, where the seed of this process does not reach. Undefined: it draws itself. */
export const pageSeed = (): number | undefined => experiment()?.seed === undefined ? undefined : Math.floor(Math.random() * 2 ** 32);

/** The start options without those whose factor is off. */
export function launchArgs(args: string[]): string[] {
  if (!experiment()) return args;
  const off = Object.entries(LAUNCH_FLAGS).filter(([id]) => !layer(id)).map(([, flag]) => flag), features = Object.entries(LAUNCH_FEATURES).filter(([id]) => !layer(id)).map(([, name]) => name);
  return args.filter(arg => !off.some(flag => arg === flag || arg.startsWith(`${flag}=`))).flatMap(arg => {
    if (!arg.startsWith('--disable-features=')) return [arg];
    const left = arg.slice('--disable-features='.length).split(',').filter(name => !features.includes(name));
    return left.length ? [`--disable-features=${left.join(',')}`] : [];
  });
}
