// Console and shell languages. Simplified Chinese is the source language: every message key is its zh-CN text, and
// src/app/shell/i18n/<locale>.json holds one translation per key for each other language (#122). Only the language in
// use is loaded: Node reads its file on first use; a page is handed it as globalThis.WaymarkCatalog by the server
// (/assets/i18n/<locale>.js), by the shell's preload, or inline in a static preview. tests/i18n.test.ts fails for a
// key that a language lacks, so a missing translation is never shipped silently.
(function (root) {
  // i18n-ignore: each language is named in its own words.
  const languages = { en: 'English', 'zh-CN': '简体中文', 'zh-TW': '繁體中文', ja: '日本語', ko: '한국어', es: 'Español', fr: 'Français', de: 'Deutsch', pt: 'Português' };
  const codes = Object.keys(languages);
  const SOURCE = 'zh-CN';
  // Written right to left. None ships yet; a catalog for one of these turns the page around (documentElement.dir).
  const RTL = new Set(['ar', 'arc', 'ckb', 'dv', 'fa', 'he', 'ku', 'ps', 'sd', 'ug', 'ur', 'yi']);
  const node = typeof module !== 'undefined' && module.exports;
  const loaded = new Map();

  function normalize(value) {
    const tag = String(value || '').replace(/_/g, '-').toLowerCase();
    if (tag === 'zh' || tag.startsWith('zh-')) return /^zh-(?:tw|hk|mo|hant)\b/.test(tag) ? 'zh-TW' : 'zh-CN';
    const base = tag.split('-')[0];
    return Object.hasOwn(languages, base) ? base : 'en';
  }
  const direction = locale => RTL.has(String(locale || '').toLowerCase().split(/[-_]/)[0]) ? 'rtl' : 'ltr';

  /** One language's messages. Node reads the file once; a page gets what its host handed it. */
  function catalog(locale) {
    if (locale === SOURCE) return {};
    if (loaded.has(locale)) return loaded.get(locale);
    let messages = {};
    if (node) {
      const { readFileSync, existsSync } = require('node:fs');
      const file = require('node:path').join(__dirname, 'i18n', `${locale}.json`);
      if (existsSync(file)) messages = JSON.parse(readFileSync(file, 'utf8'));
    } else {
      const given = root.WaymarkCatalogs?.[locale] ?? (root.WaymarkCatalog?.locale === locale ? root.WaymarkCatalog : undefined);
      messages = given ? { ...given.fallback, ...given.messages } : {};
    }
    loaded.set(locale, messages);
    return messages;
  }
  /** Every message key: English is complete by test, so its keys are the catalog. */
  const keys = () => Object.keys(catalog('en'));

  /** What a page needs for one language: its messages and, for keys it lacks, the English text (normally none). */
  function pageCatalog(locale) {
    locale = normalize(locale);
    const messages = catalog(locale), english = catalog('en'), fallback = {};
    if (locale !== SOURCE) for (const key of Object.keys(english)) if (!Object.hasOwn(messages, key)) fallback[key] = english[key];
    return { locale, dir: direction(locale), messages, fallback };
  }

  // Shortcut hints are written for Windows and Linux (Ctrl+T); on macOS the same keys are Cmd+T, written ⌘T. Control+Tab
  // stays Control (Command+Tab is the system's app switcher), and back/forward are Cmd+[ and Cmd+] (macos.ts).
  const MAC_MODIFIERS = { Ctrl: '⌘', Strg: '⌘', Shift: '⇧', Umschalt: '⇧', Alt: '⌥' };
  function shortcutText(text, platform) {
    if (platform !== 'darwin') return text;
    return String(text)
      .replace(/\b(?:Ctrl|Strg)\+Tab\b/g, '⌃Tab')
      .replace(/\bAlt\+←/g, '⌘[').replace(/\bAlt\+→/g, '⌘]')
      .replace(/\b(?:(?:Ctrl|Strg|Shift|Umschalt|Alt)\+)+/g, combo => combo.split('+').filter(Boolean).map(name => MAC_MODIFIERS[name])
        .sort((a, b) => '⌃⌥⇧⌘'.indexOf(a) - '⌃⌥⇧⌘'.indexOf(b)).join(''))
      .replace(/\b(?:Ctrl|Strg)(?= \+ )/g, '⌘');
  }
  const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

  /**
   * A translator. `options.catalog` serves a language that is not built in (a test, or a catalog being written); such a
   * language keeps its own tag, so an RTL catalog gives dir "rtl".
   */
  function create(locale, platform, options = {}) {
    locale = options.catalog ? String(locale) : normalize(locale);
    const own = options.catalog ?? catalog(locale);
    const fallback = locale === SOURCE ? {} : options.fallback ?? catalog('en');
    const has = key => Object.hasOwn(own, key) || Object.hasOwn(fallback, key);
    const text = key => Object.hasOwn(own, key) ? own[key] : fallback[key];
    function lookup(key) {
      if (locale === SOURCE) return key;
      if (has(key)) return text(key);
      const trimmed = key.trim();
      // A key used with spaces around it (' · 元素 {0}') keeps them.
      return has(trimmed) ? key.match(/^\s*/)[0] + text(trimmed) + key.match(/\s*$/)[0] : key;
    }
    let plural;
    /** `{0}` is a value, and `{0:tab|tabs}` the word that goes with that number in this language. */
    function t(key, values = []) {
      return shortcutText(lookup(String(key)), platform)
        .replace(/\{(\d+):((?:[^{}|]|\{\d+\})*)\|((?:[^{}]|\{\d+\})*)\}/g, (_match, index, one, other) => (plural ??= new Intl.PluralRules(locale)).select(Number(values[index])) === 'one' ? one : other)
        .replace(/\{(\d+)\}/g, (match, index) => index < values.length ? String(values[index]) : match);
    }
    return { locale, platform, dir: direction(locale), has, t, th: (key, values) => escapeHtml(t(key, values)), ...clocks(locale, options.timezone, options.tellZone) };
  }

  /**
   * The clock of the reader (#384): the zone that was chosen, for this browser or in the settings, or that of this browser.
   * Every time a page shows goes through `at`, and every "today" through `day`, so that they are the same in the console, a
   * report and a file. `tell` hears where the browser is, now and when that has changed: the server writes times too.
   */
  function clocks(locale, chosen = () => '', tell = () => {}) {
    // Making a formatter takes some fifty times as long as using it, and a list writes hundreds of times at every drawing.
    const made = new Map();
    let own, until = 0;
    function write(value, language, how) {
      const key = language + JSON.stringify(how), date = new Date(value);
      if (!made.has(key)) made.set(key, new Intl.DateTimeFormat(language, how));
      return Number.isNaN(Number(date)) ? String(date) : made.get(key).format(date);
    }
    /** Where this browser is. The computer may travel while the page is open. */
    function here() {
      if (Date.now() > until) { const now = Intl.DateTimeFormat().resolvedOptions().timeZone; until = Date.now() + 60_000; if (now !== own) tell(own = now); }
      return own;
    }
    const zone = () => chosen() || here();
    const WHOLE = { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' };
    return {
      zone, here,
      /** As toLocaleString: without a word on what to show, the day and the time. */
      at: (value, how = {}) => write(value, locale, { timeZone: zone(), ...(Object.keys(how).every(name => /^(hour12|hourCycle|timeZone)$/.test(name)) ? WHOLE : {}), ...how }),
      /** The day it is then, as 2026-12-28. */
      day: (value, timeZone = zone()) => write(value, 'en-CA', { timeZone })
    };
  }

  function applyStatic(document, translator) {
    // Run once, before live page data is rendered. Never translate websites, inputs, or audit payloads.
    document.documentElement.lang = translator.locale;
    document.documentElement.dir = translator.dir ?? direction(translator.locale);
    const walker = document.createTreeWalker(document.documentElement, 4);
    let node;
    while ((node = walker.nextNode())) {
      if (node.parentElement.closest('script,style,code,pre,[translate="no"]')) continue;
      const key = node.textContent.trim();
      if (key && translator.has(key)) node.textContent = node.textContent.replace(key, translator.t(key));
      // Shortcut lists (Ctrl+T / Ctrl+W) are not messages but still name the platform's keys.
      else if (translator.platform === 'darwin' && key) node.textContent = shortcutText(node.textContent, 'darwin');
    }
    document.querySelectorAll('[title],[placeholder],[aria-label]').forEach(element => {
      if (element.closest('[translate="no"]')) return;
      for (const attribute of ['title', 'placeholder', 'aria-label']) {
        const value = element.getAttribute(attribute);
        if (value && translator.has(value)) element.setAttribute(attribute, translator.t(value));
      }
    });
    document.querySelectorAll('button[title]:not([aria-label]),input[placeholder]:not([aria-label])').forEach(element => {
      element.setAttribute('aria-label', element.getAttribute('title') || element.getAttribute('placeholder'));
    });
    document.querySelectorAll('[data-language-select]').forEach(select => {
      select.replaceChildren(...codes.map(code => {
        const option = document.createElement('option');
        option.value = code; option.textContent = languages[code]; option.lang = code;
        return option;
      }));
      select.value = translator.locale;
      select.setAttribute('aria-label', translator.t('语言'));
    });
  }
  const api = { languages, codes, source: SOURCE, normalize, direction, create, applyStatic, shortcutText };
  if (node) module.exports = Object.assign(api, { catalog, keys, pageCatalog });
  else {
    const query = new URLSearchParams(root.location.search);
    // file: pages are told the language in ?lang= (the shell by desktopMain.ts); a file: preview without it uses <html lang>.
    const locale = (root.location.protocol === 'file:' && query.get('lang')) || root.document.documentElement.lang;
    // Only the desktop shell (a file: page) is told the platform, by desktopMain.ts; served pages keep the text as written.
    Object.assign(api, create(locale, root.location.protocol === 'file:' ? query.get('platform') : undefined, { timezone: () => root.document.documentElement.dataset.timezone,
      // It comes with every question to the server from the first one on (src/core/readerClock.ts), and is forgotten with the browser session.
      tellZone: zone => { if (root.location.protocol !== 'file:') root.document.cookie = `waymark-here=${zone}; Path=/; SameSite=Lax`; } }));
    api.here();
    root.WaymarkI18n = api;
    applyStatic(root.document, api);
  }
})(globalThis);
