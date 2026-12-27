import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { expect, it } from 'vitest';

const locales = [
  'en', 'es', 'zh_CN', 'zh_TW', 'pt_BR', 'fr', 'de', 'ja', 'ko', 'it', 'ru', 'ar', 'hi',
  'id', 'tr', 'pl', 'nl', 'vi', 'th', 'uk', 'sv', 'cs', 'ro', 'bn', 'he',
].sort();
const source = new URL('../_locales/', import.meta.url);
const catalogUrl = (root: URL, locale: string) => new URL(`${locale}/messages.json`, root);
const readCatalog = (root: URL, locale: string) => readFileSync(catalogUrl(root, locale), 'utf8');
type CatalogMessage = { message: string; placeholders?: Record<string, { content: string }> };
const parseCatalog = (locale: string): Record<string, CatalogMessage> => JSON.parse(readCatalog(source, locale));

it('ships exactly the requested locale directories', () => {
  expect(readdirSync(source).sort()).toEqual(locales);
});

const manifestKeys = ['chrome', 'firefox'].flatMap(browser => {
  const manifest = readFileSync(new URL(`../manifest.${browser}.json`, import.meta.url), 'utf8');
  return Array.from(manifest.matchAll(/__MSG_([a-zA-Z0-9_]+)__/g), match => match[1]);
});
const englishKeys = Object.keys(parseCatalog('en')).sort();
const popupKeys = ['spacesHeading', 'closeSpace', 'runningActions', 'spaceClosed'];
const siteKeys = ['permissionSites', 'permissionSite24h', 'permissionSiteAlways', 'permissionSiteNoExpiry', 'permissionSiteRemove',
  'permissionAction_oauth', 'permissionAction_sensitive_change', 'permissionAction_permanent_delete'];

it.each(locales)('provides all messages in %s', locale => {
  const catalog = parseCatalog(locale);
  expect(Object.keys(catalog).sort()).toEqual(englishKeys);
  expect(Object.keys(catalog)).toEqual(expect.arrayContaining([...manifestKeys, ...popupKeys, ...siteKeys]));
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

it.each(locales)('declares the batch approval substitutions in %s', locale => {
  const catalog = parseCatalog(locale);
  const substitutions = {
    permissionBatch: { one: { content: '$1' }, two: { content: '$2' } },
    permissionMore: { one: { content: '$1' } },
  };
  for (const [key, placeholders] of Object.entries(substitutions)) {
    expect(catalog[key]?.placeholders, key).toEqual(placeholders);
    const message = catalog[key]?.message ?? '';
    const references = Array.from(message.matchAll(/\$([a-zA-Z][a-zA-Z0-9_]*)\$/g), match => match[1]);
    expect(references.sort(), key).toEqual(Object.keys(placeholders).sort());
    expect(message, key).not.toMatch(/\$\d/);
  }
});

it.each([
  ['en', 'The agent wants to run this batch on $one$: $two$', 'and $one$ more'],
  ['es', 'El agente quiere ejecutar este lote en $one$: $two$', 'y $one$ más'],
])('uses the batch approval copy in %s', (locale, ...messages) => {
  const catalog = parseCatalog(locale);
  expect(['permissionBatch', 'permissionMore'].map(key => catalog[key]?.message)).toEqual(messages);
});

const firefoxKeys = [
  'firefoxDescription', 'languageTag', 'firefoxIntro', 'firefoxShare',
  'firefoxDelivered', 'firefoxPermissionDenied', 'firefoxTabUnavailable', 'firefoxDeliveryFailed',
].sort();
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
      const built = JSON.parse(readCatalog(output, locale)) as Record<string, CatalogMessage>;
      const full = parseCatalog(locale);
      if (browser === 'chrome') {
        const expected = Object.fromEntries(Object.entries(full).filter(([key]) => !key.startsWith('firefox')));
        expect(built, locale).toEqual(expected);
      } else {
        expect(Object.keys(built).sort(), locale).toEqual(firefoxKeys);
        for (const key of firefoxKeys) expect(built[key], `${locale}.${key}`).toEqual(full[key]);
      }
    }
  });
}
