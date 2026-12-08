(function (root) {
  const rows = typeof module !== 'undefined' && module.exports ? require('./translations.cjs') : root.WaymarkTranslations;
  const languages = { en: 'English', 'zh-CN': '简体中文', ja: '日本語', ko: '한국어', es: 'Español', fr: 'Français', de: 'Deutsch', pt: 'Português' };
  const codes = Object.keys(languages);
  const messages = new Map(rows.map(row => [row[0], row.slice(1)]));
  function normalize(value) {
    const tag = String(value || '').replace(/_/g, '-').toLowerCase();
    if (tag === 'zh' || tag === 'zh-cn' || tag === 'zh-hans') return 'zh-CN';
    const base = tag.split('-')[0];
    return Object.hasOwn(languages, base) ? base : 'en';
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
  function create(locale, platform) {
    locale = normalize(locale);
    function t(key, values = []) {
      const row = messages.get(key) || messages.get(key.trim());
      let text = locale === 'zh-CN' ? key : row?.[codes.filter(code => code !== 'zh-CN').indexOf(locale)] ?? row?.[0] ?? key;
      if (!messages.has(key) && row) text = key.match(/^\s*/)[0] + text + key.match(/\s*$/)[0];
      return shortcutText(text, platform).replace(/\{(\d+)\}/g, (match, index) => index < values.length ? String(values[index]) : match);
    }
    return { locale, platform, t, th: (key, values) => escapeHtml(t(key, values)) };
  }
  function applyStatic(document, translator) {
    // Run once, before live page data is rendered. Never translate websites, inputs, or audit payloads.
    document.documentElement.lang = translator.locale;
    const walker = document.createTreeWalker(document.documentElement, 4);
    let node;
    while ((node = walker.nextNode())) {
      if (node.parentElement.closest('script,style,code,pre,[translate="no"]')) continue;
      const key = node.textContent.trim();
      if (messages.has(key)) node.textContent = node.textContent.replace(key, translator.t(key));
      // Shortcut lists (Ctrl+T / Ctrl+W) are not messages but still name the platform's keys.
      else if (translator.platform === 'darwin' && key) node.textContent = shortcutText(node.textContent, 'darwin');
    }
    document.querySelectorAll('[title],[placeholder],[aria-label]').forEach(element => {
      if (element.closest('[translate="no"]')) return;
      for (const attribute of ['title', 'placeholder', 'aria-label']) {
        const value = element.getAttribute(attribute);
        if (value && messages.has(value)) element.setAttribute(attribute, translator.t(value));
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
  const api = { languages, codes, rows, normalize, create, applyStatic, shortcutText };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else {
    const query = new URLSearchParams(root.location.search);
    // file: pages are told the language in ?lang= (the shell by electron-main.ts); a file: preview without it uses <html lang>.
    const locale = (root.location.protocol === 'file:' && query.get('lang')) || root.document.documentElement.lang;
    // Only the desktop shell (a file: page) is told the platform, by electron-main.ts; served pages keep the text as written.
    Object.assign(api, create(locale, root.location.protocol === 'file:' ? query.get('platform') : undefined));
    root.WaymarkI18n = api;
    applyStatic(root.document, api);
  }
})(globalThis);
