import { createHash, randomBytes, randomInt } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { scrubText } from './data/scrub.js';
import { daemonDataRoot } from './site-policy.js';
import { sanitizeOutput } from './security/log-sanitizer.js';

const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const imageName = /^\d{9}-\d{12,13}-(before|after)\.webp$/;
const errorCode = /^[A-Z][A-Z_0-9]{0,63}$/;
const fields = z.object({
  time: z.string().regex(/^\d{2}:\d{2}:\d{2}\.\d{3}$/),
  tool: z.string(),
  browser: z.string().nullable(),
  origin: z.string().nullable(),
  summary: z.string(),
  outcome: z.union([z.literal('ok'), z.string().regex(errorCode)]),
  durationMs: z.number().int().nonnegative(),
  // A sensitive action: who let it through. "pending": it still waits for the person.
  approved: z.enum(['user', 'site', 'level', 'schedule', 'other']).optional(),
  pending: z.boolean().optional(),
  // Tells one address from another without writing it down.
  page: z.string().regex(/^[0-9a-f]{12}$/).optional(),
});
const evidenceFiles = z.object({
  before: z.string().regex(imageName).optional(), after: z.string().regex(imageName).optional(),
});
const entrySchema = fields.extend({ evidence: z.array(evidenceFiles).optional() });
type Entry = z.infer<typeof entrySchema>;
type EvidenceFiles = z.infer<typeof evidenceFiles>;
type Evidence = { before?: Buffer; after?: Buffer };
export interface Activity {
  origin?: string | undefined;
  browser?: string | undefined;
  steps?: unknown[];
  evidence: Evidence[];
  /** The step whose approval the user has open. Nothing of that step has run. */
  asking?: number | undefined;
}

function object(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The words of a page never close the quotes they stand in.
const short = (raw: string, text = raw.replace(/[«»]/g, '"')) => text.length > 60 ? text.slice(0, 59).trimEnd() + '…' : text;
const browsers = new Set(['chrome', 'brave', 'edge', 'opera', 'vivaldi', 'firefox']);

export function activityOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' || url.protocol === 'http:') return sanitizeOutput(url.origin);
  } catch { /* No web origin. */ }
}

export function localLogDay(date = new Date()): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(value => String(value).padStart(2, '0')).join('-');
}

function oldestDay(now: Date): string {
  const date = new Date(now);
  date.setDate(date.getDate() - 90);
  return localLogDay(date);
}

function validDay(day: string): boolean {
  return dayPattern.test(day) && new Date(day).toJSON()?.slice(0, 10) === day;
}

function safeCode(value: unknown): string {
  const code = typeof value === 'string' ? value.split(':', 1)[0] : undefined;
  return code && errorCode.test(code) ? code : 'EXEC_FAILED';
}

const toolLabels: Record<string, string> = {
  browsen_viewer: 'Desde el visor',
  browsen_tabs: 'Listar pestañas', browsen_spaces: 'Listar espacios', browsen_tree: 'Leer elementos',
  browsen_read: 'Leer página', browsen_timings: 'Consultar tiempos de carga', browsen_screenshot: 'Hacer una captura',
  browsen_diagnostics: 'Consultar diagnóstico', browsen_snapshot: 'Leer el estado de la página',
  browsen_state_peek: 'Leer datos de la página', browsen_extract_table: 'Extraer tabla',
  browsen_extract_fields: 'Extraer campos', browsen_query: 'Consultar tabla', browsen_page_cursor: 'Pasar página de la tabla',
  browsen_reconcile_preview: 'Comparar tablas', browsen_wait_settled: 'Esperar a la página', browsen_open: 'Abrir página',
  browsen_run: 'Ejecutar pasos', browsen_space_close: 'Cerrar espacio', browsen_tab_close: 'Cerrar pestaña',
  browsen_act: 'Ejecutar paso', browsen_batch_act: 'Ejecutar varios pasos', browsen_fetch_in_session: 'Consultar la web',
  browsen_handover: 'Pedir intervención', browsen_download_watch: 'Esperar una descarga',
  browsen_upload_local: 'Subir archivos', browsen_recipe_run: 'Ejecutar receta',
  browsen_collect: 'Recoger lista', browsen_network: 'Leer red capturada', browsen_accessibility: 'Revisar accesibilidad',
  browsen_webmcp: 'Usar herramienta de la web', browsen_storage: 'Leer almacenamiento del sitio',
  'tab.run': 'Ejecutar pasos', panic: 'Parar ya', resume: 'Reanudar Browsen',
};
/** A step of a plan ("click Enviar") in the words the person reads. */
export const spokenStep = (step: string): string => {
  const [kind = '', ...name] = step.split(' ');
  const label = kind === 'open' ? 'Abrir la página' : Object.hasOwn(stepLabels, kind) ? stepLabels[kind]! : 'Otro paso';
  return name.length ? `${label} «${name.join(' ')}»` : label;
};

const stepLabels: Record<string, string> = {
  click: 'Pulsar', fill: 'Rellenar un campo', select: 'Elegir en una lista', choose: 'Elegir', press: 'Pulsar una tecla',
  goto: 'Ir a otra página', wait: 'Esperar', scroll: 'Desplazar', check: 'Marcar una casilla', uncheck: 'Desmarcar una casilla',
  tree: 'Leer elementos', drag: 'Arrastrar', hover: 'Situar el puntero', download: 'Descargar',
  read: 'Leer', back: 'Retroceder', forward: 'Avanzar', reload: 'Recargar', type: 'Escribir', pdf: 'Guardar PDF',
};

function describeStep(value: unknown, result: unknown): string {
  const step = object(value);
  const kind = typeof step.do === 'string' ? step.do : '';
  const label = Object.hasOwn(stepLabels, kind) ? stepLabels[kind] : 'Otro paso';
  // Secret steps are only named by the daemon's own summary, never by their value or its length.
  const secret = object(step.__daemon).log;
  if (typeof secret === 'string' && /^(?:(?:Guardar clave|Escribir la clave) [A-Z_][A-Z0-9_]{0,63}|(?:Rellenar|Repetir) contraseña nueva)$/.test(secret)) {
    return secret;
  }
  // Found by the tester on 2026-12-17: typed text and mouse button steps showed as "Otro paso".
  if (kind === 'mouse') return `${step.action === 'up' ? 'Soltar' : 'Mantener pulsado'} el botón del ratón`;
  // Found by the tester on 2026-12-24: a purchase read the same as any other click. Only sensitive actions say their button.
  const { delicate, label: button } = object(result);
  const name = delicate === true && typeof button === 'string' && button.trim() ? ` «${short(scrubText(button.trim()))}»` : '';
  return `${label}${name}`;
}

/** "Rellenar un campo" five times in a row reads as "Rellenar un campo (5 veces)". */
function describeSteps(steps: unknown[], results: unknown[]): string {
  const runs: { text: string; times: number }[] = [];
  for (const [index, step] of steps.entries()) {
    const text = describeStep(step, results[index]), last = runs.at(-1);
    if (last?.text === text) last.times++;
    else runs.push({ text, times: 1 });
  }
  const words = runs.slice(0, 8).map(({ text, times }) => times > 1 ? `${text} (${times} veces)` : text).join(', ');
  return runs.length > 8 ? `${words} y ${runs.slice(8).reduce((sum, run) => sum + run.times, 0)} pasos más` : words;
}

function describe(tool: string, input: unknown, activity: Activity, scheduled: boolean, results: unknown[]): string {
  const args = object(input);
  if (tool === 'browsen_collect') {
    const items = typeof args.items === 'number' ? args.items : 0;
    const partial = args.status !== 'done' || args.endReason === 'limit' || args.endReason === 'minutes';
    return `Recoger lista (${items} ${items === 1 ? 'elemento' : 'elementos'}${partial ? ', sin terminar' : ''})`;
  }
  if (tool === 'browsen_recipe_run') {
    if (typeof args.row === 'number') return `Ejecutar elemento de receta #${args.row}`;
    if (args.dryRun === true) return 'Preparar lote de receta';
    if (typeof args.planId === 'string') return 'Ejecutar lote de receta';
    if (typeof args.jobId === 'string') return args.report === true ? 'Consultar informe de receta' : 'Consultar lote de receta';
    if (scheduled) return `Ejecutar receta programada${typeof args.name === 'string' ? ` «${args.name}»` : ''}`;
    if (args.record === 'start') return 'Iniciar grabación de receta';
    if (args.record === 'stop') return 'Guardar grabación de receta';
    if (args.action === 'add') return 'Programar receta';
    if (args.action === 'list') return 'Listar recetas programadas';
    if (args.action === 'remove') return 'Quitar receta programada';
    if (typeof args.recipeId !== 'string' && !args.recipe) return 'Listar recetas';
  }
  // Found by the tester on 2026-12-17: these showed as "Herramienta desconocida". Site tool names stay out.
  if (tool === 'browsen_webmcp' && args.action === 'list') return 'Listar herramientas de la web';
  if (tool === 'browsen_viewer') return `Desde el visor: ${viewerActions[String(args.action)] ?? 'otra acción'}`;
  if (tool === 'browsen_storage') {
    const storage: Record<string, string> = { list: 'Listar sesiones guardadas', save: 'Guardar sesión del sitio',
      restore: 'Restaurar sesión del sitio', delete: 'Borrar sesión guardada' };
    if (typeof args.action === 'string' && Object.hasOwn(storage, args.action)) return storage[args.action]!;
  }
  const known = (Object.hasOwn(toolLabels, tool) && toolLabels[tool]) || 'Herramienta desconocida';
  // A name the person gave it. The code of a recording without a name says nothing.
  const label = tool === 'browsen_recipe_run' && typeof args.recipeId === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(args.recipeId) && !/^recording-/.test(args.recipeId) ? `${known} «${args.recipeId}»` : known;
  const steps = activity.steps ?? (Array.isArray(args.steps) ? args.steps : args.step ? [args.step] : []);
  const detail = describeSteps(steps, results);
  return detail ? `${label} · ${detail}` : label;
}

function webp(value: unknown): Buffer | undefined {
  const { mimeType, data } = object(value);
  if (mimeType !== 'image/webp' || typeof data !== 'string' || data.length > 900_000) return;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') === data && bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP') return bytes;
}

export function collectEvidence(value: unknown, activity: Activity): void {
  const results = object(value).results;
  if (!Array.isArray(results)) return;
  for (const result of results) {
    const step = object(result);
    if (step.delicate !== true) continue;
    const evidence = object(step.evidence);
    const before = webp(evidence.before);
    const after = webp(evidence.after);
    if (before || after) activity.evidence.push({ ...(before && { before }), ...(after && { after }) });
  }
}

export const logQuerySchema = z.strictObject({ before: z.int().nonnegative().optional(), q: z.string().max(100).optional(), only: z.enum(['delicate', 'failed']).optional(), lang: z.literal('en').optional() });
type LogQuery = z.output<typeof logQuerySchema>;
// What the log page writes on each row, so the search finds what people read there.
const outcomeWords: [RegExp, string][] = [
  [/NEEDS_USER/, 'necesita tu ayuda'], [/TAB_NOT_AUTHORIZED/, 'la pestaña ya no era del agente'],
  [/SITE_BLOCKED/, 'sitio bloqueado'],
  [/DENIED|NOT_ALLOWED|NOT_AUTHORIZED/, 'permiso denegado'], [/DEADLINE|TIMEOUT|NOT_FINISHED/, 'se agotó el tiempo'],
  [/PANIC|CANCELLED|MODE_REVOKED/, 'detenido'], [/DIALOG/, 'la página mostraba un aviso'],
  [/NO_MATCH|STALE|REF_UNKNOWN/, 'no encontró el elemento'], [/TAB_DISCONNECTED/, 'se cortó el control de la pestaña desde el navegador'],
  [/SCHEDULE_INTERRUPTED/, 'se cortó a mitad; mira en la web si llegó a hacerse'],
  [/SCHEDULE_MISSED/, 'no se hizo: Browsen no estaba en marcha a su hora'],
  [/CONNECTED/, 'el navegador no estaba conectado'],
];
const approvedWords = { user: 'lo permitiste tú', site: 'por el permiso del sitio', level: 'sin preguntar, por tu nivel', schedule: 'tarea programada que aprobaste', other: '' };
export const shownOutcome = ({ outcome, approved }: Entry) => `${outcome === 'ok' ? '' : outcomeWords.find(([codes]) => codes.test(outcome))?.[1] ?? 'no completado'} ${approved ? approvedWords[approved] : ''}`;
// Found by the tester on 2026-12-24: with the browser in English the log came out half in Spanish and "click" found nothing. The file keeps one
// language and the page asks for the other. The words inside « » are names from the site or the person and stay.
const english: Record<string, string> = {
  'Listar pestañas': 'List tabs', 'Listar espacios': 'List spaces', 'Leer elementos': 'Read elements', 'Leer página': 'Read page',
  'Consultar tiempos de carga': 'Check load times', 'Hacer una captura': 'Take a screenshot', 'Consultar diagnóstico': 'Check diagnostics',
  'Leer el estado de la página': 'Read the page state', 'Leer datos de la página': 'Read page data', 'Extraer tabla': 'Extract table',
  'Extraer campos': 'Extract fields', 'Consultar tabla': 'Query table', 'Pasar página de la tabla': 'Next page of the table',
  'Comparar tablas': 'Compare tables', 'Esperar a la página': 'Wait for the page', 'Abrir página': 'Open page', 'Abrir la página': 'Open the page',
  'Ejecutar pasos': 'Run steps', 'Cerrar espacio': 'Close space', 'Cerrar pestaña': 'Close tab', 'Ejecutar paso': 'Run step',
  'Ejecutar varios pasos': 'Run several steps', 'Consultar la web': 'Query the site', 'Pedir intervención': 'Ask for your help',
  'Esperar una descarga': 'Wait for a download', 'Subir archivos': 'Upload files', 'Ejecutar receta': 'Run recipe', 'Recoger lista': 'Collect list',
  'Leer red capturada': 'Read captured network', 'Revisar accesibilidad': 'Check accessibility', 'Usar herramienta de la web': 'Use a site tool',
  'Leer almacenamiento del sitio': 'Read site storage', 'Parar ya': 'Stop now', 'Reanudar Browsen': 'Resume Browsen',
  'Pulsar': 'Click', 'Rellenar un campo': 'Fill a field', 'Rellenar': 'Fill', 'Elegir en una lista': 'Choose in a list', 'Elegir': 'Choose', 'Pulsar una tecla': 'Press a key', 'Pulsar tecla': 'Press key',
  'Ir a otra página': 'Go to another page', 'Esperar': 'Wait', 'Desplazar': 'Scroll', 'Marcar una casilla': 'Check a box', 'Desmarcar una casilla': 'Uncheck a box',
  'Arrastrar': 'Drag', 'Situar el puntero': 'Move the pointer', 'Descargar': 'Download', 'Leer': 'Read', 'Retroceder': 'Go back', 'Avanzar': 'Go forward',
  'Recargar': 'Reload', 'Escribir': 'Type', 'Guardar PDF': 'Save PDF', 'Otro paso': 'Another step', 'Guardar clave': 'Save key', 'Escribir la clave': 'Type the key',
  'Rellenar contraseña nueva': 'Fill a new password', 'Repetir contraseña nueva': 'Repeat the new password',
  'Mantener pulsado el botón del ratón': 'Hold the mouse button', 'Soltar el botón del ratón': 'Release the mouse button',
  'Ejecutar elemento de receta': 'Run recipe item', 'Preparar lote de receta': 'Prepare recipe batch', 'Ejecutar lote de receta': 'Run recipe batch',
  'Consultar informe de receta': 'Check recipe report', 'Consultar lote de receta': 'Check recipe batch', 'Ejecutar receta programada': 'Run scheduled recipe',
  'Iniciar grabación de receta': 'Start recording a recipe', 'Guardar grabación de receta': 'Save the recorded recipe', 'Programar receta': 'Schedule recipe',
  'Listar recetas programadas': 'List scheduled recipes', 'Quitar receta programada': 'Remove scheduled recipe', 'Listar recetas': 'List recipes',
  'Listar herramientas de la web': 'List site tools', 'Listar sesiones guardadas': 'List saved sessions', 'Guardar sesión del sitio': 'Save site session',
  'Restaurar sesión del sitio': 'Restore site session', 'Borrar sesión guardada': 'Delete saved session', 'Herramienta desconocida': 'Unknown tool',
  'Desde el visor': 'From the viewer', 'abrir pestaña': 'open tab', 'cerrar pestaña': 'close tab', 'traer al frente': 'bring to front', 'retroceder': 'go back', 'avanzar': 'go forward',
  'recargar': 'reload', 'detener la carga': 'stop loading', 'ir a otra página': 'go to another page', 'usar la página': 'use the page', 'responder a un aviso': 'answer a dialog', 'otra acción': 'another action',
  'elementos': 'items', 'elemento': 'item', 'sin terminar': 'not finished', 'veces': 'times', 'caracteres': 'characters', 'carácter': 'character', 'pasos más': 'more steps', 'y': 'and',
  'necesita tu ayuda': 'needs your help', 'la pestaña ya no era del agente': 'the tab no longer belonged to the agent', 'sitio bloqueado': 'blocked site', 'permiso denegado': 'permission denied',
  'se agotó el tiempo': 'timed out', 'detenido': 'stopped', 'la página mostraba un aviso': 'the page was showing a dialog', 'no encontró el elemento': 'element not found',
  'se cortó el control de la pestaña desde el navegador': 'tab control was cut from the browser', 'se cortó a mitad; mira en la web si llegó a hacerse': 'cut off halfway; check on the site whether it was done', 'no se hizo: Browsen no estaba en marcha a su hora': 'not done: Browsen was not running at its time',
  'el navegador no estaba conectado': 'browser not connected', 'no completado': 'not completed',
  'lo permitiste tú': 'you allowed it', 'por el permiso del sitio': 'by the site permission', 'sin preguntar, por tu nivel': 'without asking, by your level', 'tarea programada que aprobaste': 'scheduled task you approved',
};
const phrases = new RegExp(`(?<!\\p{L})(?:${Object.keys(english).sort((a, b) => b.length - a.length).join('|')})(?!\\p{L})`, 'gu');
const inEnglish = (text: string) => text.split(/(«[^»]*»)/).map((part, index) => index % 2 ? `“${part.slice(1, -1)}”` : part.replace(phrases, found => english[found]!)).join('');
const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const viewerActions: Record<string, string> = { new: 'abrir pestaña', close: 'cerrar pestaña', front: 'traer al frente', back: 'retroceder', forward: 'avanzar',
  reload: 'recargar', stop: 'detener la carga', goto: 'ir a otra página', input: 'usar la página', dialog: 'responder a un aviso' };

export class ActivityLog {
  #prunedDay?: string;
  // New in each process and never saved: nobody can check from the file whether an address was visited.
  readonly #salt = randomBytes(16);
  readonly #cache = new Map<string, { mtimeMs: number; size: number; entries: Entry[] }>();

  #page(input: unknown): string | undefined {
    const args = object(input);
    const urls = [args, ...(Array.isArray(args.steps) ? args.steps.map(object) : [])].flatMap(({ url }) => typeof url === 'string' ? [url] : []);
    return urls.length ? createHash('sha256').update(this.#salt).update(JSON.stringify(urls)).digest('hex').slice(0, 12) : undefined;
  }

  constructor(private readonly dir = process.env.BROWSEN_LOG_DIR ?? join(daemonDataRoot(), 'registro')) {}

  prune(now = new Date()): void {
    const today = localLogDay(now);
    if (this.#prunedDay === today) return;
    const cutoff = oldestDay(now);
    let entries: Dirent[];
    try { entries = readdirSync(this.dir, { withFileTypes: true }); } catch (error) {
      if (object(error).code !== 'ENOENT') throw error;
      entries = [];
    }
    for (const entry of entries) {
      const day = entry.isFile() && entry.name.endsWith('.jsonl') ? entry.name.slice(0, -6) : entry.name;
      if ((entry.isDirectory() || (entry.isFile() && entry.name === `${day}.jsonl`)) &&
          validDay(day) && day < cutoff) {
        const target = join(this.dir, entry.name);
        rmSync(target, { recursive: entry.isDirectory(), force: true });
        this.#cache.delete(target);
      }
    }
    this.#prunedDay = today;
  }

  append({ tool, input, result, activity, startedAt, scheduled = false }: {
    tool: string; input: unknown; result: { ok: boolean; result?: unknown; error?: string };
    activity: Activity; startedAt: Date; scheduled?: boolean;
  }, now = new Date()): void {
    const day = localLogDay(now);
    const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(value => String(value).padStart(2, '0')).join(':')
      + `.${String(now.getMilliseconds()).padStart(3, '0')}`;
    const data = object(result.result);
    const failed = Array.isArray(data.results) ? data.results.map(object).find(step => step.ok === false) : undefined;
    const outcome = result.ok && data.ok !== false && !failed ? 'ok' : safeCode(result.error ?? failed?.error ?? data.error);
    const steps = Array.isArray(data.results) ? data.results.map(object) : [data];
    const by = steps.filter(step => step.delicate === true).map(step => step.approvedBy).at(-1);
    const approved = by === undefined ? undefined : by === 'user' || by === 'site' || by === 'schedule' ? by : by === 'level' ? 'level' : 'other';
    const page = this.#page(input);
    const entry: Entry = {
      time, tool: Object.hasOwn(toolLabels, tool) ? tool : 'UNKNOWN_TOOL',
      browser: activity.browser && browsers.has(activity.browser) ? activity.browser : null,
      origin: activity.origin ?? activityOrigin(object(input).url) ?? null,
      summary: describe(tool, input, activity, scheduled, Array.isArray(data.results) ? data.results : []), outcome,
      durationMs: Math.max(0, now.getTime() - startedAt.getTime()),
      ...(approved && { approved }), ...(page && { page }),
      ...(tool === 'browsen_handover' && outcome === 'ok' && data.status === 'waiting' && { pending: true }),
    };
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (activity.evidence.length) {
      const directory = join(this.dir, day);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const stamp = time.replace(/[:.]/g, '');
      const first = randomInt(100_000_000_000, 1_000_000_000_000);
      entry.evidence = activity.evidence.map((images, index) => {
        const files: EvidenceFiles = {};
        for (const phase of ['before', 'after'] as const) {
          const bytes = images[phase];
          if (!bytes) continue;
          const name = `${stamp}-${first + index}-${phase}.webp`;
          try {
            writeFileSync(join(directory, name), bytes, { flag: 'wx', mode: 0o600 });
            files[phase] = name;
          } catch { /* Keep the activity entry even if an image could not be saved. */ }
        }
        return files;
      }).filter(files => files.before || files.after);
    }
    appendFileSync(join(this.dir, `${day}.jsonl`), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  }

  read(day: string, now = new Date()): Entry[] {
    if (!validDay(day) || day < oldestDay(now) || day > localLogDay(now)) throw new Error('INVALID_LOG_DAY');
    const file = join(this.dir, `${day}.jsonl`);
    let mtimeMs: number;
    let size: number;
    try {
      const stats = statSync(file);
      mtimeMs = stats.mtimeMs;
      size = stats.size;
    } catch (error) {
      if (object(error).code === 'ENOENT') {
        this.#cache.delete(file);
        return [];
      }
      throw error;
    }
    const cached = this.#cache.get(file);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.entries;
    let lines: string[];
    try { lines = readFileSync(file, 'utf8').split('\n'); } catch (error) {
      if (object(error).code === 'ENOENT') {
        this.#cache.delete(file);
        return [];
      }
      throw error;
    }
    const entries = lines.flatMap(line => {
      if (!line) return [];
      try {
        const parsed = entrySchema.safeParse(JSON.parse(line));
        return parsed.success ? [parsed.data] : [];
      } catch { return []; }
    });
    if (!this.#cache.has(file) && this.#cache.size >= 16) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
    this.#cache.set(file, { mtimeMs, size, entries });
    return entries;
  }

  /** `before` is a position in the file of the day, which only grows: new lines never move the ones already seen. */
  page(day: string, { before = Infinity, q = '', only, lang }: LogQuery = {}) {
    const all = this.read(day);
    const say = lang ? inEnglish : (text: string) => text;
    const words = plain(q).split(/[\s,;]+/).filter(Boolean);
    const indexed = all.map((entry, index) => ({ entry, index }));
    const found = words.length ? indexed.filter(({ entry }) => {
      const text = plain(`${entry.origin ?? ''} ${entry.browser ?? ''} ${say(`${entry.summary} ${shownOutcome(entry)}`)}`);
      return words.every(word => text.includes(word));
    }) : indexed;
    const delicate = (entry: Entry) => !!entry.approved || !!entry.evidence?.length || entry.outcome.startsWith('APPROVAL_');
    const kinds = { all: () => true, delicate, failed: (entry: Entry) => entry.outcome !== 'ok' };
    const counts = { all: found.length, delicate: found.filter(({ entry }) => kinds.delicate(entry)).length, failed: found.filter(({ entry }) => kinds.failed(entry)).length };
    // Newest first: the last thing that happened is what people open the log for.
    const rest = found.filter(({ entry, index }) => index < before && kinds[only ?? 'all'](entry)).reverse();
    // An agent that looks at its tabs ten times in a row did one thing: one line. A page has 50 lines, whatever they took.
    const plainRow = (entry: Entry) => !entry.approved && !entry.evidence?.length && !entry.pending && (entry.tool !== 'browsen_open' || !!entry.page);
    const same = (a: Entry, b: Entry) => plainRow(a) && plainRow(b) &&
      (['tool', 'summary', 'origin', 'outcome', 'browser', 'page'] as const).every(key => a[key] === b[key]);
    const lines: { entry: Entry; index: number; times: number }[] = [];
    let more = false;
    for (const { entry, index } of rest) {
      const last = lines.at(-1);
      if (last && same(last.entry, entry)) {
        Object.assign(last, { index, times: last.times + 1, entry: { ...last.entry, durationMs: last.entry.durationMs + entry.durationMs } });
      } else if (lines.length === 50) { more = true; break; }
      else lines.push({ entry, index, times: 1 });
    }
    const rows = lines.map(({ entry: { evidence, tool: _tool, page: _page, ...entry }, times }) =>
      ({ ...entry, ...(times > 1 && { times }), summary: say(entry.summary), images: evidence ?? [] }));
    return { rows, counts, total: all.length, next: more ? lines[49]!.index : null };
  }

  image(day: string, name: string) {
    if (!imageName.test(name) || !validDay(day) || day < oldestDay(new Date()) || day > localLogDay()) {
      throw new Error('INVALID_LOG_IMAGE');
    }
    const data = readFileSync(join(this.dir, day, name)).toString('base64');
    if (!webp({ mimeType: 'image/webp', data })) throw new Error('INVALID_LOG_IMAGE');
    return { url: `data:image/webp;base64,${data}` };
  }
}
