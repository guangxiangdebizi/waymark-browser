import { layer } from '../../core/experiment.js';
import type { BrandVersion } from './engineUa.js';
import type { DevicePersona } from './PersonaCatalog.js';
import { ownsGeo, personaCdpOverrides } from './PersonaInjector.js';

/**
 * The last moment of a document that goes to another site (#144). Chrome moves its DevTools sessions to the next document
 * before the old one hears `pagehide`, `visibilitychange` and `unload`, and the time zone, the locale and the core count
 * go with them. Sites send their last report just then, and every such report named the computer (measured on 149 and
 * 159: 20 of 20). Nothing below JavaScript can be set for a document without a session, so this script answers for those
 * few milliseconds. Until then it has only a listener, and the page finds every function as Chrome made it; a page that
 * comes back out of the cache has them again. It does not ask first whether the values still hold: they can go a moment later.
 * A tab that closes loses the screen of the account as well (#512).
 * What the browser itself has stays with every document (`saysItself`, #513), and is not said here.
 * `identity`: the languages and the name of the browser go as well where only the session has said them. That is so in the
 * desktop window, which is started for all accounts at once (#502).
 */
export function leavingPageScript(persona: DevicePersona, { identity = false } = {}): string {
  const geo = ownsGeo(persona), own = (name: 'zone' | 'locale' | 'screen') => persona.saysItself?.includes(name), { screenWidth, screenHeight } = personaCdpOverrides(persona).deviceMetrics, P = {
    ...(geo && !own('zone') && layer('persona.timezone') ? { zone: persona.geo.timezone } : {}),
    ...(geo && !own('locale') && layer('persona.locale') ? { locale: persona.geo.locale } : {}),
    ...(layer('persona.cores') ? { cores: persona.hardwareConcurrency } : {}),
    ...(!own('screen') && layer('persona.screen') && !persona.byScript ? { screen: [screenWidth, screenHeight] as const } : {}),
    ...(identity ? { brands: persona.brands, ...(geo && layer('persona.locale') ? { languages: persona.geo.languages } : {}) } : {})
  };
  return keepWhileLeaving(P);
}

export const keepWhileLeaving = (values: { zone?: string; locale?: string; cores?: number; screen?: readonly [width: number, height: number]; languages?: readonly string[]; brands?: readonly BrandVersion[] }): string => Object.keys(values).length ? `(${HOLD})(${JSON.stringify(values)});` : '';

const HOLD = `P => {
  if (typeof window === 'undefined') return;
  const call = Reflect.apply, make = Reflect.construct, D = Date.prototype, F = Intl.DateTimeFormat, N = Navigator.prototype, UTC = Date.UTC;
  const now = Object.getOwnPropertyDescriptors(D), parts = F.prototype.formatToParts;
  const changed = [], back = () => { for (const [on, key, native] of changed.splice(0)) Object.defineProperty(on, key, native); };
  const put = (on, key, apply, construct) => {
    const own = Object.getOwnPropertyDescriptor(on, key), slot = own && (own.get ? 'get' : 'value');
    if (!own || !own.configurable) return;
    changed.push([on, key, own]);
    Object.defineProperty(on, key, { ...own, [slot]: new Proxy(own[slot], { apply, ...(construct ? { construct } : {}) }) });
  };
  const own = (locales, given) => [locales ?? P.locale, P.zone && given?.timeZone === undefined ? { ...given, timeZone: P.zone } : given];
  const clock = P.zone && new F('en-US', { timeZone: P.zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  // The same moment with the zone's own wall clock as its UTC fields.
  const wall = time => {
    const at = {};
    for (const { type, value } of call(parts, clock, [time])) at[type] = Number(value);
    return UTC(at.year, at.month - 1, at.day, at.hour, at.minute, at.second) + ((time % 1000) + 1000) % 1000;
  };
  const pad = value => String(value).padStart(2, '0');
  const dates = () => {
    const local = answer => (native, self, args) => { const time = call(now.getTime.value, self, []); return time === time ? answer(time, native, self, args) : call(native, self, args); };
    put(D, 'getTimezoneOffset', local(time => Math.round((time - wall(time)) / 60000)));
    for (const field of ['FullYear', 'Month', 'Date', 'Day', 'Hours', 'Minutes', 'Seconds']) put(D, 'get' + field, local(time => call(now['getUTC' + field].value, new Date(wall(time)), [])));
    const day = time => { const [week, date, month, year] = call(now.toUTCString.value, new Date(wall(time)), []).split(/,? /); return week + ' ' + month + ' ' + date + ' ' + year; };
    const hour = time => {
      const shift = Math.round((wall(time) - time) / 60000), size = Math.abs(shift);
      const name = call(parts, new F(P.locale, { timeZone: P.zone, timeZoneName: 'long' }), [time]).find(({ type }) => type === 'timeZoneName').value;
      return call(now.toISOString.value, new Date(wall(time)), []).slice(11, 19) + ' GMT' + (shift < 0 ? '-' : '+') + pad(Math.floor(size / 60)) + pad(size % 60) + ' (' + name + ')';
    };
    put(D, 'toDateString', local(day));
    put(D, 'toTimeString', local(hour));
    put(D, 'toString', local(time => day(time) + ' ' + hour(time)));
    for (const name of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) put(D, name, (native, self, args) => call(native, self, own(args[0], args[1])));
  };
  addEventListener('pagehide', () => {
    // The empty page a tab begins with hands its window on to a page of the same site, and none of our scripts runs in between: the
    // first script there would find our functions in place of Chrome's (#512). So they go with the last event this page has. The
    // page that opened the tab can hear it leave.
    if (location.href === 'about:blank' && !globalThis.navigation?.currentEntry) {
      const last = { capture: true, once: true };
      if (document.featurePolicy?.allowsFeature('unload') !== false) addEventListener('unload', back, last);
      else if (document.visibilityState === 'visible') document.addEventListener('visibilitychange', back, last);
      else return;
    }
    if (P.zone || P.locale) put(Intl, 'DateTimeFormat', (native, self, args) => call(native, self, own(args[0], args[1])), (native, args, target) => make(native, own(args[0], args[1]), target));
    if (P.locale) {
      const named = args => [args[0] ?? P.locale, ...args.slice(1)];
      for (const key of Object.getOwnPropertyNames(Intl)) if (typeof Intl[key] === 'function' && key !== 'DateTimeFormat' && key !== 'Locale') put(Intl, key, (native, self, args) => call(native, self, named(args)), (native, args, target) => make(native, named(args), target));
      put(Number.prototype, 'toLocaleString', (native, self, args) => call(native, self, named(args)));
    }
    if (P.zone) dates();
    const say = (on, key, value) => put(on, key, (native, self, args) => { call(native, self, args); return value; });
    if (P.cores) say(N, 'hardwareConcurrency', P.cores);
    if (P.screen) for (const [key, at] of [['width', 0], ['height', 1], ['availWidth', 0], ['availHeight', 1]]) say(Screen.prototype, key, P.screen[at]);
    if (P.languages) { say(N, 'languages', Object.freeze(P.languages)); say(N, 'language', P.languages[0]); }
    if (P.brands && globalThis.NavigatorUAData) say(NavigatorUAData.prototype, 'brands', Object.freeze(P.brands.map(Object.freeze)));
  }, true);
  addEventListener('pageshow', back, true);
}`;
