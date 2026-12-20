import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { blockedSiteOrigin, CollectSchema, ExtensionViewerPayloadSchema, HandshakeRequestSchema, negotiateCapabilities, PROTOCOL_VERSION, type SitePolicy } from '@browsen/core-protocol';
import { startBridge } from '@browsen/native-host';
import type { BridgePeer, TransportOptions } from '@browsen/native-host';
import { z } from 'zod';
import { scrubText } from './data/scrub.js';
import { CollectJobs, type CollectChunk } from './data/collect-jobs.js';
import { parseRecording, saveRecording } from './io/recording.js';
import { savePdf } from './io/pdf.js';
import { agentTools, createAgentToolContext, LONG_EXEC_MS, runAgentTool, type CallExtension } from './agent-tools.js';
import { detectPasswordManagers, PasswordManagerHub } from './auth/password-managers.js';
import { CredentialVault, normalizeLoginOrigin } from './auth/vault.js';
import type { BlindLoginField } from './auth/vault.js';
import { PiiScrubber, redactSessionSecrets, registerSessionSecret } from './pii/scrubber.js';
import { BitwardenSession, bitwardenRunner, defaultBitwardenSession, type BitwardenRunner } from './auth/bitwarden.js';
import { attachSecrets, finishSecretRun, prepareSecretRun, rememberNewPassword, saveAccountInVault, type SecretRun } from './secrets.js';
import { RecipeSchedules, type Batch as ScheduleBatch } from './recipes/schedules.js';
import { daemonDataRoot, readSitePolicy } from './site-policy.js';
import { ActivityLog, activityOrigin, collectEvidence, type Activity } from './activity-log.js';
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

function actionTimeout(action: string): number {
  if (LONG_ACTIONS.has(action)) return LONG_EXEC_MS;
  return EXEC_TIMEOUT_MS;
}
const handshake = {
  minVersion: PROTOCOL_VERSION, maxVersion: PROTOCOL_VERSION, capabilities: { features: [], security: [] },
};
const id = z.string().min(1).max(256);
const mode = z.enum(['strict_read', 'interactive']);
const browserName = z.string().min(1).max(32);
const profileName = z.string().trim().min(1).max(40);
const command = z.discriminatedUnion('type', [
  z.object({ type: z.literal('cli:status'), requestId: id }),
  z.object({ type: z.literal('cli:panic'), requestId: id }),
  z.object({ type: z.literal('cli:cancel'), requestId: id }),
  z.object({ type: z.literal('cli:exec'), requestId: id, action: id, args: z.json(), mode, browser: browserName.optional(), profile: profileName.optional() }),
  z.object({ type: z.literal('cli:tool'), requestId: id, name: id, arguments: z.json(), mode, browser: browserName.optional(), profile: profileName.optional() }),
  // Only the `browsen bitwarden` command sends this; MCP tools have no way to build it.
  z.object({ type: z.literal('cli:bitwarden'), requestId: id, session: z.string().min(1).max(4096).nullable() }),
]);
const extensionIds = { connectionId: id, panicId: z.string().max(256) };
const panicState = z.array(z.tuple([browserName, extensionIds.panicId.nullable()]));
const extensionMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('extension:hello'), ...extensionIds, browser: browserName.optional(), profile: profileName.optional().catch(undefined), viewer: z.literal(1).optional() }),
  z.object({ type: z.literal('extension:viewer'), ...extensionIds, payload: ExtensionViewerPayloadSchema }),
  z.object({ type: z.literal('extension:panic'), ...extensionIds }),
  z.object({ type: z.literal('extension:resume'), ...extensionIds }),
  z.object({ type: z.literal('extension:log'), ...extensionIds, requestId: id, day: z.string().max(10),
    offset: z.int().nonnegative().optional(), image: z.string().max(100).optional() }),
  z.object({ type: z.literal('extension:pdf'), ...extensionIds, requestId: id,
    step: z.int().min(0).max(49), folder: z.string().max(128), name: z.string().max(120), data: z.string() }),
  z.object({ type: z.literal('extension:collect'), ...extensionIds, requestId: id,
    url: z.string().max(2048).optional(), body: z.string().max(4_200_000).optional(), status: z.int().min(100).max(599).optional(),
    bodyError: z.boolean().optional(), skippedLarge: z.boolean().optional(),
    visible: z.enum(['visible', 'hidden']).optional(), scrolled: z.boolean().optional(),
    retryAfter: z.int().min(0).max(86400).optional(), remaining: z.int().nonnegative().optional(), reset: z.int().min(0).max(4_000_000_000).optional(),
    dom: z.array(z.object({ key: z.string().max(8192), text: z.string().max(8192), date: z.string().max(200).optional() })).max(100).optional() }),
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
]);

type Json = z.infer<ReturnType<typeof z.json>>;
type Result = { ok: true; result: Json } | { ok: false; error: string };
interface Extension {
  peer: BridgePeer;
  signal: AbortSignal;
  write(message: object, canSend?: () => boolean): Promise<void>;
  connectionId: string;
  panicId: string;
  browser: string;
  /** Name the user gave this browser profile in the popup. */
  profile?: string;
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
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== '__daemon')
    .map(([key, entry]) => [key, withoutDaemonArgs(entry)]));
}

function scrubResult(value: Json, recipeIds = false): Json {
  if (typeof value === 'string') return scrubText(value);
  if (Array.isArray(value)) return value.map(entry => scrubResult(entry, recipeIds));
  if (value === null || typeof value !== 'object') return value;
  return scrubObject(value, recipeIds);
}

const recipeResultId = z.uuid();

function scrubObject(value: Record<string, Json>, recipeIds = false): Record<string, Json> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'evidence').map(([key, entry]) => {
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
  hasTotpField: z.boolean().optional(),
  supportsOriginGuard: z.literal(true).optional(),
  inputs: z.array(z.object({
    selector, type: z.string(), name: z.string().optional(), id: z.string().optional(),
    autocomplete: z.string().optional(), placeholder: z.string().optional(),
  })).default([]),
  buttons: z.array(z.object({ selector })).default([]),
});
type LoginSnapshot = z.output<typeof loginSnapshot>;
const loginOriginChanged = Symbol();

function isLoginOriginError(error: string | undefined) {
  return error === 'ORIGIN_CHANGED' || error === 'CROSS_ORIGIN_FORM_ACTION';
}

function defaultLoginVault(): CredentialVault | null {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) return null;
  const root = join(process.env.LOCALAPPDATA, 'Browsen');
  const path = join(root, 'vault.json');
  const legacy = join(root, 'credentials.dpapi');
  return new CredentialVault(!existsSync(path) && existsSync(legacy) ? legacy : path);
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
      return needsLogin(snapshot) ? handover('login_not_completed', snapshot) : outcome('authenticated', snapshot);
    }
    if (tryAutofillSubmit !== false && snapshot.hasLoginForm) {
      await submit(snapshot, password?.selector);
      snapshot = await reread();
      const nextChallenge = challenge(snapshot);
      if (nextChallenge) return handover(nextChallenge, snapshot);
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
  function logActivity(tool: string, input: Json, result: { ok: boolean; result?: Json; error?: string }, activity: Activity, startedAt: Date, scheduled = false) {
    try { activityLog.append({ tool, input, result, activity, startedAt, scheduled }); }
    catch { /* Logging must not alter the outcome of an action. */ }
  }
  const sitePath = join(root, 'sites.json');
  const panicPath = join(root, 'panic.state');
  const extensions = new Map<BridgePeer, Extension>();
  let sitePolicy: SitePolicy | null = null;
  let siteRevision: string | undefined;
  function sendSitePolicy(extension: Extension) {
    void sendToExtension(extension, { type: 'host:site-policy', policy: sitePolicy }).catch(() => undefined);
  }
  function refreshSitePolicy() {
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
    if (origin) return { ok: false, error: `SITE_BLOCKED:${origin}` };
  }
  refreshSitePolicy();
  const firefox: { latestSnapshot: Json } = { latestSnapshot: null };
  let firefoxPeer: BridgePeer | undefined;
  const pending = new Map<string, { extension: Extension; action: string; internal: boolean; activity: Activity | undefined; pdfs?: PdfSaves;
    secrets?: SecretRun | undefined; finish(result: Result): void;
    onChunk?: ((chunk: CollectChunk) => void) | undefined; origin?: string | undefined }>();
  let panicActive = existsSync(panicPath);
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
  const schedules = toolContext.schedules = new RecipeSchedules(toolContext.recipes);
  const scheduler = new AbortController();
  const { credentialVault = defaultLoginVault(), passwordManagerHub = new PasswordManagerHub({
    vault: credentialVault, isPanicActive: () => panicActive,
  }), bitwardenSession = defaultBitwardenSession(), bitwardenRunner: bitwarden = bitwardenRunner(bitwardenSession),
  secretsHome, ...transportOptions } = options;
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

  function acknowledgedPanic(peer: BridgePeer) {
    if (awaitingPanic.delete(peer) && !awaitingPanic.size) panicWait?.finish();
  }

  function activatePanic(source?: Extension) {
    const wasActive = panicActive;
    panicActive = true;
    firefox.latestSnapshot = null;
    panic.abort('PANIC_ACTIVE');
    for (const request of pending.values()) request.finish({ ok: false, error: 'PANIC_ACTIVE' });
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

  const viewerHub = new ViewerHub({
    isPanicActive: () => panicActive,
    activatePanic: () => activatePanic(),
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
    timeoutMs = actionTimeout(action), activity?: Activity, onChunk?: (chunk: CollectChunk) => void): Promise<Result> {
    // Secret fields become daemon-marked steps here, before anything is logged or sent.
    let secrets: SecretRun | undefined;
    const daemonArgs = args && typeof args === 'object' && !Array.isArray(args) ? args.__daemon : undefined;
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
        if (typeof url !== 'string' || !URL.canParse(url) ||
            !saveAccountInVault(credentialVault, { ...secrets.account, origin: new URL(url).origin })) {
          return { ok: false, error: 'NEW_PASSWORD_NOT_SAVED' };
        }
        rememberNewPassword(tabId as number, secrets.account.password);
      }
    }
    if (activity && args && typeof args === 'object' && !Array.isArray(args)) {
      activity.origin ??= activityOrigin(args.url);
      if (action === 'tab.run' && Array.isArray(args.steps)) activity.steps = args.steps;
    }
    if (signal.aborted) return Promise.resolve(abortResult(signal));
    refreshSitePolicy();
    const blocked = siteFailure(action, args);
    if (blocked) return Promise.resolve(blocked);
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
        resolve(result);
      }
      function onAbort() {
        void sendToExtension(extension, { type: 'host:cancel', requestId }).catch(() => undefined);
        finish(abortResult(signal));
      }
      const origin = action === 'tab.collect' && args && typeof args === 'object' && !Array.isArray(args) &&
        typeof args.expectedOrigin === 'string' ? args.expectedOrigin : undefined;
      pending.set(requestId, { extension, action, internal, activity, secrets, finish, onChunk, origin });
      signal.addEventListener('abort', onAbort, { once: true });
      const deadlineAt = Date.now() + Math.max(1000, timeoutMs - DEADLINE_MARGIN_MS);
      void sendToExtension(extension, {
        type: 'host:exec', requestId, action, args, deadlineAt, ...(activity && { __daemon: { log: true } }),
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
    return schedules.tick(!!extension, async (recipeId, _scheduleId, values, approved, batch) => {
      const startedAt = new Date();
      const activity: Activity = { browser: extension?.browser, evidence: [] };
      let outcome: Awaited<ReturnType<typeof runScheduledRecipe>> = { ok: false, error: 'RECIPE_RUN_FAILED' };
      try {
        outcome = await runScheduledRecipe(recipeId, values, extension, activity, approved, batch);
        return outcome;
      } finally {
        logActivity('browsen_recipe_run', null, outcome, activity, startedAt, true);
      }
    }, (recipeId, result) => {
      // Only the daemon sends this action; agents cannot (it is in neither action list).
      const live = extension && extensions.has(extension.peer) ? extension : chooseExtension([...extensions.values()]);
      if (live) void execute(live, 'notify.recipe', { recipeId, ok: result.ok, ...(result.error && { error: result.error }) },
        AbortSignal.timeout(10_000)).catch(() => undefined);
    });
  }

  async function runScheduledRecipe(recipeId: string, values: Record<string, string | number>,
    extension: Extension | undefined, activity: Activity, approved: boolean, batch: ScheduleBatch | undefined): Promise<Result | { ok: boolean; error?: string; jobId?: string }> {
      // The user sees which recipe ran; a run that needs them keeps its tab, a finished one closes it.
      const space = `programada ${recipeId}`.slice(0, 40).trimEnd();
      if (panicActive) return { ok: false, error: 'PANIC_ACTIVE' };
      if (!extension || !extensions.has(extension.peer)) return { ok: false, error: 'EXTENSION_DISCONNECTED' };
      const signal = AbortSignal.any([scheduler.signal, panic.signal, extension.signal]);
      const result = await runAgentTool(toolContext, 'browsen_recipe_run', { recipeId, space, ...(batch ?? { values }), snapshot: false },
        async (action, input, timeoutMs) => {
          const args = approved && (action === 'tab.run' || action === 'tabs.open') && input && typeof input === 'object' && !Array.isArray(input)
            ? { ...input, __daemon: { ...(input.__daemon && typeof input.__daemon === 'object' && !Array.isArray(input.__daemon) ? input.__daemon : {}), approval: 'schedule' } } : input;
          const reply = await execute(extension, action, args, signal, false, timeoutMs, activity);
          if (action !== 'tab.run' || signal.aborted) return reply;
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
      return { ok: true, ...(job.success && { jobId: job.data.jobId }) };
  }

  const bridge = await startBridge(async peer => {
    const handshakeTimeout = setTimeout(() => peer.close(), 5000);
    const disconnected = new AbortController();
    const clientControllers = new Map<string, AbortController>();
    // Keep at most one framed write waiting on backpressure per socket.
    let writeTail = Promise.resolve();
    let queuedWrites = 0;
    let queuedBytes = 0;
    const write = (message: object, canSend?: () => boolean) => {
      if (disconnected.signal.aborted) return Promise.reject(new Error('PEER_DISCONNECTED'));
      const bytes = 4 + Buffer.byteLength(JSON.stringify(message));
      if (queuedWrites >= MAX_PENDING_WRITES || queuedBytes + bytes > MAX_PENDING_WRITE_BYTES) {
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
      const negotiated = parsed.success ? negotiateCapabilities(parsed.data, handshake)
        : { ok: false, code: 'INVALID_HANDSHAKE' };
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
            if (!panicActive) firefox.latestSnapshot = scrubResult(message.snapshot);
            await write({ type: 'host:firefox-structure-received' });
          } else if (message.type === 'extension:hello' && !extension) {
            const registered: Extension = {
              peer, write, signal: disconnected.signal, connectionId: message.connectionId, panicId: message.panicId,
              browser: (message.browser ?? 'chromium').toLowerCase(),
              ...(message.profile && { profile: message.profile }),
              viewerSupported: message.viewer === 1,
            };
            refreshSitePolicy();
            extensions.set(peer, registered);
            sendSitePolicy(registered);
            if (panicActive && affected.get(registered.browser) === null) {
              if (registered.panicId) {
                extensions.delete(peer);
                peer.close();
                continue;
              }
            } else if (registered.panicId) {
              activatePanic(registered);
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
            // Only the user can resume, from the extension popup; agents have no way to send this.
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
              rmSync(panicPath, { force: true });
              affected.clear();
              panicActive = false;
              panic = new AbortController();
            } else {
              persistPanic();
            }
            viewerHub.updateExtension(viewerHandle(extension));
          } else if (message.type === 'extension:log' && extension && message.connectionId === extension.connectionId) {
            let result: Result;
            try {
              const { day, image, offset = 0 } = message;
              result = { ok: true, result: image ? activityLog.image(day, image) : activityLog.page(day, offset) };
            } catch {
              result = { ok: false, error: 'LOG_UNAVAILABLE' };
            }
            void sendToExtension(extension, { type: 'host:log', requestId: message.requestId, ...result }).catch(() => undefined);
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
            if (request?.extension === extension && request.action === 'tab.run' && !request.internal) {
              const pdfs = request.pdfs ??= new Map();
              if (!pdfs.has(message.step)) pdfs.set(message.step, savePdf(message).then(file => ({ file }),
                (error: unknown) => ({ error: error instanceof Error && /^PDF_[A-Z_]+$/.test(error.message) ? error.message : 'PDF_SAVE_FAILED' })));
            }
          } else if (message.type === 'extension:exec-result' && extension &&
              (message.connectionId === undefined || message.connectionId === extension.connectionId) &&
              (message.panicId === undefined || message.panicId === extension.panicId)) {
            const request = pending.get(message.requestId);
            if (request?.extension === extension) {
              const result = message.result ?? null;
              if (request.activity) {
                request.activity.origin ??= activityOrigin(message.logOrigin);
                if (request.action === 'tab.run') collectEvidence(result, request.activity);
              }
              // Save browser-generated files and recorded video before scrubbing and replying.
              if (message.ok && !request.internal && request.action === 'tab.run' && result && typeof result === 'object' &&
                  !Array.isArray(result)) {
                const { recording, networkLog, ...rest } = result;
                // A full capture stays in the daemon, redacted; the agent gets a short list and an id for browsen_network.
                const stored = Array.isArray(networkLog) ? toolContext.network!.add(networkLog,
                  typeof (networkLog[0] as { url?: unknown } | undefined)?.url === 'string' ? (networkLog[0] as { url: string }).url : undefined) : undefined;
                const capture: Record<string, Json> = stored ? { networkId: stored.networkId, networkTotal: stored.total,
                  network: stored.calls as unknown as Json, ...(stored.more && { networkMore: true }) } : {};
                const parsed = parseRecording(recording);
                const video = recording === undefined ? {} : (parsed ? saveRecording(parsed) : Promise.reject(new Error('RECORDING_INVALID')))
                  .then((video): Record<string, Json> => ({ video: { ...video } }), (error: unknown) => ({ videoError: error instanceof Error && /^[A-Z_]+$/.test(error.message)
                    ? error.message : 'RECORDING_FAILED' }));
                const files = addPdfFiles(rest, request.pdfs).then(files => finishSecretRun(files, request.secrets, secretDeps));
                void Promise.all([files, video]).then(([files, video]) => request.finish({ ok: true,
                  // The video entry is the daemon's own file path: scrubbing took its timestamp for a phone number.
                  result: attachSecrets({ ...scrubActionResult('tab.run', files.result) as Record<string, Json>, ...video, ...capture }, files.attach) }));
                continue;
              }
              request.finish(message.ok ? { ok: true, result: request.internal ? result : scrubActionResult(request.action, result) }
                // Login steps hide their page errors; tools that keep their reply raw, such as recipe recording
                // (RECORDING_ACTIVE) or saving a session (TAB_NOT_AUTHORIZED), keep their own codes.
                : { ok: false, error: request.internal && !OWN_ERRORS.has(request.action) && !/^TAB_PRIVATE_BATCH\b/.test(message.error ?? '') &&
                  !(request.action === 'tab.act' && isLoginOriginError(message.error))
                  ? 'LOGIN_ACTION_FAILED' : scrubText(message.error ?? 'EXEC_FAILED') });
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
        if (message.type === 'cli:status') {
          const browsers = [...extensions.values()].map(entry => entry.profile ? `${entry.browser} (${entry.profile})` : entry.browser);
          await reply(requestId, { ok: true, result: { connectedExtensions: extensions.size, browsers, panicActive, pid: process.pid } });
        } else if (message.type === 'cli:panic') {
          activatePanic();
          await panicWait?.promise;
          await reply(requestId, { ok: true, result: { panicActive: true } });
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
          const action = message.type === 'cli:tool' ? (toolActions[message.name] ?? message.name) : message.action;
          let args = withoutDaemonArgs(message.type === 'cli:tool' ? message.arguments : message.args);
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
          const missing = requestedProfile ? `PROFILE_NOT_CONNECTED:${requestedProfile}`
            : requestedBrowser ? `BROWSER_NOT_CONNECTED:${requestedBrowser}` : undefined;
          const allExtensions = [...extensions.values()];
          // With some browser connected, a choice that matches none names what is missing; with none, nothing is.
          const notConnected = (browser?: string) => !extensions.size ? 'NO_EXTENSION_CONNECTED'
            : requestedProfile ? `PROFILE_NOT_CONNECTED:${requestedProfile}` : browser ? `BROWSER_NOT_CONNECTED:${browser}` : 'NO_EXTENSION_CONNECTED';
          const extension = choose(allExtensions, requestedBrowser);
          activity.browser = extension?.browser ?? requestedBrowser;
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
          if (message.type === 'cli:tool' && Object.hasOwn(agentTools, message.name)) {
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
              const error = missing && allExtensions.length ? missing : 'NO_EXTENSION_CONNECTED';
              startRequest(async () => {
                const isRecipe = message.name === 'browsen_recipe_run';
                let recipeExtension = extension;
                let recipeBrowser = extension?.browser ?? requestedBrowser;
                const result = await runAgentTool(toolContext, message.name, args, (step, input, timeoutMs) => {
                  if (isRecipe && step === 'tabs.open' && (!recipeExtension || recipeExtension.signal.aborted)) {
                    recipeExtension = choose([...extensions.values()], recipeBrowser);
                    recipeBrowser ??= recipeExtension?.browser;
                  }
                  const live = isRecipe ? recipeExtension : extension;
                  // Recorder metadata and field candidates are kept raw here; the tool reply is scrubbed.
                  if (live && extensions.has(live.peer)) {
                    return execute(live, step, input, signal,
                      // A session export holds cookie values: the daemon encrypts it and the agent never sees it.
                      step === 'tab.state_blocks' || step === 'tab.recipe_record' || step === 'tab.fields' || step === 'tab.session_export', timeoutMs, activity);
                  }
                  refreshSitePolicy();
                  return Promise.resolve(siteFailure(step, input) ?? { ok: false,
                    error: isRecipe ? live ? 'EXTENSION_DISCONNECTED' : notConnected(recipeBrowser) : error });
                }, signal, message.mode, isRecipe ? {
                  background: browser => {
                    const selected = choose([...extensions.values()], browser ?? requestedBrowser);
                    const lifetime = AbortSignal.any([panic.signal, scheduler.signal, ...(selected ? [selected.signal] : [])]);
                    const backgroundCall = (itemActivity?: Activity): CallExtension => (step, input, timeoutMs) =>
                      selected && !selected.signal.aborted
                        ? execute(selected, step, input, lifetime, step === 'permissions.batch', timeoutMs, itemActivity)
                        : Promise.resolve({ ok: false, error: selected ? 'EXTENSION_DISCONNECTED' : notConnected(browser ?? requestedBrowser) });
                    return {
                      browser: selected?.browser ?? browser ?? requestedBrowser, signal: lifetime,
                      call: backgroundCall(),
                      item: async (row, play) => {
                        const started = new Date();
                        const itemActivity: Activity = { browser: selected?.browser ?? browser, evidence: [] };
                        const result = await play(backgroundCall(itemActivity));
                        logActivity('browsen_recipe_run', { row }, { ok: result.ok,
                          ...(result.error && { error: result.error }) }, itemActivity, started);
                        return result;
                      },
                    };
                  },
                } : undefined);
                // Field checks and recordings need the original page data locally, just as state inspection needs the
                // original JSON, so their replies are scrubbed here before they reach the agent.
                const raw = message.name === 'browsen_extract_fields' || message.name === 'browsen_recipe_run';
                if (!raw || !result.ok) return result;
                const scrubbed = scrubResult(result.result, isRecipe);
                return { ok: true, result: message.name === 'browsen_extract_fields' ? keepCheckedIds(args, result.result, scrubbed) : scrubbed };
              });
            }
          } else if (panicActive || !extension) {
            const error = panicActive ? 'PANIC_ACTIVE'
              : missing && allExtensions.length ? missing : 'NO_EXTENSION_CONNECTED';
            const blocked = !panicActive && message.mode === 'interactive' && siteFailure(action, args);
            await reply(requestId, blocked ? { ok: false, error: scrubText(blocked.error) } : { ok: false, error });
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
      clearTimeout(handshakeTimeout);
      if (peer.role === 'viewer') viewerHub.detachClient(peer);
      extensions.delete(peer);
      viewerHub.unregisterExtension(peer);
      acknowledgedPanic(peer);
      if (firefoxPeer === peer) {
        firefoxPeer = undefined;
        firefox.latestSnapshot = null;
      }
      for (const request of pending.values()) {
        if (request.extension.peer === peer) {
          request.finish({ ok: false, error: 'EXTENSION_DISCONNECTED' });
        }
      }
      peer.close();
    }
  }, transportOptions);
  const ticks = new Set<Promise<void>>();
  let storageFailed = false;
  const poll = () => {
    try { activityLog.prune(); } catch { /* Retry on the next daemon tick. */ }
    const tick = tickSchedules().then(() => { storageFailed = false; }, () => {
      if (!storageFailed) process.stderr.write('SCHEDULE_STORAGE_FAILED\n');
      storageFailed = true;
    }).finally(() => ticks.delete(tick));
    ticks.add(tick);
  };
  const timer = setInterval(poll, 60_000).unref();
  poll();
  watchFile(sitePath, { persistent: false, interval: 500 }, refreshSitePolicy);
  return { ...bridge, async close() {
    clearInterval(timer);
    unwatchFile(sitePath, refreshSitePolicy);
    scheduler.abort();
    await bridge.close();
    await Promise.all([Promise.all(ticks), toolContext.jobs?.settle()]);
  } };
}
