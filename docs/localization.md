# Interface languages

Waymark defaults to English. It also supports Simplified Chinese (`zh-CN`), Traditional Chinese (`zh-TW`, also chosen for `zh-HK`, `zh-MO` and `zh-Hant`), Japanese (`ja`), Korean (`ko`), Spanish (`es`), French (`fr`), German (`de`) and Portuguese (`pt`).

Select **Settings → General → Language** in the console. The start page and audit page have the same selector. Waymark saves `uiLanguage` in the configured local settings file. The shell and local pages reload to apply a change; external website tabs are not reloaded or translated. The choice survives an app restart.

Localization covers navigation, settings, activity descriptions, challenge controls, audit pages, native context menus and displayed dates. Website content, custom shortcut names, user input, raw snapshots and audit payloads remain unchanged. CLI commands, diagnostics and MCP identifiers remain in English.

## Maintain translations

Simplified Chinese is the source language: each message key is its `zh-CN` text. Every other language is one file, `src/app/shell/i18n/<locale>.json`, mapping each key to its translation. Preserve numbered placeholders such as `{0}` and tags such as `<b>` in every translation.

Only the language in use is loaded. Node reads its file on first use. A served page includes `/assets/i18n/<locale>.js`, which sets `globalThis.WaymarkCatalog` before `i18n.cjs` runs; the desktop shell gets the same object from its preload, and the confirmation pill, page dialogs, co-pilot view and help card get their words from the main process. A key that a language lacks falls back to English at run time, but `npm test` fails first.

`tests/i18n.test.ts` finds the UI files itself: every script and page in `src/app/shell/`, every TypeScript file in `src/web/` and the main-process files in `src/app/`. It fails for a Chinese string that has no key (text, `title`, `placeholder`, `aria-label` and `alt` in HTML pieces included), for a `t()` call on a key that does not exist, and, per language, lists missing keys, keys that are not in the catalog, empty translations and placeholder sets that differ. Data that only looks like UI text, such as mock task steps, is marked `i18n-ignore` on its line.

**Adding a language.** Add the code and its own name to `languages` in `src/app/shell/i18n.cjs`, add `<locale>.json` with every key, and run `npm test`. A language written right to left (Arabic, Hebrew, Persian, Urdu and others in `RTL`) sets `document.documentElement.dir = "rtl"` on every page that runs `applyStatic`; the stylesheets still use physical left/right in places, so check the layout before shipping one.

- Use `t(message, values)` for text and native menus.
- A word that changes with a number is written with both of its forms, singular first: `"{0} 个节点": "{0} {0:node|nodes}"`. The number is `{0}`, and the language's own rules choose (`Intl.PluralRules`; in French 0 is singular). Chinese, Japanese and Korean need nothing.
- Use `th(message, values)` when inserting translated text into HTML. It escapes the result.
- Static first-party page labels are translated once, before live data is rendered. Do not apply this pass to website content or audit payloads.
- Use the active locale for date formatting. Keep API values and stored records language-neutral.
- Run `npm test` for catalog completeness, placeholders, fallback and label behavior. Run `npm run test:i18n` for actual Electron language switching and restart persistence. On headless Linux, install `xvfb`, `scrot` and CJK fonts, then use `xvfb-run -a -s '-screen 0 1600x1200x24' npm run test:i18n`. Native screenshots include the embedded page views.

The original English README screenshots came from the running Electron app with the bundled local demonstration fixtures. They are stored in `docs/images/en/`. The original Chinese screenshots remain in `docs/images/`.

> **2026-12-27 · 0.40.2** — The current console screenshots are in `docs/images/v040/en/` and `docs/images/v040/zh/`. The four-step handoff images in `docs/images/` show the bilingual demo ticket.
