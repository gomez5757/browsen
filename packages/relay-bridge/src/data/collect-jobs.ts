import { setTimeout as delay } from 'node:timers/promises';
import type { CollectArgs } from '@browsen/core-protocol';
import type { CallExtension } from '../agent-tools.js';
import { extractRows, isoDate, validateItems, type ExtractedRow } from './extract.js';
import { collectionRowLimit, type TableStore } from './table-store.js';

export interface CollectChunk {
  url?: string | undefined;
  status?: number | undefined;
  body?: string | undefined;
  bodyError?: boolean | undefined;
  skippedLarge?: boolean | undefined;
  retryAfter?: number | undefined;
  remaining?: number | undefined;
  reset?: number | undefined;
  dom?: { key: string; text: string; date?: string | undefined }[] | undefined;
  visible?: 'visible' | 'hidden' | undefined;
  scrolled?: boolean | undefined;
}

export const asRecord = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
type Status = 'running' | 'waiting' | 'done' | 'stopped' | 'failed';
type Connection = { call: CallExtension; signal?: AbortSignal | undefined; browser?: string | undefined };
type Job = {
  id: string; tabId: number; origin: string; browser: string | undefined; args: CollectArgs;
  controller: AbortController; status: Status; started: number; pages: number; added: number;
  endpoint?: string; endReason?: string; error?: string; resumeAt?: number; task?: Promise<void>;
  fresh: boolean; preset: string; dom: Map<string, ExtractedRow>; domBytes: number; initial: number;
  consecutive: number; idle: number; notify: Set<() => void>;
  diag: { visible: string; scrolled: boolean; responses: number; json: number; matched: number; domRows: number; bodyErrors: number; skippedLarge: number; otherApi: number };
};

function failure(error: string, diag?: Job['diag']) {
  const next = error === 'NEEDS_SIGN_IN' ? 'browsen_handover reason sign_in'
    : error === 'COLLECT_NOTHING' ? 'browsen_tree to inspect the list, or set source and match'
    : error === 'COLLECT_UNKNOWN' ? 'Start a new browsen_collect with url or tabId'
    : error === 'COLLECT_BUSY' ? 'Wait for the collection on this tab or stop it with jobId'
    : error === 'MORE_CONTROL_DELICATE' ? 'Omit more or choose a non-sensitive load-more control'
    : error === 'INVALID_ITEMS_PATH' || error === 'FIELD_SENSITIVE' ? 'Check items paths and omit sensitive fields'
    : error === 'PANIC_ACTIVE' ? 'Wait for the user to click Reanudar'
    : error === 'COLLECT_LIMIT' ? 'Free a finished one listed in collections with {jobId, stop: true}, append to one with into, or wait for one to expire (2 h unused)'
    : 'Check the tab, browser and permission level';
  return { ok: false, error, next, ...(diag && { diag }) };
}

export class CollectJobs {
  private readonly jobs = new Map<string, Job>();
  private starting = 0;
  private reservedCollections = 0;
  constructor(private readonly tables: TableStore) {}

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
        validateItems(args.items ?? {});
        if (this.active() >= 3) return failure('COLLECT_BUSY');
        if (!args.into) {
          this.tables.requireCollectionCapacity(this.reservedCollections);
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
          if (args.into) this.tables.collectionOrigin(args.into);
          let tabId = args.tabId;
          let url: unknown;
          if (args.url) {
            const opened = await call('tabs.open', { url: args.url, active: false, reuseExisting: false, ...(args.space && { space: args.space }) });
            if (!opened.ok) return failure(opened.error);
            const tab = asRecord(opened.result);
            tabId = typeof tab.id === 'number' ? tab.id : undefined;
            url = tab.url;
          } else {
            const listed = await call('tabs.list', {});
            if (!listed.ok) return failure(listed.error);
            url = (Array.isArray(listed.result) ? listed.result.map(asRecord) : []).find(tab => tab.id === tabId)?.url;
          }
          if (args.url && typeof url !== 'string') url = args.url;
          if (tabId === undefined || typeof url !== 'string' || !URL.canParse(url)) return failure('TAB_NOT_AUTHORIZED');
          if (this.busy(browser, tabId) || (args.into && this.jobs.get(args.into)?.task)) return failure('COLLECT_BUSY');
          const { origin, hostname } = new URL(url);
          if (!/^https?:/.test(origin)) return failure('TAB_NOT_AUTHORIZED');
          if (args.into && origin !== this.tables.collectionOrigin(args.into)) return failure('COLLECT_ORIGIN_MISMATCH');
          const id = args.into ?? this.tables.createCollection(tabId, origin);
          job = { id, tabId, origin, browser, args, controller: new AbortController(), status: 'running', started: Date.now(),
            pages: 0, added: 0, idle: 0, consecutive: 0, notify: new Set(), dom: new Map(), domBytes: 0,
            fresh: !readOnly && args.fresh !== false, initial: this.tables.describe(id).rowCount,
            preset: args.preset && args.preset !== 'auto' ? args.preset : /^(?:www\.)?(?:x|twitter)\.com$/.test(hostname) ? 'x_posts' : 'none',
            diag: { visible: '', scrolled: false, responses: 0, json: 0, matched: 0, domRows: 0, bodyErrors: 0, skippedLarge: 0, otherApi: 0 } };
          this.jobs.set(id, job);
          this.launch(job, connection, finished);
        } finally {
          this.starting--;
          if (!args.into) this.reservedCollections--;
        }
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : 'COLLECT_FAILED';
      if (code !== 'COLLECT_LIMIT') return failure(code === 'SNAPSHOT_UNKNOWN' ? 'COLLECT_UNKNOWN' : code);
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

  private active() { return this.starting + [...this.jobs.values()].filter(job => job.task).length; }
  private busy(browser: string | undefined, tabId: number) {
    return [...this.jobs.values()].some(job => job.task && job.browser === browser && job.tabId === tabId);
  }

  private launch(job: Job, connection: Connection,
    finished?: (summary: ReturnType<CollectJobs['result']>, origin: string, browser: string | undefined) => void) {
    const lifetime = AbortSignal.any([job.controller.signal, ...(connection.signal ? [connection.signal] : [])]);
    job.task = this.collect(job, connection.call, lifetime).catch(error => {
      if (lifetime.aborted) { job.status = 'stopped'; return; }
      job.error = error instanceof Error && /^[A-Z][A-Z0-9_]*(?::https?:\/\/[^\s]+)?$/.test(error.message) ? error.message : 'COLLECT_FAILED';
      job.status = 'failed';
    }).finally(() => {
      delete job.task;
      if (job.status !== 'stopped') {
        job.dom.clear();
        job.domBytes = 0;
      }
      for (const notify of job.notify) notify();
      finished?.(this.result(job, 0), job.origin, job.browser);
    });
  }

  private result(job: Job, previewRows = 3) {
    if (job.status === 'failed') return { jobId: job.id, status: job.status, ...failure(job.error ?? 'COLLECT_FAILED', job.diag) };
    const items = job.initial + job.added;
    if (job.status === 'waiting') return { jobId: job.id, status: job.status, reason: 'RATE_LIMIT', resumeAt: new Date(job.resumeAt!).toISOString(), items };
    if (job.status !== 'done') {
      const elapsedS = Math.round((Date.now() - job.started) / 1000);
      return { jobId: job.id, status: job.status, items, new: job.added, pages: job.pages, elapsedS, tabId: job.tabId,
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
      preview: rows.map(row => columns.map(column => row[column] ?? null)), diag: job.diag,
      ...(kept.length && { keptInDaemon: kept }),
      ...(job.diag.otherApi && { otherApiHint: `${job.diag.otherApi} JSON responses from other API paths were ignored; to collect them too, run again with match set to part of their path.` }),
      // A short list that fits on screen never scrolls either, so the rows come first and the doubt second.
      ...(stuck && { scrollHint: 'The page never scrolled. If the list should be longer, find its scroll container with browsen_tree.' }),
      next: `browsen_query {"snapshotId":"${job.id}"}` };
  }

  private async collect(job: Job, call: CallExtension, lifetime: AbortSignal) {
    const { args, diag, id, preset } = job;
    const end = job.started + (args.until?.minutes ?? 120) * 60_000;
    const count = args.until?.count ?? collectionRowLimit;
    const finish = (reason: string) => { job.endReason = reason; job.status = 'done'; };
    const append = (rows: ExtractedRow[]) => {
      const before = args.until?.before;
      const cutoff = before ? rows.findIndex(row => typeof row.values.date === 'string' && row.values.date < before) : -1;
      const { added, limited } = this.tables.append(id, cutoff < 0 ? rows : rows.slice(0, cutoff), count);
      job.added += added;
      if (job.initial + job.added >= count) finish(args.until?.count ? 'count' : 'limit');
      else if (cutoff >= 0) finish('before');
      else if (limited) finish('limit');
    };
    if (job.initial >= count) { finish('count'); return; }
    while (Date.now() < end && !lifetime.aborted && job.status === 'running') {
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
          const dom = chunk.dom.map(row => ({ key: row.key, values: { text: row.text, date: isoDate(row.date) ?? null } }));
          if (args.source === 'dom') append(dom);
          else if (!job.endpoint) {
            for (const row of dom) {
              const bytes = Buffer.byteLength(JSON.stringify(row));
              if (job.domBytes + bytes > 8_000_000 || job.dom.size >= count) break;
              if (!job.dom.has(row.key)) { job.dom.set(row.key, row); job.domBytes += bytes; }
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
          if (job.endpoint && shape(job.endpoint) !== shape(endpoint) && !args.match) { diag.otherApi++; return; }
          diag.responses++;
          if (chunk.bodyError) diag.bodyErrors++;
          if (chunk.status === 401 || chunk.status === 403) denied = true;
          if (chunk.body) {
            let json: unknown;
            try {
              json = JSON.parse(chunk.body, (_key, value: unknown, context?: { source?: string }) =>
                typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? '')
                  ? context?.source : value);
            } catch { return; }
            diag.json++;
            const rows = extractRows(json, args.items, preset);
            if (rows.length) {
              job.endpoint = endpoint;
              job.dom.clear();
              job.domBytes = 0;
              received++;
              job.pages++;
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
      const result = await call('tab.collect', {
        tabId: job.tabId, expectedOrigin: job.origin, jobId: id, fresh: job.fresh, source: args.source ?? 'auto',
        idle: args.until?.idle ?? 5, ...(args.more && { more: { name: args.more.name, ...(args.more.role && { role: args.more.role }) } }),
        ...(args.match ? { match: args.match } : preset === 'x_posts' ? { match: '/graphql/' } : {}),
      }, Math.min(118_000, Math.max(7500, end - Date.now())), { signal, onChunk });
      job.fresh = false;
      if (lifetime.aborted) break;
      if (job.endReason) return;
      if (denied) throw new Error('NEEDS_SIGN_IN');
      if (pauseUntil) {
        if (job.consecutive >= 3) { finish('limit'); return; }
        job.status = 'waiting';
        job.resumeAt = pauseUntil;
        for (const notify of job.notify) notify();
        await delay(Math.max(0, Math.min(end, pauseUntil) - Date.now()), undefined, { signal: lifetime }).catch(() => undefined);
        job.status = 'running';
        delete job.resumeAt;
        continue;
      }
      if (!result.ok) throw new Error(result.error);
      const data = asRecord(result.result);
      const stats = asRecord(data.diag);
      if (stats.visible === 'visible' || stats.visible === 'hidden') diag.visible = stats.visible;
      diag.scrolled ||= stats.scrolled === true;
      job.idle = received || job.added !== before ? 0 : job.idle + Number(data.rounds ?? 1);
      if (data.endOfList === true || job.idle >= (args.until?.idle ?? 5)) {
        if (!job.endpoint && job.dom.size) append([...job.dom.values()]);
        if (!job.endReason) finish(data.endOfList === true ? 'end_of_list' : 'idle');
      }
    }
    if (lifetime.aborted) { job.status = 'stopped'; return; }
    if (!job.endpoint && job.dom.size && !job.endReason) append([...job.dom.values()]);
    if (!job.endReason) finish('minutes');
    if (!job.initial && !job.added) throw new Error('COLLECT_NOTHING');
  }
}
