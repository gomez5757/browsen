// npm run build, then node scripts/release/package-runtime.mjs [output.zip] [prebuilt-bridge.exe]
// Like Node itself, the Windows helper is a pinned binary input (csc embeds a random MVID).
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTree, zip } from './zip.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const windows = process.platform === 'win32';
const host = 'node_modules/@browsen/native-host';
const files = new Map();
for (const name of ['cli-mcp', 'core-protocol', 'native-host', 'relay-bridge']) {
  const dir = join(root, 'packages', name);
  const target = name === 'cli-mcp' ? 'cli' : 'node_modules/@browsen/' + name;
  files.set(target + '/package.json', await readFile(join(dir, 'package.json')));
  for (const [file, bytes] of await readTree(join(dir, 'dist'))) {
    if (file.endsWith('.js') || file.endsWith('.json')) files.set(target + '/dist/' + file, bytes);
  }
}
// setup's workspace siblings live elsewhere in the kit. Relocate only the ZIP copy.
const setupPath = 'cli/dist/setup.js';
let setup = files.get(setupPath).toString('utf8');
for (const [source, target] of [
  ['../../native-host/dist/profile-discovery.js', '../../' + host + '/dist/profile-discovery.js'],
  ['../../browser-extension/dist/chrome', '../../extensions/chrome'],
]) {
  if (!setup.includes(source)) throw new Error('Unexpected setup layout: ' + source);
  setup = setup.replace(source, target);
}
files.set(setupPath, Buffer.from(setup));
for (const [file, bytes] of await readTree(join(root, 'node_modules/zod'))) {
  if (/\.(?:c?js|json)$/.test(file)) files.set('node_modules/zod/' + file, bytes);
}
for (const browser of ['chrome', 'firefox']) {
  for (const [file, bytes] of await readTree(join(root, 'packages/browser-extension/dist', browser))) {
    files.set('extensions/' + browser + '/' + file, bytes);
  }
}
files.set(windows ? 'node.exe' : 'node', await readFile(process.execPath));
files.set(host + '/posix/peer.c', await readFile(join(root, 'packages/native-host/posix/peer.c')));
if (windows) {
  let helper = process.argv[3];
  if (!helper) {
    const source = await readFile(join(root, 'packages/native-host/windows/Bridge.cs'));
    helper = join(root, 'packages/native-host/dist', sha(source) + '-bridge.exe');
    try { await readFile(helper); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const { compileWindowsHelper } = await import('../../packages/native-host/dist/windows.js');
      await compileWindowsHelper(helper);
    }
  }
  files.set(host + '/bridge.exe', await readFile(helper));
  files.set('browsen.cmd', Buffer.from('@echo off\r\n"%~dp0node.exe" "%~dp0cli\\dist\\bin.js" %*\r\n'));
} else {
  files.set('browsen', Buffer.from('#!/bin/sh\nbase=$(dirname "$0")\nexec "$base/node" "$base/cli/dist/bin.js" "$@"\n'));
}
// Match zip.mjs text normalization before hashing.
const entries = [...files.keys()].sort().map(path => {
  let data = files.get(path);
  if (path.endsWith('/LICENSE') || /\.(js|mjs|ts|json|html|css|md|txt|svg)$/i.test(path)) {
    data = Buffer.from(data.toString('utf8').replaceAll('\r\n', '\n'));
    files.set(path, data);
  }
  return { path, size: data.length, sha256: sha(data) };
});
files.set('manifest.json', Buffer.from(JSON.stringify({
  format: 1, version: JSON.parse(files.get('extensions/chrome/manifest.json').toString('utf8')).version.split('.').slice(0, 3).join('.'), platform: process.platform, arch: process.arch, entries,
})));
const archive = zip(files);
// The shared ZIP32 writer omits Unix metadata. Mark only the two runtime executables.
if (!windows) {
  let cursor = archive.readUInt32LE(archive.length - 6);
  for (let i = 0; i < files.size; i++) {
    const length = archive.readUInt16LE(cursor + 28);
    const name = archive.toString('utf8', cursor + 46, cursor + 46 + length);
    if (name === 'node' || name === 'browsen') {
      archive[cursor + 5] = 3;
      archive.writeUInt32LE(0o100755 * 65536, cursor + 38);
    }
    cursor += 46 + length + archive.readUInt16LE(cursor + 30) + archive.readUInt16LE(cursor + 32);
  }
}
const output = resolve(process.argv[2] ?? `dist/browsen-${process.platform}-${process.arch}.zip`);
await mkdir(dirname(output), { recursive: true });
await writeFile(output, archive);
console.log(sha(archive), output);
