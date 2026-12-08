import { MAX_PDF_BYTES, downloadFolder } from '@browsen/core-protocol/extension';
import { send, type TabSession } from './cdp-session.js';

export type PdfPayload = { folder: string; name: string; data: string };

export async function printPdf(tab: TabSession, name: unknown, folder: unknown): Promise<PdfPayload> {
  const { result: { value: page } } = await send<{ result: { value?: { title: string; url: string } } }>(tab.root,
    'Runtime.evaluate', { expression: '({ title: document.title, url: location.href })', returnByValue: true });
  tab.check();
  // A page that failed to load shows the browser's error page: saving it would look like success.
  if (!/^(?:https?|file):/.test(page?.url ?? '')) throw new Error('PDF_PAGE_NOT_LOADED');
  const { data } = await send<{ data: string }>(tab.root, 'Page.printToPDF', {
    printBackground: true, paperWidth: 210 / 25.4, paperHeight: 297 / 25.4, preferCSSPageSize: true,
  }).catch(error => {
    if (/print.*(?:not (?:available|supported|found)|wasn't found)/i.test(String(error))) {
      throw new Error('PDF_UNSUPPORTED');
    }
    throw error;
  });
  tab.check();
  if (!data) throw new Error('PDF_UNSUPPORTED');
  if (data.length > MAX_PDF_BYTES * 4 / 3) throw new Error('PDF_TOO_LARGE');
  return { data, name: (typeof name === 'string' && name.trim() || page?.title || '').slice(0, 120),
    folder: downloadFolder(folder, page?.url ?? '') };
}
