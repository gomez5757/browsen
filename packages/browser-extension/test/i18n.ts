import { readFileSync } from 'node:fs';

type Entry = { message: string; placeholders?: Record<string, { content: string }> };
const messages = JSON.parse(readFileSync(new URL('../_locales/es/messages.json', import.meta.url), 'utf8')) as Record<string, Entry>;

/** chrome.i18n with the real Spanish texts, so a missing key fails a test like it would show blank in Chrome. */
export const i18n = {
  getMessage: (key: string, values: string | string[] = []) => {
    const list = [values].flat(), { message = '', placeholders = {} } = messages[key] ?? {};
    return message.replace(/\$(\w+)\$/g, (_, name: string) => list[Number(placeholders[name.toLowerCase()]?.content.slice(1)) - 1] ?? '');
  },
};
