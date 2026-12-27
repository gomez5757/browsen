import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { CallExtension } from '../agent-tools.js';
import { registerSessionSecret, trackScopedSecrets } from '../pii/scrubber.js';
import { sanitizeOutput } from '../security/log-sanitizer.js';
import type { Recipe, RecipeStore } from './store.js';

type Json = Parameters<CallExtension>[1];
type Fields = Record<string, unknown>;
export const asRecord = (value: unknown): Fields =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
export const json = (value: unknown): Json => JSON.parse(JSON.stringify(value));
const findSchema = z.strictObject({ name: z.string().min(1), role: z.string().optional(), exact: z.boolean().optional(),
  nth: z.int().optional(), within: z.strictObject({ link: z.string().min(1).max(200) }).optional() });
const navActions = new Set(['click', 'press', 'upload', 'choose', 'check', 'select', 'download', 'eval', 'mouse']);
export const couldChangeData = (steps: Recipe['steps']) => steps.some(step =>
  navActions.has(step.do) || step.do === 'drag' || step.do === 'fill' || step.dialog !== undefined);
const transient = /^(?:(?:NO_EXTENSION_CONNECTED|EXTENSION_DISCONNECTED|TAB_DISCONNECTED|RUN_DEADLINE|WAIT_TIMEOUT|HTTP_5XX)(?:$|:)|net::ERR_[A-Z_]+)/;
const interrupted = /^(?:CANCELLED|PANIC_ACTIVE|NO_EXTENSION_CONNECTED|EXTENSION_DISCONNECTED|BROWSER_NOT_CONNECTED|PROFILE_NOT_CONNECTED|ACTION_NOT_ALLOWED|MODE_REVOKED|MODE_EPOCH_STALE)(?:$|:)/;
export const originFailure = /^(?:ORIGIN_CHANGED|SITE_BLOCKED)(?:$|:)/;
const lostExecution = /^(?:EXTENSION_DISCONNECTED|EXEC_TIMEOUT|CANCELLED|PANIC_ACTIVE|TAB_DISCONNECTED|RUN_DEADLINE|MODE_EPOCH_STALE)(?:$|:)/;
const findFailure = /^(?:FIND_NO_MATCH|FIND_NOT_FOUND|ELEMENT_NOT_FOUND|REF_[A-Z_]+)(?:$|:)/;

/** Match the forms an extension reply may use for a bound secret. */
function secretForms(secrets: string[]): string[] {
  const forms = new Set<string>();
  for (const secret of secrets) {
    const collapsed = secret.replace(/\s+/g, ' ').trim();
    for (const form of [secret, collapsed, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret),
      collapsed.length > 80 ? collapsed.slice(0, 80) : '']) {
      if (form) forms.add(form);
    }
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

function redact(value: Json, secrets: string[]): Json {
  if (typeof value === 'string') return secrets.reduce((text, secret) => text.split(secret).join('[REDACTED]'), value);
  if (Array.isArray(value)) return value.map(item => redact(item, secrets));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).flatMap(([key, entry]) =>
    key === 'evidence' ? [] : [[redact(key, secrets), redact(entry, secrets)]]));
  return value;
}

type Repair = { step: number; from: unknown; to: z.infer<typeof findSchema> };
export type Playback = {
  ok: boolean;
  attempts: number;
  tabId?: number;
  step?: number;
  error?: string;
  stop?: boolean;
  uncertain?: boolean;
  /** Stopped at an approval the user never gave, with nothing changed before it. */
  untouched?: boolean;
  reply?: Fields;
  rateLimit?: { reset: number; retryAfter: number; status?: number };
};

async function hint(call: CallExtension, tabId: number, name: string) {
  const words = [...new Set(name.match(/[\p{L}\p{N}]+/gu) ?? [])].sort((a, b) => b.length - a.length).slice(0, 4);
  const excerpts = await Promise.all(words.map(async filter => {
    const response = await call('tab.tree', { tabId, filter, maxChars: 1500 });
    const text = response.ok ? asRecord(response.result).text : undefined;
    return typeof text === 'string' ? text.replace(/^# .*\n?/, '').split('\n') : [];
  }));
  return [...new Set(excerpts.flat())].join('\n').slice(0, 1500);
}

type Options = {
  recipes: RecipeStore;
  recipe: Recipe;
  materialized: ReturnType<RecipeStore['materialize']>;
  call: CallExtension;
  space: string;
  snapshot: boolean | 'diff' | 'full';
  signal?: AbortSignal | undefined;
  tabId?: number | undefined;
  batch?: boolean | undefined;
  /** Which element of how many, for the text of an approval. */
  item?: string;
  beforeDispatch?: (() => void) | undefined;
  daemon?: Fields;
  saveRepairs?: boolean;
};

export async function playRecipe(options: Options): Promise<Playback> {
  const { substitutions } = options.materialized;
  if (!substitutions?.size) return play(options);
  const release = trackScopedSecrets(substitutions);
  try { return await play(options); } finally { release(); }
}

async function play(options: Options): Promise<Playback> {
  const { recipes, recipe, call, space, snapshot, signal } = options;
  const { url, origin, steps, expect, secrets: boundSecrets } = options.materialized;
  const secrets = secretForms(boundSecrets);
  // A form that sends its password in the address leaves it in the tab, where later replies would show it.
  for (const secret of secrets) if (secret.length >= 6) registerSessionSecret(secret);
  const canChangeData = couldChangeData(steps);
  let tabId = options.tabId;
  const finish = (result: Playback): Playback => {
    if (tabId !== undefined) result.tabId = tabId;
    if (result.error) {
      result.stop = interrupted.test(result.error) || originFailure.test(result.error) || signal?.aborted === true ||
        (!!options.daemon?.planId && lostExecution.test(result.error));
      result.error = String(redact(result.error, secrets));
    }
    if (result.reply) {
      result.reply = asRecord(redact(json(result.reply), secrets));
      if (typeof result.reply.hint === 'string') result.reply.hint = result.reply.hint.slice(0, 1500);
    }
    return result;
  };
  for (const [index, wait] of [0, 5000, 20_000].entries()) {
    if (wait) await delay(wait, undefined, { signal }).catch(() => undefined);
    if (signal?.aborted) return finish({ ok: false, error: 'CANCELLED', attempts: index });
    const attempts = index + 1;
    const openArgs = { url, space, reuseExactUrl: !options.batch && index === 0, ...(!options.batch && index === 0 && { fresh: true }),
      ...(options.daemon && { __daemon: { ...options.daemon, ...(options.materialized.privateUrl && { privateUrl: true }) } }) };
    let opened = await call('tabs.open', json({ ...openArgs, ...(tabId !== undefined && { tabId }) }));
    if (!opened.ok && tabId !== undefined && /^(?:TAB_NOT_FOUND|TAB_NOT_IN_AGENT_SPACE|TAB_NOT_AUTHORIZED|STALE_REF)\b/.test(opened.error)) {
      opened = await call('tabs.open', json(openArgs));
    }
    if (!opened.ok) {
      if (index < 2 && transient.test(opened.error) && !(options.batch && interrupted.test(opened.error))) {
        if (interrupted.test(opened.error)) tabId = undefined;
        continue;
      }
      return finish({ ok: false, error: opened.error, attempts });
    }
    const id = asRecord(opened.result).id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 0) {
      return finish({ ok: false, error: 'INVALID_TAB_RESULT', attempts });
    }
    tabId = id;
    if (signal?.aborted) return finish({ ok: false, error: 'CANCELLED', attempts });
    if (canChangeData) options.beforeDispatch?.();
    const run = await call('tab.run', json({ tabId, steps: steps.map(step => step.do === 'wait' && step.idle ? { ...step, __daemon: true } : step), expectedOrigin: origin, snapshot,
      __daemon: { recipe: true, folder: recipe.id, ...(options.item && { item: options.item }), ...options.daemon } }), 118_000);
    const contents = run.ok ? asRecord(run.result) : {};
    if (options.daemon?.probe === true && contents.probe === 'stopped_before_delicate')
      return finish({ ok: true, attempts, reply: { stoppedBefore: contents.stoppedBefore } });
    const results = Array.isArray(contents.results) ? contents.results.map(asRecord) : [];
    const semantic = Array.isArray(contents.steps) ? contents.steps.map(asRecord) : [];
    const all = [...results, ...semantic];
    const failure = all.find(step => step.ok === false);
    const indexOfFailure = failure?.step ?? failure?.index;
    const failedStep = typeof indexOfFailure === 'number' ? indexOfFailure : undefined;
    const error = !run.ok ? run.error : typeof contents.error === 'string' ? contents.error
      : typeof failure?.error === 'string' ? failure.error : contents.ok === false ? 'RECIPE_RUN_FAILED' : undefined;
    // A completed click or similar may have saved something without navigating: never replay it.
    const changed = all.some(step => step.delicate === true ||
      ((step.ok === true || step.performed === true) && (navActions.has(String(step.do)) || step.do === 'drag' ||
        (!!options.daemon?.planId && step.do === 'fill'))));
    // Lost replies can hide actions that ran before the connection or debugger went away.
    const lostReply = (!run.ok || options.daemon?.planId !== undefined) && lostExecution.test(error ?? '');
    const before = !run.ok && run.asked !== undefined ? steps.slice(0, run.asked) : undefined;
    const untouched = before !== undefined && !before.some(step => navActions.has(step.do) || step.do === 'drag' || step.do === 'goto' || step.dialog !== undefined);
    const uncertain = changed || (lostReply && canChangeData && !untouched);
    const { reset, retryAfter, status } = asRecord(contents.rateLimit);
    const rateLimit = options.daemon?.planId && (error === 'RATE_LIMIT' || typeof status === 'number') ? {
      reset: typeof reset === 'number' && Number.isFinite(reset) ? reset : 0,
      retryAfter: typeof retryAfter === 'number' && Number.isFinite(retryAfter) ? retryAfter : 0,
      ...(typeof status === 'number' && { status }),
    } : undefined;
    if (error === 'RATE_LIMIT' && rateLimit)
      return finish({ ok: false, error, attempts, uncertain, rateLimit });
    if (error && index < 2 && transient.test(error) && !uncertain && !(options.batch && interrupted.test(error))) {
      if (interrupted.test(error)) tabId = undefined;
      continue;
    }
    const repaired: Repair[] = [];
    for (const result of results) {
      const { repairedFind, step } = result;
      delete result.repairedFind;
      if (typeof step !== 'number' || !recipe.steps[step]?.find) continue;
      const parsed = findSchema.safeParse(repairedFind);
      if (parsed.success && !parsed.data.name.includes('[REDACTED]') && sanitizeOutput(parsed.data.name) === parsed.data.name &&
          redact(parsed.data.name, secrets) === parsed.data.name) {
        repaired.push({ step, from: recipe.steps[step].find, to: parsed.data });
      }
    }
    if (results.length) contents.results = results;
    const reply = { ...contents, ...(repaired.length && { repaired }) };
    if (error) {
      const find = failedStep === undefined ? undefined : findSchema.safeParse(steps[failedStep]?.find);
      if (find?.success && findFailure.test(error) && !signal?.aborted && !options.batch) {
        Object.assign(reply, { failedStep, find: find.data, hint: await hint(call, tabId, find.data.name).catch(() => '') });
      }
      return finish({ ok: false, error, attempts, ...(failedStep !== undefined && { step: failedStep }), uncertain, ...(untouched && { untouched }), reply });
    }
    if (expect && options.daemon?.probe !== true) {
      const check = await call('tab.wait', json({
        tabId, expectedOrigin: origin, steps: [{ do: 'wait', ...expect, timeoutMs: 10_000, __daemon: true }], snapshot: false,
        // The batch's own tab stays locked for anyone else, so the check says it belongs to the batch.
        ...(options.daemon && { __daemon: options.daemon }),
      }), 12_000);
      if (!check.ok && options.batch && interrupted.test(check.error)) {
        return finish({ ok: false, error: check.error, attempts, uncertain: canChangeData, reply });
      }
      const verified = check.ok ? asRecord(check.result) : {};
      if (verified.ok !== true) {
        const code = check.ok ? asRecord(Array.isArray(verified.results) ? verified.results[0] : undefined).error : check.error;
        const error = typeof code === 'string' && (originFailure.test(code) || code === 'HANDOVER_REQUIRED') ? code : 'RECIPE_UNVERIFIED';
        return finish({ ok: false, error, attempts, uncertain: changed, reply });
      }
    }
    if (repaired.length && !signal?.aborted && options.saveRepairs !== false) {
      const saved = await recipes.edit(recipe.id, current => {
        // Preserve concurrent edits, including changes to the final check.
        if (JSON.stringify(current) !== JSON.stringify(recipe)) return;
        const updated = current.steps.slice();
        for (const { step, to } of repaired) updated[step] = { ...updated[step]!, find: to };
        return { ...current, steps: updated };
      }).catch(() => false);
      if (!saved) Object.assign(reply, { repairSaved: false });
    }
    return finish({ ok: true, attempts, reply, ...(rateLimit && { rateLimit }) });
  }
  throw new Error('RECIPE_RUN_FAILED');
}
