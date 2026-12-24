interface Row {
  time: string;
  browser: string | null;
  origin: string | null;
  summary: string;
  outcome: string;
  durationMs: number;
  approved?: string;
  pending?: boolean;
  images: { before?: string; after?: string }[];
}
interface Page { rows: Row[]; counts: Record<'all' | 'delicate' | 'failed', number>; total?: number; next: number | null }

const tr = (key: string, fallback: string) => chrome.i18n.getMessage(key) || fallback;
const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
};
const heading = tr('logHeading', 'Registro de actividad');
get('heading').textContent = heading;
document.title = `${heading} · Browsen`;
const language = tr('languageTag', 'es');
document.documentElement.lang = language;
document.documentElement.dir = /^(ar|he)$/.test(language) ? 'rtl' : 'ltr';

const day = get<HTMLInputElement>('day'), search = get<HTMLInputElement>('search'), list = get('rows'), status = get('status');
const previous = get<HTMLButtonElement>('previous'), next = get<HTMLButtonElement>('next'), older = get<HTMLButtonElement>('older');
const viewer = get<HTMLDialogElement>('viewer');
get('reload').textContent = tr('logReload', 'Actualizar');
get('close').textContent = tr('closeSpace', 'Cerrar');
older.textContent = tr('logOlder', 'Ver anteriores');
day.setAttribute('aria-label', tr('logDay', 'Día'));
for (const [button, label] of [[previous, tr('logPrevious', 'Anterior')], [next, tr('logNext', 'Siguiente')]] as const) {
  button.title = label;
  button.setAttribute('aria-label', label);
}
search.placeholder = tr('logSearch', 'Buscar por web o por lo que hizo');
search.setAttribute('aria-label', search.placeholder);

function localDay(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(value => String(value).padStart(2, '0')).join('-');
}
// A log left open past midnight must reach the new day, and follow it if it showed the last one.
function updateDays(): void {
  const today = new Date();
  const oldest = new Date(today);
  oldest.setDate(oldest.getDate() - 90);
  const latest = localDay(today);
  if (day.value === day.max) day.value = latest;
  day.max = latest;
  day.min = localDay(oldest);
}
updateDays();

type Filter = 'all' | 'delicate' | 'failed';
let only: Filter = 'all';
// Reloading the page keeps what it showed.
const saved = (() => { try { return JSON.parse(sessionStorage.getItem('log') ?? '{}') as { day?: string; q?: string; only?: Filter }; } catch { return {}; } })();
if (saved.day && saved.day >= day.min && saved.day <= day.max) day.value = saved.day;
if (saved.q) search.value = saved.q;
if (saved.only === 'delicate' || saved.only === 'failed') only = saved.only;

const filters = ([['all', tr('logFilterAll', 'Todo')], ['delicate', tr('logFilterDelicate', 'Delicado')], ['failed', tr('logFilterFailed', 'Con fallos')]] as const).map(([name, label]) => {
  const button = make('button', '', label), count = make('span');
  button.type = 'button';
  button.append(count);
  button.onclick = () => { only = name; void load(); };
  get('filters').append(button);
  return { name, button, count };
});
let cursor: number | null = null;
let version = 0;
let shown = day.value;
const reasons: [RegExp, string, string][] = [
  [/NEEDS_USER/, 'handoverTitle', 'Browsen necesita tu ayuda'],
  [/TAB_NOT_AUTHORIZED/, 'logNotOwned', 'La pestaña ya no era del agente'],
  [/DENIED|NOT_ALLOWED|NOT_AUTHORIZED/, 'logDenied', 'Permiso denegado'],
  [/DEADLINE|TIMEOUT|NOT_FINISHED/, 'logTimeout', 'Se agotó el tiempo'],
  [/PANIC|CANCELLED|MODE_REVOKED/, 'logStopped', 'Detenido'],
  [/DIALOG/, 'logDialog', 'La página mostraba un aviso'],
  [/NO_MATCH|STALE|REF_UNKNOWN/, 'logNotFound', 'No encontró el elemento'],
  [/TAB_DISCONNECTED/, 'logTabCut', 'Se cortó el control de la pestaña desde el navegador'],
  [/SCHEDULE_MISSED/, 'logMissed', 'No se hizo: Browsen no estaba en marcha a su hora'],
  [/CONNECTED/, 'logDisconnected', 'El navegador no estaba conectado'],
];

function spent(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${(ms / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}


const approvals: Record<string, [string, string]> = {
  user: ['logByYou', 'Lo permitiste tú'], site: ['logBySite', 'Por el permiso del sitio'],
  level: ['logByLevel', 'Sin preguntar, por tu nivel'], schedule: ['logBySchedule', 'Tarea programada que aprobaste'],
};

function draw(row: Row, times: number): { item: HTMLLIElement; shots: HTMLElement } {
  const item = make('li'), main = make('div'), tags = make('div', 'tags'), shots = make('div', 'shots');
  const failed = row.outcome !== 'ok';
  if (failed) item.classList.add('failed');
  if (row.approved || row.images.length || row.outcome.startsWith('APPROVAL_')) item.classList.add('delicate');
  const time = make('time', '', row.time.slice(0, 5));
  time.title = row.time.slice(0, 8);
  const [kind = '', ...rest] = row.summary.split(' · ');
  // "Ejecutar pasos" says nothing when the steps are listed: they are the title.
  const [title, ...steps] = /^(?:Ejecutar pasos?|Run steps?)$/.test(kind) && rest.length ? [rest.join(' · ')] : [kind, ...rest];
  const what = make('p', 'what', times > 1 ? `${title} × ${times}` : title);
  if (steps.length) what.append(make('span', 'steps', steps.join(' · ')));
  main.append(what);
  const where = make('p', 'where');
  if (row.origin) {
    const site = make('button', '', row.origin.replace(/^https?:\/\//, ''));
    site.type = 'button';
    site.title = row.origin;
    site.onclick = () => { search.value = site.textContent; void load(); };
    where.append(site, ' · ');
  }
  where.append([row.browser && row.browser[0]!.toUpperCase() + row.browser.slice(1), spent(row.durationMs)].filter(Boolean).join(' · '));
  main.append(where);
  if (failed || row.pending) {
    const reason = reasons.find(([codes]) => codes.test(row.outcome));
    const outcome = make('span', 'tag outcome', row.pending ? tr('statusWaiting', 'El agente te espera')
      : reason ? tr(reason[1], reason[2]) : tr('logFailed', 'No completado'));
    // The internal code only helps whoever reports a fault: it shows on hover.
    if (failed) outcome.title = row.outcome;
    tags.append(outcome);
  }
  const by = row.approved && approvals[row.approved];
  if (by) tags.append(make('span', 'tag approved', tr(...by)));
  item.append(time, main, tags);
  return { item, shots };
}

async function load(more = false): Promise<void> {
  // A date half typed is not a date yet.
  if (!day.validity.valid) return;
  const selected = day.value;
  const request = ++version;
  const q = search.value.trim();
  sessionStorage.setItem('log', JSON.stringify({ day: selected, q, only }));
  for (const { name, button } of filters) button.setAttribute('aria-pressed', String(name === only));
  previous.disabled = selected <= day.min;
  next.disabled = selected >= day.max;
  if (selected !== shown) { list.replaceChildren(); status.textContent = tr('logLoading', 'Cargando el registro…'); }
  try {
    const page: Page | false = await chrome.runtime.sendMessage({ type: 'browsen:log', day: selected,
      offset: { ...(!language.startsWith('es') && { lang: 'en' }), ...(more && cursor !== null && { before: cursor }), ...(q && { q }), ...(only !== 'all' && { only }) } });
    if (request !== version) return;
    if (!page) throw new Error('LOG_UNAVAILABLE');
    // The file does not learn when the person answers: the icon's "!" knows if something still waits.
    let waiting = await chrome.action?.getBadgeText?.({}).catch(() => '') === '!';
    if (request !== version) return;
    for (const row of page.rows) if (row.pending) { row.pending = waiting; waiting = false; }
    shown = selected;
    if (!more) list.replaceChildren();
    status.textContent = page.rows.length || more ? '' : page.total !== 0 && (q || only !== 'all') ? tr('logNoMatch', 'Nada coincide con esta búsqueda.') : tr('logEmpty', 'No hay actividad este día.');
    for (const { name, count } of filters) count.textContent = page.counts[name].toLocaleString(language);
    cursor = page.next;
    older.hidden = cursor === null;
    const images: { name: string; caption: string; shots: HTMLElement }[] = [];
    for (let at = 0; at < page.rows.length;) {
      const row = page.rows[at]!;
      let times = 1;
      // An agent that looks at its tabs ten times in a row did one thing.
      const same = (other: Row | undefined) => other && !other.images.length && !row.images.length && !row.approved && !other.approved && other.summary === row.summary && other.origin === row.origin && other.outcome === row.outcome && other.browser === row.browser;
      while (same(page.rows[at + times])) times++;
      const { item, shots } = draw(times > 1 ? { ...row, durationMs: page.rows.slice(at, at + times).reduce((sum, one) => sum + one.durationMs, 0) } : row, times);
      list.append(item);
      for (const pair of row.images) for (const phase of ['before', 'after'] as const) {
        const name = pair[phase];
        if (!name) continue;
        if (!shots.isConnected) item.append(shots);
        images.push({ name, shots, caption: `${phase === 'before' ? tr('logBefore', 'Antes') : tr('logAfter', 'Después')}` });
      }
      at += times;
    }
    // Load images one at a time to stay within the native messaging queue limit.
    for (const { name, caption, shots } of images) {
      const image: { url: string } | false = await chrome.runtime.sendMessage({ type: 'browsen:log', day: selected, image: name }).catch(() => false);
      if (request !== version) return;
      if (!image || !image.url.startsWith('data:image/webp;base64,')) continue;
      const button = make('button', '', caption), picture = make('img');
      button.type = 'button';
      picture.alt = '';
      picture.src = image.url;
      button.prepend(picture);
      button.onclick = () => {
        viewer.querySelector('img')!.src = image.url;
        viewer.querySelector('p')!.textContent = `${caption} · ${shots.parentElement?.querySelector('.what')?.firstChild?.textContent ?? ''}`;
        viewer.showModal();
      };
      shots.append(button);
    }
  } catch {
    if (request !== version) return;
    if (!more) list.replaceChildren();
    older.hidden = true;
    status.textContent = tr('logUnavailable', 'No se pudo abrir el registro.');
  }
}

function move(days: number): void {
  const date = new Date(`${shown}T12:00`);
  date.setDate(date.getDate() + days);
  const target = localDay(date);
  if (target >= day.min && target <= day.max) { day.value = target; void load(); }
}
// Typing "23/12/2026" passes through other dates: only a whole one inside the 90 days counts, and nothing is said until the person leaves the field.
day.oninput = () => { if (Number(day.value.slice(0, 4)) > 2000) void load(); };
let before = day.value;
day.onfocus = () => { before = day.value; };
// "01/09/2026" out of the 90 days left the 1st of this month, which nobody asked for.
day.onblur = () => {
  if (day.validity.valid) return;
  day.value = before;
  void load().then(() => { status.textContent = tr('logRange', 'Solo se guardan los últimos 90 días.'); });
};
previous.onclick = () => move(-1);
next.onclick = () => move(1);
get('reload').onclick = () => { updateDays(); void load(); };
older.onclick = () => void load(true);
let typing = 0;
search.oninput = () => { clearTimeout(typing); typing = window.setTimeout(() => void load(), 200); };
get('close').onclick = () => viewer.close();
viewer.onclick = event => { if (event.target === viewer) viewer.close(); };
void load();
