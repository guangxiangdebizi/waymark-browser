import type { ProbeCheck } from '../../core/personaSpec.js';
import { phoneHardware, type PhoneLayout } from '../../core/phoneLayout.js';
import type { EnvMeasurement, PhoneMeasurement } from './coherenceChecks.js';

/** What nothing here can measure against a phone, or nothing Chrome offers can change. Each is named, none passes. */
const UNVERIFIED: Readonly<Record<string, string>> = {
  hardware: 'No value here was recorded from a physical phone: sizes and hardware are the template\'s (src/core/phoneLayout.ts).',
  fonts: 'Fonts and their rendering are this computer\'s; Android has Roboto and Noto.',
  codecs: 'Media codecs are those of this computer\'s browser and system.',
  storage: 'Storage quota, battery and the list of cameras and microphones are this computer\'s.',
  keyboard: 'A text field that has the focus takes room from the page as a keyboard does. Its height is the template\'s, and no keyboard is drawn.'
};

/** `layoutOnly`: persona off, so the profile is this computer in a phone's layout, as it was set. */
export interface PhoneSurfaces { layoutOnly?: boolean; surfaces?: Record<string, EnvMeasurement | undefined>; page?: PhoneMeasurement }

type Row = readonly [field: string, expected: unknown, actual: unknown];

function measured(id: string, label: string, rows: readonly Row[]): ProbeCheck {
  const seen = rows.filter(([, , actual]) => actual !== undefined && actual !== null);
  const wrong = seen.filter(([, expected, actual]) => JSON.stringify(expected) !== JSON.stringify(actual));
  return {
    id, status: !seen.length ? 'not_verified' : wrong.length ? 'fail' : 'pass',
    detail: !seen.length ? `${label}: not measured` : wrong.length ? `${label}: ${wrong.map(([field, expected, actual]) => `${field} is ${JSON.stringify(actual)}, the template says ${JSON.stringify(expected)}`).join('; ')}`
      : `${label}: ${seen.map(([field]) => field).join(', ')} agree with the template`,
    actual: Object.fromEntries(seen.map(([field, , actual]) => [field, actual])), expected: Object.fromEntries(rows.map(([field, expected]) => [field, expected]))
  };
}

/** Whether the page and everything it starts tell of one Android phone. */
function identity(layout: PhoneLayout, main: EnvMeasurement, surfaces: PhoneSurfaces['surfaces'] = {}): ProbeCheck {
  const { android, cores, memoryGb } = phoneHardware(layout.model), rows: Row[] = [];
  for (const [name, env] of Object.entries({ page: main, ...surfaces })) {
    if (!env || env.unavailable || env.error) continue;
    const high = env.uaData?.highEntropy;
    rows.push(
      [`${name} User-Agent`, true, env.ua === undefined ? undefined : /\(Linux; Android \d+; K\).* Mobile Safari\//.test(env.ua)], [`${name} platform`, 'Linux armv81', env.platform],
      [`${name} cores`, cores, env.hardwareConcurrency], [`${name} memory`, memoryGb, env.deviceMemory], [`${name} mobile`, true, env.uaData?.mobile],
      [`${name} UA-CH platform`, 'Android', high?.platform], [`${name} platformVersion`, `${android}.0.0`, high?.platformVersion], [`${name} model`, layout.model, high?.model],
      [`${name} formFactors`, ['Mobile'], high?.formFactors], [`${name} architecture`, '', high?.architecture], [`${name} bitness`, '', high?.bitness]
    );
  }
  return measured('phone_identity', 'Android identity', rows);
}

function connection(main: EnvMeasurement, surfaces: PhoneSurfaces['surfaces'] = {}): ProbeCheck {
  const types = Object.entries({ page: main, ...surfaces }).flatMap(([name, env]) => env?.connection ? [[name, env.connection.type] as const] : []);
  if (!types.length) return { id: 'phone_connection', status: 'not_verified', detail: 'Connection type: not measured' };
  const wrong = types.filter(([, type]) => type !== 'wifi' && type !== 'cellular');
  return {
    id: 'phone_connection', status: wrong.length ? 'warning' : 'pass', actual: Object.fromEntries(types), expected: 'wifi',
    detail: wrong.length ? `A phone is on Wi-Fi or mobile data: ${wrong.map(([name, type]) => `${name} says ${type ?? 'nothing'}`).join(', ')}` : 'Connection type is Wi-Fi in every surface that tells one'
  };
}

/** WebGL and WebGPU name this computer's card and Chrome has no control for either: known, and said each time. */
function graphics(layout: PhoneLayout, { webgl, webgpu }: EnvMeasurement): ProbeCheck {
  const { gpu } = phoneHardware(layout.model), shown = [webgl?.renderer, webgpu && `WebGPU ${webgpu.vendor}/${webgpu.architecture}`].filter(Boolean).join(' and ');
  return { id: 'phone_graphics', status: shown ? 'warning' : 'not_verified', detail: shown ? `Graphics are this computer's (${shown}); a ${layout.model} has ${gpu}. Chrome has no control for it.` : `Graphics: this browser names no card; a ${layout.model} has ${gpu}.`, actual: shown || undefined, expected: gpu };
}

function interfaces(page: PhoneMeasurement | undefined): ProbeCheck {
  if (!page) return { id: 'phone_interfaces', status: 'not_verified', detail: 'Interfaces: not measured' };
  const { desktopOnly, missing } = page;
  return {
    id: 'phone_interfaces', status: desktopOnly.length || missing.length ? 'warning' : 'pass', actual: { desktopOnly, missing }, expected: { desktopOnly: [], missing: [] },
    detail: [desktopOnly.length ? `A page still finds what only a computer's Chrome has: ${desktopOnly.join(', ')}` : 'No interface of a computer\'s Chrome that was looked for is left', missing.length ? `it does not find what a phone's has: ${missing.join(', ')}` : ''].filter(Boolean).join('; ')
  };
}

function sensors(page: PhoneMeasurement | undefined): ProbeCheck {
  const still = 'a real one never reads the same twice, and moves while it is swiped';
  return { id: 'phone_sensors', status: 'not_verified', detail: page?.gravity ? `Motion sensors read a phone that lies still (${page.gravity.join(', ')}); ${still}` : 'Motion sensors say nothing on this browser', ...(page ? { actual: page.gravity } : {}) };
}

/**
 * How far a phone profile is the phone of its template (#181). `pass` means that the surfaces agree with the template
 * and with one another; it never means that a real phone was compared, which `phone_hardware` says every time.
 */
export function phoneChecks(layout: PhoneLayout, main: EnvMeasurement, seen: PhoneSurfaces = {}): ProbeCheck[] {
  const touch = layout.input === 'touch';
  return [
    ...([['screenWidth', layout.screenWidth, main.screen?.width], ['screenHeight', layout.screenHeight, main.screen?.height], ['dpr', layout.dpr, main.dpr], ['maxTouchPoints', touch ? 5 : 0, main.maxTouchPoints]] as const)
      .map(([field, expected, actual]) => measured(`phone_${field}`, layout.model, [[field, expected, actual]])),
    measured('phone_orientation', layout.model, [['orientation', `${layout.orientation}-primary`, main.orientation], ['window.orientation', true, seen.page?.orientationEvent]]),
    ...(touch ? [measured('phone_pointer', layout.model, [['media', { 'pointer coarse': true, 'any-pointer fine': false, 'hover none': true, 'any-hover hover': false }, main.media]])] : []),
    seen.layoutOnly ? { id: 'phone_identity', status: 'not_verified', detail: 'Persona is off: this profile shows this computer, in a phone\'s layout only.' } : identity(layout, main, seen.surfaces),
    connection(main, seen.surfaces), graphics(layout, main), interfaces(seen.page), sensors(seen.page),
    ...Object.entries(UNVERIFIED).map(([key, detail]): ProbeCheck => ({ id: `phone_${key}`, status: 'not_verified', detail }))
  ];
}
