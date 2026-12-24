import { writeVerifiedFile } from './verified-file.js';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { link, lstat, mkdir, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { datedFileStem, downloadFolder, MAX_PDF_BYTES } from '@browsen/core-protocol';

const exec = promisify(execFile);
const folderId = '{374DE290-123F-4565-9164-39C4925E467B}';
const registryPath = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders';

export async function downloadsDirectory(): Promise<string> {
  if (process.env.BROWSEN_DOWNLOAD_DIR) return resolve(process.env.BROWSEN_DOWNLOAD_DIR);
  const home = process.env.USERPROFILE || homedir();
  if (process.platform === 'win32') {
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); " +
      `$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${registryPath}'); ` +
      `if ($key) { [Console]::Write($key.GetValue('${folderId}', '', 'DoNotExpandEnvironmentNames')) }`;
    const result = await exec(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 5000 }).catch(() => undefined);
    const location = result?.stdout.trim().replace(/%USERPROFILE%/gi, () => home);
    if (location && isAbsolute(location)) return location;
  }
  return join(home, 'Downloads');
}

export async function savePdf({ data, name, folder }: { data: string; name: string; folder: string }): Promise<string> {
  if (data.length > 4 * Math.ceil(MAX_PDF_BYTES / 3)) throw new Error('PDF_TOO_LARGE');
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) || bytes.toString('base64') !== data) {
    throw new Error('PDF_INVALID');
  }
  let directory = await downloadsDirectory();
  await mkdir(directory, { recursive: true });
  for (const part of downloadFolder(folder.slice('Browsen/'.length), '').split('/')) {
    directory = join(directory, part);
    await mkdir(directory).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!(await lstat(directory)).isDirectory()) throw new Error('PDF_SAVE_FAILED');
  }
  const stem = datedFileStem(name.replace(/\.pdf$/i, ''), '.pdf');
  const staged = join(directory, `.${randomUUID()}.pdf`);
  await writeVerifiedFile(staged, bytes, MAX_PDF_BYTES);
  try {
    // Publish without overwriting a download created by another writer.
    for (let index = 1; ; index++) {
      const suffix = index === 1 ? '' : `-${index}`;
      const file = join(directory, stem.slice(0, 116 - suffix.length) + suffix + '.pdf');
      try {
        await link(staged, file);
        return file;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  } finally {
    await unlink(staged);
  }
}
