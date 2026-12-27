interface Row {
  time: string;
  browser: string | null;
  origin: string | null;
  summary: string;
  outcome: string;
  durationMs: number;
  approved?: string;
  pending?: boolean;
  times?: number;
  images: { before?: string; after?: string }[];
}
interface Page { rows: Row[]; counts: Record<'all' | 'delicate' | 'failed', number>; total?: number; next: number | null }
interface RecipeSummary { id: string; description?: string; origin?: string; paramsCount?: number; error?: string }
interface ScheduleSummary {
  scheduleId: string; recipeId: string; every: string; at?: string; weekday?: number;
  day?: number; date?: string; cron?: string; dueAt: number | null; approved: boolean;
  last?: { time: string; ok: boolean; error?: string; summary: string };
}
interface RecipesPayload { recipes: RecipeSummary[]; schedules: ScheduleSummary[] }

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
const tabActivity = get<HTMLButtonElement>('tab-activity'), tabRecipes = get<HTMLButtonElement>('tab-recipes');
const panelActivity = get('panel-activity'), panelRecipes = get('panel-recipes');
const recipesStatus = get('recipes-status'), recipesContent = get('recipes-content');
tabActivity.textContent = tr('logTabActivity', 'Actividad');
tabRecipes.textContent = tr('logTabRecipes', 'Recetas y tareas');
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
type Tab = 'activity' | 'recipes';
let only: Filter = 'all';
let activeTab: Tab = 'activity';
// Reloading the page keeps what it showed.
const saved = (() => { try { return JSON.parse(sessionStorage.getItem('log') ?? '{}') as { day?: string; q?: string; only?: Filter; tab?: Tab }; } catch { return {}; } })();
if (saved.day && saved.day >= day.min && saved.day <= day.max) day.value = saved.day;
if (saved.q) search.value = saved.q;
if (saved.only === 'delicate' || saved.only === 'failed') only = saved.only;
if (saved.tab === 'recipes') activeTab = 'recipes';

function saveState(): void {
  sessionStorage.setItem('log', JSON.stringify({ day: day.value, q: search.value.trim(), only, tab: activeTab }));
}

const filters = ([['all', tr('logFilterAll', 'Todo')], ['delicate', tr('logFilterDelicate', 'Delicado')], ['failed', tr('logFilterFailed', 'Con fallos')]] as const).map(([name, label]) => {
  const button = make('button', '', label), count = make('span');
  button.type = 'button';
  button.append(' ', count);
  button.onclick = () => { only = name; void load(); };
  get('filters').append(button);
  return { name, button, count };
});
let cursor: number | null = null;
let version = 0;
let shown = day.value;
const MAX_IMAGE_CONCURRENCY = 4;
let imageObservers: IntersectionObserver[] = [];
let imageQueue: (() => Promise<void>)[] = [];
let activeImageLoads = 0;

function resetImageLoader(): void {
  for (const observer of imageObservers) observer.disconnect();
  imageObservers = [];
  imageQueue = [];
}

function pumpImageQueue(): void {
  while (activeImageLoads < MAX_IMAGE_CONCURRENCY && imageQueue.length) {
    const task = imageQueue.shift()!;
    activeImageLoads++;
    void task().finally(() => {
      activeImageLoads--;
      pumpImageQueue();
    });
  }
}

const IMAGE_CACHE_MAX = 100;
const imageCache = new Map<string, string>();

function scheduleImages(selected: string, request: number, items: { name: string; caption: string; shots: HTMLElement }[]): void {
  if (!items.length) return;
  const appendShot = (item: { name: string; caption: string; shots: HTMLElement }, url: string) => {
    const button = make('button', '', item.caption), picture = make('img');
    button.type = 'button';
    picture.alt = '';
    picture.src = url;
    button.prepend(picture);
    button.onclick = () => {
      viewer.querySelector('img')!.src = url;
      viewer.querySelector('p')!.textContent = `${item.caption} · ${item.shots.parentElement?.querySelector('.what')?.firstChild?.textContent ?? ''}`;
      viewer.showModal();
    };
    item.shots.append(button);
  };
  const loadItem = (item: { name: string; caption: string; shots: HTMLElement }) => {
    const cacheKey = `${selected}:${item.name}`;
    const cached = imageCache.get(cacheKey);
    if (cached !== undefined) {
      imageCache.delete(cacheKey);
      imageCache.set(cacheKey, cached);
      appendShot(item, cached);
      return;
    }
    imageQueue.push(async () => {
      if (request !== version) return;
      const image: { url: string } | false = await chrome.runtime.sendMessage({ type: 'browsen:log', day: selected, image: item.name }).catch(() => false);
      if (request !== version) return;
      if (!image || !image.url.startsWith('data:image/webp;base64,')) return;
      if (imageCache.size >= IMAGE_CACHE_MAX) {
        const oldest = imageCache.keys().next().value;
        if (oldest !== undefined) imageCache.delete(oldest);
      }
      imageCache.set(cacheKey, image.url);
      appendShot(item, image.url);
    });
    pumpImageQueue();
  };

  if (typeof IntersectionObserver === 'undefined') {
    for (const item of items) loadItem(item);
    return;
  }

  const pendingByShots = new Map<Element, { name: string; caption: string; shots: HTMLElement }[]>();
  for (const item of items) {
    const listForShots = pendingByShots.get(item.shots) ?? [];
    listForShots.push(item);
    pendingByShots.set(item.shots, listForShots);
  }
  const observer = new IntersectionObserver(entries => {
    if (request !== version) { observer.disconnect(); return; }
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      const batch = pendingByShots.get(entry.target);
      if (!batch) continue;
      pendingByShots.delete(entry.target);
      for (const item of batch) loadItem(item);
    }
  }, { rootMargin: '200px' });
  imageObservers.push(observer);
  for (const target of pendingByShots.keys()) observer.observe(target);
}
const reasons: [RegExp, string, string][] = [
  [/NEEDS_USER/, 'handoverTitle', 'Browsen necesita tu ayuda'],
  [/TAB_NOT_AUTHORIZED/, 'logNotOwned', 'La pestaña ya no era del agente'],
  [/SITE_BLOCKED/, 'logSiteBlocked', 'Sitio bloqueado'],
  [/DENIED|NOT_ALLOWED|NOT_AUTHORIZED/, 'logDenied', 'Permiso denegado'],
  [/DEADLINE|TIMEOUT|NOT_FINISHED/, 'logTimeout', 'Se agotó el tiempo'],
  [/PANIC|CANCELLED|MODE_REVOKED/, 'logStopped', 'Detenido'],
  [/DIALOG/, 'logDialog', 'La página mostraba un aviso'],
  [/NO_MATCH|STALE|REF_UNKNOWN/, 'logNotFound', 'No encontró el elemento'],
  [/TAB_DISCONNECTED/, 'logTabCut', 'Se cortó el control de la pestaña desde el navegador'],
  [/SCHEDULE_MISSED/, 'logMissed', 'No se hizo: Browsen no estaba en marcha a su hora'],
  [/SCHEDULE_INTERRUPTED/, 'logInterrupted', 'Se cortó a mitad; mira en la web si llegó a hacerse'],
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

function draw(row: Row): { item: HTMLLIElement; shots: HTMLElement } {
  const { times = 1 } = row, item = make('li'), main = make('div'), tags = make('div', 'tags'), shots = make('div', 'shots');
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
  where.append([row.browser && row.browser[0]!.toUpperCase() + row.browser.slice(1), row.durationMs > 0 && spent(row.durationMs)].filter(Boolean).join(' · '));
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
  saveState();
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
    if (!more) {
      resetImageLoader();
      list.replaceChildren();
    }
    const emptyText = page.rows.length || more ? '' : page.total !== 0 && q ? tr('logNoMatch', 'Nada coincide con esta búsqueda.')
      : page.total !== 0 && only !== 'all' ? tr('logNoneOfKind', 'Ese día no hubo acciones de este tipo.') : tr('logEmpty', 'No hay actividad este día.');
    status.replaceChildren(emptyText);
    if (emptyText && (q || only !== 'all')) {
      const clear = make('button', 'clear-filters', tr('logClearFilters', 'Limpiar filtros'));
      clear.type = 'button';
      clear.onclick = () => { search.value = ''; only = 'all'; void load(); };
      status.append(document.createTextNode(' '), clear);
    }
    for (const { name, count } of filters) count.textContent = page.counts[name].toLocaleString(language);
    cursor = page.next;
    older.hidden = cursor === null;
    const images: { name: string; caption: string; shots: HTMLElement }[] = [];
    for (const row of page.rows) {
      const { item, shots } = draw(row);
      list.append(item);
      for (const pair of row.images) for (const phase of ['before', 'after'] as const) {
        const name = pair[phase];
        if (!name) continue;
        if (!shots.isConnected) item.append(shots);
        images.push({ name, shots, caption: `${phase === 'before' ? tr('logBefore', 'Antes') : tr('logAfter', 'Después')}` });
      }
    }
    scheduleImages(selected, request, images);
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
get('reload').onclick = () => {
  if (activeTab === 'recipes') { void loadRecipes(); return; }
  updateDays();
  void load();
};
older.onclick = () => void load(true);
let typing = 0;
search.oninput = () => { clearTimeout(typing); typing = window.setTimeout(() => void load(), 200); };
get('close').onclick = () => viewer.close();
viewer.onclick = event => { if (event.target === viewer) viewer.close(); };

let recipesVersion = 0;
const weekdaysEs = ['', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
const weekdaysEn = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function formatFrequency(s: ScheduleSummary): string {
  const isEs = language.startsWith('es');
  const at = s.at ? (isEs ? ` a las ${s.at}` : ` at ${s.at}`) : '';
  switch (s.every) {
    case 'hourly': return isEs ? `Cada hora${s.at ? ` (:${s.at.slice(3)})` : ''}` : `Every hour${s.at ? ` (:${s.at.slice(3)})` : ''}`;
    case 'daily': return (isEs ? 'Cada día' : 'Every day') + at;
    case 'weekdays': return (isEs ? 'Entre semana' : 'Weekdays') + at;
    case 'weekly': {
      const name = (isEs ? weekdaysEs : weekdaysEn)[s.weekday ?? 0] ?? '';
      return (isEs ? `Cada ${name || 'semana'}` : `Every ${name || 'week'}`) + at;
    }
    case 'monthly': return (isEs ? `Día ${s.day ?? 1} de cada mes` : `Day ${s.day ?? 1} of every month`) + at;
    case 'once': return (isEs ? 'Una vez' : 'Once') + (s.date ? ` (${s.date})` : '') + at;
    case 'cron': return s.cron ?? 'cron';
    default: return s.every;
  }
}

function formatDueAt(dueAt: number | string | null | undefined): string {
  if (dueAt == null) return tr('logScheduleNoNext', 'Sin próxima ejecución');
  const parsed = new Date(dueAt);
  if (Number.isNaN(parsed.getTime())) return tr('logScheduleNoNext', 'Sin próxima ejecución');
  const formatted = parsed.toLocaleString(language, { dateStyle: 'short', timeStyle: 'short' });
  return `${tr('logScheduleNext', 'Próxima:')} ${formatted}`;
}

function attachInlineConfirm(
  actions: HTMLElement,
  trigger: HTMLButtonElement,
  promptText: string,
  itemLabel: string,
  action: string,
): void {
  trigger.onclick = () => {
    const group = make('div', 'inline-confirm');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', promptText);
    const label = make('span', 'confirm-text', promptText);
    const confirmBtn = make('button', 'danger', tr('logConfirmYes', 'Confirmar'));
    confirmBtn.type = 'button';
    confirmBtn.setAttribute('aria-label', `${confirmBtn.textContent} · ${itemLabel}`);
    const cancelBtn = make('button', '', tr('logConfirmCancel', 'Cancelar'));
    cancelBtn.type = 'button';
    const restore = () => {
      group.remove();
      trigger.hidden = false;
      trigger.focus();
    };
    group.onkeydown = event => { if (event.key === 'Escape') { event.preventDefault(); restore(); } };
    cancelBtn.onclick = restore;
    confirmBtn.onclick = async () => {
      confirmBtn.disabled = cancelBtn.disabled = true;
      try { await loadRecipes(action); } finally { confirmBtn.disabled = cancelBtn.disabled = false; }
    };
    trigger.hidden = true;
    group.append(label, confirmBtn, cancelBtn);
    actions.append(group);
    cancelBtn.focus();
  };
}

function renderRecipes(data: RecipesPayload): void {
  recipesContent.replaceChildren();
  if (!data.schedules.length && !data.recipes.length) {
    recipesStatus.textContent = tr('logRecipesAllEmpty', 'Todavía no tienes recetas ni tareas programadas. Pídele a tu asistente que grabe una tarea repetitiva.');
    return;
  }
  recipesStatus.textContent = '';

  const schedSection = make('section', 'recipe-section');
  schedSection.append(make('h2', '', tr('logSchedulesHeading', 'Tareas programadas')));
  if (!data.schedules.length) {
    schedSection.append(make('p', 'section-empty', tr('logSchedulesEmpty', 'No hay tareas programadas.')));
  } else {
    const ul = make('ul', 'card-list');
    for (const s of data.schedules) {
      const li = make('li'), info = make('div', 'card-info'), actions = make('div', 'card-actions');
      info.append(make('p', 'card-title', s.recipeId));
      info.append(make('p', 'card-meta', `${formatFrequency(s)} · ${formatDueAt(s.dueAt)}`));
      if (s.last) {
        const tag = make('span', `tag ${s.last.ok ? 'ok' : 'fail'}`, s.last.ok ? tr('logScheduleLastOk', 'Bien') : tr('logScheduleLastFail', 'Con fallo'));
        tag.title = s.last.error || s.last.summary;
        actions.append(tag);
      }
      const removeBtn = make('button', '', tr('logScheduleRemove', 'Quitar'));
      removeBtn.type = 'button';
      attachInlineConfirm(actions, removeBtn, tr('logScheduleConfirmRemove', '¿Quitar esta tarea programada?'), s.recipeId, `del-sched:${s.scheduleId}`);
      actions.append(removeBtn);
      li.append(info, actions);
      ul.append(li);
    }
    schedSection.append(ul);
  }
  recipesContent.append(schedSection);

  const recSection = make('section', 'recipe-section');
  recSection.append(make('h2', '', tr('logRecipesHeading', 'Recetas guardadas')));
  if (!data.recipes.length) {
    recSection.append(make('p', 'section-empty', tr('logRecipesEmpty', 'No hay recetas guardadas.')));
  } else {
    const ul = make('ul', 'card-list');
    for (const r of data.recipes) {
      const li = make('li'), info = make('div', 'card-info'), actions = make('div', 'card-actions');
      info.append(make('p', 'card-title', r.id));
      const metaParts = [
        r.description,
        r.origin ? r.origin.replace(/^https?:\/\//, '') : '',
        r.error ? tr('logRecipeInvalid', 'Archivo no válido') : '',
      ].filter(Boolean);
      if (metaParts.length) info.append(make('p', 'card-meta', metaParts.join(' · ')));
      const deleteBtn = make('button', '', tr('logRecipeDelete', 'Eliminar'));
      deleteBtn.type = 'button';
      attachInlineConfirm(actions, deleteBtn, tr('logRecipeConfirmDelete', '¿Eliminar esta receta y sus tareas programadas?'), r.id, `del-recipe:${r.id}`);
      actions.append(deleteBtn);
      li.append(info, actions);
      ul.append(li);
    }
    recSection.append(ul);
  }
  recipesContent.append(recSection);
}

async function loadRecipes(action?: string): Promise<void> {
  const request = ++recipesVersion;
  if (!recipesContent.childElementCount) recipesStatus.textContent = tr('logLoading', 'Cargando el registro…');
  try {
    const data: RecipesPayload | false = await chrome.runtime.sendMessage({
      type: 'browsen:log',
      day: 'recipes',
      ...(action && { image: action }),
    });
    if (request !== recipesVersion) return;
    if (!data || !Array.isArray(data.recipes) || !Array.isArray(data.schedules)) throw new Error('LOG_UNAVAILABLE');
    renderRecipes(data);
  } catch {
    if (request !== recipesVersion) return;
    recipesContent.replaceChildren();
    recipesStatus.textContent = tr('logRecipesUnavailable', 'No se pudieron cargar las recetas y tareas. Comprueba en el menú de Browsen que está conectado y pulsa Actualizar.');
  }
}

function switchTab(tab: Tab): void {
  activeTab = tab;
  const isRecipes = tab === 'recipes';
  tabActivity.setAttribute('aria-selected', String(!isRecipes));
  tabRecipes.setAttribute('aria-selected', String(isRecipes));
  panelActivity.hidden = isRecipes;
  panelRecipes.hidden = !isRecipes;
  document.body.classList.toggle('recipes-view', isRecipes);
  saveState();
  if (isRecipes) void loadRecipes();
  else void load();
}

tabActivity.onclick = () => switchTab('activity');
tabRecipes.onclick = () => switchTab('recipes');
switchTab(activeTab);
