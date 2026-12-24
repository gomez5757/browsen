import { MAX_PDF_BYTES, downloadFolder } from './protocol.js';
import { dataEval, fail, isStr, send, type TabSession } from './cdp-session.js';

export type PdfPayload = { folder: string; name: string; data: string };

export async function printPdf(tab: TabSession, name: unknown, folder: unknown): Promise<PdfPayload> {
  const page = await dataEval<{ title: string; url: string } | undefined>(tab.root, { expression: '({title:document.title,url:location.href})' });
  tab.check();
  if (!/^(?:https?|file):/.test(page?.url ?? '')) fail('PDF_PAGE_NOT_LOADED');
  const { data } = await send<{ data: string }>(tab.root, 'Page.printToPDF', {
    printBackground: true, paperWidth: 210 / 25.4, paperHeight: 297 / 25.4, preferCSSPageSize: true,
  }).catch(e => {
    if (/print.*(?:not (?:available|supported|found)|wasn't found)/i.test(e as string)) fail('PDF_UNSUPPORTED');
    throw e;
  });
  tab.check();
  if (!data) fail('PDF_UNSUPPORTED');
  if (data.length > MAX_PDF_BYTES * 4 / 3) fail('PDF_TOO_LARGE');
  return { data, name: (isStr(name) && name.trim() || page?.title || '').slice(0, 120), folder: downloadFolder(folder, page?.url ?? '') };
}
