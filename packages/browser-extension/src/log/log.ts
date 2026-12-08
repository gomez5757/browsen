interface Row {
  time: string;
  browser: string | null;
  origin: string | null;
  summary: string;
  outcome: string;
  durationMs: number;
  images: { before?: string; after?: string };
}

const tr = (key: string, fallback: string) => chrome.i18n.getMessage(key) || fallback;
const labels = {
  heading: tr('logHeading', 'Registro de actividad'),
  'day-label': tr('logDay', 'Día'),
  reload: tr('logReload', 'Actualizar'),
  time: tr('logTime', 'Hora'),
  site: tr('logSite', 'Web'),
  summary: tr('logSummary', 'Qué hizo'),
  outcome: tr('logOutcome', 'Resultado'),
  previous: tr('logPrevious', 'Anterior'),
  next: tr('logNext', 'Siguiente'),
};
for (const [id, label] of Object.entries(labels)) document.getElementById(id)!.textContent = label;
document.title = `${labels.heading} · Browsen`;
document.documentElement.lang = tr('languageTag', 'es');

const day = document.querySelector<HTMLInputElement>('#day')!;
const table = document.querySelector('table')!;
const body = document.querySelector('tbody')!;
const status = document.getElementById('status')!;
const pages = document.getElementById('pages')!;
const previous = document.querySelector<HTMLButtonElement>('#previous')!;
const next = document.querySelector<HTMLButtonElement>('#next')!;
const today = new Date();
const oldest = new Date(today);
oldest.setDate(oldest.getDate() - 90);
function localDay(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(value => String(value).padStart(2, '0')).join('-');
}
day.value = day.max = localDay(today);
day.min = localDay(oldest);
let offset = 0;
let nextOffset: number | null = null;
let version = 0;

async function load(): Promise<void> {
  if (!day.reportValidity()) return;
  const selected = day.value;
  const request = ++version;
  body.replaceChildren();
  table.hidden = pages.hidden = true;
  status.textContent = tr('logLoading', 'Cargando el registro…');
  try {
    const page: { rows: Row[]; next: number | null } | false = await chrome.runtime.sendMessage({
      type: 'browsen:log', day: selected, offset,
    });
    if (request !== version) return;
    if (!page) throw new Error('LOG_UNAVAILABLE');
    status.textContent = page.rows.length ? '' : tr('logEmpty', 'No hay actividad este día.');
    table.hidden = !page.rows.length;
    nextOffset = page.next;
    previous.disabled = offset === 0;
    next.disabled = nextOffset === null;
    pages.hidden = previous.disabled && next.disabled;
    const images: { name: string; caption: string; cell: HTMLTableCellElement }[] = [];
    for (const row of page.rows) {
      const line = body.insertRow();
      line.insertCell().textContent = row.time.slice(0, 8);
      const site = line.insertCell();
      site.textContent = row.origin ?? '—';
      if (row.browser) {
        const browser = document.createElement('small');
        browser.textContent = row.browser;
        site.append(browser);
      }
      const description = line.insertCell();
      description.textContent = row.summary;
      const outcome = line.insertCell();
      outcome.textContent = row.outcome === 'ok' ? tr('logSuccess', 'Correcto') : row.outcome;
      const duration = document.createElement('small');
      duration.textContent = `${row.durationMs} ms`;
      outcome.append(duration);
      for (const phase of ['before', 'after'] as const) {
        const name = row.images[phase];
        if (name) images.push({ name, cell: description,
          caption: phase === 'before' ? tr('logBefore', 'Antes') : tr('logAfter', 'Después') });
      }
    }
    // Load images one at a time to stay within the native messaging queue limit.
    for (const { name, caption, cell } of images.slice(0, 40)) {
      const image: { url: string } | false = await chrome.runtime.sendMessage({
        type: 'browsen:log', day: selected, image: name,
      }).catch(() => false);
      if (request !== version) return;
      if (!image || !image.url.startsWith('data:image/webp;base64,')) continue;
      const figure = document.createElement('figure');
      const picture = document.createElement('img');
      const label = document.createElement('figcaption');
      label.textContent = caption;
      picture.alt = caption;
      picture.src = image.url;
      figure.append(picture, label);
      cell.append(figure);
    }
  } catch {
    if (request === version) status.textContent = tr('logUnavailable', 'No se pudo abrir el registro.');
  }
}

day.onchange = () => { offset = 0; void load(); };
document.getElementById('reload')!.onclick = () => { offset = 0; void load(); };
previous.onclick = () => { offset = Math.max(0, offset - 20); void load(); };
next.onclick = () => { if (nextOffset !== null) { offset = nextOffset; void load(); } };
void load();
