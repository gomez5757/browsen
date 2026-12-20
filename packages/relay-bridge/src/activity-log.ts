import { randomInt } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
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
}

function object(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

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
  'tab.run': 'Ejecutar pasos',
};
const stepLabels: Record<string, string> = {
  click: 'Pulsar', fill: 'Rellenar', select: 'Seleccionar', choose: 'Elegir', press: 'Pulsar tecla',
  goto: 'Ir a otra página', wait: 'Esperar', scroll: 'Desplazar', check: 'Marcar', uncheck: 'Desmarcar',
  tree: 'Leer elementos', drag: 'Arrastrar', hover: 'Situar el puntero', download: 'Descargar',
  read: 'Leer', back: 'Retroceder', forward: 'Avanzar', reload: 'Recargar', type: 'Escribir', pdf: 'Guardar PDF',
};

function describeStep(value: unknown): string {
  const step = object(value);
  const kind = typeof step.do === 'string' ? step.do : '';
  const label = Object.hasOwn(stepLabels, kind) ? stepLabels[kind] : 'Otro paso';
  const ref = typeof step.ref === 'string' && /^@?e\d{1,8}$/.test(step.ref) ? ` [${step.ref}]` : '';
  // Secret steps are only named by the daemon's own summary, never by their value or its length.
  const secret = object(step.__daemon).log;
  if (typeof secret === 'string' && /^(?:(?:Guardar clave|Escribir la clave) [A-Z_][A-Z0-9_]{0,63}|(?:Rellenar|Repetir) contraseña nueva)$/.test(secret)) {
    return `${secret}${ref}`;
  }
  // Found by the tester on 2026-12-17: typed text and mouse button steps showed as "Otro paso".
  if (kind === 'mouse') return `${step.action === 'up' ? 'Soltar' : 'Mantener pulsado'} el botón del ratón${ref}`;
  const typed = kind === 'fill' ? step.value : kind === 'type' ? step.text : undefined;
  const length = typeof typed === 'string' ? ` (${typed.length} caracteres)` : '';
  return `${label}${ref}${length}`;
}

function describe(tool: string, input: unknown, activity: Activity, scheduled: boolean): string {
  const args = object(input);
  if (tool === 'browsen_collect') {
    const reason = safeCode(String(args.endReason ?? args.status).toUpperCase());
    return `Recoger lista (${typeof args.items === 'number' ? args.items : 0}, ${reason})`;
  }
  if (tool === 'browsen_recipe_run') {
    if (typeof args.row === 'number') return `Ejecutar elemento de receta #${args.row}`;
    if (args.dryRun === true) return 'Preparar lote de receta';
    if (typeof args.planId === 'string') return 'Ejecutar lote de receta';
    if (typeof args.jobId === 'string') return args.report === true ? 'Consultar informe de receta' : 'Consultar lote de receta';
    if (scheduled) return 'Ejecutar receta programada';
    if (args.record === 'start') return 'Iniciar grabación de receta';
    if (args.record === 'stop') return 'Guardar grabación de receta';
    if (args.action === 'add') return 'Programar receta';
    if (args.action === 'list') return 'Listar recetas programadas';
    if (args.action === 'remove') return 'Quitar receta programada';
    if (typeof args.recipeId !== 'string' && !args.recipe) return 'Listar recetas';
  }
  // Found by the tester on 2026-12-17: these showed as "Herramienta desconocida". Site tool names stay out.
  if (tool === 'browsen_webmcp' && args.action === 'list') return 'Listar herramientas de la web';
  if (tool === 'browsen_storage') {
    const storage: Record<string, string> = { list: 'Listar sesiones guardadas', save: 'Guardar sesión del sitio',
      restore: 'Restaurar sesión del sitio', delete: 'Borrar sesión guardada' };
    if (typeof args.action === 'string' && Object.hasOwn(storage, args.action)) return storage[args.action]!;
  }
  const label = (Object.hasOwn(toolLabels, tool) && toolLabels[tool]) || 'Herramienta desconocida';
  const steps = activity.steps ?? (Array.isArray(args.steps) ? args.steps : args.step ? [args.step] : []);
  const detail = steps.slice(0, 8).map(describeStep).join(', ');
  return detail ? `${label} · ${detail}${steps.length > 8 ? ` y ${steps.length - 8} más` : ''}` : label;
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

export class ActivityLog {
  #prunedDay?: string;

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
        rmSync(join(this.dir, entry.name), { recursive: entry.isDirectory(), force: true });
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
    const entry: Entry = {
      time, tool: Object.hasOwn(toolLabels, tool) ? tool : 'UNKNOWN_TOOL',
      browser: activity.browser && browsers.has(activity.browser) ? activity.browser : null,
      origin: activity.origin ?? activityOrigin(object(input).url) ?? null,
      summary: describe(tool, input, activity, scheduled), outcome,
      durationMs: Math.max(0, now.getTime() - startedAt.getTime()),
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
    let lines: string[];
    try { lines = readFileSync(join(this.dir, `${day}.jsonl`), 'utf8').split('\n'); } catch (error) {
      if (object(error).code === 'ENOENT') return [];
      throw error;
    }
    return lines.flatMap(line => {
      if (!line) return [];
      try {
        const parsed = entrySchema.safeParse(JSON.parse(line));
        return parsed.success ? [parsed.data] : [];
      } catch { return []; }
    });
  }

  page(day: string, offset: number) {
    const rows = this.read(day).flatMap(({ evidence, ...entry }) => (evidence?.length ? evidence : [{}]).map(({ before, after }) => ({
      ...entry, images: { ...(before && { before }), ...(after && { after }) },
    })));
    return { rows: rows.slice(offset, offset + 20), next: offset + 20 < rows.length ? offset + 20 : null };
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
