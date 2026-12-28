/**
 * Countries a Persona can present (issues #15, #80): time zone, locale, navigator.languages and Accept-Language of each.
 * Pure data shared by the settings check (profiles.ts validates `geo: "<country code>"`) and the Persona catalogue.
 *
 * REGIONS lists every officially assigned ISO 3166-1 alpha-2 code with its main time zone (the one most of its people
 * use) and the locale a browser sold there usually has. The zone is only a default: an egress echo that names its own
 * IANA zone wins (geoForCountry). User-assigned and reserved codes (XK, EU, UK, ZZ …) are not countries here.
 */
export interface RegionGeo {
  country: string;
  region: string;
  timezone: string;
  locale: string;
  languages: string[];
  acceptLanguage: string;
}

/** `<main IANA zone> <locale> [further languages before English]`, by country code. */
const REGIONS: Readonly<Record<string, string>> = {
  AD: 'Europe/Andorra ca-AD es', AE: 'Asia/Dubai ar-AE', AF: 'Asia/Kabul fa-AF ps', AG: 'America/Antigua en-AG', AI: 'America/Anguilla en-AI',
  AL: 'Europe/Tirane sq-AL', AM: 'Asia/Yerevan hy-AM ru', AO: 'Africa/Luanda pt-AO', AQ: 'Antarctica/McMurdo en-US', AR: 'America/Argentina/Buenos_Aires es-AR',
  AS: 'Pacific/Pago_Pago en-AS', AT: 'Europe/Vienna de-AT', AU: 'Australia/Sydney en-AU', AW: 'America/Aruba nl-AW', AX: 'Europe/Mariehamn sv-AX',
  AZ: 'Asia/Baku az-AZ ru', BA: 'Europe/Sarajevo bs-BA hr', BB: 'America/Barbados en-BB', BD: 'Asia/Dhaka bn-BD', BE: 'Europe/Brussels nl-BE fr',
  BF: 'Africa/Ouagadougou fr-BF', BG: 'Europe/Sofia bg-BG', BH: 'Asia/Bahrain ar-BH', BI: 'Africa/Bujumbura fr-BI', BJ: 'Africa/Porto-Novo fr-BJ',
  BL: 'America/St_Barthelemy fr-BL', BM: 'Atlantic/Bermuda en-BM', BN: 'Asia/Brunei ms-BN', BO: 'America/La_Paz es-BO', BQ: 'America/Kralendijk nl-BQ',
  BR: 'America/Sao_Paulo pt-BR', BS: 'America/Nassau en-BS', BT: 'Asia/Thimphu dz-BT', BV: 'Europe/Oslo nb-NO no', BW: 'Africa/Gaborone en-BW',
  BY: 'Europe/Minsk ru-BY be', BZ: 'America/Belize en-BZ', CA: 'America/Toronto en-CA', CC: 'Indian/Cocos en-CC', CD: 'Africa/Kinshasa fr-CD',
  CF: 'Africa/Bangui fr-CF', CG: 'Africa/Brazzaville fr-CG', CH: 'Europe/Zurich de-CH fr', CI: 'Africa/Abidjan fr-CI', CK: 'Pacific/Rarotonga en-CK',
  CL: 'America/Santiago es-CL', CM: 'Africa/Douala fr-CM', CN: 'Asia/Shanghai zh-CN', CO: 'America/Bogota es-CO', CR: 'America/Costa_Rica es-CR',
  CU: 'America/Havana es-CU', CV: 'Atlantic/Cape_Verde pt-CV', CW: 'America/Curacao nl-CW', CX: 'Indian/Christmas en-CX', CY: 'Asia/Nicosia el-CY',
  CZ: 'Europe/Prague cs-CZ', DE: 'Europe/Berlin de-DE', DJ: 'Africa/Djibouti fr-DJ ar', DK: 'Europe/Copenhagen da-DK', DM: 'America/Dominica en-DM',
  DO: 'America/Santo_Domingo es-DO', DZ: 'Africa/Algiers ar-DZ fr', EC: 'America/Guayaquil es-EC', EE: 'Europe/Tallinn et-EE', EG: 'Africa/Cairo ar-EG',
  EH: 'Africa/El_Aaiun ar-EH', ER: 'Africa/Asmara ti-ER', ES: 'Europe/Madrid es-ES', ET: 'Africa/Addis_Ababa am-ET', FI: 'Europe/Helsinki fi-FI',
  FJ: 'Pacific/Fiji en-FJ', FK: 'Atlantic/Stanley en-FK', FM: 'Pacific/Pohnpei en-FM', FO: 'Atlantic/Faroe fo-FO da', FR: 'Europe/Paris fr-FR',
  GA: 'Africa/Libreville fr-GA', GB: 'Europe/London en-GB', GD: 'America/Grenada en-GD', GE: 'Asia/Tbilisi ka-GE', GF: 'America/Cayenne fr-GF',
  GG: 'Europe/Guernsey en-GG', GH: 'Africa/Accra en-GH', GI: 'Europe/Gibraltar en-GI', GL: 'America/Nuuk kl-GL da', GM: 'Africa/Banjul en-GM',
  GN: 'Africa/Conakry fr-GN', GP: 'America/Guadeloupe fr-GP', GQ: 'Africa/Malabo es-GQ', GR: 'Europe/Athens el-GR', GS: 'Atlantic/South_Georgia en-GS',
  GT: 'America/Guatemala es-GT', GU: 'Pacific/Guam en-GU', GW: 'Africa/Bissau pt-GW', GY: 'America/Guyana en-GY', HK: 'Asia/Hong_Kong zh-HK',
  HM: 'Indian/Kerguelen en-AU', HN: 'America/Tegucigalpa es-HN', HR: 'Europe/Zagreb hr-HR', HT: 'America/Port-au-Prince fr-HT', HU: 'Europe/Budapest hu-HU',
  ID: 'Asia/Jakarta id-ID', IE: 'Europe/Dublin en-IE', IL: 'Asia/Jerusalem he-IL', IM: 'Europe/Isle_of_Man en-IM', IN: 'Asia/Kolkata en-IN hi',
  IO: 'Indian/Chagos en-IO', IQ: 'Asia/Baghdad ar-IQ', IR: 'Asia/Tehran fa-IR', IS: 'Atlantic/Reykjavik is-IS', IT: 'Europe/Rome it-IT',
  JE: 'Europe/Jersey en-JE', JM: 'America/Jamaica en-JM', JO: 'Asia/Amman ar-JO', JP: 'Asia/Tokyo ja-JP', KE: 'Africa/Nairobi en-KE sw',
  KG: 'Asia/Bishkek ru-KG ky', KH: 'Asia/Phnom_Penh km-KH', KI: 'Pacific/Tarawa en-KI', KM: 'Indian/Comoro fr-KM ar', KN: 'America/St_Kitts en-KN',
  KP: 'Asia/Pyongyang ko-KP', KR: 'Asia/Seoul ko-KR', KW: 'Asia/Kuwait ar-KW', KY: 'America/Cayman en-KY', KZ: 'Asia/Almaty ru-KZ kk',
  LA: 'Asia/Vientiane lo-LA', LB: 'Asia/Beirut ar-LB fr', LC: 'America/St_Lucia en-LC', LI: 'Europe/Vaduz de-LI', LK: 'Asia/Colombo si-LK ta',
  LR: 'Africa/Monrovia en-LR', LS: 'Africa/Maseru en-LS', LT: 'Europe/Vilnius lt-LT', LU: 'Europe/Luxembourg fr-LU de', LV: 'Europe/Riga lv-LV',
  LY: 'Africa/Tripoli ar-LY', MA: 'Africa/Casablanca fr-MA ar', MC: 'Europe/Monaco fr-MC', MD: 'Europe/Chisinau ro-MD ru', ME: 'Europe/Podgorica sr-ME',
  MF: 'America/Marigot fr-MF', MG: 'Indian/Antananarivo fr-MG mg', MH: 'Pacific/Majuro en-MH', MK: 'Europe/Skopje mk-MK', ML: 'Africa/Bamako fr-ML',
  MM: 'Asia/Yangon my-MM', MN: 'Asia/Ulaanbaatar mn-MN', MO: 'Asia/Macau zh-MO', MP: 'Pacific/Saipan en-MP', MQ: 'America/Martinique fr-MQ',
  MR: 'Africa/Nouakchott ar-MR fr', MS: 'America/Montserrat en-MS', MT: 'Europe/Malta en-MT mt', MU: 'Indian/Mauritius en-MU fr', MV: 'Indian/Maldives dv-MV',
  MW: 'Africa/Blantyre en-MW', MX: 'America/Mexico_City es-MX', MY: 'Asia/Kuala_Lumpur ms-MY', MZ: 'Africa/Maputo pt-MZ', NA: 'Africa/Windhoek en-NA',
  NC: 'Pacific/Noumea fr-NC', NE: 'Africa/Niamey fr-NE', NF: 'Pacific/Norfolk en-NF', NG: 'Africa/Lagos en-NG', NI: 'America/Managua es-NI',
  NL: 'Europe/Amsterdam nl-NL', NO: 'Europe/Oslo nb-NO no nn', NP: 'Asia/Kathmandu ne-NP', NR: 'Pacific/Nauru en-NR', NU: 'Pacific/Niue en-NU',
  NZ: 'Pacific/Auckland en-NZ', OM: 'Asia/Muscat ar-OM', PA: 'America/Panama es-PA', PE: 'America/Lima es-PE', PF: 'Pacific/Tahiti fr-PF',
  PG: 'Pacific/Port_Moresby en-PG', PH: 'Asia/Manila en-PH fil', PK: 'Asia/Karachi en-PK ur', PL: 'Europe/Warsaw pl-PL', PM: 'America/Miquelon fr-PM',
  PN: 'Pacific/Pitcairn en-PN', PR: 'America/Puerto_Rico es-PR', PS: 'Asia/Hebron ar-PS', PT: 'Europe/Lisbon pt-PT', PW: 'Pacific/Palau en-PW',
  PY: 'America/Asuncion es-PY', QA: 'Asia/Qatar ar-QA', RE: 'Indian/Reunion fr-RE', RO: 'Europe/Bucharest ro-RO', RS: 'Europe/Belgrade sr-RS',
  RU: 'Europe/Moscow ru-RU', RW: 'Africa/Kigali rw-RW', SA: 'Asia/Riyadh ar-SA', SB: 'Pacific/Guadalcanal en-SB', SC: 'Indian/Mahe en-SC fr',
  SD: 'Africa/Khartoum ar-SD', SE: 'Europe/Stockholm sv-SE', SG: 'Asia/Singapore en-SG', SH: 'Atlantic/St_Helena en-SH', SI: 'Europe/Ljubljana sl-SI',
  SJ: 'Arctic/Longyearbyen nb-NO no', SK: 'Europe/Bratislava sk-SK', SL: 'Africa/Freetown en-SL', SM: 'Europe/San_Marino it-SM', SN: 'Africa/Dakar fr-SN',
  SO: 'Africa/Mogadishu so-SO', SR: 'America/Paramaribo nl-SR', SS: 'Africa/Juba en-SS', ST: 'Africa/Sao_Tome pt-ST', SV: 'America/El_Salvador es-SV',
  SX: 'America/Lower_Princes en-SX nl', SY: 'Asia/Damascus ar-SY', SZ: 'Africa/Mbabane en-SZ', TC: 'America/Grand_Turk en-TC', TD: 'Africa/Ndjamena fr-TD ar',
  TF: 'Indian/Kerguelen fr-FR', TG: 'Africa/Lome fr-TG', TH: 'Asia/Bangkok th-TH', TJ: 'Asia/Dushanbe tg-TJ ru', TK: 'Pacific/Fakaofo en-TK',
  TL: 'Asia/Dili pt-TL', TM: 'Asia/Ashgabat tk-TM ru', TN: 'Africa/Tunis ar-TN fr', TO: 'Pacific/Tongatapu to-TO', TR: 'Europe/Istanbul tr-TR',
  TT: 'America/Port_of_Spain en-TT', TV: 'Pacific/Funafuti en-TV', TW: 'Asia/Taipei zh-TW', TZ: 'Africa/Dar_es_Salaam sw-TZ', UA: 'Europe/Kyiv uk-UA ru',
  UG: 'Africa/Kampala en-UG', UM: 'Pacific/Wake en-UM', US: 'America/Los_Angeles en-US', UY: 'America/Montevideo es-UY', UZ: 'Asia/Tashkent uz-UZ ru',
  VA: 'Europe/Vatican it-VA', VC: 'America/St_Vincent en-VC', VE: 'America/Caracas es-VE', VG: 'America/Tortola en-VG', VI: 'America/St_Thomas en-VI',
  VN: 'Asia/Ho_Chi_Minh vi-VN', VU: 'Pacific/Efate fr-VU', WF: 'Pacific/Wallis fr-WF', WS: 'Pacific/Apia en-WS', YE: 'Asia/Aden ar-YE',
  YT: 'Indian/Mayotte fr-YT', ZA: 'Africa/Johannesburg en-ZA', ZM: 'Africa/Lusaka en-ZM', ZW: 'Africa/Harare en-ZW'
};

/** The Accept-Language header Chrome sends for a navigator.languages list (weights fall by 0.1, never below 0.1). */
export function acceptLanguageOf(languages: readonly string[]): string {
  return languages.map((item, i) => i ? `${item};q=${Math.max(0.1, 1 - i / 10).toFixed(1)}` : item).join(',');
}

/** Lists that are not `locale, its language, English`: kept as earlier releases presented them, so stored personas agree. */
const FIXED: Readonly<Record<string, Pick<RegionGeo, 'languages' | 'acceptLanguage'>>> = {
  SG: { languages: ['en-SG', 'en', 'zh-CN'], acceptLanguage: 'en-SG,en;q=0.9,zh-CN;q=0.7' },
  CA: { languages: ['en-CA', 'en', 'fr-CA'], acceptLanguage: 'en-CA,en;q=0.9,fr-CA;q=0.7' }
};

function regionGeo(country: string, row: string): RegionGeo {
  const [timezone, locale, ...more] = row.split(' ');
  const base = locale.split('-')[0];
  const languages = base === 'en' ? [locale, 'en', ...more] : [locale, base, ...more, 'en-US', 'en'];
  return { country, region: country, timezone, locale, ...(FIXED[country] ?? { languages, acceptLanguage: acceptLanguageOf(languages) }) };
}

export const REGION_GEO_TABLE: Readonly<Record<string, RegionGeo>> =
  Object.fromEntries(Object.entries(REGIONS).map(([country, row]) => [country, regionGeo(country, row)]));

export const GEO_REGION_CODES: readonly string[] = Object.keys(REGION_GEO_TABLE);
