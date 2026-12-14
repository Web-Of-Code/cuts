// Shared by the main process (require) and the renderer (script tag).
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    const locales = {};
    for (const code of ['en', 'fr', 'es']) locales[code] = require(`./locales/${code}.js`);
    module.exports = factory(locales);
  } else {
    root.i18n = factory(root.LOCALES);
  }
})(typeof self !== 'undefined' ? self : globalThis, (locales) => {
  const LANGUAGES = ['en', 'fr', 'es'];
  let current = 'en';

  // Maps a system locale such as "fr-CA" to a supported code, or null.
  function resolve(tag) {
    const code = String(tag || '').toLowerCase().split(/[-_]/)[0];
    return LANGUAGES.includes(code) ? code : null;
  }

  function setLang(code) {
    current = resolve(code) || 'en';
    return current;
  }

  const getLang = () => current;

  // Missing keys fall back to English, then to the key itself.
  function t(key, params = {}) {
    const text = locales[current][key] ?? locales.en[key] ?? key;
    return text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match));
  }

  return { LANGUAGES, resolve, setLang, getLang, t };
});
