import { randomUUID } from 'node:crypto';
import { EvalStepSchema, OriginSchema } from '@browsen/core-protocol';
import { permissionLevel } from './recipes/plans.js';
import { IsolatedSessionManager } from './isolated-session.js';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { blockedSiteOrigin, CollectSchema, ExtensionViewerPayloadSchema, HandshakeRequestSchema, negotiateCapabilities, PROTOCOL_VERSION, type SitePolicy } from '@browsen/core-protocol';
import { startBridge } from '@browsen/native-host';
import type { BridgePeer, TransportOptions } from '@browsen/native-host';
import { z } from 'zod';
import { keepVisibleMatches, nameBareLines, searchLines } from './data/page-search.js';
import { scrubPart, scrubText } from './data/scrub.js';
import { CollectJobs, type CollectChunk } from './data/collect-jobs.js';
import { parseRecording, saveRecording } from './io/recording.js';
import { savePdf } from './io/pdf.js';
import { writeVerifiedFile } from './io/verified-file.js';
import { agentTools, createAgentToolContext, LONG_EXEC_MS, runAgentTool, type CallExtension } from './agent-tools.js';
import { BatchReads, unsupportedBatch } from './jobs/batch.js';
import { detectPasswordManagers, PasswordManagerHub } from './auth/password-managers.js';
import { CredentialVault, normalizeLoginOrigin } from './auth/vault.js';
import type { BlindLoginField } from './auth/vault.js';
import { PiiScrubber, redactSessionSecrets, registerSessionSecret } from './pii/scrubber.js';
import { BitwardenSession, bitwardenRunner, defaultBitwardenSession, type BitwardenRunner } from './auth/bitwarden.js';
import { attachSecrets, discardStaged, finishSecretRun, prepareSecretRun, registerRememberedSecrets, rememberNewPassword, saveAccountInVault, type SecretRun } from './secrets.js';
import { RecipeSchedules, type Batch as ScheduleBatch } from './recipes/schedules.js';
import { RecipeJobs } from './recipes/jobs.js';
import { daemonDataRoot, readSitePolicy } from './site-policy.js';
import { ActivityLog, logQuerySchema, activityOrigin, collectEvidence, type Activity } from './activity-log.js';
import { ViewerHub, type ViewerExtensionHandle } from './viewer-hub.js';

const EXEC_TIMEOUT_MS = 20_000;
// Heavy reads and waits get the long timeout; the extension stops a little earlier, so it never acts after the reply.
const LONG_ACTIONS = new Set(['tab.run', 'tab.wait', 'tab.tree', 'tab.read', 'tab.timings', 'tab.tables', 'tab.state_blocks', 'tab.screenshot', 'tab.diagnostics', 'tab.fetch', 'user.handover',
  'download.watch', 'tab.set_files', 'tab.act', 'tab.collect', 'tab.accessibility', 'tabs.open']);
const DEADLINE_MARGIN_MS = 3000;
const MAX_ARGS_BYTES = 512 * 1024;
const MAX_CONCURRENT_PER_PEER = 32;
const PANIC_ACK_MS = 1500;
const MAX_PENDING_WRITES = 64;
const MAX_PENDING_WRITE_BYTES = 4 * 1024 * 1024;
// Answers asked for at the same time wait their turn up to here.
const MAX_PENDING_RESULT_BYTES = 32 * 1024 * 1024;

function actionTimeout(action: string): number {
  if (LONG_ACTIONS.has(action)) return LONG_EXEC_MS;
  return EXEC_TIMEOUT_MS;
}
const handshake = {
  minVersion: PROTOCOL_VERSION, maxVersion: PROTOCOL_VERSION, capabilities: { features: [], security: [] },
};
// Other roles retain their existing handshake.
function negotiateClient(client: z.infer<typeof HandshakeRequestSchema>) {
  if (client.maxVersion < 3 || client.minVersion > 3) return negotiateCapabilities(client, handshake);
  if (client.capabilities.security.length) return { ok: false, code: 'SECURITY_DOWNGRADE' } as const;
  const features: string[] = client.capabilities.features.filter(feature => feature === 'ownership-v1' || feature === 'batch-read-v1');
  if (client.requiredFeatures?.some(feature => !features.includes(feature))) {
    return { ok: false, code: 'CAPABILITY_INCOMPATIBLE' } as const;
  }
  return { ok: true, version: 3, capabilities: { features, security: [] } } as const;
}
const id = z.string().min(1).max(256);
const mode = z.enum(['strict_read', 'interactive']);
const browserName = z.string().min(1).max(32);
const profileName = z.string().trim().min(1).max(40);
const command = z.discriminatedUnion('type', [
  z.object({ type: z.literal('cli:status'), requestId: id }),
  z.object({ type: z.literal('cli:panic'), requestId: id, operation: z.enum(['stop', 'status', 'reset']).optional() }),
  z.strictObject({ type: z.literal('cli:isolated'), requestId: id, isolated: z.literal(true) }),
  z.object({ type: z.literal('cli:cancel'), requestId: id }),
  z.object({ type: z.literal('cli:exec'), requestId: id, action: id, args: z.json(), mode, browser: browserName.optional(), profile: profileName.optional() }),
  z.object({ type: z.literal('cli:tool'), requestId: id, name: id, arguments: z.json(), mode, browser: browserName.optional(), profile: profileName.optional() }),
  // Only the `browsen bitwarden` command sends this; MCP tools have no way to build it.
  z.object({ type: z.literal('cli:bitwarden'), requestId: id, session: z.string().min(1).max(4096).nullable() }),
]);
const extensionIds = { connectionId: id, panicId: z.string().max(256) };
const panicState = z.array(z.tuple([browserName, extensionIds.panicId.nullable()]));
const extensionMessage = z.union([z.object({ type: z.literal('extension:pdf'), ...extensionIds, requestId: id,
  // A batch element opened (true) or finished (false) an approval. It shares the channel of the files of a run.
  step: z.int().min(0).max(49), on: z.boolean() }), z.discriminatedUnion('type', [
  z.object({ type: z.literal('extension:hello'), ...extensionIds, browser: browserName.optional(), profile: profileName.optional().catch(undefined), install: z.uuid().optional().catch(undefined), viewer: z.literal(1).optional(),
    resumedPanicId: extensionIds.panicId.optional().catch(undefined) }),
  z.object({ type: z.literal('extension:viewer'), ...extensionIds, payload: ExtensionViewerPayloadSchema }),
  z.object({ type: z.literal('extension:panic'), ...extensionIds }),
  z.object({ type: z.literal('extension:resume'), ...extensionIds }),
  z.object({ type: z.literal('extension:log'), ...extensionIds, requestId: id, day: z.string().max(10),
    // What the log page asks for. The extension passes it on as it is.
    // A page from before 0.14 sends a number.
    offset: z.union([logQuerySchema, z.int().nonnegative().transform(before => before ? { before } : {})]).optional(), image: z.string().max(100).optional() }),
  z.object({ type: z.literal('extension:pdf'), ...extensionIds, requestId: id,
    step: z.int().min(0).max(49), folder: z.string().max(128), name: z.string().max(120), data: z.string() }),
  z.object({ type: z.literal('extension:collect'), ...extensionIds, requestId: id,
    url: z.string().max(2048).optional(), body: z.string().max(4_200_000).optional(), status: z.int().min(100).max(599).optional(),
    bodyError: z.boolean().optional(), skippedLarge: z.boolean().optional(),
    visible: z.enum(['visible', 'hidden']).optional(), scrolled: z.boolean().optional(),
    retryAfter: z.int().min(0).max(86400).optional(), remaining: z.int().nonnegative().optional(), reset: z.int().min(0).max(4_000_000_000).optional(),
    dom: z.array(z.object({ key: z.string().max(8192), text: z.string().max(8192), date: z.string().max(200).optional(),
      cells: z.array(z.tuple([z.string().max(200), z.string().max(8192)])).max(30).optional() })).max(500).optional() }),
  z.object({ type: z.literal('extension:exec-result'), requestId: id, ok: z.boolean(),
    result: z.json().optional(), error: z.string().optional(), logOrigin: z.string().max(2048).optional(),
    connectionId: extensionIds.connectionId.optional(), panicId: extensionIds.panicId.optional() }),
  z.strictObject({
    type: z.literal('extension:firefox-structure'),
    snapshot: z.strictObject({
      role: z.literal('document'),
      children: z.array(z.strictObject({
        role: z.enum(['main', 'heading', 'table', 'list']),
        text: z.string().regex(/^\d{1,9}$/),
      })).length(4).refine(children => new Set(children.map(child => child.role)).size === 4),
    }),
  }),
])]);

type Json = z.infer<ReturnType<typeof z.json>>;
type Result = { ok: true; result: Json } | { ok: false; error: string; asked?: number };
interface Extension {
  session: symbol;
  spaces: Map<number, string>;
  peer: BridgePeer;
  signal: AbortSignal;
  write(message: object, canSend?: () => boolean): Promise<void>;
  connectionId: string;
  panicId: string;
  browser: string;
  /** Name the user gave this browser profile in the popup. */
  profile?: string;
  /** Tells two profiles with the same name apart. */
  install?: string | undefined;
  viewerSupported: boolean;
}

const readActions = new Set(['tabs.list', 'tab.snapshot', 'tab.tree', 'tab.read', 'tab.timings', 'tab.tables', 'tab.accessibility',
  'tab.screenshot', 'tab.diagnostics', 'tab.wait', 'spaces.list', 'permissions.get']);
// MCP tool names that run a live extension action directly.
export const toolActions: Record<string, string> = {
  browsen_snapshot: 'tab.snapshot', browsen_tabs: 'tabs.list', browsen_spaces: 'spaces.list', browsen_tree: 'tab.tree',
  browsen_timings: 'tab.timings', browsen_accessibility: 'tab.accessibility', browsen_screenshot: 'tab.screenshot', browsen_diagnostics: 'tab.diagnostics', browsen_read: 'tab.read',
  browsen_open: 'tabs.open', browsen_run: 'tab.run', browsen_space_close: 'space.close', browsen_tab_close: 'tab.close',
};
const snapshotTarget = z.object({ document: z.object({ tabId: z.int().nonnegative() }) });
// tab.set_files is not here on purpose: only browsen_upload_local may reach it, after checking the upload folder.
const interactiveActions = new Set(['tabs.open', 'tab.act', 'tab.run', 'tab.close', 'space.close', 'extension.reload', 'tab.fetch', 'user.handover', 'download.watch', 'permissions.raise', 'tab.collect']);

// Daemon-only flags may sit on the call or on a step; an agent can set neither.
function withoutDaemonArgs(value: Json): Json {
  if (Array.isArray(value)) return value.map(withoutDaemonArgs);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== '__daemon' && key !== 'ownerId')
    .map(([key, entry]) => [key, withoutDaemonArgs(entry)]));
}

type Owner = { ownerId: string; space: string };
const objectValue = (value: Json): value is Record<string, Json> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// One instance per authenticated CLI peer and live extension epoch. A display name is
// never forwarded as an authority-bearing group key, even when supplied explicitly.
class ClientScope {
  readonly ownerId = randomUUID();
  readonly spaces = new Map<string, Owner>();
  readonly tabs = new Map<number, Owner>();
  readonly sharedTabs = new Set<number>();
  readonly handovers = new Set<string>();
  lastTab: number | undefined;
  readonly tools;
  constructor(root: string, readonly epoch: AbortSignal) {
    this.tools = createAgentToolContext(root, this.ownerId);
  }

  async run(action: string, input: Json, send: (args: Json, owner?: Owner) => Promise<Result>): Promise<Result> {
    if (!objectValue(input)) return { ok: false, error: 'INVALID_REQUEST' };
    const args = { ...input };
    // Neither tool asks for a tab, so they follow the one this client used last.
    if (args.tabId === undefined && this.lastTab !== undefined && (action === 'download.watch' || (action === 'user.handover' && args.handoverId !== undefined))) {
      args.tabId = this.lastTab;
    }
    const tabId = args.tabId;
    let owner = typeof tabId === 'number' ? this.tabs.get(tabId) : undefined;
    const isShared = typeof tabId === 'number' && this.sharedTabs.has(tabId);
    if ((action === 'tab.close' || action === 'tabs.open') && isShared) return { ok: false, error: 'TAB_NOT_AUTHORIZED' };
    if ((tabId !== undefined || action.startsWith('tab.') || action === 'user.handover' || action === 'download.watch') && !owner && !isShared) {
      return { ok: false, error: 'TAB_NOT_AUTHORIZED' };
    }
    if (typeof tabId === 'number' && action !== 'tab.close') this.lastTab = tabId;
    if (args.target !== undefined) {
      const target = snapshotTarget.safeParse(args.target);
      if (!target.success || target.data.document.tabId !== tabId) return { ok: false, error: 'INVALID_TARGET' };
    }
    if (action === 'tabs.open' || action === 'space.close') {
      const space = (typeof args.space === 'string' && args.space.replace(/\s+/g, ' ').trim().slice(0, 40).trimEnd()) || 'agente';
      owner ??= this.spaces.get(space) ?? this.spaces.values().next().value;
      // Nothing of this session is open there: closing it is already done.
      if (action === 'space.close' && (!owner || (!this.spaces.has(space) && owner.space !== space))) return { ok: true, result: { space: scrubText(space), closed: 0 } };
      if (!owner) {
        owner = { ownerId: this.ownerId, space };
      }
      this.spaces.set(space, owner);
      args.space = owner.ownerId;
      if (action === 'tabs.open') {
        args.spaceLabel = owner.space;
        args.active = false;
        args.reuseUserTabs = false;
      }
    }
    const reply = await send(args, owner);
    // The person took the tab back, by closing it or by changing the permission level: its request ended with it.
    if (!reply.ok && action === 'user.handover' && /^TAB_NOT_AUTHORIZED/.test(reply.error) && typeof args.handoverId === 'string' && this.handovers.delete(args.handoverId))
      return { ok: true, result: { status: 'cancelled', ...(typeof tabId === 'number' && { tabId }) } };
    if (!reply.ok) return reply;
    const value = reply.result;
    if (action === 'tab.read' && typeof args.search === 'string' && args.search.trim() && objectValue(value) && typeof value.text === 'string' && value.matches === undefined) {
      const { text, matches } = searchLines(scrubText(value.text), args.search);
      const limit = typeof args.maxChars === 'number' ? Math.min(Math.max(args.maxChars, 500), 50_000) : 15_000;
      return { ok: true, result: { ...value, text: text.slice(0, limit).trimEnd(), matches, truncated: value.truncated === true || text.length > limit,
        ...(value.truncated === true && { hint: 'The page is longer than what was searched: text further down may exist. Filter or search inside the page itself, or go to its last page.' }) } };
    }
    if (action === 'tab.tree' && typeof args.filter === 'string' && objectValue(value) && typeof value.text === 'string') {
      return { ok: true, result: { ...value, text: keepVisibleMatches(scrubText(value.text), args.filter) } };
    }
    if (action === 'tabs.list' || action === 'spaces.list') {
      const rows = Array.isArray(value) ? value.filter(objectValue) : [];
      const owned = (tab: Json, group?: Owner) => objectValue(tab) && typeof tab.id === 'number' &&
        this.tabs.has(tab.id) && (!group || this.tabs.get(tab.id) === group);
      if (action === 'tabs.list') {
        const nextShared = new Set<number>();
        const visible = rows.filter(tab => {
          // A window the page opened after the call ended: the extension took it in, and only this list can tell.
          const late = [...this.spaces.values()].find(group => '/' + group.ownerId === tab.owner);
          delete tab.owner;
          if (late && typeof tab.id === 'number' && !this.tabs.has(tab.id)) this.tabs.set(tab.id, late);
          if (owned(tab)) return true;
          if (objectValue(tab) && typeof tab.id === 'number' && tab.shared === true) {
            nextShared.add(tab.id);
            return true;
          }
          return false;
        });
        this.sharedTabs.clear();
        for (const id of nextShared) this.sharedTabs.add(id);
        return { ok: true, result: visible };
      }
      const groups = new Map([...this.spaces.values()].map(group => [group.ownerId, group]));
      // Some UUIDs match redaction patterns. Match the private group key before
      // scrubbing, then redact the complete public result including page titles.
      return { ok: true, result: scrubResult(rows.flatMap(row => {
        const group = typeof row.space === 'string' && groups.get(row.space);
        return group && Array.isArray(row.tabs) ? [{ space: group.space, tabs: row.tabs.filter(tab => owned(tab, group)) }] : [];
      })) };
    }
    if (action === 'user.handover' && objectValue(value) && typeof value.handoverId === 'string') this.handovers.add(value.handoverId);
    if (owner && objectValue(value)) {
      if (action === 'tabs.open' && typeof value.id === 'number') {
        if ((value.reused === true || tabId !== undefined) && this.tabs.get(value.id) !== owner) {
          return { ok: false, error: 'TAB_NOT_AUTHORIZED' };
        }
        this.tabs.set(value.id, owner);
        this.lastTab = value.id;
        return { ok: true, result: { ...value, space: scrubText(owner.space) } };
      }
      // The extension already took these in; without this the agent sees their ids but cannot use them.
      if (Array.isArray(value.newTabs)) for (const tab of value.newTabs) {
        if (objectValue(tab) && typeof tab.id === 'number' && !this.tabs.has(tab.id)) this.tabs.set(tab.id, owner);
      }
      if (action === 'tab.close' && value.closed === true && typeof tabId === 'number') { this.tabs.delete(tabId); this.#forgetLast(); }
      if (action === 'space.close') {
        if (!value.skippedActive) {
          for (const [id, group] of this.tabs) if (group === owner) this.tabs.delete(id);
          for (const [key, group] of this.spaces) if (group === owner) this.spaces.delete(key);
        }
        this.#forgetLast();
        return { ok: true, result: { ...value, space: scrubText(owner.space) } };
      }
    }
    return reply;
  }

  /** A closed tab cannot be the one a tool without tabId follows. */
  #forgetLast() {
    if (this.lastTab !== undefined && !this.tabs.has(this.lastTab) && !this.sharedTabs.has(this.lastTab)) this.lastTab = [...this.tabs.keys()].at(-1);
  }
}

function scrubResult(value: Json, recipeIds = false): Json {
  if (typeof value === 'string') return scrubText(value);
  if (Array.isArray(value)) return value.map(entry => scrubResult(entry, recipeIds));
  if (value === null || typeof value !== 'object') return value;
  return scrubObject(value, recipeIds);
}

const recipeResultId = z.uuid();

const treeHints: Record<string, string> = {
  BIG: 'Very large page: long lists show only their first items. For the rest use browsen_read with search, or browsen_extract_table with maxRows.',
  EMPTY: 'No text or controls in the accessibility tree: page may be loading, canvas-based or hidden from AT. Retry after wait, or use read/extract_table.',
  NOMATCH: 'No tree lines match the filter.',
  FRAMES: 'Some frames could not be read; see frameStats. PAGE_TOO_LARGE there means the page is too big to search this way: use browsen_read with search.',
  CANVAS: 'Large <canvas>: content not in tree. Use browsen_screenshot with maskSensitive:false, then act with at{x,y}.',
};

function scrubObject(value: Record<string, Json>, recipeIds = false): Record<string, Json> {
  const { __whole: whole, ...own } = value;
  if (own.truncated === true && typeof own.text === 'string') own.text = own.text.replace(/\n\.\.\. \(truncated\)$/, '\n... (truncated: raise maxChars or use read on a ref)');
  if (typeof own.hint === 'string' && typeof own.text === 'string') own.hint = own.hint.split(' ').map(word => treeHints[word] ?? word).join(' ');
  if (typeof whole === 'string' && typeof own.text === 'string') own.text = scrubPart(own.diff === undefined ? nameBareLines(own.text, whole) : own.text, whole);
  return Object.fromEntries(Object.entries(own).filter(([key]) => key !== 'evidence').map(([key, entry]) => {
    if (recipeIds && ((key === 'jobId' || key === 'scheduleId') && recipeResultId.safeParse(entry).success ||
        typeof entry === 'string' && (key === 'planId' && entry.startsWith('p_') || key === 'snapshotId' && entry.startsWith('r_')) &&
        recipeResultId.safeParse(entry.slice(2)).success)) return [key, entry];
    // A true or false flag, such as a recipe parameter's secret mark, cannot hold a secret.
    const sensitive = typeof entry !== 'boolean'
      && /^(?:username|password|passwd|pwd|contrase(?:ñ|n)a|secret|otp|totp|(?:api|access|refresh)[_-]?(?:key|token)|token)$/i.test(key);
    return [scrubText(key), sensitive ? '[REDACTED]' : scrubResult(entry, recipeIds)];
  }));
}

type PdfSaves = Map<number, Promise<{ file: string } | { error: string }>>;

async function addPdfFiles(result: Record<string, Json>, saves?: PdfSaves): Promise<Record<string, Json>> {
  if (!Array.isArray(result.results)) return result;
  const changes = new Map<number, { file: string } | { error: string }>();
  const results = await Promise.all(result.results.map(async step => {
    if (!step || typeof step !== 'object' || Array.isArray(step) || step.do !== 'pdf' || step.ok !== true ||
        typeof step.step !== 'number') return step;
    const saved = await saves?.get(step.step) ?? { error: 'PDF_SAVE_FAILED' };
    changes.set(step.step, saved);
    return 'file' in saved ? { step: step.step, do: 'pdf', ok: true, file: saved.file }
      : { step: step.step, do: 'pdf', ok: false, error: saved.error };
  }));
  const steps = Array.isArray(result.steps) ? result.steps.map(step => {
    if (!step || typeof step !== 'object' || Array.isArray(step) || typeof step.index !== 'number') return step;
    const saved = changes.get(step.index);
    return saved && 'error' in saved ? { ...step, ok: false, error: saved.error } : step;
  }) : undefined;
  return { ...result, results, ...(steps && { steps }),
    ...([...changes.values()].some(saved => 'error' in saved) && { ok: false }) };
}

const resultsDir = () => join(homedir(), '.browsen', 'results');
const RESULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SAVED_RESULT_BYTES = 8 * 1024 * 1024;

function ensurePrivateResultsDir(dir: string): void {
  const existing = lstatSync(dir, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) throw new Error('RESULT_SAVE_FAILED');
  const parent = dirname(dir);
  const parentInfo = lstatSync(parent, { throwIfNoEntry: false });
  if (parentInfo && (parentInfo.isSymbolicLink() || !parentInfo.isDirectory())) throw new Error('RESULT_SAVE_FAILED');
  if (!existing) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const after = lstatSync(dir);
  if (after.isSymbolicLink() || !after.isDirectory()) throw new Error('RESULT_SAVE_FAILED');
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
}

/** Saved eval values hold page data: they do not outlive a day. */
export function pruneResults(dir = resultsDir(), now = Date.now()): void {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = join(dir, name);
    try {
      const entry = lstatSync(file);
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (now - entry.mtimeMs > RESULT_TTL_MS) rmSync(file);
    } catch { /* another daemon removed it */ }
  }
}

async function saveEvalEntry(entry: Record<string, Json>, dir = resultsDir()): Promise<Record<string, Json>> {
  if (entry.save !== true) return entry;
  const { value, save: _save, ...rest } = entry;
  const text = JSON.stringify(value ?? null);
  const bytes = Buffer.from(text);
  ensurePrivateResultsDir(dir);
  pruneResults(dir);
  const file = join(dir, `${randomUUID()}.json`);
  await writeVerifiedFile(file, bytes, MAX_SAVED_RESULT_BYTES);
  return { ...rest, file, bytes: bytes.length, ...(Array.isArray(value) && { items: value.length }) };
}

/** A large eval value goes to a private, verified file, already redacted, instead of the reply. */
export async function saveEvalResults(result: Json, action = 'tab.run', dir = resultsDir()): Promise<Json> {
  if (!objectValue(result)) return result;
  if (action === 'tab.eval') return saveEvalEntry(result, dir);
  if (!Array.isArray(result.results)) return result;
  return { ...result, results: await Promise.all(result.results.map(step =>
    objectValue(step) && step.do === 'eval' && step.save === true ? saveEvalEntry(step, dir) : step)) };
}

const nameOf = (file: Json | undefined) => file !== undefined && objectValue(file) && typeof file.filename === 'string'
  ? { filename: redactSessionSecrets(file.filename), ...(typeof file.path === 'string' && { path: redactSessionSecrets(file.path) }) } : {};

/** A saved file is no use to the agent if part of its name comes back hidden. */
function keepFileNames(original: Json, scrubbed: Json): Record<string, Json> {
  const out = scrubbed as Record<string, Json>, before = (original as Record<string, Json>).results;
  if (!Array.isArray(before) || !Array.isArray(out.results)) return out;
  return { ...out, results: out.results.map((step, index) => {
    const saved = before[index];
    if (objectValue(step) && step.download !== undefined && objectValue(step.download) && saved !== undefined && objectValue(saved))
      return { ...step, download: { ...step.download, ...nameOf(saved.download) } };
    return objectValue(step) && step.do === 'pdf' && saved !== undefined && objectValue(saved) && typeof saved.file === 'string'
      ? { ...step, file: redactSessionSecrets(saved.file) } : step;
  }) };
}

/** Identifiers that passed their format check go back unmasked; everything else stays scrubbed. */
function keepCheckedIds(args: Json, original: Json, scrubbed: Json): Json {
  const record = (value: Json) => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  const fields = record(record(args)?.fields ?? null);
  const values = record(record(original)?.values ?? null);
  const out = record(scrubbed);
  const kept = record(out?.values ?? null);
  if (!fields || !values || !out || !kept) return scrubbed;
  const result = { ...kept };
  for (const [name, spec] of Object.entries(fields)) {
    const type = record(spec)?.type;
    if (name !== 'evidence' && typeof type === 'string' && /^(?:nif|nie|cif|iban|email|phone)$/.test(type) && typeof values[name] === 'string') {
      result[name] = redactSessionSecrets(values[name]);
    }
  }
  return { ...out, values: result };
}

function scrubActionResult(action: string, value: Json): Json {
  if (action !== 'tab.screenshot' || value === null || typeof value !== 'object' || Array.isArray(value)) {
    return scrubResult(value);
  }
  const { mimeType, data } = value;
  if ((mimeType !== 'image/webp' && mimeType !== 'image/png' && mimeType !== 'image/jpeg') ||
      typeof data !== 'string' || data.length > 700_000) {
    return scrubResult(value);
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) return scrubResult(value);
  const validSignature = mimeType === 'image/webp'
    ? bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
    : mimeType === 'image/png'
      ? bytes.toString('hex', 0, 8) === '89504e470d0a1a0a'
      : bytes.toString('hex', 0, 3) === 'ffd8ff';
  if (!validSignature) return scrubResult(value);
  const { data: _imageData, ...metadata } = value;
  return { ...scrubObject(metadata), data };
}

function sendToExtension(extension: Extension, message: object, canSend?: () => boolean) {
  return extension.write({ ...message, connectionId: extension.connectionId, panicId: extension.panicId }, canSend);
}

const loginArgs = z.object({
  url: z.string().max(8192).optional(),
  tabId: z.int().nonnegative().optional(),
  accountHint: z.string().min(1).max(256).optional(),
  tryAutofillSubmit: z.boolean().optional(),
});
const selector = z.string().min(1);
const loginSnapshot = z.object({
  url: z.string(),
  title: z.string().default(''),
  hasLoginForm: z.boolean(),
  hasCaptcha: z.boolean().optional(),
  hasPasskey: z.boolean().optional(),
  textSummary: z.string().optional(),
  hasTotpField: z.boolean().optional(),
  supportsOriginGuard: z.literal(true).optional(),
  inputs: z.array(z.object({
    selector, type: z.string(), name: z.string().optional(), id: z.string().optional(),
    autocomplete: z.string().optional(), placeholder: z.string().optional(), filled: z.boolean().optional(),
  })).default([]),
  buttons: z.array(z.object({ selector })).default([]),
});
type LoginSnapshot = z.output<typeof loginSnapshot>;
const loginOriginChanged = Symbol();

function isLoginOriginError(error: string | undefined) {
  return error === 'ORIGIN_CHANGED' || error === 'CROSS_ORIGIN_FORM_ACTION';
}


/** Internal steps that are not part of a login, so their errors reach the agent as they are. */
const OWN_ERRORS = new Set(['tab.fields', 'permissions.batch', 'tab.recipe_record', 'tab.session_export', 'tab.state_blocks']);

async function silentLogin(
  raw: Json, hub: PasswordManagerHub, vault: CredentialVault | null, signal: AbortSignal,
  execute: (action: string, args: Json) => Promise<Result>,
): Promise<Result> {
  const parsed = loginArgs.safeParse(raw);
  if (!parsed.success) return { ok: false, error: 'INVALID_LOGIN_ARGS' };
  const { tabId: existingTab, url, accountHint, tryAutofillSubmit } = parsed.data;
  if (existingTab === undefined && !url) return { ok: false, error: 'INVALID_LOGIN_ARGS' };
  let requestedOrigin: string | undefined;
  if (url !== undefined) {
    try { requestedOrigin = normalizeLoginOrigin(url); }
    catch { return { ok: false, error: 'INVALID_LOGIN_URL' }; }
  }
  const scrubber = new PiiScrubber();
  const sessionId = randomUUID();
  const revoke = () => scrubber.clearSession(sessionId);
  signal.addEventListener('abort', revoke, { once: true });
  const filledValues = new Set<string>();
  const safeText = (text: string) => {
    for (const value of filledValues) {
      text = text.replaceAll(value, '[REDACTED]').replaceAll(encodeURIComponent(value), '[REDACTED]');
    }
    return scrubText(text);
  };
  const run = async (action: string, args: Json): Promise<Json> => {
    const reply = await execute(action, args);
    signal.throwIfAborted();
    if (!reply.ok && action === 'tab.act' && isLoginOriginError(reply.error)) throw loginOriginChanged;
    if (!reply.ok) throw new Error('LOGIN_ACTION_FAILED');
    return reply.result;
  };
  const outcome = (status: string, snapshot: LoginSnapshot): Result => ({
    ok: true, result: { status, url: safeText(snapshot.url), title: safeText(snapshot.title) },
  });
  const handover = (reason: string, snapshot: LoginSnapshot): Result => ({
    ok: true, result: { status: 'handover_required', reason, url: safeText(snapshot.url) },
  });
  const challenge = (snapshot: LoginSnapshot) => snapshot.hasCaptcha ? 'captcha' : snapshot.hasPasskey ? 'passkey' : undefined;
  const needsLogin = (snapshot: LoginSnapshot) => snapshot.hasLoginForm || snapshot.hasTotpField;
  // Found by the tester on 2026-12-25: "Datos incorrectos" on a page without the form counted as being inside.
  const refused = ({ title, textSummary = '' }: LoginSnapshot) =>
    /incorrect|inv[aá]lid|wrong password|no coincide|do(?:es)? not match|(?:login|sign.?in) failed|acceso denegado/i.test(`${title}\n${textSummary}`);
  let snapshot: LoginSnapshot | undefined;
  try {
    const tabId = existingTab ?? z.object({ id: z.int().nonnegative() })
      .parse(await run('tabs.open', { url: url!, active: false, reuseExactUrl: true })).id;
    const read = async () => loginSnapshot.parse(await run('tab.snapshot', { tabId }));
    snapshot = await read();
    if (requestedOrigin) {
      try {
        if (normalizeLoginOrigin(snapshot.url) !== requestedOrigin) throw loginOriginChanged;
      } catch {
        return handover('origin_changed', snapshot);
      }
    }
    const blocked = challenge(snapshot);
    if (blocked) return handover(blocked, snapshot);
    if (!needsLogin(snapshot)) return outcome('already_authenticated', snapshot);
    if (!snapshot.supportsOriginGuard) return handover('browser_update_required', snapshot);
    const origin = requestedOrigin ?? normalizeLoginOrigin(snapshot.url);
    const stillAtOrigin = (page: LoginSnapshot) => {
      try { return normalizeLoginOrigin(page.url) === origin; }
      catch { return false; }
    };
    const act = async (args: Record<string, Json>) => {
      const result = z.object({ ok: z.boolean(), error: z.string().optional() })
        .parse(await run('tab.act', { tabId, expectedOrigin: origin, ...args }));
      if (isLoginOriginError(result.error)) throw loginOriginChanged;
      return result.ok;
    };
    const submit = async (page: LoginSnapshot, field?: string) => {
      const button = page.buttons[0];
      if (button && await act({ kind: 'click', selector: button.selector })) return;
      await act({ kind: 'submit', ...(field ? { selector: field } : {}) });
    };
    const reread = async () => {
      await delay(350, undefined, { signal });
      return read();
    };
    const fill = async (ref: string, targetField: BlindLoginField, field: string) => {
      signal.throwIfAborted();
      const value = scrubber.reinjectOpaqueRef(ref, { sessionId, sourceOrigin: origin, targetField });
      if (value === undefined) return false;
      filledValues.add(value);
      return act({ kind: 'fill', selector: field, value, sensitive: true });
    };
    const credentials = await hub.resolve({ origin, sessionId, scrubber, signal,
      ...(accountHint !== undefined ? { accountHint } : {}) });
    signal.throwIfAborted();
    if (credentials.status === 'account_selection_required') {
      const accounts = credentials.accounts.map(({ id, label, usernameHint, provider }) => ({ id, label, usernameHint, provider }));
      return { ok: true, result: scrubResult({ status: credentials.status, accounts }) };
    }
    const password = snapshot.inputs.find(input => input.type.toLowerCase() === 'password');
    if (credentials.status === 'ready') {
      const { tokens } = credentials;
      if (snapshot.hasLoginForm) {
        const userFields = snapshot.inputs.filter(input => /^(?:text|email|tel)$/i.test(input.type));
        const username = userFields.find(input => /(?:^|\s)username(?:\s|$)/i.test(input.autocomplete ?? ''))
          ?? userFields.find(input => /user|email|login|usuario/i.test(`${input.name} ${input.id} ${input.placeholder}`))
          ?? userFields[0];
        if (!password || (username && !await fill(tokens.username, 'username', username.selector)) ||
            !await fill(tokens.password, 'password', password.selector)) return handover('login_fields_unavailable', snapshot);
        await submit(snapshot, password.selector);
        snapshot = await reread();
      }
      const nextChallenge = challenge(snapshot);
      if (nextChallenge) return handover(nextChallenge, snapshot);
      if (snapshot.hasTotpField) {
        const otp = snapshot.inputs.find(input => input.autocomplete === 'one-time-code')
          ?? snapshot.inputs.find(input => /^(?:text|number|tel|password)$/i.test(input.type) &&
            /otp|totp|2fa|codigo|code|token/i.test(`${input.name} ${input.id} ${input.placeholder}`));
        if (!stillAtOrigin(snapshot)) return handover('origin_changed', snapshot);
        if (!tokens.totp || !otp || !await fill(tokens.totp, 'totp', otp.selector)) return handover('totp_required', snapshot);
        await submit(snapshot, otp.selector);
        snapshot = await reread();
      }
      const remainingChallenge = challenge(snapshot);
      if (remainingChallenge) return handover(remainingChallenge, snapshot);
      return needsLogin(snapshot) || refused(snapshot) ? handover('login_not_completed', snapshot) : outcome('authenticated', snapshot);
    }
    // An empty form is never sent: a bank counts it as a failed attempt.
    if (tryAutofillSubmit !== false && snapshot.hasLoginForm && password?.filled !== false) {
      await submit(snapshot, password?.selector);
      snapshot = await reread();
      const nextChallenge = challenge(snapshot);
      if (nextChallenge) return handover(nextChallenge, snapshot);
      if (refused(snapshot)) return handover('login_not_completed', snapshot);
      if (!needsLogin(snapshot)) return outcome('authenticated', snapshot);
    }
    const providers = await detectPasswordManagers(undefined, { vault }, signal);
    signal.throwIfAborted();
    return { ok: true, result: { status: 'handover_required', reason: 'credentials_or_unlock_required',
      url: safeText(snapshot.url), providers: providers.map(provider => ({ ...provider })) } };
  } catch (error) {
    if (error === loginOriginChanged && snapshot) return handover('origin_changed', snapshot);
    return { ok: false, error: 'LOGIN_ACTION_FAILED' };
  } finally {
    signal.removeEventListener('abort', revoke);
    revoke();
  }
}

interface DaemonOptions extends TransportOptions {
  /** How long a call waits for the browser after the daemon starts. */
  extensionGraceMs?: number;
  isolatedSessions?: IsolatedSessionManager;
  isolatedExecutable?: string;
  credentialVault?: CredentialVault | null;
  passwordManagerHub?: PasswordManagerHub;
  bitwardenSession?: BitwardenSession | null;
  bitwardenRunner?: BitwardenRunner;
  /** Folder that .env targets must sit in; the user's home folder by default. */
  secretsHome?: string;
}

export async function startDaemon(options: DaemonOptions = {}) {
  const root = options.root ?? daemonDataRoot();
  const activityLog = new ActivityLog(process.env.BROWSEN_LOG_DIR ?? join(root, 'registro'));
  const lastOrigins = new Map<string, string>();
  function logActivity(tool: string, input: Json, result: { ok: boolean; result?: Json; error?: string }, activity: Activity, startedAt: Date, scheduled = false) {
    // Asking again about a handover that is still open is not another request for the user.
    const [asked, reply] = [input, result.result].map(value => Object(value) as { handoverId?: unknown; status?: unknown; id?: unknown });
    if (tool === 'browsen_handover' && asked!.handoverId !== undefined && reply!.status === 'waiting') return;
    // Found by the tester on 2026-12-24: an action stopped before it began did not say on which site.
    const tab = `${activity.browser}:${(Object(input) as { tabId?: unknown }).tabId ?? reply!.id}`;
    if (activity.origin) {
      lastOrigins.delete(tab); lastOrigins.set(tab, activity.origin);
      if (lastOrigins.size > 500) lastOrigins.delete(lastOrigins.keys().next().value!);
    }
    const origin = activity.origin ?? (result.ok ? undefined : lastOrigins.get(tab));
    try { activityLog.append({ tool, input, result, activity: { ...activity, ...(origin && { origin }) }, startedAt, scheduled }); }
    catch { /* Logging must not alter the outcome of an action. */ }
  }
  const sitePath = join(root, 'sites.json');
  const panicPath = join(root, 'panic.state');
  const extensions = new Map<BridgePeer, Extension>();
  let sitePolicy: SitePolicy | null = null;
  let siteRevision: string | undefined;
  let siteStatKey: string | undefined;
  let siteWatcher: FSWatcher | null = null;
  function sendSitePolicy(extension: Extension) {
    void sendToExtension(extension, { type: 'host:site-policy', policy: sitePolicy }).catch(() => undefined);
  }
  function refreshSitePolicy(force = false) {
    const stat = lstatSync(sitePath, { throwIfNoEntry: false });
    const statKey = stat ? `${stat.mtimeMs}:${stat.size}:${stat.ino}` : 'missing';
    if (!force && siteRevision !== undefined && statKey === siteStatKey) return;
    siteStatKey = statKey;
    // A malformed or unreadable file must not silently lift a user's restrictions.
    let updated: SitePolicy | null = null;
    try { updated = readSitePolicy(sitePath); } catch { /* Deny until repaired. */ }
    const revision = JSON.stringify(updated);
    if (revision === siteRevision) return;
    sitePolicy = updated;
    siteRevision = revision;
    for (const extension of extensions.values()) sendSitePolicy(extension);
  }
  function siteFailure(action: string, args: Json): Extract<Result, { ok: false }> | undefined {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return;
    let targets: unknown[];
    if (action === 'tab.collect') {
      targets = [args.expectedOrigin];
    } else if (action === 'tabs.open' || action === 'tab.fetch' || action === 'auth.silent_login' || action === 'browsen_collect') {
      targets = [args.url];
    } else if (action === 'tab.run' && Array.isArray(args.steps)) {
      targets = args.steps.flatMap(step => step && typeof step === 'object' && !Array.isArray(step) &&
        step.do === 'goto' ? [step.url] : []);
    } else return;
    const origin = targets.map(url => blockedSiteOrigin(sitePolicy, url)).find(Boolean);
    if (origin) return { ok: false, error: sitePolicy ? `SITE_BLOCKED:${origin}` : 'SITE_POLICY_UNREADABLE' };
  }
  refreshSitePolicy();
  // The browser retries on its own schedule: measured at 6 to 11 seconds after a cold start.
  const graceMs = options.extensionGraceMs ?? 12_000;
  let extensionGraceEnds = Date.now() + graceMs;
  const extensionWaiters = new Set<() => void>();
  function waitForNextExtension(timeoutMs: number, abort: AbortSignal): Promise<void> {
    if (abort.aborted || timeoutMs <= 0) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        abort.removeEventListener('abort', done);
        extensionWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      abort.addEventListener('abort', done, { once: true });
      extensionWaiters.add(done);
    });
  }
  let firefoxPeer: BridgePeer | undefined;
  const pending = new Map<string, { extension: Extension; action: string; internal: boolean; activity: Activity | undefined; pdfs?: PdfSaves;
    tools: ReturnType<typeof createAgentToolContext>;
    tabId: number | undefined; discardNetwork?: boolean; secrets?: SecretRun | undefined; finish(result: Result): void; stopped?: Extract<Result, { ok: false }> | undefined;
    onChunk?: ((chunk: CollectChunk) => void) | undefined; origin?: string | undefined }>();
  let panicActive = existsSync(panicPath);
  let modeEpoch = Date.now();
  let shutdown = Promise.resolve(true);
  let panic = new AbortController();
  // A browser has a confirmed panic ID, an empty ID while unconfirmed, or null once resumed.
  const affected = new Map<string, string | null>();
  if (panicActive) {
    panic.abort('PANIC_ACTIVE');
    try {
      for (const [browser, id] of panicState.parse(JSON.parse(readFileSync(panicPath, 'utf8')))) affected.set(browser, id);
    } catch { /* Older markers only record that panic is active. */ }
  }
  const awaitingPanic = new Set<BridgePeer>();
  let panicWait: { promise: Promise<void>; finish(): void } | undefined;
  const loginInProgress = new Set<Extension>();
  const toolContext = createAgentToolContext(root);
  const sharedJobs = () => toolContext.jobs ??= new RecipeJobs(toolContext.recipes);
  const batches = new BatchReads();
  const claimedJobs = new Set<string>();
  const networkStores = new Set([toolContext.network!]);
  function purgeNetworks(session?: symbol, tabId?: number) {
    for (const store of networkStores) store.purge(session, tabId);
  }
  function forgetTab(extension: Extension, tabId: number) {
    extension.spaces.delete(tabId);
    purgeNetworks(extension.session, tabId);
    // A concurrent run can still deliver its capture after the close reply.
    for (const request of pending.values()) {
      if (request.extension === extension && request.tabId === tabId && request.action === 'tab.run') {
        request.discardNetwork = true;
      }
    }
  }
  const schedules = toolContext.schedules = new RecipeSchedules(toolContext.recipes);
  const scheduler = new AbortController();
  const { credentialVault = CredentialVault.default(root), passwordManagerHub = new PasswordManagerHub({
    vault: credentialVault, isPanicActive: () => panicActive,
  }), bitwardenSession = defaultBitwardenSession(), bitwardenRunner: bitwarden = bitwardenRunner(bitwardenSession),
  secretsHome, isolatedSessions = new IsolatedSessionManager(), isolatedExecutable, ...transportOptions } = options;
  registerRememberedSecrets(secretsHome);
  const secretDeps = { vault: credentialVault, bitwarden };

  function persistPanic() {
    const temporary = join(root, `panic-${randomUUID()}.tmp`);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(temporary, JSON.stringify([...affected]), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, panicPath);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  function confirmPanic(extension: Extension) {
    const { peer } = extension;
    if (awaitingPanic.has(peer)) return;
    if (!panicWait) {
      let resolve!: () => void;
      const promise = new Promise<void>(done => { resolve = done; });
      const timer = setTimeout(() => {
        for (const waiting of awaitingPanic) {
          extensions.delete(waiting);
          waiting.close();
        }
        awaitingPanic.clear();
        panicWait?.finish();
      }, PANIC_ACK_MS);
      panicWait = { promise, finish: () => {
        clearTimeout(timer);
        panicWait = undefined;
        resolve();
      } };
    }
    awaitingPanic.add(peer);
    void sendToExtension(extension, { type: 'host:panic' }, () => awaitingPanic.has(peer)).catch(() => {
      extensions.delete(peer);
      peer.close();
      acknowledgedPanic(peer);
    });
  }

  // The user already resumed the browser this call goes to: name the one that keeps everything stopped.
  function panicError(extension?: Extension) {
    const others = [...affected].filter(([browser, id]) => id !== null && browser !== extension?.browser).map(([browser]) => browser);
    return extension && affected.get(extension.browser) === null && others.length ? `PANIC_ACTIVE:${others.join(',')}` : 'PANIC_ACTIVE';
  }

  function acknowledgedPanic(peer: BridgePeer) {
    if (awaitingPanic.delete(peer) && !awaitingPanic.size) panicWait?.finish();
  }

  function activatePanic(source?: Extension) {
    const wasActive = panicActive;
    if (!wasActive) {
      modeEpoch++;
      logActivity('panic', null, { ok: true }, { evidence: [], browser: source?.browser }, new Date());
    }
    shutdown = isolatedSessions.closeAll();
    panicActive = true;
    panic.abort('PANIC_ACTIVE');
    for (const request of pending.values()) if (!request.stopped) request.finish({ ok: false, error: 'PANIC_ACTIVE' });
    if (source) affected.set(source.browser, source.panicId);
    const toConfirm = [...extensions.values()].filter(extension => extension !== source &&
      (!wasActive || (!source && affected.get(extension.browser) === null)));
    for (const extension of toConfirm) {
      if (!affected.get(extension.browser)) affected.set(extension.browser, '');
    }
    try {
      persistPanic();
    } finally {
      for (const extension of toConfirm) confirmPanic(extension);
      viewerHub.notifyPanicChanged();
    }
  }

  function resetPanic() {
    rmSync(panicPath, { force: true });
    affected.clear();
    panicActive = false;
    logActivity('resume', null, { ok: true }, { evidence: [] }, new Date());
    panic = new AbortController();
    viewerHub.notifyPanicChanged();
  }

  const viewerHub = new ViewerHub({
    isPanicActive: () => panicActive,
    activatePanic: () => activatePanic(),
    log: (action, browser, url, error, startedAt) => logActivity('browsen_viewer', { action }, error ? { ok: false, error } : { ok: true, result: {} },
      { browser, origin: activityOrigin(url), evidence: [] }, startedAt),
  });

  function viewerHandle(extension: Extension): ViewerExtensionHandle {
    return {
      peer: extension.peer,
      browser: extension.browser,
      ...(extension.profile && { profile: extension.profile }),
      connectionId: extension.connectionId,
      panicId: extension.panicId,
      viewerSupported: extension.viewerSupported,
      sendViewer: payload => sendToExtension(extension, { type: 'host:viewer', ...payload }),
    };
  }

  const abortResult = (signal: AbortSignal): Extract<Result, { ok: false }> => ({
    ok: false, error: panicActive || signal.reason === 'PANIC_ACTIVE' ? 'PANIC_ACTIVE' : 'CANCELLED',
  });

  async function execute(extension: Extension, action: string, args: Json, signal: AbortSignal, internal = false,
    timeoutMs = actionTimeout(action), activity?: Activity, onChunk?: (chunk: CollectChunk) => void,
    tools = toolContext, owner?: Owner): Promise<Result> {
    const epoch = modeEpoch;
    if (panicActive || signal.aborted) return abortResult(signal);
    if (objectValue(args) && Array.isArray(args.steps) && args.steps.some(s => objectValue(s) && s.do === 'eval')) {
      if (action !== 'tab.run' || args.steps.some(s => objectValue(s) && s.do === 'eval' && !EvalStepSchema.safeParse(s).success))
        return { ok: false, error: 'INVALID_REQUEST' };
      const level = await permissionLevel((name, input) => execute(extension, name, input, signal, true));
      if (panicActive || signal.aborted || epoch !== modeEpoch) return abortResult(signal);
      if (level !== 'no_ask') return { ok: false, error: 'EVAL_REQUIRES_NO_ASK' };
    }
    // Secret fields become daemon-marked steps here, before anything is logged or sent.
    let secrets: SecretRun | undefined;
    const daemonArgs = args && typeof args === 'object' && !Array.isArray(args) ? args.__daemon : undefined;
    refreshSitePolicy();
    const refused = siteFailure(action, args);
    if (refused) return refused;
    const probing = daemonArgs && typeof daemonArgs === 'object' && !Array.isArray(daemonArgs) && daemonArgs.probe === true;
    if (action === 'tab.run' && !internal && !probing) {
      const prepared = await prepareSecretRun(args, secretsHome);
      if ('error' in prepared) return { ok: false, error: prepared.error };
      ({ args, run: secrets } = prepared);
      // A new password is typed only once it is in the vault, so a timeout, a lost browser or a
      // site the vault cannot store never leaves a created account with a password nobody has.
      if (secrets?.account) {
        const tabId = args && typeof args === 'object' && !Array.isArray(args) ? args.tabId : undefined;
        const listed = typeof tabId === 'number' ? await execute(extension, 'tabs.list', {}, signal, true) : undefined;
        const tabs = listed?.ok && Array.isArray(listed.result) ? listed.result : [];
        const url = tabs.map(item => item && typeof item === 'object' && !Array.isArray(item) ? item : {})
          .find(item => item.id === tabId)?.url;
        const origin = typeof url === 'string' && URL.canParse(url) ? new URL(url).origin : undefined;
        const stagedId = origin && saveAccountInVault(credentialVault, { ...secrets.account, origin }, true);
        if (!origin || !stagedId) {
          return { ok: false, error: 'NEW_PASSWORD_NOT_SAVED' };
        }
        Object.assign(secrets.account, { stagedOrigin: origin, stagedId, tabId });
        rememberNewPassword(tabId as number, secrets.account.password, origin);
      }
    }
    if (activity && args && typeof args === 'object' && !Array.isArray(args)) {
      activity.origin ??= activityOrigin(args.url);
      if (action === 'tab.run' && Array.isArray(args.steps)) activity.steps = args.steps;
    }
    if (panicActive || signal.aborted || epoch !== modeEpoch) {
      discardStaged(secrets, credentialVault);
      return abortResult(signal);
    }
    // Use a new ID so independent clients can use the same request ID safely.
    const requestId = randomUUID();
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        // Tell the extension to stop, so nothing keeps acting after the caller got the timeout.
        void sendToExtension(extension, { type: 'host:cancel', requestId }).catch(() => undefined);
        finish({ ok: false, error: 'EXEC_TIMEOUT' });
      }, timeoutMs);
      function finish(result: Result) {
        if (!pending.delete(requestId)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (activity) delete activity.asking;
        resolve(result);
      }
      function onAbort() {
        void sendToExtension(extension, { type: 'host:cancel', requestId }).catch(() => undefined);
        const request = pending.get(requestId);
        if (request?.stopped) return finish(request.stopped);
        // With an approval open, the last word of the browser tells a step that never ran from one just approved.
        if (activity?.asking === undefined || !request) return finish(abortResult(signal));
        request.stopped = abortResult(signal);
        setTimeout(() => finish(abortResult(signal)), 1500);
      }
      const origin = action === 'tab.collect' && args && typeof args === 'object' && !Array.isArray(args) &&
        typeof args.expectedOrigin === 'string' ? args.expectedOrigin : undefined;
      const tabId = args && typeof args === 'object' && !Array.isArray(args) && typeof args.tabId === 'number' ? args.tabId : undefined;
      pending.set(requestId, { extension, action, internal, activity, secrets, finish, onChunk, origin, tools, tabId });
      signal.addEventListener('abort', onAbort, { once: true });
      const deadlineAt = Date.now() + Math.max(1000, timeoutMs - DEADLINE_MARGIN_MS);
      void sendToExtension(extension, {
        type: 'host:exec', requestId, action, args, deadlineAt, ...(owner && { ownerId: owner.ownerId }),
        ...(activity && { __daemon: { log: true } }),
      }, () => pending.has(requestId))
        .catch(() => finish({ ok: false, error: 'EXTENSION_DISCONNECTED' }));
    });
  }

  function chooseExtension(entries: Extension[], browser?: string, profile?: string): Extension | undefined {
    const named = profile ? entries.filter(entry => entry.profile?.toLowerCase() === profile.toLowerCase()) : entries;
    const newest = [...named].reverse();
    const latest = (name: string) => newest.find(entry => entry.browser === name);
    // A reconnecting Brave should not take over while Chrome is connected.
    return browser ? latest(browser) : latest('chrome') ?? named.at(-1);
  }

  function tickSchedules() {
    const extension = chooseExtension([...extensions.values()]);
    return schedules.tick(!!extension && !panicActive, async (recipeId, _scheduleId, values, approved, batch) => {
      const startedAt = new Date();
      const activity: Activity = { browser: extension?.browser, evidence: [] };
      let outcome: Awaited<ReturnType<typeof runScheduledRecipe>> = { ok: false, error: 'RECIPE_RUN_FAILED' };
      try {
        outcome = await runScheduledRecipe(recipeId, values, extension, activity, approved, batch);
        return outcome;
      } finally {
        logActivity('browsen_recipe_run', { name: await schedules.name(recipeId) ?? null }, outcome, activity, startedAt, true);
      }
    }, (recipeId, result) => {
      // Only the daemon sends this action; agents cannot (it is in neither action list).
      const live = extension && extensions.has(extension.peer) ? extension : chooseExtension([...extensions.values()]);
      if (live) void schedules.told(recipeId, result).then(told => execute(live, 'notify.recipe', told, AbortSignal.timeout(10_000))).catch(() => undefined);
    }, (recipeId, result) => {
      // The notification goes away in seconds. The log still says that it did not happen.
      const now = new Date();
      void schedules.name(recipeId).then(name => logActivity('browsen_recipe_run', { name: name ?? null }, { ok: false, error: result.error ?? 'SCHEDULE_MISSED' }, { evidence: [] }, now, true));
    });
  }

  async function runScheduledRecipe(recipeId: string, values: Record<string, string | number>,
    extension: Extension | undefined, activity: Activity, approved: boolean, batch: ScheduleBatch | undefined): Promise<Result | { ok: boolean; error?: string; jobId?: string }> {
      // The user sees which recipe ran; a run that needs them keeps its tab, a finished one closes it.
      const space = `programada ${recipeId}`.slice(0, 40).trimEnd();
      if (panicActive) return { ok: false, error: 'PANIC_ACTIVE' };
      if (!extension || !extensions.has(extension.peer)) return { ok: false, error: 'EXTENSION_DISCONNECTED' };
      const signal = AbortSignal.any([scheduler.signal, panic.signal, extension.signal]);
      const checked = await toolContext.recipes.load(recipeId).then(recipe => !!recipe.expect, () => false);
      const result = await runAgentTool(toolContext, 'browsen_recipe_run', { recipeId, space, ...(batch ?? { values }), snapshot: false },
        async (action, input, timeoutMs) => {
          const args = approved && (action === 'tab.run' || action === 'tabs.open') && input && typeof input === 'object' && !Array.isArray(input)
            ? { ...input, __daemon: { ...(input.__daemon && typeof input.__daemon === 'object' && !Array.isArray(input.__daemon) ? input.__daemon : {}), approval: 'schedule' } } : input;
          const reply = await execute(extension, action, args, signal, false, timeoutMs, activity);
          if ((action !== 'tab.run' && action !== 'tab.wait') || signal.aborted) return reply;
          // A met final check proves the task done, whatever forms the page has. Until it fails, nobody is asked to sign in.
          const met = reply.ok && !(objectValue(reply.result) && reply.result.ok === false);
          if (met && (checked || action === 'tab.wait')) return reply;
          const tab = z.object({ tabId: z.int().nonnegative() }).safeParse(input);
          if (!tab.success) return reply;
          // Inspect the same owned tab for a login challenge left by the run, including a redirect.
          const snapshot = await execute(extension, 'tab.snapshot', tab.data, signal);
          const login = snapshot.ok ? loginSnapshot.safeParse(snapshot.result) : undefined;
          if (!login?.success || !(login.data.hasLoginForm || login.data.hasTotpField ||
              login.data.hasCaptcha || login.data.hasPasskey)) return reply;
          const handover = await execute(extension, 'user.handover', {
            ...tab.data, reason: 'sign_in', timeoutMs: 0,
          }, signal);
          return handover.ok || handover.error === 'HANDOVER_ACTIVE'
            ? { ok: false, error: 'HANDOVER_REQUIRED' } : handover;
        }, signal, 'interactive', { waitForJob: true });
      if (!result.ok) return signal.aborted ? abortResult(signal) : result;
      const job = z.object({ jobId: z.uuid(), status: z.string(), total: z.int(), ok: z.int(),
        failed: z.array(z.object({ error: z.string() })) }).safeParse(result.result);
      if (job.success && (job.data.status !== 'done' || job.data.ok !== job.data.total)) {
        return { ok: false, error: job.data.failed[0]?.error ??
          (signal.aborted ? abortResult(signal).error : 'RECIPE_JOB_STOPPED'), jobId: job.data.jobId };
      }
      if (result.result && typeof result.result === 'object' && !Array.isArray(result.result) && result.result.ok === false) {
        const failed = Array.isArray(result.result.results) ? result.result.results.find(step =>
          step && typeof step === 'object' && !Array.isArray(step) && step.ok === false) : undefined;
        const error = typeof result.result.error === 'string' ? result.result.error :
          failed && typeof failed === 'object' && !Array.isArray(failed) && typeof failed.error === 'string'
            ? failed.error : 'RECIPE_RUN_FAILED';
        return { ok: false, error };
      }
      await execute(extension, 'space.close', { space }, signal).catch(() => undefined);
      const files = [...JSON.stringify(result.result ?? null).matchAll(/"filename":("(?:[^"\\]|\\.)*")/g)].map(match => String(JSON.parse(match[1]!)));
      return { ok: true, ...(job.success && { jobId: job.data.jobId }), ...(files.length && { files }) };
  }

  const dispatch = execute;
  const bridge = await startBridge(async peer => {
    const scopes = new WeakMap<Extension, ClientScope>();
    // Tabs are lost with a stop or a reconnection; what this client already collected or started is not.
    const kept = new Map<string, Pick<ClientScope['tools'], 'tables' | 'collections' | 'ownedJobs' | 'sessions'>>();
    const isolatedOwner = randomUUID();
    const handshakeTimeout = setTimeout(() => peer.close(), 5000).unref();
    const disconnected = new AbortController();
    const clientControllers = new Map<string, AbortController>();
    // Keep at most one framed write waiting on backpressure per socket.
    let writeTail = Promise.resolve();
    let queuedWrites = 0;
    let queuedBytes = 0;
    const write = (message: object, canSend?: () => boolean): Promise<void> => {
      if (disconnected.signal.aborted) return Promise.reject(new Error('PEER_DISCONNECTED'));
      const bytes = 4 + Buffer.byteLength(JSON.stringify(message));
      // One answer that can never fit must not cost the client its connection and its data.
      const isAnswer = 'requestId' in message && 'result' in message;
      if (isAnswer && (bytes > MAX_PENDING_WRITE_BYTES || (bytes > 1024 && queuedBytes + bytes > MAX_PENDING_RESULT_BYTES))) {
        return write({ type: 'cli:result', requestId: message.requestId, ok: false, error: 'RESULT_TOO_LARGE' }, canSend);
      }
      if (queuedWrites >= MAX_PENDING_WRITES || queuedBytes + bytes > (peer.role === 'cli' ? MAX_PENDING_RESULT_BYTES + MAX_PENDING_WRITE_BYTES : MAX_PENDING_WRITE_BYTES)) {
        disconnected.abort();
        peer.close();
        return Promise.reject(new Error('WRITE_QUEUE_OVERFLOW'));
      }
      queuedWrites++;
      queuedBytes += bytes;
      const current = writeTail.then(() => {
        if (!disconnected.signal.aborted && (canSend?.() ?? true)) return peer.send(message);
      }).finally(() => {
        queuedWrites--;
        queuedBytes -= bytes;
      });
      writeTail = current.catch(() => undefined);
      return current;
    };
    const sendReply = (requestId: string, result: Result) => write({ type: 'cli:result', requestId, ...result });
    try {
      const first = await peer.messages.next();
      if (first.done) return;
      const parsed = HandshakeRequestSchema.safeParse(first.value);
      const negotiated = parsed.success
        ? peer.role === 'cli' ? negotiateClient(parsed.data) : negotiateCapabilities(parsed.data, handshake)
        : { ok: false, code: 'INVALID_HANDSHAKE' } as const;
      await peer.send(negotiated);
      clearTimeout(handshakeTimeout);
      if (!negotiated.ok) return;
      if (peer.role === 'viewer') {
        if (!(await viewerHub.attachClient(peer))) return;
        for await (const raw of peer.messages) viewerHub.handleClientMessage(peer, raw);
        return;
      }
      for await (const raw of peer.messages) {
        const event = peer.role === 'extension' ? extensionMessage.safeParse(raw) : undefined;
        if (event?.success) {
          const message = event.data;
          const extension = extensions.get(peer);
          if (message.type === 'extension:firefox-structure') {
            firefoxPeer = peer;
            await write({ type: 'host:firefox-structure-received' });
          } else if (message.type === 'extension:hello' && !extension) {
            const registered: Extension = {
              session: Symbol(), spaces: new Map(),
              peer, write, signal: disconnected.signal, connectionId: message.connectionId, panicId: message.panicId,
              browser: (message.browser ?? 'chromium').toLowerCase(),
              ...(message.profile && { profile: message.profile }), install: message.install,
              viewerSupported: message.viewer === 1,
            };
            refreshSitePolicy();
            disconnected.signal.addEventListener('abort', () => {
              registered.spaces.clear();
              purgeNetworks(registered.session);
            }, { once: true });
            extensions.set(peer, registered);
            for (const wake of [...extensionWaiters]) wake();
            sendSitePolicy(registered);
            if (panicActive && affected.get(registered.browser) === null) {
              if (registered.panicId) {
                extensions.delete(peer);
                peer.close();
                continue;
              }
            } else if (registered.panicId) {
              activatePanic(registered);
            } else if (panicActive && message.resumedPanicId && affected.get(registered.browser) === message.resumedPanicId) {
              // The user pressed Reanudar while this process was away.
              affected.set(registered.browser, null);
              if ([...affected.values()].every(id => id === null) && !awaitingPanic.size) {
                if (await shutdown && panicActive && [...affected.values()].every(id => id === null)) resetPanic();
              } else persistPanic();
            } else if (panicActive) {
              if (!affected.has(registered.browser)) {
                affected.set(registered.browser, '');
                persistPanic();
              }
              confirmPanic(registered);
            }
            viewerHub.registerExtension(viewerHandle(registered));
          } else if (message.type === 'extension:hello' && extension?.connectionId === message.connectionId) {
            // The user renamed this profile in the popup.
            if (message.profile) extension.profile = message.profile;
            else delete extension.profile;
            if (message.viewer === 1) extension.viewerSupported = true;
            viewerHub.updateExtension(viewerHandle(extension));
          } else if (message.type === 'extension:viewer' && extension && message.connectionId === extension.connectionId) {
            viewerHub.handleExtensionPayload(peer, message.payload);
          } else if (message.type === 'extension:panic' && extension?.connectionId === message.connectionId) {
            if (!message.panicId) continue;
            extension.panicId = message.panicId;
            activatePanic(extension);
            acknowledgedPanic(peer);
            viewerHub.updateExtension(viewerHandle(extension));
          } else if (message.type === 'extension:resume' && extension?.connectionId === message.connectionId) {
            // Browser-local stops still require confirmation from the popup.
            if (!panicActive || message.panicId || !extension.panicId || awaitingPanic.has(peer) ||
                affected.get(extension.browser) == null) continue;
            const confirmed = affected.get(extension.browser) === extension.panicId;
            extension.panicId = '';
            if (!confirmed) continue;
            const other = [...extensions.values()].find(entry => entry.browser === extension.browser && entry.panicId);
            const confirming = [...extensions.values()].some(entry =>
              entry.browser === extension.browser && awaitingPanic.has(entry.peer));
            affected.set(extension.browser, other?.panicId ?? (confirming ? '' : null));
            if ([...affected.values()].every(id => id === null) && !awaitingPanic.size) {
              if (await shutdown && panicActive && [...affected.values()].every(id => id === null)) resetPanic();
            } else {
              persistPanic();
            }
            viewerHub.updateExtension(viewerHandle(extension));
          } else if (message.type === 'extension:log' && extension && message.connectionId === extension.connectionId) {
            if (message.day === 'recipes') {
              const ext = extension;
              const { requestId, image } = message;
              void (async () => {
                let result: Result;
                try {
                  if (image?.startsWith('del-sched:')) {
                    await schedules.manage({ action: 'remove', scheduleId: image.slice(10) });
                  } else if (image?.startsWith('del-recipe:')) {
                    const recipeId = image.slice(11);
                    const recipePath = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(recipeId)
                      ? join(toolContext.recipes.dir, `${recipeId}.json`)
                      : undefined;
                    const recipeBackup = recipePath && existsSync(recipePath) && lstatSync(recipePath).isFile()
                      ? readFileSync(recipePath) : null;
                    const current = await schedules.manage({ action: 'list' }) as { schedules?: { scheduleId: string; recipeId: string }[] };
                    const matching = (current.schedules ?? []).filter(item => item.recipeId === recipeId);
                    await toolContext.recipes.remove(recipeId);
                    try {
                      for (const item of matching) {
                        await schedules.manage({ action: 'remove', scheduleId: item.scheduleId });
                      }
                    } catch (error) {
                      if (recipePath && recipeBackup) {
                        const tmp = join(toolContext.recipes.dir, `.${recipeId}.${randomUUID()}.tmp`);
                        try {
                          writeFileSync(tmp, recipeBackup, { flag: 'wx', mode: 0o600 });
                          renameSync(tmp, recipePath);
                        } finally {
                          rmSync(tmp, { force: true });
                        }
                      }
                      throw error;
                    }
                  }
                  const [rawRecipes, rawSchedules] = await Promise.all([
                    toolContext.recipes.list(),
                    schedules.manage({ action: 'list' }) as Promise<{
                      schedules?: {
                        scheduleId: string; recipeId: string; every: string; at?: string; weekday?: number;
                        day?: number; date?: string; cron?: string; nextDue?: string | null; dueAt?: number | null; approved: boolean;
                        last?: { time: string; ok: boolean; error?: string; summary: string };
                      }[];
                    }>,
                  ]);
                  const recipes = rawRecipes.map(item => 'error' in item
                    ? { id: item.id, error: item.error }
                    : {
                        id: item.id,
                        ...(item.description !== undefined && { description: item.description }),
                        ...(item.origin !== undefined && { origin: item.origin }),
                        paramsCount: item.params.length,
                      });
                  const scheduleList = (rawSchedules.schedules ?? []).map(item => ({
                    scheduleId: item.scheduleId,
                    recipeId: item.recipeId,
                    every: item.every,
                    ...(item.at !== undefined && { at: item.at }),
                    ...(item.weekday !== undefined && { weekday: item.weekday }),
                    ...(item.day !== undefined && { day: item.day }),
                    ...(item.date !== undefined && { date: item.date }),
                    ...(item.cron !== undefined && { cron: item.cron }),
                    dueAt: item.nextDue ?? item.dueAt ?? null,
                    approved: item.approved,
                    ...(item.last && {
                      last: {
                        time: item.last.time,
                        ok: item.last.ok,
                        ...(item.last.error !== undefined && { error: item.last.error }),
                        summary: item.last.summary,
                      },
                    }),
                  }));
                  result = { ok: true, result: { recipes, schedules: scheduleList } as unknown as Json };
                } catch {
                  result = { ok: false, error: 'LOG_UNAVAILABLE' };
                }
                void sendToExtension(ext, { type: 'host:log', requestId, ...result }).catch(() => undefined);
              })();
            } else {
              let result: Result;
              try {
                const { day, image, offset } = message;
                result = { ok: true, result: image ? activityLog.image(day, image) : activityLog.page(day, offset) as unknown as Json };
              } catch {
                result = { ok: false, error: 'LOG_UNAVAILABLE' };
              }
              void sendToExtension(extension, { type: 'host:log', requestId: message.requestId, ...result }).catch(() => undefined);
            }
          } else if (message.type === 'extension:collect' && extension && message.connectionId === extension.connectionId &&
              message.panicId === extension.panicId && !panicActive) {
            const request = pending.get(message.requestId);
            if (request?.extension === extension && request.action === 'tab.collect' && !request.internal && request.origin && request.onChunk) {
              const { url, dom, body, status, bodyError, skippedLarge, retryAfter, remaining, reset, visible, scrolled } = message;
              if (url && URL.canParse(url)) {
                refreshSitePolicy();
                const target = new URL(url);
                const site = new URL(request.origin);
                if (blockedSiteOrigin(sitePolicy, url) || (target.origin !== site.origin &&
                    (target.protocol !== site.protocol || target.port !== site.port ||
                      !target.hostname.endsWith('.' + site.hostname.replace(/^www\./, ''))))) continue;
                try { request.onChunk({ url, body, status, bodyError, skippedLarge, retryAfter, remaining, reset }); }
                catch { request.finish({ ok: false, error: 'COLLECT_FAILED' }); }
              } else if (!url && (dom || visible || scrolled)) {
                try { request.onChunk({ dom, visible, scrolled }); } catch { request.finish({ ok: false, error: 'COLLECT_FAILED' }); }
              }
            }
          } else if (message.type === 'extension:pdf' && extension && message.connectionId === extension.connectionId &&
              message.panicId === extension.panicId) {
            const request = pending.get(message.requestId);
            if ('on' in message) {
              if (request?.extension === extension && request.activity) request.activity.asking = message.on ? message.step : undefined;
            } else if (request?.extension === extension && request.action === 'tab.run' && !request.internal) {
              const pdfs = request.pdfs ??= new Map();
              if (!pdfs.has(message.step)) pdfs.set(message.step, savePdf(message).then(file => ({ file }),
                (error: unknown) => ({ error: error instanceof Error && /^PDF_[A-Z_]+$/.test(error.message) ? error.message : 'PDF_SAVE_FAILED' })));
            }
          } else if (message.type === 'extension:exec-result' && extension && message.error === 'PANIC_ACTIVE' && message.panicId && !extension.panicId &&
              message.connectionId === extension.connectionId) {
            // The answer to the step comes a moment before the news of the stop itself. Found by the tester on 2026-12-25: it
            // was thrown away, and a batch stopped with its approval open skipped that element.
            const request = pending.get(message.requestId);
            if (request?.extension === extension && request.activity?.asking !== undefined)
              request.stopped = { ok: false, error: 'PANIC_ACTIVE', asked: request.activity.asking };
          } else if (message.type === 'extension:exec-result' && extension &&
              (message.connectionId === undefined || message.connectionId === extension.connectionId) &&
              (message.panicId === undefined || message.panicId === extension.panicId)) {
            const request = pending.get(message.requestId);
            if (request?.extension === extension && request.stopped) {
              request.finish({ ...request.stopped, ...(request.activity?.asking !== undefined && { asked: request.activity.asking }) });
            } else if (request?.extension === extension) {
              const result = message.result ?? null;
              if (message.ok && result && typeof result === 'object' && !Array.isArray(result)) {
                if (request.action === 'tabs.open' && typeof result.id === 'number' && typeof result.space === 'string') {
                  extension.spaces.set(result.id, result.space);
                } else if (request.action === 'tab.close' && request.tabId !== undefined) {
                  // A successful close also forgets an already missing tab.
                  forgetTab(extension, request.tabId);
                } else if (request.action === 'space.close' && typeof result.space === 'string') {
                  for (const [tab, space] of extension.spaces) if (space === result.space) forgetTab(extension, tab);
                }
              }
              if (request.activity) {
                request.activity.origin ??= activityOrigin(message.logOrigin);
                if (request.action === 'tab.run') collectEvidence(result, request.activity);
              }
              // Save browser-generated files and recorded video before scrubbing and replying.
              if (message.ok && !request.internal && request.action === 'tab.run' && result && typeof result === 'object' &&
                  !Array.isArray(result)) {
                const { recording, networkLog, ...rest } = result;
                // A full capture stays in the daemon, redacted; the agent gets a short list and an id for browsen_network.
                const stored = !request.discardNetwork && Array.isArray(networkLog) ? request.tools.network!.add(networkLog,
                  typeof (networkLog[0] as { url?: unknown } | undefined)?.url === 'string' ? (networkLog[0] as { url: string }).url : undefined,
                  { session: extension.session, tabId: request.tabId }) : undefined;
                const capture: Record<string, Json> = stored ? { networkId: stored.networkId, networkTotal: stored.total,
                  network: stored.calls as unknown as Json, ...(stored.more && { networkMore: true }) } : {};
                const parsed = parseRecording(recording);
                const video = recording === undefined ? {} : (parsed ? saveRecording(parsed) : Promise.reject(new Error('RECORDING_INVALID')))
                  .then((video): Record<string, Json> => ({ video: { ...video } }), (error: unknown) => {
                    const videoError = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'RECORDING_FAILED';
                    // The run itself went well, so the hints for errors never reach this reply.
                    return { videoError, ...(videoError === 'RECORDING_EMPTY' && { videoHint: 'The steps ran, but there is no video: pages with frames, canvas or video are never filmed, because what they show cannot be hidden. Use browsen_screenshot there.' }) };
                  });
                const files = addPdfFiles(rest, request.pdfs).then(files => finishSecretRun(files, request.secrets, secretDeps));
                void Promise.all([files, video]).then(async ([files, video]) => {
                  try {
                    // The video and PDF entries are the daemon's own file paths: scrubbing took a number in them for a phone.
                    const saved = await saveEvalResults(keepFileNames(files.result, scrubActionResult('tab.run', files.result)), 'tab.run');
                    request.finish({ ok: true, result: attachSecrets({ ...(saved as Record<string, Json>), ...video, ...capture }, files.attach) });
                  } catch {
                    request.finish({ ok: false, error: 'RESULT_SAVE_FAILED' });
                  }
                });
                continue;
              }
              if (message.ok && !request.internal && request.action === 'tab.eval') {
                void saveEvalResults(scrubActionResult('tab.eval', result), 'tab.eval').then(
                  saved => request.finish({ ok: true, result: saved }),
                  () => request.finish({ ok: false, error: 'RESULT_SAVE_FAILED' }),
                );
                continue;
              }
              // The extension refused the whole run, so the page never got the new password.
              if (!message.ok && !/CANCEL|DEADLINE|DISCONNECT/.test(message.error ?? '')) discardStaged(request.secrets, credentialVault);
              request.finish(message.ok ? { ok: true, result: request.internal || request.action === 'spaces.list'
                ? result : request.action === 'download.watch' && result !== undefined && objectValue(result)
                  ? { ...scrubObject(result), ...nameOf(result) } : scrubActionResult(request.action, result) }
                // Login steps hide their page errors; tools that keep their reply raw, such as recipe recording
                // (RECORDING_ACTIVE) or saving a session (TAB_NOT_AUTHORIZED), keep their own codes.
                : { ok: false, error: request.internal && !OWN_ERRORS.has(request.action) && !/^TAB_PRIVATE_BATCH\b/.test(message.error ?? '') &&
                  !(request.action === 'tab.act' && isLoginOriginError(message.error))
                  ? 'LOGIN_ACTION_FAILED' : /"code":-32000.*(?:navigated|context|closed)/.test(message.error ?? '') ? 'DOCUMENT_CHANGED' : scrubText(message.error ?? 'EXEC_FAILED'),
                  ...(request.activity?.asking !== undefined && { asked: request.activity.asking }) });
            }
          }
          continue;
        }
        if (peer.role !== 'cli') continue;
        const input = command.safeParse(raw);
        if (!input.success) continue;
        const message = input.data;
        const { requestId } = message;
        if (message.type === 'cli:cancel') {
          clientControllers.get(requestId)?.abort();
          continue;
        }
        if (clientControllers.has(requestId)) continue;
        if (message.type === 'cli:status') {
          const browsers = [...extensions.values()].map(entry => entry.profile ? `${entry.browser} (${entry.profile})` : entry.browser);
          await sendReply(requestId, { ok: true, result: { connectedExtensions: extensions.size, browsers, panicActive, pid: process.pid } });
          continue;
        }
        const startedAt = new Date();
        const activity: Activity = { evidence: [] };
        const loggedTool = message.type === 'cli:tool' ? (message.name === 'browsen_collect' ? undefined : message.name)
          : message.type === 'cli:exec' && message.action === 'tab.run' ? message.action : undefined;
        if (message.type === 'cli:tool' || message.type === 'cli:exec') activity.browser = message.browser;
        const logInput = message.type === 'cli:tool' ? message.arguments : message.type === 'cli:exec' ? message.args : null;
        const reply = (requestId: string, result: Result) => {
          if (loggedTool) logActivity(loggedTool, logInput, result, activity, startedAt);
          return sendReply(requestId, result);
        };
        if ((message.type === 'cli:exec' || message.type === 'cli:tool') &&
            JSON.stringify(message.type === 'cli:exec' ? message.args : message.arguments).length > MAX_ARGS_BYTES) {
          await reply(requestId, { ok: false, error: 'ARGS_TOO_LARGE' });
          continue;
        }
        if (message.type === 'cli:panic') {
          if (!message.operation || message.operation === 'stop') activatePanic();
          if (!message.operation) {
            await Promise.all([panicWait?.promise, shutdown]);
            await reply(requestId, { ok: true, result: { panicActive: true } });
            continue;
          }
          const epoch = modeEpoch;
          const isolatedClosed = await shutdown && !isolatedSessions.active;
          if (message.operation === 'reset') {
            if (peer.maxMode !== 'interactive' || !isolatedClosed || epoch !== modeEpoch ||
                awaitingPanic.size || [...affected.values()].some(value => value !== null)) {
              await reply(requestId, { ok: false, error: 'ACTION_NOT_ALLOWED' });
              continue;
            }
            if (panicActive) resetPanic();
          }
          await reply(requestId, { ok: true, result: { panicActive, panicLatched: panicActive,
            stopped: panicActive && isolatedClosed, isolatedClosed, epoch: modeEpoch } });
        } else if (panicActive && (message.type === 'cli:isolated' || message.type === 'cli:bitwarden')) {
          await reply(requestId, { ok: false, error: 'PANIC_ACTIVE' });
        } else if (message.type === 'cli:isolated') {
          if (!isolatedExecutable || peer.maxMode !== 'interactive') {
            await reply(requestId, { ok: false, error: 'ACTION_NOT_ALLOWED' });
            continue;
          }
          const sessionId = randomUUID();
          void isolatedSessions.open({ isolated: true, sessionId, ownerId: isolatedOwner, modeEpoch, executable: isolatedExecutable })
            .then(session => reply(requestId, { ok: true, result: { sessionId, epoch: session.modeEpoch } }),
              () => reply(requestId, { ok: false, error: panicActive ? 'PANIC_ACTIVE' : 'EXEC_FAILED' }))
            .catch(() => peer.close());
        } else if (message.type === 'cli:bitwarden') {
          if (peer.maxMode !== 'interactive' || !bitwardenSession) {
            await reply(requestId, { ok: false, error: peer.maxMode !== 'interactive' ? 'ACTION_NOT_ALLOWED' : 'BITWARDEN_UNAVAILABLE' });
            continue;
          }
          let result: Result = { ok: true, result: { saved: message.session !== null } };
          try {
            if (message.session === null) bitwardenSession.forget();
            else {
              registerSessionSecret(message.session);
              bitwardenSession.set(message.session);
            }
          } catch {
            result = { ok: false, error: 'BITWARDEN_SESSION_FAILED' };
          }
          await reply(requestId, result);
        } else {
          if (message.mode === 'interactive' && peer.maxMode !== 'interactive') {
            await reply(requestId, { ok: false, error: 'ACTION_NOT_ALLOWED' });
            continue;
          }
          if (clientControllers.size >= MAX_CONCURRENT_PER_PEER) {
            await reply(requestId, { ok: false, error: 'TOO_MANY_REQUESTS' });
            continue;
          }
          const reqController = new AbortController();
          const signal = AbortSignal.any([disconnected.signal, panic.signal, reqController.signal]);
          const startRequest = (run: () => Promise<Result>, onFinish?: () => void) => {
            clientControllers.set(requestId, reqController);
            void Promise.resolve().then(run).catch((): Result => ({ ok: false, error: 'EXEC_FAILED' }))
              .then(result => reply(requestId, signal.aborted && action !== 'browsen_collect' ? abortResult(signal)
              : result.ok ? (recordingRecipe ? { ...result, result: scrubResult(result.result) } : result)
                : { ok: false, error: scrubText(result.error) }))
              .catch(() => peer.close())
              .finally(() => {
                clientControllers.delete(requestId);
                onFinish?.();
              });
          };
          // A tool call may only name a known tool: raw action names go through cli:exec and its checks.
          if (message.type === 'cli:tool' && !Object.hasOwn(toolActions, message.name) && !Object.hasOwn(agentTools, message.name)) {
            await reply(requestId, { ok: false, error: 'UNKNOWN_TOOL' });
            continue;
          }
          let action = message.type === 'cli:tool' ? (toolActions[message.name] ?? message.name) : message.action;
          const raw = message.type === 'cli:tool' ? message.arguments : message.args;
          let args = withoutDaemonArgs(raw);
          if (objectValue(raw) && (action === 'tab.eval' || Object.hasOwn(raw, 'flow') ||
              Array.isArray(raw.steps) && raw.steps.some(s => objectValue(s) && s.do === 'eval') ||
              raw.recipe !== undefined && objectValue(raw.recipe) && Array.isArray(raw.recipe.steps) &&
                raw.recipe.steps.some(s => objectValue(s) && s.do === 'eval')) &&
              JSON.stringify(raw) !== JSON.stringify(args)) {
            await reply(requestId, { ok: false, error: 'INVALID_REQUEST' });
            continue;
          }
          if (action === 'tab.eval') {
            const input = z.strictObject({ tabId: z.int().nonnegative(), expectedOrigin: OriginSchema.optional(),
              code: z.string(), world: z.enum(['ISOLATED', 'MAIN']).default('ISOLATED'),
              timeoutMs: z.int().min(1).max(30_000).optional(), saveResult: z.boolean().optional() }).safeParse(args);
            if (!input.success) {
              await reply(requestId, { ok: false, error: 'INVALID_REQUEST' });
              continue;
            }
            const { tabId, expectedOrigin, code, world, timeoutMs, saveResult } = input.data;
            const step = { do: 'eval', code, world, ...(timeoutMs !== undefined && { timeoutMs }), ...(saveResult !== undefined && { saveResult }) };
            args = { tabId, ...(expectedOrigin !== undefined ? { expectedOrigin } : {}), steps: [step] };
            action = 'tab.run';
          }
          const recordingRecipe = action === 'browsen_recipe_run' && args !== null &&
            typeof args === 'object' && !Array.isArray(args) && args.record !== undefined;
          if (message.mode === 'strict_read' && action === 'tab.screenshot' &&
              args !== null && typeof args === 'object' && !Array.isArray(args) && (args.maskSensitive === false || args.emulate !== undefined)) {
            await reply(requestId, { ok: false, error: 'ACTION_NOT_ALLOWED' });
            continue;
          }
          if (message.type === 'cli:tool' && message.name === 'browsen_snapshot' &&
              args !== null && typeof args === 'object' && !Array.isArray(args) && Object.hasOwn(args, 'target')) {
            const target = snapshotTarget.safeParse(args.target);
            if (!target.success || (Object.hasOwn(args, 'tabId') && args.tabId !== target.data.document.tabId)) {
              await reply(requestId, { ok: false, error: 'INVALID_TARGET' });
              continue;
            }
            args = { ...args, tabId: target.data.document.tabId };
          }
          const requestedBrowser = message.browser?.toLowerCase();
          const requestedProfile = message.profile;
          const choose = (entries: Extension[], browser?: string) => chooseExtension(entries, browser, requestedProfile);
          // Another browser may connect first, so wait for the requested one.
          while (!panicActive && !signal.aborted && !choose([...extensions.values()], requestedBrowser)) {
            const remainingGrace = extensionGraceEnds - Date.now();
            if (remainingGrace <= 0) break;
            await waitForNextExtension(remainingGrace, signal);
          }
          const allExtensions = [...extensions.values()];
          // With some browser connected, a choice that matches none names what is missing; with none, nothing is.
          const notConnected = (browser?: string) => !extensions.size ? 'NO_EXTENSION_CONNECTED'
            : requestedProfile ? `PROFILE_NOT_CONNECTED:${requestedProfile}` : browser ? `BROWSER_NOT_CONNECTED:${browser}` : 'NO_EXTENSION_CONNECTED';
          const extension = choose(allExtensions, requestedBrowser);
          activity.browser = extension?.browser ?? requestedBrowser;
          if (panicActive || negotiated.version !== 3 || !negotiated.capabilities.features.includes('ownership-v1')) {
            await reply(requestId, { ok: false, error: panicActive ? panicError(extension) :
              negotiated.version !== 3 ? 'VERSION_INCOMPATIBLE' : 'CAPABILITY_INCOMPATIBLE' });
            continue;
          }
          const batchRead = message.type === 'cli:tool' && message.name === 'browsen_tree' && objectValue(args) &&
            (Object.hasOwn(args, 'items') || Object.hasOwn(args, 'jobId'));
          if (batchRead && !negotiated.capabilities.features.includes('batch-read-v1')) {
            await reply(requestId, { ok: false, error: unsupportedBatch });
            continue;
          }
          if (!extension) {
            await reply(requestId, { ok: false, error: notConnected(requestedBrowser) });
            continue;
          }
          let scope = scopes.get(extension);
          const keptKey = extension.install ?? JSON.stringify([extension.browser, extension.profile]);
          if (!scope || scope.epoch !== panic.signal) {
            scope = new ClientScope(root, panic.signal);
            scope.tools.schedules = schedules;
            scope.tools.batches = batches;
            scope.tools.claimedJobs = claimedJobs;
            // One list of running batches for the whole daemon: a second one would take them for dead and let them run twice.
            scope.tools.jobs = sharedJobs();
            const { tables, sessions } = scope.tools, ownedJobs = scope.tools.ownedJobs!;
            const work = kept.get(keptKey) ?? { tables, ownedJobs, collections: new CollectJobs(tables), ...(sessions && { sessions }) };
            kept.set(keptKey, work);
            Object.assign(scope.tools, work);
            const net = scope.tools.network!;
            networkStores.add(net);
            disconnected.signal.addEventListener('abort', () => { net.purge(); networkStores.delete(net); }, { once: true });
            scopes.set(extension, scope);
          } else if (!kept.has(keptKey)) {
            // The user renamed the profile: same browser, same connection, so this client keeps its tabs and its data.
            const { tables, ownedJobs, collections, sessions } = scope.tools;
            kept.set(keptKey, { tables, ownedJobs: ownedJobs!, collections: collections!, ...(sessions && { sessions }) });
          }
          const current = scope;
          const toolContext = current.tools;
          const execute = (live: Extension, step: string, input: Json, lifetime: AbortSignal, internal = false,
            timeout?: number, item?: Activity, chunk?: (value: CollectChunk) => void): Promise<Result> => {
            if (live !== extension || live.signal.aborted ||
                current.epoch.aborted || disconnected.signal.aborted) {
              return Promise.resolve({ ok: false, error: 'EXTENSION_DISCONNECTED' });
            }
            return current.run(step, input, (safe, owner) => dispatch(live, step, safe,
              AbortSignal.any([lifetime, disconnected.signal, current.epoch]), internal, timeout, item, chunk, toolContext, owner));
          };
          refreshSitePolicy();
          if (message.type === 'cli:tool' && message.name === 'browsen_collect') {
            const request = CollectSchema.safeParse(args);
            const blocked = siteFailure(action, args);
            if (message.mode !== 'interactive' || !request.success || blocked ||
                (panicActive && (!request.data.jobId || request.data.resume))) {
              const error = message.mode !== 'interactive' ? 'ACTION_NOT_ALLOWED' : !request.success ? 'INVALID_COLLECT_ARGS'
                : blocked?.error ?? 'PANIC_ACTIVE';
              await reply(requestId, { ok: true, result: { ok: false, error,
                next: error === 'PANIC_ACTIVE' ? 'Wait for the user to click Reanudar' : 'Check url, permissions and collection arguments' } });
              continue;
            }
            const collections = toolContext.collections ??= new CollectJobs(toolContext.tables);
            startRequest(async () => {
              const result = await collections.run(request.data, browser => {
                const selectedBrowser = browser ?? requestedBrowser;
                const selected = choose([...extensions.values()], selectedBrowser);
                const lifetime = AbortSignal.any([panic.signal, scheduler.signal, ...(selected ? [selected.signal] : [])]);
                return {
                  browser: selected?.browser ?? selectedBrowser, signal: lifetime,
                  call: (step, input, timeoutMs, stream) => selected
                    ? execute(selected, step, input, stream?.signal ?? lifetime, false, timeoutMs, undefined, stream?.onChunk)
                    : Promise.resolve({ ok: false, error: notConnected(selectedBrowser) }),
                };
              }, signal, (summary, origin, browser) => {
                const value = JSON.parse(JSON.stringify(summary)) as Json;
                logActivity('browsen_collect', value, 'error' in summary && typeof summary.error === 'string'
                  ? { ok: false, error: summary.error } : { ok: true }, { origin, browser, evidence: [] }, startedAt);
              });
              return { ok: true, result: scrubResult(JSON.parse(JSON.stringify(result)) as Json) };
            });
            continue;
          }
          if (action === 'tab.collect') {
            await reply(requestId, { ok: false, error: 'ACTION_NOT_ALLOWED' });
            continue;
          }
          const directProfileTool = message.type === 'cli:exec' && objectValue(args) && (
            action === 'tab.run' && (Object.hasOwn(args, 'flow') || Object.hasOwn(args, 'profile')) ? 'browsen_run'
              : action === 'tab.timings' && (Object.hasOwn(args, 'memory') || Object.hasOwn(args, 'audit') || args.cssCoverage === true) ? 'browsen_timings'
                : action === 'tab.diagnostics' && (Object.hasOwn(args, 'coverage') || args.cssCoverage === true) ? 'browsen_diagnostics'
                  : undefined);
          if (directProfileTool) {
            startRequest(() => runAgentTool(toolContext, directProfileTool, args,
              (step, input, timeout) => execute(extension, step, input, signal, false, timeout, activity),
              signal, message.mode, undefined, { ownerId: current.ownerId, sessionId: current.ownerId,
                jobId: requestId, actionId: action, revision: 1, mode: message.mode,
                get modeEpoch() { return modeEpoch; }, get panicLatched() { return panicActive; } }));
          } else if (message.type === 'cli:tool' && (batchRead || Object.hasOwn(agentTools, message.name))) {
            const jobStatus = message.name === 'browsen_recipe_run' && args && typeof args === 'object' &&
              !Array.isArray(args) && typeof args.jobId === 'string' && (args.resume === undefined || args.resume === false) &&
              Object.keys(args).every(key => ['jobId', 'resume', 'report', 'wait', 'browser'].includes(key));
            if (jobStatus && message.mode === 'interactive') {
              startRequest(async () => {
                const status = await runAgentTool(toolContext, message.name, args,
                  async () => ({ ok: false, error: 'ACTION_NOT_ALLOWED' }), signal);
                return status.ok ? { ok: true, result: scrubResult(status.result, true) } : status;
              });
            } else if (panicActive) {
              await reply(requestId, { ok: false, error: 'PANIC_ACTIVE' });
            } else if (agentTools[message.name] === 'interactive' && message.mode !== 'interactive') {
              await reply(requestId, { ok: false, error: 'ACTION_NOT_ALLOWED' });
            } else {
              startRequest(async () => {
                const isRecipe = message.name === 'browsen_recipe_run';
                const result = await runAgentTool(toolContext, message.name, args, (step, input, timeoutMs, stream) => {
                  // Recorder metadata and field candidates are kept raw here; the tool reply is scrubbed.
                  const lifetime = batchRead ? stream?.signal ?? current.epoch : signal;
                  return execute(extension, step, input, lifetime,
                      // A session export holds cookie values: the daemon encrypts it and the agent never sees it.
                      step === 'tab.state_blocks' || step === 'tab.recipe_record' || step === 'tab.fields' || step === 'tab.session_export', timeoutMs, activity);
                }, signal, message.mode, isRecipe ? {
                  background: browser => {
                    const selected = choose([...extensions.values()], browser ?? requestedBrowser);
                    const lifetime = AbortSignal.any([panic.signal, scheduler.signal, ...(selected ? [selected.signal] : [])]);
                    let working: Activity | undefined;
                    const backgroundCall = (itemActivity?: Activity): CallExtension => (step, input, timeoutMs) =>
                      selected && !selected.signal.aborted
                        ? execute(selected, step, input, lifetime, step === 'permissions.batch', timeoutMs, itemActivity)
                        : Promise.resolve({ ok: false, error: selected ? 'EXTENSION_DISCONNECTED' : notConnected(browser ?? requestedBrowser) });
                    return {
                      browser: selected?.browser ?? browser ?? requestedBrowser, signal: lifetime,
                      call: backgroundCall(), asking: () => working?.asking !== undefined,
                      item: async (row, play) => {
                        const started = new Date();
                        const itemActivity: Activity = working = { browser: selected?.browser ?? browser, evidence: [] };
                        const result = await play(backgroundCall(itemActivity));
                        logActivity('browsen_recipe_run', { row }, { ok: result.ok,
                          ...(result.error && { error: result.error }) }, itemActivity, started);
                        return result;
                      },
                    };
                  },
                } : undefined, {
                  ownerId: current.ownerId, sessionId: current.ownerId, jobId: requestId,
                  actionId: message.name, revision: 1, mode: message.mode,
                  get modeEpoch() { return modeEpoch; }, get panicLatched() { return panicActive; },
                });
                // Field checks and recordings need the original page data locally, just as state inspection needs the
                // original JSON, so their replies are scrubbed here before they reach the agent.
                const raw = message.name === 'browsen_extract_fields' || message.name === 'browsen_recipe_run';
                if (!raw || !result.ok) return result;
                const scrubbed = scrubResult(result.result, isRecipe);
                return { ok: true, result: message.name === 'browsen_extract_fields' ? keepCheckedIds(args, result.result, scrubbed) : scrubbed };
              });
            }
          } else if (!readActions.has(action) && !(message.mode === 'interactive' &&
              (interactiveActions.has(action) || action === 'auth.silent_login'))) {
            await reply(requestId, { ok: false, error: 'ACTION_NOT_ALLOWED' });
          } else if (action === 'auth.silent_login' && loginInProgress.has(extension)) {
            await reply(requestId, { ok: false, error: 'LOGIN_IN_PROGRESS' });
          } else {
            const login = action === 'auth.silent_login';
            if (login) loginInProgress.add(extension);
            const loginSignal = login ? AbortSignal.any([signal, extension.signal, AbortSignal.timeout(70_000)]) : undefined;
            startRequest(() => loginSignal ? Promise.resolve(siteFailure(action, args) ?? silentLogin(args, passwordManagerHub, credentialVault, loginSignal, (step, input) => {
              if (!extensions.has(extension.peer)) return Promise.resolve({ ok: false, error: 'EXTENSION_DISCONNECTED' });
              return execute(extension, step, input, loginSignal, true);
            })) : execute(extension, action, args, signal, false, undefined, loggedTool ? activity : undefined), () => {
              if (login) loginInProgress.delete(extension);
            });
          }
        }
      }
    } finally {
      disconnected.abort();
      if (peer.role === 'extension' && extensions.has(peer)) void isolatedSessions.closeAll();
      if (peer.role === 'cli') void isolatedSessions.closeAll(isolatedOwner);
      clearTimeout(handshakeTimeout);
      clientControllers.clear();
      if (peer.role === 'viewer') viewerHub.detachClient(peer);
      extensions.delete(peer);
      viewerHub.unregisterExtension(peer);
      acknowledgedPanic(peer);
      if (firefoxPeer === peer) {
        firefoxPeer = undefined;
      }
      for (const request of pending.values()) {
        if (request.extension.peer === peer) {
          request.finish({ ok: false, error: 'EXTENSION_DISCONNECTED' });
        }
      }
      peer.close();
    }
  }, transportOptions);
  // Opening the channel takes part of the wait, so the browser still gets its full turn to come back.
  extensionGraceEnds = Date.now() + graceMs;
  const ticks = new Set<Promise<void>>();
  let storageFailed: boolean | 'told' = false;
  const poll = () => {
    try { activityLog.prune(); } catch { /* Retry on the next daemon tick. */ }
    const tick = tickSchedules().then(() => { storageFailed = false; }, () => {
      if (!storageFailed) process.stderr.write('SCHEDULE_STORAGE_FAILED\n');
      // Nobody reads that output. The person who counts on the tasks is told once a browser is there.
      const live = storageFailed === 'told' ? undefined : chooseExtension([...extensions.values()]);
      storageFailed = live ? 'told' : storageFailed || true;
      if (live) void execute(live, 'notify.recipe', { ok: false, recipeId: 'No se puede leer la lista de tareas programadas: no se hará ninguna. Pide a tu agente que lo mire.' }, AbortSignal.timeout(10_000)).catch(() => undefined);
    }).finally(() => ticks.delete(tick));
    ticks.add(tick);
  };
  const timer = setInterval(poll, 60_000).unref();
  pruneResults();
  const resultsTimer = setInterval(pruneResults, 60 * 60 * 1000).unref();
  poll();
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    siteWatcher = watch(root, { persistent: false }, (_event, filename) => {
      if (!filename || filename === 'sites.json') refreshSitePolicy(true);
    });
    siteWatcher.on('error', () => { siteWatcher?.close(); siteWatcher = null; });
  } catch { siteWatcher = null; }
  return { ...bridge, async close() {
    clearInterval(timer);
    clearInterval(resultsTimer);
    siteWatcher?.close();
    siteWatcher = null;
    scheduler.abort();
    purgeNetworks();
    panicWait?.finish();
    const [closed] = await Promise.all([isolatedSessions.closeAll(), bridge.close()]);
    if (!closed) throw new Error('Isolated session cleanup failed');
    await Promise.all([Promise.all(ticks), toolContext.jobs?.settle()]);
  } };
}
