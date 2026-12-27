import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { link, lstat, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { z } from 'zod';
import { browsers, type Browser } from './bridge.js';
import { readKit } from './kit.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const release = z.string().regex(/^release-[a-z0-9]+$/i);
const kitSchema = z.strictObject({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  files: z.record(z.string().regex(/^(native-host|extension)\/(?:[\w@.-]+\/)*[\w@.-]+$/), digest),
});
export const steps = ['prepare', 'drain', 'manifests', 'save-extension', 'publish-extension', 'active'] as const;
type Step = typeof steps[number];
const journalSchema = z.strictObject({
  previous: release, next: z.string().regex(/^release-[a-f0-9]{32}$/),
  registered: z.array(z.enum(browsers)), step: z.enum(steps), first: z.boolean().optional(),
});
type Journal = z.infer<typeof journalSchema>;
type Lock = <T>(path: string, operation: () => Promise<T>) => Promise<T>;
type Registration = (browser: Browser, from: string, to: string) => Promise<void>;
type Options = {
  root: string;
  offline?: string | undefined;
  sha256?: string | undefined;
  dryRun?: boolean | undefined;
  resume?: boolean | undefined;
  lock?: Lock;
  register?: Registration;
  after?: (step: Step) => void;
};

async function exists(path: string) {
  try { await lstat(path); return true; }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

/** The browser points at a copy of Browsen this update knows nothing about. */
export const foreign = 'foreign-registration';
const vendor = { chrome: 'Google\\Chrome', brave: 'BraveSoftware\\Brave-Browser', edge: 'Microsoft\\Edge', firefox: 'Mozilla' };
// Compare before replacing so recovery never overwrites a registration changed by the user.
const registerWindows: Registration = async (browser, from, to) => {
  const script = `
    $ErrorActionPreference = 'Stop'
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\${vendor[browser]}\\NativeMessagingHosts\\com.browsen.native_host', $true)
    # No key: that browser was uninstalled, so there is nothing to point at either version.
    if (!$key) { exit 0 }
    $value = $key.GetValue('')
    if ($value -eq $env:BROWSEN_TO) { exit 0 }
    if ($value -ne $env:BROWSEN_FROM) { throw 'Unexpected native host registration' }
    $key.SetValue('', $env:BROWSEN_TO)
  `;
  const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await promisify(execFile)(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, env: { ...process.env, BROWSEN_FROM: from, BROWSEN_TO: to } })
    // The raw error is the whole script in base64 and a PowerShell trace.
    .catch(error => { throw /Unexpected native host/.test(String(error.stderr))
      ? new Error(`El registro de ${browser} apunta a otra copia de Browsen, así que no se ha tocado. Vuelve a registrar el puente y repite la actualización.`, { cause: foreign })
      : new Error(`Windows no ha dejado cambiar el registro de ${browser}.`); });
};

async function atomic(path: string, data: unknown) {
  const tmp = path + '.update-tmp';
  await rm(tmp, { force: true });
  try {
    await writeFile(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true });
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }); }
}

function check(data: Buffer, expected: string) {
  if (createHash('sha256').update(data).digest('hex') !== expected) throw new Error('SHA-256 del kit incorrecto.');
}

async function stageFile(base: string, file: string, data: Buffer) {
  const dest = join(base, file);
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
  await writeFile(dest, data, { flag: 'wx', mode: 0o600, flush: true });
}

// The independent pin authenticates kit.json, including the exact version and every copied byte.
async function stageDirectory(kit: string, pin: string, target?: string, extension?: string) {
  const raw = await readFile(join(kit, 'kit.json'));
  check(raw, digest.parse(pin));
  const { files, version } = kitSchema.parse(JSON.parse(raw.toString()));
  for (const required of ['extension/manifest.json', ...['bridge.exe', 'browsen-host.exe', 'node.exe',
    'dist/index.js', 'dist/transport.js', 'dist/host-main.js', 'package.json'].map(file => 'native-host/' + file)]) {
    if (!Object.hasOwn(files, required)) throw new Error('Kit incompleto: ' + required);
  }
  for (const [file, hash] of Object.entries(files)) {
    const [kind, ...parts] = file.split('/');
    if (kind === 'native-host' && browsers.some(browser => parts.join('/').toLowerCase() === browser + '.json')) throw new Error('El kit no puede registrar navegadores.');
    if (parts.some(part => part.endsWith('.') || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) throw new Error('Ruta de kit inválida.');
    const data = await readFile(join(kit, file));
    check(data, hash);
    if (file === 'extension/manifest.json') {
      z.object({ version: z.literal(version), manifest_version: z.literal(3) }).parse(JSON.parse(data.toString()));
    }
    const base = kind === 'extension' ? extension : target;
    if (base) await stageFile(base, parts.join('/'), data);
  }
  return version;
}

async function prepareZip(archive: string, pin: string) {
  if (process.platform !== 'win32') throw new Error('Este formato de actualización requiere Windows.');
  const files = await readKit(archive, pin);
  const host = 'node_modules/@browsen/native-host/';
  const core = 'node_modules/@browsen/core-protocol/';
  const chrome = 'extensions/chrome/';
  for (const required of [host + 'dist/transport.js', core + 'dist/index.js', core + 'package.json',
    'node_modules/zod/package.json', 'node_modules/zod/index.js']) {
    if (!files.get(required)?.length) throw new Error('Kit incompleto: ' + required);
  }
  z.object({ version: z.string().regex(/^\d+(?:\.\d+){0,3}$/), manifest_version: z.literal(3) })
    .parse(JSON.parse(files.get(chrome + 'manifest.json')!.toString()));
  const { version } = JSON.parse(files.get('manifest.json')!.toString()) as { version: string };

  // Match copyRuntime's Windows layout without importing or executing code from the archive.
  return async (target?: string, extension?: string) => {
    if (target && extension) {
      const helper = files.get(host + 'bridge.exe')!;
      await stageFile(target, 'bridge.exe', helper);
      await stageFile(target, 'browsen-host.exe', helper);
      await stageFile(target, 'node.exe', files.get('node.exe')!);
      await stageFile(target, 'package.json', Buffer.from('{"type":"module"}\n'));
      for (const [file, data] of files) {
        if (file.startsWith(host + 'dist/')) await stageFile(target, file.slice(host.length), data);
        else if (file.startsWith(core + 'dist/') || file === core + 'package.json' || file.startsWith('node_modules/zod/')) {
          await stageFile(target, file, data);
        } else if (file.startsWith(chrome)) await stageFile(extension, file.slice(chrome.length), data);
      }
    }
    return version;
  };
}

async function drain(root: string) {
  const path = join(root, 'bridge.lock');
  for (let i = 0; await exists(path); i++) {
    if (i >= 50) throw new Error('Cierra el puente de Browsen cuando terminen las operaciones y vuelve a intentarlo.');
    await delay(100);
  }
}

export async function update(options: Options) {
  const { root, offline, sha256, resume, dryRun, register = registerWindows } = options;
  if (resume && (offline || dryRun || sha256)) throw new Error('Usa update --resume sin kit ni simulación.');
  if (!resume && (!offline || !sha256)) throw new Error('Usa update --offline <kit.zip o directorio> --sha256 <SHA-256 verificado del ZIP o de kit.json>.');
  // Windows writes the sum in capitals.
  const pin = sha256?.trim().toLowerCase();
  if (pin && !digest.safeParse(pin).success) throw new Error('La suma SHA-256 no es válida: son 64 cifras y letras de la A a la F.');
  const source = offline ? await stat(offline).catch(() => { throw new Error(`No se encuentra el kit: ${offline}`); }) : undefined;
  if (source && !source.isDirectory() && !source.isFile()) throw new Error('El kit debe ser un ZIP o un directorio.');
  const zip = source?.isFile();
  const stage = zip ? await prepareZip(offline!, pin!) :
    (target?: string, extension?: string) => stageDirectory(offline!, pin!, target, extension);
  if (dryRun) return { state: 'dry-run', version: await stage() };
  const host = join(root, 'native-host');
  const active = join(host, 'active.json');
  const journal = join(host, 'update.json');
  const stable = join(root, 'extension');
  const readJson = async (path: string, advice: string) => {
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch { throw new Error(`No se puede leer ${path}. ${advice}`); }
  };
  const readActive = () => readJson(active, 'Vuelve a instalar el programa local, como en el paso 3 del README.');
  const installedVersion = async () => String((await readActive()).version ?? '');
  const current = async () => release.parse((await readActive()).release);
  const lock: Lock = options.lock ?? (await import(pathToFileURL(join(host, await current(), 'dist', 'transport.js')).href)).withLockOperation;
  return lock(join(host, 'install.lock'), async () => {
    const previous = await current();
    const pending = await exists(journal);
    if (pending && !resume) throw new Error('Recupera primero con browsen update --resume.');
    if (!pending && resume) return { state: 'idle' };
    const j: Journal = pending ? journalSchema.parse(await readJson(journal, 'Es el apunte de una actualización a medias: bórralo y repite la actualización.')) : {
      previous, next: 'release-' + randomBytes(16).toString('hex'), registered: [], step: 'prepare',
    };
    if (j.previous.toLowerCase() === j.next.toLowerCase()) throw new Error('El host activo ha cambiado.');
    // The bridge was installed again after the failed update: only the leftovers go, the new one stays.
    const replaced = ![j.previous, j.next].includes(previous);
    const old = join(host, j.previous);
    const next = join(host, j.next);
    const backup = join(root, j.next + '.previous');
    const staged = join(root, j.next + '.extension');
    const pointer = join(host, j.next + '.previous');
    const swap = (browser: Browser, rollback = false) => {
      const file = browser + '.json';
      return register(browser, join(rollback ? next : old, file), join(rollback ? old : next, file));
    };
    const rollback = async () => {
      if (await current() === j.next) await rename(pointer, active);
      if (await exists(backup)) {
        if (await exists(stable)) await rename(stable, staged);
        await rename(backup, stable);
      } else if (j.first && await exists(stable)) await rename(stable, staged);
      if (!replaced && steps.indexOf(j.step) >= steps.indexOf('manifests')) {
        // Found by the tester on 2026-12-25: a browser that points at another copy was never ours to put back, and stopping here blocked every later update.
        for (const browser of j.registered) await swap(browser, true).catch(error => { if (!(error instanceof Error && error.cause === foreign)) throw error; });
      }
      await rm(pointer, { force: true });
      await rm(staged, { recursive: true, force: true });
      await rm(next, { recursive: true, force: true });
      await unlink(journal);
    };
    const transition = async (step: Step, action: () => Promise<void>) => {
      j.step = step;
      await atomic(journal, j);
      await action();
      options.after?.(step);
    };
    const exclusive = async <T>(action: () => Promise<T>) => {
      if (resume) await drain(root);
      return lock(join(root, 'bridge.lock.op'), async () => {
        if (await exists(join(root, 'bridge.lock'))) throw new Error('El puente se ha reiniciado.');
        return action();
      });
    };
    if (resume) {
      await exclusive(rollback);
      return { state: 'rolled-back' };
    }
    if (zip && await exists(join(host, 'activation.json'))) throw new Error('Hay una activación del instalador pendiente.');
    if (zip && await exists(join(old, 'runtime.json'))) throw new Error('La actualización ZIP no admite instalaciones por canal.');
    // Builds from source load the extension from their own folder, so the first update creates the stable one.
    if (!await exists(stable)) j.first = true;
    else if (!(await lstat(stable)).isDirectory()) throw new Error('La carpeta estable de la extensión no es una carpeta.');
    let version = '';
    const before = await installedVersion();
    try {
      await transition('prepare', async () => {
        await mkdir(next);
        await mkdir(staged);
        await link(active, pointer);
        version = await stage(next, staged);
        const ownership = join(old, 'ownership.json');
        if (await exists(ownership)) await stageFile(next, 'ownership.json', await readFile(ownership));
        for (const browser of browsers) {
          const file = browser + '.json';
          if (!await exists(join(old, file))) continue;
          const manifest = JSON.parse(await readFile(join(old, file), 'utf8'));
          await writeFile(join(next, file), JSON.stringify({ ...manifest, path: join(next, 'browsen-host.exe') }),
            { flag: 'wx', mode: 0o600, flush: true });
          j.registered.push(browser);
        }
        if (!j.registered.length) throw new Error('No hay navegadores registrados.');
      });
      await transition('drain', () => drain(root));
    } catch (error) {
      if (await exists(journal)) await rollback();
      throw error;
    }
    return exclusive(async () => {
      try {
        await transition('manifests', async () => {
          for (const browser of j.registered) await swap(browser);
        });
        await transition('save-extension', async () => { if (!j.first) await rename(stable, backup); });
        await transition('publish-extension', () => rename(staged, stable));
        await transition('active', () => atomic(active, { release: j.next, version }));
        await unlink(journal);
      } catch (error) {
        await rollback();
        throw error;
      }
      await rm(pointer, { force: true }).catch(() => undefined);
      // The version just replaced stays, in case a browser still has it open. Each one before it is 90 MB nobody uses.
      const stale = [...(await readdir(host)).map(name => join(host, name)), ...(await readdir(root)).map(name => join(root, name))]
        .filter(path => /[\\/]release-[a-f0-9]{32}(?:\.previous)?$/.test(path) && ![old, next, backup].includes(path));
      await Promise.all(stale.map(async path => {
        // A browser registered apart still points at its own version.
        for (const browser of browsers) if (!j.registered.includes(browser) && await exists(join(path, browser + '.json'))) return;
        await rm(path, { recursive: true, force: true });
      })).catch(() => undefined);
      return { state: 'updated', version, ...(before.localeCompare(version, 'en', { numeric: true }) > 0 && { olderThan: before }), ...(j.first && { loadExtension: stable }) };
    });
  });
}

export async function main(args: string[]) {
  try {
    const { values } = parseArgs({ args, options: {
      offline: { type: 'string' }, sha256: { type: 'string' }, 'dry-run': { type: 'boolean' },
      json: { type: 'boolean' }, resume: { type: 'boolean' },
    } });
    if (!process.env.LOCALAPPDATA) throw new Error('browsen update solo funciona en Windows. En macOS y Linux, actualiza la copia del repositorio y vuelve a compilar.');
    const result = await update({ root: join(process.env.LOCALAPPDATA, 'Browsen'), offline: values.offline,
      sha256: values.sha256 ?? (values.resume ? undefined : process.env.BROWSEN_KIT_SHA256),
      dryRun: values['dry-run'], resume: values.resume });
    console.log(values.json ? JSON.stringify({ ok: true, ...result }) : `Browsen · ${result.state} ${'version' in result ? result.version : ''}` + ('olderThan' in result ? `\nOjo: es más antigua que la que tenías, la ${result.olderThan}.` : '') + ('loadExtension' in result ? `\nCarga la extensión una vez desde ${result.loadExtension} en la página de extensiones del navegador. Tendrá un identificador nuevo: cópialo y registra con él el programa local, como en el paso 3 de la instalación del README. Hasta entonces no conectará.` : ''));
  } catch (error) {
    if (!args.includes('--json')) throw error;
    console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'Error de actualización' }));
    process.exitCode = 1;
  }
}
