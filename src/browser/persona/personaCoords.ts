import { randomBytes, createHash } from 'node:crypto';
import { REGION_GEO_TABLE } from '../../core/geoRegions.js';
import type { PersonaGeo } from './PersonaCatalog.js';

/**
 * Where a persona is, for navigator.geolocation (#80). The time zone and the languages already name a place; the
 * machine's own position would contradict them. The place is the city the egress echo reported, else the main city of
 * the country when the persona has that country's main zone; an unknown place is presented as "position unavailable".
 */
export interface Coords { latitude: number; longitude: number; accuracy: number }

const MIN_M = 150, MAX_M = 550;
const METRES_PER_DEGREE = 111_320;

const MAIN_CITY: Readonly<Record<string, readonly [number, number]>> = {
  US: [34.0522, -118.2437], JP: [35.6762, 139.6503], SG: [1.3521, 103.8198], HK: [22.3193, 114.1694], TW: [25.033, 121.5654], GB: [51.5074, -0.1278],
  DE: [52.52, 13.405], KR: [37.5665, 126.978], CN: [31.2304, 121.4737], CA: [43.6532, -79.3832], AU: [-33.8688, 151.2093], FR: [48.8566, 2.3522],
  VN: [10.8231, 106.6297], TH: [13.7563, 100.5018], ID: [-6.2088, 106.8456], MY: [3.139, 101.6869], PH: [14.5995, 120.9842], IN: [28.6139, 77.209],
  PK: [24.8607, 67.0011], BD: [23.8103, 90.4125], MO: [22.1987, 113.5439], KZ: [43.222, 76.8512], NZ: [-36.8509, 174.7645], AE: [25.2048, 55.2708],
  SA: [24.7136, 46.6753], IL: [31.7683, 35.2137], TR: [41.0082, 28.9784], RU: [55.7558, 37.6173], UA: [50.4501, 30.5234], PL: [52.2297, 21.0122],
  NL: [52.3676, 4.9041], BE: [50.8503, 4.3517], CH: [47.3769, 8.5417], AT: [48.2082, 16.3738], IT: [41.9028, 12.4964], ES: [40.4168, -3.7038],
  PT: [38.7223, -9.1393], IE: [53.3498, -6.2603], SE: [59.3293, 18.0686], DK: [55.6761, 12.5683], FI: [60.1699, 24.9384], CZ: [50.0755, 14.4378],
  HU: [47.4979, 19.0402], RO: [44.4268, 26.1025], GR: [37.9838, 23.7275], BR: [-23.5505, -46.6333], MX: [19.4326, -99.1332], AR: [-34.6037, -58.3816],
  CL: [-33.4489, -70.6693], CO: [4.711, -74.0721], PE: [-12.0464, -77.0428], EG: [30.0444, 31.2357], ZA: [-26.2041, 28.0473], NG: [6.5244, 3.3792], KE: [-1.2921, 36.8219]
};

export const newGeoSalt = (): string => randomBytes(8).toString('hex');

/**
 * A stable point 150-550 m from `at`, spread evenly over that ring. Profiles behind one exit do not share one point, and
 * the salt (random, kept in persona.json) gives profiles of the same name on two machines different ones.
 */
export function scatter(at: { latitude: number; longitude: number }, salt: string): Coords {
  const digest = createHash('sha256').update(`${salt}|${at.latitude}|${at.longitude}`).digest();
  const u = digest.readUInt32LE(0) / 2 ** 32, angle = digest.readUInt32LE(4) / 2 ** 32 * 2 * Math.PI;
  const metres = Math.sqrt(MIN_M ** 2 + u * (MAX_M ** 2 - MIN_M ** 2));
  const round = (value: number) => Math.round(value * 1e6) / 1e6;
  const east = METRES_PER_DEGREE * Math.max(0.01, Math.cos(at.latitude * Math.PI / 180));
  return { latitude: round(at.latitude + metres * Math.cos(angle) / METRES_PER_DEGREE), longitude: round(at.longitude + metres * Math.sin(angle) / east), accuracy: 20 + digest[8] % 60 };
}

/** `geo` with this persona's own point: near the echoed city, or near the country's main city in its main zone. */
export function placeGeo(geo: PersonaGeo, salt: string): PersonaGeo {
  if (geo.source !== 'ip' && geo.source !== 'node') return geo;
  const { coords, ...rest } = geo;
  const city = geo.timezone === REGION_GEO_TABLE[geo.country]?.timezone ? MAIN_CITY[geo.country] : undefined;
  const at = coords ?? (city ? { latitude: city[0], longitude: city[1] } : undefined);
  return at ? { ...rest, coords: scatter(at, salt) } : rest;
}

/** Emulation.setGeolocationOverride parameters; none leaves the engine alone, an empty set is "position unavailable". */
export function geolocationOverride(geo: PersonaGeo): Coords | Record<string, never> | undefined {
  if (geo.source !== 'ip' && geo.source !== 'node') return undefined;
  return geo.coords ?? {};
}
