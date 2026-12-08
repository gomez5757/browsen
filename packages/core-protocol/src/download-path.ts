export const MAX_PDF_BYTES = 12_000_000;

export function safeFilePart(value: string, fallback: string, limit = 120): string {
  const clean = value.replace(/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '_')
    .trim().slice(0, limit).replace(/[. \uD800-\uDBFF]+$/u, '') || fallback;
  return /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(clean)
    ? '_' + clean.slice(0, limit - 1) : clean;
}

export function downloadFolder(folder: unknown, url: string): string {
  const host = URL.canParse(url) ? new URL(url).hostname : '';
  return 'Browsen/' + safeFilePart(typeof folder === 'string' ? folder : host, 'page');
}

export function datedFileStem(name: string, extension: string, now = new Date()): string {
  const pad = (part: number) => String(part).padStart(2, '0');
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return date + '-' + safeFilePart(name, 'page', 109 - extension.length);
}
