// Locale parity: fr and es must mirror en key for key, placeholder for placeholder.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const en = require('../src/shared/locales/en.js');

const sorted = (list) => [...list].sort();
const placeholders = (s) => sorted(new Set((s.match(/\{\w+\}/g) || [])));
const tags = (s, re) => (s.match(re) || []).map((m) => m.toLowerCase()).sort();

for (const code of ['fr', 'es']) {
  const loc = require(`../src/shared/locales/${code}.js`);

  test(`${code}: same keys as en`, () => {
    assert.deepEqual(sorted(Object.keys(loc)), sorted(Object.keys(en)));
  });

  test(`${code}: values are non-empty strings`, () => {
    for (const [key, value] of Object.entries(loc)) {
      assert.equal(typeof value, 'string', key);
      assert.ok(value.trim().length > 0, `${key} is empty`);
    }
  });

  test(`${code}: placeholders match en`, () => {
    for (const key of Object.keys(en)) {
      assert.deepEqual(placeholders(loc[key] ?? ''), placeholders(en[key]), `${code} ${key}`);
    }
  });

  test(`${code}: <kbd> and <br> tags match en`, () => {
    const re = /<\/?(kbd|br)\s*\/?>/gi;
    for (const key of Object.keys(en)) {
      assert.deepEqual(tags(loc[key] ?? '', re), tags(en[key], re), `${code} ${key}`);
    }
  });
}
