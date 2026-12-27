import { isAbsolute, join, relative, resolve } from 'node:path';
import { copyVerifiedFile, readVerifiedFile, VerifiedFileError, verifyRegularFile } from './verified-file.js';

export class FileAccessError extends Error {
  constructor(readonly code: 'INVALID_PATH' | 'TOO_LARGE' | 'NOT_AUTHORIZED' | 'FILE_UNAVAILABLE') {
    super(code);
  }
}

function validateRelativePath(path: string): string[] {
  const parts = path.split(/[\\/]/);
  if (parts.some(part => !part || part === '.' || /[. ]$/.test(part) || /[\x00-\x1f<>:"|?*]/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part)) ||
      /\.(?:exe|com|bat|ps1|cmd|vbs)$/i.test(parts.at(-1)!)) {
    throw new FileAccessError('INVALID_PATH');
  }
  return parts;
}

function relativeParts(path: string): string[] {
  const parts = validateRelativePath(path);
  // Check decoded aliases while retaining the exact filename for filesystem operations.
  let decoded = path;
  for (let depth = 0; /%[a-f0-9]{2}/i.test(decoded); depth++) {
    if (depth === 4) throw new FileAccessError('INVALID_PATH');
    try {
      decoded = decoded.replace(/(?:%[a-f0-9]{2})+/gi, encoded => decodeURIComponent(encoded));
    } catch {
      throw new FileAccessError('INVALID_PATH');
    }
    validateRelativePath(decoded);
  }
  return parts;
}

/** Reads bytes for a local upload. The caller supplies the trusted selector root and size limit. */
export async function uploadLocal(root: string, relativePath: string, maxBytes: number) {
  const parts = relativeParts(relativePath);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid upload size limit');
  try {
    const data = await readVerifiedFile(join(root, ...parts), maxBytes);
    return { name: parts.at(-1)!, data };
  } catch (error) {
    throw new FileAccessError(error instanceof VerifiedFileError ? error.code : 'FILE_UNAVAILABLE');
  }
}

/** Streams a verified local upload directly into a private staging directory without buffering the whole file in RAM. */
export async function stageUploadLocal(
  root: string,
  relativePath: string,
  destDir: string,
  maxBytes: number,
  signal?: AbortSignal,
) {
  const parts = relativeParts(relativePath);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid upload size limit');
  const name = parts.at(-1)!;
  const destPath = join(destDir, name);
  try {
    const size = await copyVerifiedFile(join(root, ...parts), destPath, maxBytes, signal);
    return { name, path: destPath, size };
  } catch (error) {
    if (signal?.aborted) throw new Error('CANCELLED');
    throw new FileAccessError(error instanceof VerifiedFileError ? error.code : 'FILE_UNAVAILABLE');
  }
}

type BrowserDownload = {
  id: number;
  filename: string;
  state: 'in_progress' | 'interrupted' | 'complete';
  requiresUserAction?: boolean;
};

/** Single observation of a browser download; lookup must use the authorized profile. */
export async function downloadWatch(
  id: number,
  downloadsRoot: string,
  authorizedIds: ReadonlySet<number>,
  lookup: (id: number) => Promise<BrowserDownload | undefined>,
): Promise<{ state: 'in_progress' | 'interrupted' | 'HANDOVER_REQUIRED' } |
  { state: 'complete'; relativePath: string }> {
  const checkId = () => {
    if (!Number.isSafeInteger(id) || id < 0 || !authorizedIds.has(id)) throw new FileAccessError('NOT_AUTHORIZED');
  };
  try {
    checkId();
    const download = await lookup(id);
    checkId();
    if (!download || download.id !== id) throw new FileAccessError('FILE_UNAVAILABLE');
    if (download.requiresUserAction) return { state: 'HANDOVER_REQUIRED' };
    if (download.state !== 'complete') return { state: download.state };
    const base = resolve(downloadsRoot);
    const path = isAbsolute(download.filename) ? relative(base, download.filename) : download.filename;
    const parts = relativeParts(path);
    await verifyRegularFile(join(base, ...parts));
    checkId();
    return { state: 'complete', relativePath: parts.join('/') };
  } catch (error) {
    if (error instanceof FileAccessError) throw error;
    throw new FileAccessError(error instanceof VerifiedFileError ? error.code : 'FILE_UNAVAILABLE');
  }
}
