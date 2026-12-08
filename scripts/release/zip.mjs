import { readdir, readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

const textExtensions = new Set(['.js', '.mjs', '.ts', '.json', '.html', '.css', '.md', '.txt', '.svg']);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function archiveContent(path, content) {
  if (posix.basename(path) !== 'LICENSE' && !textExtensions.has(posix.extname(path).toLowerCase())) return content;
  let text;
  try {
    text = utf8.decode(content);
  } catch {
    return content;
  }
  return Buffer.from(text.replaceAll('\r\n', '\n'));
}

export async function readTree(directory, prefix = '') {
  const files = new Map();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const name = prefix + entry.name;
    if (entry.isDirectory()) {
      for (const [child, content] of await readTree(path, name + '/')) files.set(child, content);
    } else if (entry.isFile()) {
      files.set(name, await readFile(path));
    } else {
      throw new Error(`Unexpected archive entry: ${path}`);
    }
  }
  return files;
}

// ZIP32 with sorted paths, a fixed DOS timestamp (1980-01-01), and no host metadata.
export function zip(files) {
  const body = [];
  const directory = [];
  let offset = 0;
  for (const path of [...files.keys()].sort()) {
    const name = Buffer.from(path);
    const content = archiveContent(path, files.get(path));
    const compressed = deflateRawSync(content, { level: 9 });
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filenames.
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc32(content), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    body.push(local, name, compressed);
    directory.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, central, end]);
}

// Read the single-volume ZIP32 archives produced for the stores.
export function readZip(archive) {
  const end = archive.length - 22;
  let eocd = end;
  while (eocd >= Math.max(0, end - 65_535)) {
    if (archive.readUInt32LE(eocd) === 0x06054b50 && eocd + archive.readUInt16LE(eocd + 20) === end) break;
    eocd--;
  }
  if (eocd < Math.max(0, end - 65_535)) throw new Error('Missing ZIP central directory');
  const count = archive.readUInt16LE(eocd + 10);
  const centralStart = archive.readUInt32LE(eocd + 16);
  let cursor = centralStart;
  if (archive.readUInt32LE(eocd + 4) !== 0 || archive.readUInt16LE(eocd + 8) !== count ||
      cursor + archive.readUInt32LE(eocd + 12) !== eocd) throw new Error('Invalid ZIP central directory');
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > eocd || archive.readUInt32LE(cursor) !== 0x02014b50) throw new Error('Invalid ZIP entry');
    const nameSize = archive.readUInt16LE(cursor + 28);
    const name = archive.toString('utf8', cursor + 46, cursor + 46 + nameSize);
    const next = cursor + 46 + nameSize + archive.readUInt16LE(cursor + 30) + archive.readUInt16LE(cursor + 32);
    const offset = archive.readUInt32LE(cursor + 42);
    const method = archive.readUInt16LE(cursor + 10);
    const size = archive.readUInt32LE(cursor + 24);
    if (next > eocd || files.has(name) || offset + 30 > centralStart ||
        archive.readUInt32LE(offset) !== 0x04034b50 || (archive.readUInt16LE(cursor + 8) & 1) ||
        (method !== 0 && method !== 8)) throw new Error(`Invalid ZIP entry: ${name}`);
    const start = offset + 30 + archive.readUInt16LE(offset + 26) + archive.readUInt16LE(offset + 28);
    const stop = start + archive.readUInt32LE(cursor + 20);
    if (stop > centralStart || archive.readUInt16LE(offset + 8) !== method ||
        archive.readUInt16LE(offset + 6) !== archive.readUInt16LE(cursor + 8) ||
        archive.readUInt32LE(offset + 14) !== archive.readUInt32LE(cursor + 16) ||
        archive.readUInt32LE(offset + 18) !== archive.readUInt32LE(cursor + 20) ||
        archive.readUInt32LE(offset + 22) !== size ||
        !archive.subarray(offset + 30, offset + 30 + archive.readUInt16LE(offset + 26))
          .equals(archive.subarray(cursor + 46, cursor + 46 + nameSize))) throw new Error(`Invalid ZIP local entry: ${name}`);
    const compressed = archive.subarray(start, stop);
    const content = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.max(1, size) });
    if (content.length !== size || crc32(content) !== archive.readUInt32LE(cursor + 16)) {
      throw new Error(`ZIP entry failed integrity check: ${name}`);
    }
    files.set(name, content);
    cursor = next;
  }
  if (cursor !== eocd) throw new Error('Unexpected ZIP central directory data');
  return files;
}
