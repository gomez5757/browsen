import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';

const settings = z.object({
  extensions: z.object({ settings: z.record(z.string(), z.unknown()).optional() }).optional(),
});
const entry = z.object({
  // Chromium keeps neither the state nor the manifest of an unpacked extension.
  path: z.string(), state: z.literal(1).optional(), manifest: z.object({ version: z.string() }).optional(),
  disable_reasons: z.union([z.literal(0), z.array(z.unknown()).length(0)]).optional(),
});

async function preferences(file: string) {
  const stat = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Expected regular profile preferences.');
  return settings.parse(JSON.parse(await readFile(file, 'utf8'))).extensions?.settings ?? {};
}

export async function discoverProfiles(options: {
  consent: boolean; root: string; extension: string; version: string; profile?: string;
}) {
  if (options.consent !== true || !options.root.trim()) throw new Error('Select a profile root and consent to discovery.');
  const root = await realpath(options.root);
  const extension = await realpath(options.extension);
  const { version } = z.object({ version: z.string() }).parse(JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8')));
  const candidates = [];
  for (const dir of await readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || (options.profile && dir.name !== options.profile)) continue;
    const folder = join(root, dir.name);
    if (relative(root, await realpath(folder)) !== dir.name) continue;
    const normal = await preferences(join(folder, 'Preferences'));
    const secure = await preferences(join(folder, 'Secure Preferences'));
    if (!normal && !secure) continue;
    const ids = [];
    for (const [id, raw] of Object.entries({ ...normal, ...secure })) {
      const item = entry.safeParse(raw);
      if (!item.success || (item.data.manifest?.version ?? version) !== options.version || !isAbsolute(item.data.path)) continue;
      // Avoid probing unrelated paths (including network shares) supplied by preferences.
      if (relative(options.extension, item.data.path) && relative(extension, item.data.path)) continue;
      if (relative(extension, await realpath(item.data.path))) continue;
      if (!/^[a-p]{32}$/.test(id)) throw new Error('Invalid extension ID in preferences.');
      ids.push(id);
    }
    candidates.push({ profile: dir.name, folder, ids: ids.sort() });
  }
  return candidates.sort((a, b) => a.profile.localeCompare(b.profile));
}
