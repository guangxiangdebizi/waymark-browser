/** The languages Chrome has texts in, for those it has in one form (the .pak files in the Locales folder of Chrome 159). */
const ONE_FORM = new Set('af am ar bg bn ca cs da de el et fa fi fil fr gu he hi hr hu id it ja kn ko lt lv ml mr ms nb nl pl ro ru sk sl sr sv sw ta te th tr uk ur vi'.split(' '));
/** Where English is that of the United States, and Spanish that of Spain. */
const AMERICAN = new Set(['US', 'AS', 'GU', 'LR', 'MH', 'MP', 'PH', 'UM', 'VI']), SPAIN = new Set(['ES', 'GQ']);

/**
 * The language Chrome's own texts have for somebody of this locale, which is also its locale for dates and numbers: `ja`
 * for ja-JP, `es-419` for es-MX, `en-GB` for en-AU. No Chrome says ja-JP there (#513). Undefined: Chrome has no texts in it.
 * Measured with `--lang` on Chrome 159 for every locale of geoRegions.ts (tests/born_right.test.ts).
 */
export function chromeLocale(locale: string): string | undefined {
  let tag: Intl.Locale;
  try { tag = new Intl.Locale(locale).maximize(); } catch { return undefined; }
  const { language, script, region = '' } = tag;
  if (language === 'en') return AMERICAN.has(region) ? 'en-US' : 'en-GB';
  if (language === 'es') return SPAIN.has(region) ? 'es' : 'es-419';
  if (language === 'pt') return region === 'BR' ? 'pt-BR' : 'pt-PT';
  if (language === 'zh') return script === 'Hant' ? 'zh-TW' : 'zh-CN';
  // Serbian is there in Cyrillic only.
  if (language === 'sr') return script === 'Cyrl' ? 'sr' : undefined;
  return language === 'no' ? 'nb' : ONE_FORM.has(language) ? language : undefined;
}
