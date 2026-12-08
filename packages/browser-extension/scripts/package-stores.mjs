import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readTree, zip } from '../../../scripts/release/zip.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const extension = 'packages/browser-extension';
const core = 'packages/core-protocol';
const notices = ['LICENSE', 'NOTICE-UPSTREAM-MIT.txt'];
const releases = join(root, 'dist/releases');
const read = path => readFile(join(root, path));
const readJson = async path => JSON.parse(await read(path));

async function sourceArchive() {
  const files = new Map();
  for (const path of [...notices, 'tsconfig.base.json', `${core}/tsconfig.build.json`,
    'scripts/release/zip.mjs',
    `${core}/package.json`, `${extension}/manifest.firefox.json`,
    `${extension}/scripts/build-firefox.mjs`,
    `${extension}/icons/icon-16.png`, `${extension}/icons/icon-32.png`,
    `${extension}/icons/icon-48.png`, `${extension}/icons/icon-128.png`]) {
    files.set(path, await read(path));
  }
  for (const [path, content] of await readTree(join(root, extension, '_locales'), `${extension}/_locales/`)) {
    files.set(path, content);
  }
  for (const [path, content] of await readTree(join(root, core, 'src'), `${core}/src/`)) {
    if (path.endsWith('.ts')) files.set(path, content);
  }
  const protocol = JSON.parse(files.get(`${core}/package.json`));
  for (const [subpath, entry] of Object.entries(protocol.exports)) {
    const compiled = typeof entry === 'string' ? entry : entry?.import;
    const source = /^\.\/dist\/(.+)\.js$/.exec(compiled ?? '')?.[1];
    if (!source || !files.has(`${core}/src/${source}.ts`)) {
      throw new Error(`Missing archived TypeScript source for ${protocol.name} export ${subpath} (${compiled})`);
    }
  }
  files.set('README.md', await read('docs/store-submission/firefox-amo.md'));

  // Preserve the exact registry versions and integrities used by this build.
  const lockfile = await readJson('package-lock.json').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return readJson('node_modules/.package-lock.json');
  });
  const installed = lockfile.packages;
  const typescript = installed['node_modules/typescript'];
  const zod = installed['node_modules/zod'];
  for (const [name, entry] of Object.entries({ typescript, zod })) {
    const metadata = await readJson(`node_modules/${name}/package.json`);
    if (!entry?.integrity || !entry.resolved?.startsWith('https://registry.npmjs.org/') ||
        entry.version !== metadata.version || Object.keys(metadata.dependencies ?? {}).length) {
      throw new Error(`Cannot pin installed ${name} for AMO source rebuild`);
    }
  }
  const manifest = {
    name: 'browsen-amo-source',
    private: true,
    workspaces: [core],
    devDependencies: { typescript: typescript.version },
  };
  const lock = {
    name: manifest.name,
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': manifest,
      [core]: { version: protocol.version, dependencies: protocol.dependencies },
      [`node_modules/${protocol.name}`]: { resolved: core, link: true },
      'node_modules/typescript': typescript,
      'node_modules/zod': zod,
    },
  };
  files.set('package.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
  files.set('package-lock.json', Buffer.from(JSON.stringify(lock, null, 2) + '\n'));
  return zip(files);
}

function within(directory, path) {
  const child = relative(directory, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..\\') && !child.startsWith('../');
}

export async function writeReleaseFiles(output, directory = releases, repository = root) {
  const realRoot = await realpath(repository);
  directory = resolve(directory);
  if (!within(resolve(repository), directory)) throw new Error('Release output is outside the repository');
  // Check the existing ancestor before mkdir follows any directory junctions.
  let ancestor = directory;
  while (true) {
    try {
      if (!within(realRoot, await realpath(ancestor))) throw new Error('Release output resolves outside the repository');
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      ancestor = dirname(ancestor);
    }
  }
  await mkdir(directory, { recursive: true });
  const realDirectory = await realpath(directory);
  if (!within(realRoot, realDirectory)) throw new Error('Release output resolves outside the repository');
  for (const [name, content] of output) {
    if (!name || name === '.' || name === '..' || /[/\\:\0]/.test(name)) throw new Error(`Invalid release filename: ${name}`);
    const destination = join(realDirectory, name);
    try {
      if (!within(realRoot, await realpath(destination))) throw new Error(`Release output resolves outside the repository: ${name}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const temporary = join(realDirectory, `.${name}.${randomUUID()}.tmp`);
    let created = false;
    let file;
    try {
      file = await open(temporary, 'wx');
      created = true;
      await file.writeFile(content);
      await file.close();
      file = undefined;
      if (!within(realRoot, await realpath(temporary))) throw new Error('Release temporary file resolves outside the repository');
      await rename(temporary, destination);
    } finally {
      try {
        await file?.close();
      } finally {
        if (created) await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const output = new Map();
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', `${core}/tsconfig.build.json`],
    { cwd: root, stdio: 'inherit' });
  for (const [browser, archive] of [
    ['chrome', 'browsen-chrome-mv3.zip'],
    ['firefox', 'browsen-firefox-amo.xpi'],
  ]) {
    const options = browser === 'chrome' ? ['--import', './scripts/release/chrome-no-jit.mjs'] : [];
    execFileSync(process.execPath, [...options, `${extension}/scripts/build-${browser}.mjs`],
      { cwd: root, stdio: 'inherit' });
    const build = join(root, extension, 'dist', browser);
    for (const name of notices) await copyFile(join(root, name), join(build, name));
    output.set(archive, zip(await readTree(build)));
  }
  output.set('browsen-amo-source.zip', await sourceArchive());
  const sums = [];
  for (const [name, content] of output) {
    sums.push(`${createHash('sha256').update(content).digest('hex')}  ${name}`);
  }
  const checksums = sums.join('\n') + '\n';
  output.set('SHA256SUMS.txt', Buffer.from(checksums));
  await writeReleaseFiles(output);
  console.log(checksums.trimEnd());
}
