import { copyFile, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION } from '@browsen/core-protocol';

// This popup runs only on user interaction. Firefox cannot run the Chrome debugger worker.
function firefoxPopup(minVersion, maxVersion) {
  const button = document.querySelector('button');
  const status = document.querySelector('output');
  const tr = (key, fallback) => browser.i18n?.getMessage?.(key) || fallback;
  const language = tr('languageTag', 'en');
  document.documentElement.lang = language;
  document.documentElement.dir = /^(ar|he)$/.test(language) ? 'rtl' : 'ltr';
  const intro = document.querySelector('p');
  intro.textContent = tr('firefoxIntro', intro.textContent);
  button.textContent = tr('firefoxShare', button.textContent);
  const consent = { data_collection: ['websiteContent', 'technicalAndInteraction'] };
  const permissionError = new Error('Permission changed');
  const tabError = new Error('Tab unavailable');

  // activeTab grants access on click, but does not establish ownership.
  const selectedTab = async () => {
    const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab || tab.incognito || !Number.isInteger(tab.groupId) || tab.groupId < 0) return;
    const { agentSpaces } = await browser.storage?.session?.get('agentSpaces') ?? {};
    if (Array.isArray(agentSpaces?.tabs) && agentSpaces.tabs.includes(tab.id) &&
        Array.isArray(agentSpaces.groups) && agentSpaces.groups.includes(tab.groupId)) return tab;
  };

  function sendStructure(snapshot, tab) {
    return new Promise((resolve, reject) => {
      const port = browser.runtime.connectNative('com.browsen.native_host');
      const timer = setTimeout(() => finish(new Error('Native messaging timed out')), 5000);
      let negotiating = false;
      let sent = false;
      let finished = false;
      function finish(error) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        port.disconnect();
        if (error) reject(error);
        else resolve();
      }
      port.onDisconnect.addListener(() => finish(new Error('Native host disconnected')));
      port.onMessage.addListener(async message => {
        try {
          if (finished) return;
          if (!negotiating) {
            if (message?.ok !== true || !Number.isInteger(message.version) ||
                message.version < minVersion || message.version > maxVersion ||
                message.capabilities?.features?.length !== 0 || message.capabilities?.security?.length !== 0) {
              throw new Error('Native host handshake rejected');
            }
            negotiating = true;
            if (!await browser.permissions.contains(consent)) throw permissionError;
            const current = await selectedTab();
            if (current?.id !== tab.id || current.url !== tab.url) throw tabError;
            if (finished) return;
            sent = true;
            port.postMessage({ type: 'extension:firefox-structure', snapshot });
          } else if (sent && message?.type === 'host:firefox-structure-received') finish();
        } catch (error) { finish(error); }
      });
      try {
        port.postMessage({ minVersion, maxVersion, capabilities: { features: [], security: [] } });
      } catch (error) { finish(error); }
    });
  }

  button.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    status.textContent = '';
    try {
      const permission = browser.permissions.request(consent);
      const tabPromise = selectedTab();
      const [granted, tab] = await Promise.all([permission, tabPromise]);
      if (!granted) throw permissionError;
      if (!tab) throw tabError;
      if (tab.incognito) throw tabError;
      if (!tab.url || !Number.isInteger(tab.id) || !/^https?:/.test(tab.url)) throw tabError;
      const [capture] = await browser.scripting.executeScript({
        target: { tabId: tab.id },
        args: [tab.url],
        func: expectedUrl => {
          if (location.href !== expectedUrl || document.visibilityState !== 'visible') return null;
          return { role: 'document', children: [
            ['main', 'main'], ['heading', 'h1,h2,h3,h4,h5,h6'], ['table', 'table'], ['list', 'ul,ol'],
          ].map(([role, selector]) => ({ role, text: String(document.querySelectorAll(selector).length) })) };
        },
      });
      const current = await selectedTab();
      if (!capture?.result || current?.id !== tab.id || current.url !== tab.url || current.incognito) throw tabError;
      if (!await browser.permissions.contains(consent)) throw permissionError;
      await sendStructure(capture.result, tab);
      status.textContent = tr('firefoxDelivered', 'The app on your computer received the summary.');
    } catch (error) {
      status.textContent = error === permissionError
        ? tr('firefoxPermissionDenied', 'Sharing permission is required. Select Share summary again and allow access.')
        : error === tabError
          ? tr('firefoxTabUnavailable', 'Select a regular web tab and keep it open while sharing the summary.')
          : tr('firefoxDeliveryFailed', 'Could not confirm delivery. Check that the local Browsen bridge is installed and running, then try again.');
    } finally {
      button.disabled = false;
    }
  });
}

const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(root, 'dist/firefox');
await mkdir(output, { recursive: true });
if (await realpath(output) !== resolve(await realpath(root), 'dist/firefox')) {
  throw new Error('Build output resolves outside its expected directory');
}
await rm(output, { recursive: true, force: true });
await mkdir(output);
await copyFile(resolve(root, 'manifest.firefox.json'), resolve(output, 'manifest.json'));
const firefoxLocaleKeys = [
  'firefoxDescription', 'languageTag', 'firefoxIntro', 'firefoxShare',
  'firefoxDelivered', 'firefoxPermissionDenied', 'firefoxTabUnavailable', 'firefoxDeliveryFailed',
];
for (const locale of await readdir(resolve(root, '_locales'))) {
  const source = JSON.parse(await readFile(resolve(root, '_locales', locale, 'messages.json'), 'utf8'));
  const picked = Object.fromEntries(firefoxLocaleKeys.filter(key => key in source).map(key => [key, source[key]]));
  await mkdir(resolve(output, '_locales', locale), { recursive: true });
  await writeFile(resolve(output, '_locales', locale, 'messages.json'), JSON.stringify(picked));
}
for (const notice of ['LICENSE', 'NOTICE-UPSTREAM-MIT.txt']) {
  await copyFile(resolve(root, '../..', notice), resolve(output, notice));
}
await mkdir(resolve(output, 'icons'), { recursive: true });
for (const size of [16, 32, 48, 128]) {
  await copyFile(resolve(root, `icons/icon-${size}.png`), resolve(output, `icons/icon-${size}.png`));
}
await writeFile(resolve(output, 'popup.js'), `(${firefoxPopup.toString()})(${MIN_PROTOCOL_VERSION}, ${PROTOCOL_VERSION});\n`);
await writeFile(resolve(output, 'popup.html'), `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Browsen</title>
<link rel="stylesheet" href="popup.css">
<h1>Browsen</h1>
<p>Send Browsen on your computer the counts of main sections, headings, tables and lists in this tab, along with technical connection details.</p>
<button type="button">Share summary</button>
<output aria-live="polite"></output>
<script src="popup.js"></script>
</html>
`);
await writeFile(resolve(output, 'popup.css'), `:root {
  color-scheme: light dark;
  --surface: #f8fafc;
  --text: #172033;
  --button: #1d4ed8;
  --button-hover: #1e40af;
  --button-text: #ffffff;
  --disabled: #e2e8f0;
  --disabled-text: #475569;
  --focus: #1d4ed8;
  background-color: var(--surface);
  color: var(--text);
  font: 1rem / 1.5 system-ui, sans-serif;
}

@media (prefers-color-scheme: dark) {
  :root {
    --surface: #111827;
    --text: #f3f4f6;
    --button: #93c5fd;
    --button-hover: #bfdbfe;
    --button-text: #111827;
    --disabled: #273449;
    --disabled-text: #cbd5e1;
    --focus: #93c5fd;
  }
}

body {
  box-sizing: border-box;
  inline-size: 23rem;
  max-inline-size: 100%;
  margin-block: 0;
  margin-inline: auto;
  padding-block: 1rem;
  padding-inline: 1rem;
  overflow-wrap: anywhere;
}

h1 {
  margin-block: 0 0.5rem;
  font-size: 1.25rem;
}

p {
  margin-block: 0 1rem;
}

button {
  box-sizing: border-box;
  max-inline-size: 100%;
  min-block-size: 2.75rem;
  padding-block: 0.5rem;
  padding-inline: 1rem;
  border: 0;
  border-radius: 0.375rem;
  background-color: var(--button);
  color: var(--button-text);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 120ms ease;
}

button:hover:enabled {
  background-color: var(--button-hover);
}

button:disabled {
  background-color: var(--disabled);
  color: var(--disabled-text);
  cursor: default;
}

button:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 3px;
}

output {
  display: block;
}

output:not(:empty) {
  margin-block-start: 0.75rem;
}

@media (prefers-reduced-motion: reduce) {
  button {
    transition: none;
  }
}
`);
console.log(`Built ${output}`);
