import { randomUUID } from 'node:crypto';
import { JobRunner, type Adapter } from '../jobs/runner.js';
import type { CollectArgs } from '@browsen/core-protocol';
import type { CallExtension } from '../agent-tools.js';
import { extractRows, isoDate, validateItems, type ExtractedRow, type ListPath } from './extract.js';
import { hideLabelled, isSensitive } from './scrub.js';
import { collectionByteLimit, collectionRowLimit, parseDate, type TableStore } from './table-store.js';

export interface CollectChunk {
  url?: string | undefined;
  status?: number | undefined;
  body?: string | undefined;
  bodyError?: boolean | undefined;
  skippedLarge?: boolean | undefined;
  retryAfter?: number | undefined;
  remaining?: number | undefined;
  reset?: number | undefined;
  dom?: { key: string; text: string; date?: string | undefined; cells?: [string, string][] | undefined }[] | undefined;
  visible?: 'visible' | 'hidden' | undefined;
  scrolled?: boolean | undefined;
}

export const asRecord = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
type Status = 'running' | 'waiting' | 'done' | 'stopped' | 'failed';
type Connection = { call: CallExtension; signal?: AbortSignal | undefined; browser?: string | undefined };
type Job = {
  id: string; tabId: number; origin: string; list: string; browser: string | undefined; args: CollectArgs;
  controller: AbortController; status: Status; started: number; lastUsed: number; pages: number; added: number;
  endpoint?: string; endReason?: string; error?: string; resumeAt?: number; task?: Promise<void>;
  fresh: boolean; preset: string; dom: Map<string, ExtractedRow>; domBytes: number; initial: number;
  consecutive: number; idle: number; notify: Set<() => void>;
  cursor: { idle?: number; still?: boolean; top?: boolean };
  lists: Record<string, ListPath>; undated?: boolean; refused?: boolean; broken?: boolean;
  diag: { visible: string; scrolled: boolean; responses: number; json: number; matched: number; domRows: number; bodyErrors: number; skippedLarge: number; longRows: number; otherApi: number };
};

const dateNames = ['date', 'created_at', 'createdAt', 'published_at', 'publishedAt', 'published', 'timestamp', 'time', 'fecha', 'fecha_publicacion', 'fechaPublicacion', 'publicado', 'creado'];
function rowDate(values: ExtractedRow['values']): string | undefined {
  for (const name of dateNames) {
    const field = Object.keys(values).find(key => key === name || key.endsWith(`.${name}`));
    const date = field && isoDate(values[field]);
    if (date) return date;
  }
}

/** A table row keeps its columns. Its first date also goes to "date", which is what until.before looks at. */
function cellValues(cells: [string, string][], time?: string): ExtractedRow['values'] {
  const shown = hideLabelled(cells.map(([, value]) => value));
  const kept = cells.map(([name], index): [string, string] => [name, shown[index]!]).filter(([name]) => name !== '_row' && !isSensitive(name));
  const day = kept.map(([, value]) => parseDate(value)).find(Number.isFinite);
  const date = isoDate(time) ?? (day === undefined ? null : new Date(day).toISOString());
  return { ...Object.fromEntries(kept), date };
}

/** The address of a list, whichever of its pages is open. A route after "#/" names another list, and so does a filter: "start=2026-01-01". */
function listOf(pathname: string, search: string, hash: string): string {
  const params = new URLSearchParams(search);
  for (const name of ['page', 'p', 'offset', 'start']) if (/^\d{0,7}$/.test(params.get(name) ?? '')) params.delete(name);
  for (const name of ['cursor', 'after']) if (!/^(?:\d{4}-\d\d|1\d{9}(?:\d{3})?$)/.test(params.get(name) ?? '')) params.delete(name);
  return pathname + (params.size ? `?${params}` : '') + (/^#!?\//.test(hash) ? hash : '');
}

function failure(error: string, diag?: Job['diag'], hint?: string) {
  const next = hint ?? (error === 'NEEDS_SIGN_IN' ? 'browsen_handover reason sign_in'
    : error === 'COLLECT_NOTHING' ? 'browsen_tree to inspect the list, or set source and match'
    : error === 'COLLECT_UNKNOWN' ? 'Start a new browsen_collect with url or tabId'
    : error === 'COLLECT_BUSY' ? 'Wait for the collection on this tab or stop it with jobId'
    : error === 'MORE_CONTROL_DELICATE' ? 'Omit more or choose a non-sensitive load-more control'
    : error === 'INVALID_ITEMS_PATH' || error === 'FIELD_SENSITIVE' ? 'items reads the JSON the site receives, not the page: path is dotted keys such as data.items, not a CSS selector. Omit items for a page list, and omit sensitive fields'
    : error === 'PANIC_ACTIVE' ? 'Wait for the user to click Reanudar'
    : error === 'COLLECT_LIMIT' ? 'Free a finished one listed in collections with {jobId, stop: true}, append to one with into, or wait for one to expire (2 h unused)'
    : 'Check the tab, browser and permission level');
  return { ok: false, error, next, ...(diag && { diag }) };
}

export class CollectJobs {
  private readonly jobs = new Map<string, Job>();
  private starting = 0;
  private reservedCollections = 0;
  private readonly runner = new JobRunner(3, 3);
  // The daemon creates one CollectJobs per authenticated client and extension epoch.
  constructor(private readonly tables: TableStore, private readonly ownerId: string = randomUUID()) {}

  private snapshot(snapshotId: string, ownerId: string) {
    if (ownerId !== this.ownerId || typeof snapshotId !== 'string' || !/^c_[a-f0-9]{20}$/.test(snapshotId) ||
        !this.jobs.has(snapshotId) || !this.tables.hasCollection(snapshotId)) throw new Error('SNAPSHOT_UNKNOWN');
    return this.tables.collectionOrigin(snapshotId);
  }

  async run(args: CollectArgs, connect: (browser?: string) => Connection, waitSignal?: AbortSignal,
    finished?: (summary: ReturnType<CollectJobs['result']>, origin: string, browser: string | undefined) => void) {
    const started = Date.now();
    for (const [id, job] of this.jobs) {
      if (!job.task && !this.tables.hasCollection(id)) this.jobs.delete(id);
    }
    let job: Job;
    try {
      if (args.jobId) {
        const found = this.jobs.get(args.jobId);
        if (!found) return failure('COLLECT_UNKNOWN');
        job = found;
        job.lastUsed = Date.now();
        // stop on a job that already ended frees its collection: the agent's only way out of COLLECT_LIMIT.
        if (args.stop && !job.task) {
          this.tables.releaseCollection(job.id);
          this.jobs.delete(job.id);
          return { jobId: job.id, status: 'released' };
        }
        if (args.stop && job.task) {
          job.controller.abort('STOPPED');
          await job.task;
        }
        if (args.resume && job.status === 'stopped' && !job.task) {
          const connection = connect(job.browser);
          if (connection.signal?.aborted) return failure('PANIC_ACTIVE');
          if (this.active() >= 3 || this.busy(job.browser, job.tabId)) return failure('COLLECT_BUSY');
          job.controller = new AbortController();
          job.status = 'running';
          job.started = Date.now();
          job.idle = 0;
          this.launch(job, connection, finished);
        }
      } else {
        if (args.into !== undefined) {
          this.snapshot(args.into, this.ownerId);
          const existing = this.jobs.get(args.into);
          if (existing) existing.lastUsed = Date.now();
        }
        // Continuing a list without repeating how to read it: the same fields, or the columns would split in two.
        const before = args.into === undefined || args.items || args.preset ? undefined : this.jobs.get(args.into)?.args;
        if (before) args = { ...args, ...(before.items && { items: before.items }), ...(before.preset && { preset: before.preset }) };
        validateItems(args.items ?? {});
        if (this.active() >= 3) return failure('COLLECT_BUSY', undefined, 'Three collections are running, which is the most at once: wait for one or stop it with jobId');
        if (!args.into) {
          this.ensureCollectionCapacity();
          this.reservedCollections++;
        }
        this.starting++;
        try {
          const connection = connect(args.browser);
          if (connection.browser === 'firefox') return failure('UNSUPPORTED_ACTION');
          const { call, browser } = connection;
          const permissions = await call('permissions.get', {});
          if (!permissions.ok) return failure(permissions.error);
          const readOnly = asRecord(permissions.result).level === 'read_only';
          if (readOnly && (args.url || args.more || args.fresh === true)) return failure('ACTION_NOT_ALLOWED');
          let tabId = args.tabId;
          let url: unknown, shared = false;
          if (args.url) {
            const opened = await call('tabs.open', { url: args.url, active: false, reuseExisting: false, reuseExactUrl: false, ...(args.space && { space: args.space }) });
            if (!opened.ok) return failure(opened.error);
            const tab = asRecord(opened.result);
            tabId = typeof tab.id === 'number' ? tab.id : undefined;
            url = tab.url;
          } else {
            const listed = await call('tabs.list', {});
            if (!listed.ok) return failure(listed.error);
            const tab = (Array.isArray(listed.result) ? listed.result.map(asRecord) : []).find(tab => tab.id === tabId);
            url = tab?.url;
            // A reload would drop what the user has typed in a tab they shared.
            shared = tab?.shared === true;
          }
          if (args.url && typeof url !== 'string') url = args.url;
          if (tabId === undefined || typeof url !== 'string' || !URL.canParse(url)) return failure('TAB_NOT_AUTHORIZED');
          if (this.busy(browser, tabId) || (args.into && this.jobs.get(args.into)?.task)) return failure('COLLECT_BUSY');
          const { origin, hostname, pathname, search, hash } = new URL(url);
          if (!/^https?:/.test(origin)) return failure('TAB_NOT_AUTHORIZED');
          if (args.into && origin !== this.snapshot(args.into, this.ownerId)) return failure('COLLECT_ORIGIN_MISMATCH');
          const id = args.into ?? this.tables.createCollection(tabId, origin);
          const now = Date.now();
          job = { id, tabId, origin, list: listOf(pathname, search, hash), browser, args, controller: new AbortController(), status: 'running', started: now, lastUsed: now,
            pages: 0, added: 0, idle: 0, consecutive: 0, cursor: {}, lists: {}, notify: new Set(), dom: new Map(), domBytes: 0,
            fresh: !readOnly && (args.fresh ?? !shared), initial: this.tables.describe(id).rowCount,
            preset: args.preset && args.preset !== 'auto' ? args.preset : /^(?:www\.)?(?:x|twitter)\.com$/.test(hostname) ? 'x_posts' : 'none',
            diag: { visible: '', scrolled: false, responses: 0, json: 0, matched: 0, domRows: 0, bodyErrors: 0, skippedLarge: 0, longRows: 0, otherApi: 0 } };
          this.jobs.set(id, job);
          this.launch(job, connection, finished);
        } finally {
          this.starting--;
          if (!args.into) this.reservedCollections--;
        }
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : 'COLLECT_FAILED';
      if (code !== 'COLLECT_LIMIT') return failure(code);
      // Found in the real phase on 2026-12-18: a new session could not tell which jobIds filled the quota.
      return { ...failure(code), collections: [...this.jobs.values()].filter(item => this.tables.hasCollection(item.id))
        .map(item => ({ jobId: item.id, status: item.status, origin: item.origin, items: this.tables.describe(item.id).rowCount })) };
    }
    const waitMs = (args.wait ?? 100) * 1000 - (Date.now() - started);
    if ((job.status === 'running' || job.status === 'waiting') && waitMs > 0) {
      const signal = waitSignal ?? new AbortController().signal;
      const wait = AbortSignal.any([signal, AbortSignal.timeout(waitMs)]);
      await new Promise<void>(resolve => {
        const done = () => {
          job.notify.delete(done);
          wait.removeEventListener('abort', done);
          resolve();
        };
        job.notify.add(done);
        wait.addEventListener('abort', done, { once: true });
        if (wait.aborted) done();
      });
    }
    if (waitSignal?.reason === 'PANIC_ACTIVE' && job.task) await job.task;
    return this.result(job, args.previewRows ?? job.args.previewRows);
  }

  private ensureCollectionCapacity() {
    while (true) {
      try {
        this.tables.requireCollectionCapacity(this.reservedCollections);
        return;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'COLLECT_LIMIT') throw error;
        let oldest: Job | undefined;
        for (const candidate of this.jobs.values()) {
          if (candidate.task || candidate.status === 'running' || candidate.status === 'waiting') continue;
          if (!this.tables.hasCollection(candidate.id)) {
            this.jobs.delete(candidate.id);
            continue;
          }
          if (!oldest || candidate.lastUsed < oldest.lastUsed || (candidate.lastUsed === oldest.lastUsed && candidate.started < oldest.started)) {
            oldest = candidate;
          }
        }
        if (!oldest) throw error;
        this.tables.releaseCollection(oldest.id);
        this.jobs.delete(oldest.id);
      }
    }
  }

  private active() { return this.starting + [...this.jobs.values()].filter(job => job.task && (job.status === 'running' || job.status === 'waiting')).length; }
  private busy(browser: string | undefined, tabId: number) {
    return [...this.jobs.values()].some(job => job.task && (job.status === 'running' || job.status === 'waiting') && job.browser === browser && job.tabId === tabId);
  }

  private launch(job: Job, connection: Connection,
    finished?: (summary: ReturnType<CollectJobs['result']>, origin: string, browser: string | undefined) => void) {
    const lifetime = AbortSignal.any([job.controller.signal, ...(connection.signal ? [connection.signal] : [])]);
    const deadline = job.started + (job.args.until?.minutes ?? 120) * 60_000;
    const context = { ownerId: this.ownerId, signal: lifetime, deadline };
    const { adapter, expire, keep } = this.collect(job, connection.call);
    this.tables.setUnfinished(job.id, true, job.list);
    const ticket = this.runner.submit(context, adapter, { snapshotId: job.id });
    // Only terminal transitions complete this promise. A rate limit wakes current callers separately.
    job.task = this.runner.wait(context, ticket.jobId, { afterVersion: Infinity, waitMs: deadline - job.started + 1 }).then(final => {
      if (final.status === 'cancelled') { keep(); job.status = 'stopped'; }
      else if (final.error === 'RUN_DEADLINE') expire();
      else if (final.status !== 'done') throw new Error(final.error ?? 'COLLECT_FAILED');
    }).catch(error => {
      keep();
      if (lifetime.aborted) { job.status = 'stopped'; return; }
      job.error = error instanceof Error && /^[A-Z][A-Z0-9_]*(?::https?:\/\/[^\s]+)?$/.test(error.message) ? error.message : 'COLLECT_FAILED';
      job.status = 'failed';
    }).finally(() => {
      delete job.task;
      this.tables.setUnfinished(job.id, job.status !== 'done' || job.endReason === 'limit' || job.endReason === 'minutes' || job.diag.longRows > 0 || job.broken === true ||
        // An answer that could not be read may have carried rows.
        (job.args.source !== 'dom' && job.diag.skippedLarge + job.diag.bodyErrors > 0), job.list);
      if (job.status !== 'stopped') {
        job.dom.clear();
        job.domBytes = 0;
      }
      // An empty failure keeps nothing worth one of the five places.
      if (job.status === 'failed' && !job.initial && !job.added) this.tables.releaseCollection(job.id);
      for (const notify of job.notify) notify();
      finished?.(this.result(job, 0), job.origin, job.browser);
    });
  }

  private result(job: Job, previewRows = 3) {
    if (job.status === 'failed') return { jobId: job.id, status: job.status, ...failure(job.error ?? 'COLLECT_FAILED', job.diag),
      ...(job.initial + job.added && { items: job.initial + job.added, kept: `browsen_query {"snapshotId":"${job.id}"}` }) };
    // Rows read from the page wait until the job knows that no API brings them. They count already.
    const pending = job.task && !job.endpoint && !job.endReason && job.args.source !== 'dom' ? job.dom.size : 0;
    const items = job.initial + job.added + pending;
    if (job.status === 'waiting') return { jobId: job.id, status: job.status, reason: 'RATE_LIMIT', resumeAt: new Date(job.resumeAt!).toISOString(), items };
    if (job.status !== 'done') {
      const elapsedS = Math.round((Date.now() - job.started) / 1000);
      return { jobId: job.id, status: job.status, items, new: job.added + pending, pages: job.pages, elapsedS, tabId: job.tabId,
        ...(job.status === 'stopped' && items && { next: `browsen_query {"snapshotId":"${job.id}"}, or resume: true to go on` }),
        ...(job.args.until?.count && job.added > 0 && { etaMin: Math.max(0, Math.ceil((job.args.until.count - items) * elapsedS / job.added / 60)) }) };
    }
    const { columns } = this.tables.describe(job.id);
    const rows = previewRows > 0 ? this.tables.query(job.id, { rows: Array.from({ length: previewRows }, (_, i) => i + 1) }, previewRows).rows : [];
    // Ids stay in the daemon as row keys: say so instead of dropping a requested field without a word.
    const kept = Object.keys(job.args.items?.fields ?? {}).filter(name => /^(?:id|id_str|rest_id|uuid|.*_id)$/i.test(name));
    // Paging with a "more" button needs no scrolling: only a list that never moved by itself may be stuck.
    const stuck = !job.diag.scrolled && !job.args.more && job.endReason !== 'count' && job.endReason !== 'before';
    return { jobId: job.id, status: job.status, endReason: job.endReason, items, source: job.endpoint ? 'api' : 'dom',
      ...(job.endpoint && { endpoint: new URL(job.endpoint).origin }), columns,
      preview: rows.map(row => columns.map(column => row[column] ?? null)),
      ...((!items || job.diag.otherApi + job.diag.bodyErrors + job.diag.skippedLarge + job.diag.longRows > 0) && { diag: job.diag }),
      ...(kept.length && { keptInDaemon: kept }),
      ...(job.diag.otherApi && { otherApiHint: `${job.diag.otherApi} JSON responses from other API paths were ignored; to collect them too, run again with match set to part of their path.` }),
      ...(job.undated && { beforeHint: 'until.before had no effect: the rows carry no date column. Map one with items.fields, for example {date: "path.to.date"}.' }),
      // A short list that fits on screen never scrolls either, so the rows come first and the doubt second.
      ...(job.broken && { incomplete: true, errorHint: 'The site failed while it served this list, so rows may be missing. Collect it again later with into.' }),
      ...(stuck && { scrollHint: 'The page never scrolled. If the list should be longer, find its scroll container with browsen_tree.' }),
      // Found by the tester on 2026-12-24: a cookie wall took the wheel, and five headlines looked like the whole front page.
      ...(!stuck && !job.endpoint && job.endReason === 'end_of_list' && items < 10 && items < (job.args.until?.count ?? 0) && { shortHint: 'Fewer rows than asked. A cookie notice or a dialog may be holding the page: look with browsen_screenshot, close it and collect again.' }),
      next: `browsen_query {"snapshotId":"${job.id}"}` };
  }

  private collect(job: Job, call: CallExtension) {
    const { args, diag, id, preset } = job;
    const count = args.until?.count ?? collectionRowLimit;
    const finish = (reason: string) => { job.endReason = reason; job.status = 'done'; };
    const append = (rows: ExtractedRow[]) => {
      const before = args.until?.before;
      // A pinned old post at the top does not end the list: old rows are skipped, and only an old last row stops.
      const dates = before ? rows.map(row => rowDate(row.values)) : [];
      const isOld = (date: string | undefined) => date !== undefined && date < before!;
      if (before && rows.length && dates.every(date => date === undefined)) job.undated = true;
      const reached = isOld(dates.filter(date => date !== undefined).at(-1));
      const { added, limited, tooLong } = this.tables.append(id, before ? rows.filter((_, i) => !isOld(dates[i])) : rows, count);
      job.added += added;
      diag.longRows += tooLong;
      if (job.initial + job.added >= count) finish(args.until?.count ? 'count' : 'limit');
      else if (reached) finish('before');
      else if (limited) finish('limit');
    };
    // Found by the tester on 2026-12-24: stopping a list, or closing its tab, threw away every row read from the page.
    // From then on the page itself is the source: an API found later would repeat those rows.
    const keep = () => {
      if (job.endpoint || !job.dom.size || job.endReason) return;
      append([...job.dom.values()]);
      job.args = { ...job.args, source: 'dom' };
    };
    const expire = () => {
      keep();
      if (!job.endReason) finish('minutes');
      if (!job.initial && !job.added) throw new Error('COLLECT_NOTHING');
    };
    const page = async (lifetime: AbortSignal, end: number) => {
      const before = job.added;
      const tranche = new AbortController();
      const signal = AbortSignal.any([lifetime, tranche.signal]);
      let pauseUntil = 0;
      let denied = false;
      let received = 0;
      const onChunk = (chunk: CollectChunk) => {
        if (signal.aborted) return;
        if (chunk.visible) diag.visible = chunk.visible;
        if (chunk.scrolled) diag.scrolled = true;
        if (chunk.skippedLarge) diag.skippedLarge++;
        if (chunk.dom) {
          diag.domRows += chunk.dom.length;
          const toRow = (raw: NonNullable<CollectChunk['dom']>[number]) => ({ key: raw.key, ...(raw.cells && { onScreen: true }), values: raw.cells ? cellValues(raw.cells, raw.date) : { text: raw.text, date: isoDate(raw.date) ?? null } });
          if (args.source === 'dom') append(chunk.dom.map(toRow));
          else if (!job.endpoint) {
            for (const raw of chunk.dom) {
              if (job.dom.size >= count) break;
              if (job.dom.has(raw.key)) continue;
              const row = toRow(raw);
              const bytes = Buffer.byteLength(JSON.stringify(row));
              if (job.domBytes + bytes > collectionByteLimit) { append([...job.dom.values()]); if (!job.endReason) finish('limit'); break; }
              job.dom.set(row.key, row); job.domBytes += bytes;
            }
            // Found in the real phase on 2026-12-18: Open Library has no list API, and scrolling the whole page
            // for rows already on screen took 26 s. Without a preset or match, enough page rows end the job.
            if (preset === 'none' && !args.match && job.dom.size >= count) append([...job.dom.values()]);
          }
        } else if (chunk.url && URL.canParse(chunk.url)) {
          const url = new URL(chunk.url);
          const endpoint = url.origin + url.pathname;
          // Without match the first API that yields rows owns the job, numbered pages of it included
          // (/items-2.json, /page/3); with match the agent already chose the calls. Other APIs are counted.
          const shape = (path: string) => path.replace(/\d+/g, '0');
          if (job.endpoint && shape(job.endpoint) !== shape(endpoint) && !args.match) { if ((chunk.status ?? 0) < 500) diag.otherApi++; return; }
          diag.responses++;
          if (chunk.bodyError && chunk.status !== 204) diag.bodyErrors++;
          // Before any row, nothing says this call is the list: a page asks many others that refuse a visitor.
          if (chunk.status === 401 || chunk.status === 403) { if (args.match || job.endpoint) denied = true; else job.refused = true; }
          // Later rows clear it: the page asked again.
          if (job.endpoint && (chunk.status ?? 0) >= 500) job.broken = true;
          if (chunk.body) {
            let json: unknown;
            try {
              json = JSON.parse(chunk.body, (_key, value: unknown, context?: { source?: string }) =>
                typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? '')
                  ? context?.source : value);
            } catch { return; }
            diag.json++;
            const rows = extractRows(json, args.items, preset, job.lists[shape(endpoint)] ??= {});
            if (rows.length) {
              job.endpoint = endpoint;
              job.dom.clear();
              job.domBytes = 0;
              received++;
              job.pages++;
              job.broken = false;
              diag.matched += rows.length;
              append(rows);
              if (job.added > before) job.consecutive = 0;
            }
          }
          if (chunk.status === 429 || (chunk.remaining === 0 && job.endpoint === endpoint)) {
            job.consecutive++;
            const now = Date.now();
            pauseUntil = Math.max(now + (chunk.retryAfter ?? 0) * 1000, (chunk.reset ?? 0) * 1000);
            if (pauseUntil <= now) pauseUntil = now + Math.min(900, 60 * 2 ** (job.consecutive - 1)) * 1000;
          }
        }
        if (denied || pauseUntil || job.status === 'done') tranche.abort();
      };
      const callPromise = call('tab.collect', {
        tabId: job.tabId, expectedOrigin: job.origin, jobId: id, cursor: job.cursor, fresh: job.fresh, source: args.source ?? 'auto',
        idle: args.until?.idle ?? 5, ...(args.more && { more: { name: args.more.name, ...(args.more.role && { role: args.more.role }) } }),
        ...(args.match ? { match: args.match } : preset === 'x_posts' ? { match: '/graphql/' } : {}),
      }, Math.min(118_000, Math.max(7500, end - Date.now())), { signal, onChunk });
      const result = await new Promise<Awaited<typeof callPromise> | undefined>((resolve, reject) => {
        if (signal.aborted) {
          void callPromise.catch(() => undefined);
          resolve(undefined);
          return;
        }
        const onAbort = () => {
          void callPromise.catch(() => undefined);
          resolve(undefined);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        callPromise.then(
          res => { signal.removeEventListener('abort', onAbort); resolve(res); },
          err => { signal.removeEventListener('abort', onAbort); reject(err); },
        );
      });
      tranche.abort();
      if (lifetime.aborted) return;
      job.fresh = false;
      if (job.endReason) return;
      if (denied) throw new Error('NEEDS_SIGN_IN');
      if (pauseUntil) {
        if (job.consecutive >= 3) { finish('limit'); return; }
        return pauseUntil;
      }
      if (!result) return;
      if (!result.ok) throw new Error(result.error);
      const data = asRecord(result.result);
      const stats = asRecord(data.diag);
      if (stats.visible === 'visible' || stats.visible === 'hidden') diag.visible = stats.visible;
      diag.scrolled ||= stats.scrolled === true;
      const cursor = asRecord(data.cursor);
      if (typeof cursor.idle === 'number' && Number.isSafeInteger(cursor.idle) && cursor.idle >= 0) {
        job.cursor = { idle: cursor.idle, still: cursor.still === true, top: cursor.top === true };
        job.idle = cursor.idle;
      } else job.idle = received || job.added !== before ? 0 : job.idle + Number(data.rounds ?? 1);
      if (data.endOfList === true || job.idle >= (args.until?.idle ?? 5)) {
        if (!job.endpoint && job.dom.size) append([...job.dom.values()]);
        if (!job.endReason) finish(data.endOfList === true ? 'end_of_list' : 'idle');
      }
    };
    const adapter: Adapter<{ snapshotId: string }> = {
      next: (state, receipt) => {
        if (job.initial >= count) finish('count');
        if (job.endReason) {
          if (!job.initial && !job.added) throw new Error(job.refused ? 'NEEDS_SIGN_IN' : 'COLLECT_NOTHING');
          return { type: 'done', result: job.endReason };
        }
        // The runner passes the same receipt back after waking. Consume each pause only once.
        if (job.status !== 'waiting' && typeof receipt === 'number' && receipt > Date.now()) {
          job.status = 'waiting';
          job.resumeAt = receipt;
          for (const notify of job.notify) notify();
          return { type: 'wait', waitMs: receipt - Date.now() };
        }
        job.status = 'running';
        delete job.resumeAt;
        return { type: 'command', execute: reservation => {
          reservation.check();
          this.snapshot(state.snapshotId, reservation.ownerId);
          return page(reservation.signal, reservation.deadline);
        } };
      },
    };
    return { adapter, expire, keep };
  }
}
