import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { discoverProfiles } from '../../native-host/dist/profile-discovery.js';
import { installedHost, pairProfile } from './bridge.js';
import { clientSchema, configuration, configureClient } from './init.js';

const string = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const extensionId = z.string().regex(/^[a-p]{32}$/, 'Identificador no válido en --extension-id: son 32 letras de la a a la p.');
const bundled = fileURLToPath(new URL('../../browser-extension/dist/chrome', import.meta.url));

export async function setup(args: string[]) {
  const { values } = parseArgs({ args, options: {
    browser: string, client: string, config: string, source: string, profile: string,
    'user-data-dir': string, 'state-dir': string, 'extension-id': string,
    mode: { type: 'string', default: 'strict_read' }, 'dry-run': flag, json: flag, resume: flag, code: string,
  } });
  const browsers = [...new Set(z.array(z.enum(['chrome', 'brave'], 'Navegador no válido en --browser: usa chrome, brave o los dos separados por una coma.')).parse((values.browser ?? 'chrome').split(',')))];
  const manual = extensionId.optional().parse(values['extension-id']);
  const chosen = clientSchema.optional().safeParse(values.client === 'claude' ? 'claude-code' : values.client);
  if (!chosen.success) throw new Error(`Cliente no válido en --client: usa ${clientSchema.options.join(', ')}.`);
  const client = chosen.data;
  const dryRun = !!values['dry-run'];
  const interactive = z.enum(['strict_read', 'interactive'], 'Modo no válido en --mode: usa strict_read o interactive.').parse(values.mode) === 'interactive';
  const root = values['user-data-dir'];
  const profile = values.profile;
  if (profile !== undefined && (!profile.trim() || /[/\\]/.test(profile) || /^\.{1,2}$/.test(profile))) {
    throw new Error('--profile lleva el nombre de la carpeta del perfil, por ejemplo Default, sin barras.');
  }
  if (values.code !== undefined && (!values.resume || browsers.length !== 1)) {
    throw new Error('--code va junto a --resume y con un solo navegador.');
  }
  if (root !== undefined && !root.trim()) throw new Error('--user-data-dir está vacío: escribe la carpeta de datos del navegador.');
  const source = values.source ?? bundled;
  const folder = await realpath(source).catch(() => { throw new Error(`No existe la carpeta de la extensión: ${source}`); });
  const manifest = await readFile(join(folder, 'manifest.json'), 'utf8')
    .catch(() => { throw new Error(`En esa carpeta no está la extensión, falta manifest.json: ${folder}`); });
  if (root) await realpath(root).catch(() => { throw new Error(`No existe la carpeta de --user-data-dir: ${root}`); });
  const { version } = z.object({ version: z.string().min(1), manifest_version: z.literal(3) })
    .parse(JSON.parse(manifest));
  const stages: Array<{ stage: string; status: string; nextAction: string | null; [key: string]: unknown }> = [
    { stage: 'source', status: 'ready', folder, version, nextAction: null },
  ];
  for (const browser of browsers) {
    // Supplying a root explicitly opts into reading that directory. Never infer a live profile.
    const candidates = root ? await discoverProfiles({
      root: browsers.length > 1 ? join(root, browser) : root, consent: true,
      extension: folder, version, ...(profile && { profile }),
    }) : [];
    const selected = candidates.length === 1 ? candidates[0] : undefined;
    if (candidates.length > 1 || (selected && selected.ids.length > 1 && !manual)) {
      stages.push({ stage: 'selection', browser, status: 'required', candidates,
        nextAction: selected ? 'Choose --extension-id from candidates.' : 'Choose --profile from candidates.' });
      continue;
    }
    if (manual && selected && !selected.ids.includes(manual)) {
      throw new Error('Ese --extension-id no es el de una extensión activa en el perfil elegido.');
    }
    const id = selected ? manual ?? selected.ids[0] : undefined;
    if (!selected || !id) {
      if (values.code !== undefined) throw new Error('No se puede confirmar: en ese perfil no está cargada la extensión. Revisa --user-data-dir y --profile.');
      stages.push({ stage: 'load', browser, profile, folder, status: 'required', ...(root && { searched: root }),
        nextAction: `Load unpacked ${folder} at ${browser}://extensions in the selected profile, then run setup --resume with --user-data-dir and --profile.` });
      continue;
    }
    const state = resolve(values['state-dir'] ?? join(homedir(), '.browsen', 'pairing'));
    const result = await pairProfile(state, browser, selected.folder, id, dryRun, values.code);
    stages.push({ stage: 'pair', browser, profile: selected.profile, extensionId: id, state, ...result,
      nextAction: result.status === 'confirm'
        ? `Confirm the challenge in the ${browser} popup for ${selected.profile}, then repeat setup for that browser and profile with --resume --code <code>.`
        : null });
  }
  if (client) {
    const file = resolve(values.config ?? configuration(client).file);
    const patch: unknown[] = [];
    const options = { client, file, interactive, print: (line: string) => patch.push(JSON.parse(line)) };
    const plan = await configureClient({ ...options, dryRun: true });
    const status = plan === 'unchanged' || dryRun ? plan : await configureClient({ ...options, print: () => {} });
    stages.push({ stage: 'client', client, file, status, patch: patch.flat(), nextAction: null });
  }
  return { dryRun, stages, nextAction: stages.find(stage => stage.nextAction)?.nextAction ?? null };
}

/** What a person reads without --json: what is done, and the one thing left to do. */
function describe(stage: { stage: string; status: string; browser?: string; profile?: string; searched?: string; folder?: string; file?: string; challenge?: string | null;
  candidates?: { profile: string; ids: string[] }[] }, dryRun: boolean): string {
  const { browser, profile } = stage;
  if (stage.stage === 'source') return `Listo: extensión encontrada en ${stage.folder}`;
  if (stage.stage === 'selection') {
    return [`Falta elegir en ${browser}. Repite la orden con --profile o --extension-id de esta lista:`,
      ...(stage.candidates ?? []).map(item => `  ${item.profile}  ${item.ids.join(', ')}`)].join('\n');
  }
  if (stage.stage === 'load') {
    if (stage.searched) {
      return `En ${stage.searched}${profile ? `, perfil ${profile},` : ''} no está cargada la extensión de esta carpeta:\n  ${stage.folder}\n`
        + `Cárgala desde ${browser}://extensions en ese perfil, o revisa --user-data-dir y --profile, y repite la orden.`;
    }
    return `Falta cargar la extensión. Abre ${browser}://extensions, activa el modo de desarrollador, pulsa «Cargar descomprimida» y elige:\n  ${stage.folder}\n`
      + 'Después repite la orden con --resume, con --user-data-dir y la carpeta de datos del navegador, y con --profile y la carpeta del perfil. Las dos salen en '
      + `${browser}://version, en «Ruta del perfil»: el perfil es la última parte y los datos, todo lo de antes.`;
  }
  if (stage.stage === 'pair') {
    if (stage.status === 'confirm' && dryRun) return `Faltaría confirmar en ${browser}, perfil ${profile}.`;
    return stage.status === 'confirm'
      ? `Falta confirmar en ${browser}, perfil ${profile}: abre el menú de Browsen, «Más ajustes», «Emparejar este perfil con Browsen» y pega esto:\n  ${stage.challenge}\nDespués repite la orden con --resume --code y el código que te dé.`
      : `${dryRun ? 'Se emparejaría' : 'Listo'}: ${browser}, perfil ${profile}`;
  }
  return `${dryRun ? 'Se cambiaría' : 'Listo'}: configuración del asistente en ${stage.file}`;
}

export async function main(args: string[]) {
  try {
    const result = await setup(args);
    if (args.includes('--json')) console.log(JSON.stringify(result));
    else {
      if (result.dryRun) console.log('Simulación: no se cambia nada.');
      for (const stage of result.stages) console.log(describe(stage as Parameters<typeof describe>[0], result.dryRun));
      if (!result.dryRun) await installedHost().catch(() => console.log('Falta registrar el puente de Browsen en este equipo: es el paso 3 de la instalación del README. Sin él, el navegador no conecta.'));
    }
  } catch (caught) {
    const error = caught instanceof z.ZodError ? new Error(caught.issues[0]?.message) : caught;
    if (!args.includes('--json')) throw error;
    console.log(JSON.stringify({ error: error instanceof Error ? error.message : 'Setup failed.', nextAction: 'Check setup arguments and local files.' }));
    process.exitCode = 1;
  }
}
