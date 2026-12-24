import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readTree, readZip } from './zip.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sums = 'SHA256SUMS.txt';

async function snapshot(directory, requireSums) {
  const tree = await readTree(directory);
  if (!tree.size) throw new Error(`Empty directory: ${directory}`);
  const files = new Map();
  for (const [name, bytes] of tree) {
    const entries = /\.(zip|xpi)$/i.test(name)
      ? Object.fromEntries([...readZip(bytes)].map(([path, data]) => [path, hash(data)]))
      : undefined;
    files.set(name, { sha256: hash(bytes), entries });
  }
  if (requireSums && !tree.has(sums)) throw new Error(`Missing ${directory}/${sums}`);
  if (tree.has(sums)) {
    const seen = new Set();
    for (const line of tree.get(sums).toString('utf8').trimEnd().split(/\r?\n/)) {
      const match = /^([a-f0-9]{64}) [ *](.+)$/i.exec(line);
      if (!match || seen.has(match[2])) throw new Error(`Invalid or duplicate checksum: ${line}`);
      const [, expected, name] = match;
      seen.add(name);
      if (!files.has(name)) throw new Error(`Missing file: ${directory}/${name}`);
      if (files.get(name).sha256 !== expected.toLowerCase()) throw new Error(`SHA-256 mismatch: ${directory}/${name}`);
    }
    for (const name of files.keys()) {
      if (name !== sums && !seen.has(name)) throw new Error(`Missing checksum: ${name}`);
    }
  }
  return files;
}

const json = process.argv.includes('--json');
try {
  const { values } = parseArgs({ options: {
    json: { type: 'boolean' }, 'dir-a': { type: 'string' }, 'dir-b': { type: 'string' },
  } });
  const releases = new URL('../../dist/releases/', import.meta.url);
  const a = values['dir-a'] ?? fileURLToPath(existsSync(releases) ? releases : new URL('../stores/', releases));
  const b = values['dir-b'];
  const files = await snapshot(a, b === undefined);
  const differences = [];
  if (b !== undefined) {
    const other = await snapshot(b, false);
    for (const name of new Set([...files.keys(), ...other.keys()])) {
      const left = files.get(name);
      const right = other.get(name);
      if (left?.sha256 === right?.sha256) continue;
      differences.push(name);
      const paths = new Set([...Object.keys(left?.entries ?? {}), ...Object.keys(right?.entries ?? {})]);
      for (const path of paths) {
        if (left?.entries?.[path] !== right?.entries?.[path]) differences.push(`${name}!/${path}`);
      }
    }
  }
  const ok = !differences.length;
  if (json) console.log(JSON.stringify({ ok, a, b, differences, files: Object.fromEntries(files) }));
  else if (ok) console.log(`Verified ${files.size} files in ${a}${b === undefined ? '' : ' against ' + b}`);
  else console.error('SHA-256 differences:', differences.join(', '));
  if (!ok) process.exitCode = 1;
} catch (error) {
  if (json) console.log(JSON.stringify({ ok: false, error: error.message }));
  else console.error(error.message);
  process.exitCode = 1;
}
