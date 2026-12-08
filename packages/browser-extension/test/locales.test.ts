import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { expect, it } from 'vitest';

const locales = [
  'en', 'es', 'zh_CN', 'zh_TW', 'pt_BR', 'fr', 'de', 'ja', 'ko', 'it', 'ru', 'ar', 'hi',
  'id', 'tr', 'pl', 'nl', 'vi', 'th', 'uk', 'sv', 'cs', 'ro', 'bn', 'he',
].sort();
const source = new URL('../_locales/', import.meta.url);
const catalogUrl = (root: URL, locale: string) => new URL(`${locale}/messages.json`, root);
const readCatalog = (root: URL, locale: string) => readFileSync(catalogUrl(root, locale), 'utf8');
const parseCatalog = (locale: string): Record<string, { message: string }> => JSON.parse(readCatalog(source, locale));

it('ships exactly the requested locale directories', () => {
  expect(readdirSync(source).sort()).toEqual(locales);
});

const manifestKeys = ['chrome', 'firefox'].flatMap(browser => {
  const manifest = readFileSync(new URL(`../manifest.${browser}.json`, import.meta.url), 'utf8');
  return Array.from(manifest.matchAll(/__MSG_([a-zA-Z0-9_]+)__/g), match => match[1]);
});
const englishKeys = Object.keys(parseCatalog('en')).sort();
const popupKeys = ['spacesHeading', 'closeSpace', 'runningActions', 'spaceClosed'];

it.each(locales)('provides all messages in %s', locale => {
  const catalog = parseCatalog(locale);
  expect(Object.keys(catalog).sort()).toEqual(englishKeys);
  expect(Object.keys(catalog)).toEqual(expect.arrayContaining([...manifestKeys, ...popupKeys]));
  for (const [key, { message }] of Object.entries(catalog)) {
    expect(typeof message, key).toBe('string');
    expect(message.trim(), key).not.toBe('');
  }
  for (const key of popupKeys) expect(catalog[key]?.message, key).not.toMatch(/\$\d/);
});

it.each([
  ['en', 'Agent spaces', 'Close', 'Running actions', 'Space closed'],
  ['es', 'Espacios del agente', 'Cerrar', 'Acciones en curso', 'Espacio cerrado'],
])('uses the requested popup copy in %s', (locale, ...messages) => {
  const catalog = parseCatalog(locale);
  expect(popupKeys.map(key => catalog[key]?.message)).toEqual(messages);
});

const latestCatalogEdit = Math.max(...locales.map(locale => statSync(catalogUrl(source, locale)).mtimeMs));
for (const browser of ['chrome', 'firefox']) {
  const build = new URL(`../dist/${browser}/`, import.meta.url);
  const manifest = new URL('manifest.json', build);
  // copyFile preserves manifest source mtime, so freshness checks a generated entry point in dist/.
  const stamp = new URL(browser === 'chrome' ? 'mv3/service-worker.js' : 'popup.html', build);
  const outdated = !existsSync(manifest) || !existsSync(stamp) || statSync(stamp).mtimeMs < latestCatalogEdit;
  it.skipIf(outdated)(`copies the complete catalogs into the current ${browser} build`, () => {
    const output = new URL('_locales/', build);
    expect(readdirSync(output).sort()).toEqual(locales);
    for (const locale of locales) {
      expect(readCatalog(output, locale), locale).toBe(readCatalog(source, locale));
    }
  });
}
