import { existsSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const manifestSource = readFileSync(new URL('../manifest.chrome.json', import.meta.url), 'utf8');
const manifest = JSON.parse(manifestSource);
const firefoxSource = readFileSync(new URL('../manifest.firefox.json', import.meta.url), 'utf8');
const firefox = JSON.parse(firefoxSource);
const notices = ['LICENSE', 'NOTICE-UPSTREAM-MIT.txt'];

it('declares an MV3 module worker and only the requested permissions', () => {
  expect(manifest.manifest_version).toBe(3);
  expect(manifest.name).toBe('Browsen');
  expect(manifest.background.type).toBe('module');
  // webRequest (2026-12-17) only observes requests in flight for idle waits; Chrome shows no install warning for it.
  expect([...manifest.permissions].sort()).toEqual(
    ['alarms', 'debugger', 'downloads', 'nativeMessaging', 'notifications', 'scripting', 'storage', 'tabGroups', 'tabs', 'webNavigation', 'webRequest']);
  // Site access only lets the agent's own tabs drop other extensions' frames (see foreign-frames.ts).
  expect(manifest.host_permissions).toEqual(['http://*/*', 'https://*/*']);
  expect(manifest).not.toHaveProperty('content_scripts');
  const { host_permissions: _sites, ...rest } = manifest;
  expect(JSON.stringify(rest)).not.toMatch(/offscreen|identity\.email|https?:\/\/|unsafe-eval/i);
});

it('uses supported suggested shortcuts and a local external popup script', () => {
  expect(manifest.commands['panic-stop'].suggested_key.default).toBe('Alt+Shift+S');
  expect(manifest.commands).not.toHaveProperty('pin-to-prompt');
  expect(manifestSource).not.toMatch(/Ctrl\+Shift\+Esc/i);
  expect(manifest.content_security_policy.extension_pages).toBe("script-src 'self'; object-src 'none'");
  const html = readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8');
  expect([...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[0]))
    .toEqual(['<script type="module" src="popup.js"></script>']);
});

it('resolves every manifest entry point locally when the extension has been built', () => {
  const root = new URL('../dist/chrome/', import.meta.url);
  const outputManifest = new URL('manifest.json', root);
  // The version and the loader's name change with the content, or Chrome keeps running the stored worker.
  const { version, version_name, background, ...built } = JSON.parse(readFileSync(outputManifest, 'utf8'));
  const { version: base, background: worker, ...source } = JSON.parse(manifestSource);
  expect(built).toEqual(source);
  expect(version_name).toBe(base);
  expect(background).toEqual({ ...worker, service_worker: expect.stringMatching(/^mv3\/service-worker-[0-9a-f]{8}\.js$/) });
  expect(readFileSync(new URL(background.service_worker, root), 'utf8')).toBe("import './service-worker.js';\n");
  expect(version.startsWith(`${base}.`) && Number(version.split('.')[3]) > 0 && Number(version.split('.')[3]) < 65_536).toBe(true);
  for (const file of [manifest.background.service_worker, manifest.action.default_popup, 'popup/popup.js', 'popup/popup.css', ...notices]) {
    expect(existsSync(new URL(file, root)), file).toBe(true);
  }
});

it('ships the collection action in the Chrome worker within the store budget', () => {
  const worker = readFileSync(new URL('../dist/chrome/' + manifest.background.service_worker, import.meta.url));
  expect(worker.length).toBeLessThanOrEqual(220_000);
  expect(worker.toString('utf8')).toContain('tab.collect');
});

it('declares only the Firefox summary permissions and data categories', () => {
  expect(firefox.manifest_version).toBe(3);
  expect(firefox.permissions).toEqual(['activeTab', 'scripting', 'nativeMessaging']);
  expect(firefox).not.toHaveProperty('host_permissions');
  expect(firefox).not.toHaveProperty('optional_host_permissions');
  expect(firefox).not.toHaveProperty('optional_permissions');
  expect(firefox.browser_specific_settings.gecko).toEqual({
    id: 'browsen@browsen.dev',
    strict_min_version: '160.0',
    data_collection_permissions: { required: ['none'], optional: ['websiteContent', 'technicalAndInteraction'] },
  });
  expect(firefox.action.default_popup).toBe('popup.html');
  expect(firefox.content_security_policy.extension_pages).toBe("script-src 'self'; object-src 'none'");
});

it('ships the local styled Firefox popup and license notices when the extension has been built', () => {
  const root = new URL('../dist/firefox/', import.meta.url);
  const outputManifest = new URL('manifest.json', root);
  expect(readFileSync(outputManifest, 'utf8')).toBe(firefoxSource);
  for (const file of [firefox.action.default_popup, 'popup.css', 'popup.js', ...notices]) {
    expect(existsSync(new URL(file, root)), file).toBe(true);
  }
  const html = readFileSync(new URL('popup.html', root), 'utf8');
  expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
  expect(html).toContain('<link rel="stylesheet" href="popup.css">');
  expect(html).toContain('<script src="popup.js"></script>');
  const css = readFileSync(new URL('popup.css', root), 'utf8');
  expect(css).toContain(':focus-visible');
  expect(css).toContain('color-scheme: light dark');
  expect(css).toContain('(prefers-reduced-motion: reduce)');
});
