import { createRequire } from 'node:module';

interface Translator { locale: string; dir: 'ltr' | 'rtl'; has: (key: string) => boolean; t: (key: string, values?: unknown[]) => string; th: (key: string, values?: unknown[]) => string }
const i18n = createRequire(import.meta.url)('./app/shell/i18n.cjs') as {
  codes: string[];
  normalize: (locale?: string) => string;
  create: (locale?: string) => Translator;
  pageCatalog: (locale?: string) => { locale: string; dir: string; messages: Record<string, string>; fallback: Record<string, string> };
};
export const languageCodes = i18n.codes;
export const normalizeLanguage = i18n.normalize;
export const createTranslator = i18n.create;
/** The messages a page in this language needs (served as /assets/i18n/<locale>.js, or handed to the shell by its preload). */
export const pageCatalog = i18n.pageCatalog;
