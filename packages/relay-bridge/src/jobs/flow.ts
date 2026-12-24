import { FLOW_LIMITS, type Flow, type FlowNode, type RunStep } from '@browsen/core-protocol';
import type { CallExtension } from '../agent-tools.js';
import type { Adapter, Reservation } from './runner.js';

export function containsEval(nodes: Flow): boolean {
  return nodes.some(node => {
    switch (node.do) {
      case 'eval': return true;
      case 'if': return containsEval(node.then) || containsEval(node.else ?? []);
      case 'loop': case 'repeat': case 'while': case 'retry': return containsEval(node.steps);
      default: return false;
    }
  });
}

type Reply = Awaited<ReturnType<CallExtension>>;
type Json = Extract<Reply, { ok: true }>['result'];
type Condition = Extract<FlowNode, { do: 'if' }>['condition'];
type Program<T> = Generator<RunStep, T, Reply>;
type Dispatch = (reservation: Reservation, step: RunStep, index: number) => Promise<Reply>;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function inspect(reply: Reply) {
  if (!reply.ok) return { error: reply.error, item: {} };
  const body = object(reply.result);
  const item = object(Array.isArray(body.results) ? body.results[0] : body);
  const error = item.ok === false || body.ok === false
    ? String(item.error ?? body.error ?? 'JOB_FAILED') : undefined;
  return { error, item };
}

// One generator per submission. Nested calls yield to the same runner reservation queue.
function* program(nodes: Flow, continueOnError: boolean): Program<Reply> {
  const values = new Map<string, unknown>();
  const results: NonNullable<Json>[] = [];
  const extra: Record<string, Json> = {};
  let failed: string | undefined;
  let done = 0;

  function* matches(condition: Condition): Program<boolean> {
    if (typeof condition === 'boolean') return condition;
    if ('variable' in condition) return values.get(condition.variable) === condition.equals;
    const target = typeof condition.exists === 'string' ? { ref: condition.exists } : { find: condition.exists };
    const { error } = inspect(yield { do: 'read', ...target, maxChars: 1 });
    if (!error) return true;
    if (/^(FIND_NO_MATCH|FIND_NOT_FOUND|ELEMENT_NOT_FOUND|REF_NOT_FOUND|REF_UNKNOWN|REF_STALE|STALE_REF)\b/.test(error)) return false;
    throw new Error(error);
  }

  // Every reply leaves its rows, also the failed one: a flow that stops halfway must say what it already did.
  // Each node runs as a request of its own, where every row says step 0: here they say their place in the flow.
  function keep(reply: Reply, action: string, error?: string) {
    const step = done++;
    if (!reply.ok) {
      if (results.length) results.push({ do: action, ok: false, error: reply.error });
      return;
    }
    if (reply.result === null) return;
    const { ok: _ok, error: _error, steps: _steps, results: rows, profile, networkId, networkTotal, networkMore, ...rest } = object(reply.result) as Record<string, Json>;
    if (!Array.isArray(rows)) { results.push(reply.result); return; }
    const placed = rows.map(row => 'step' in object(row) ? { ...object(row) as Record<string, Json>, step } : row);
    const own = Object.fromEntries(Object.entries({ profile, networkId, networkTotal, networkMore }).filter(([, value]) => value !== undefined)) as Record<string, Json>;
    results.push(...(Object.keys(own).length ? placed.map(row => ({ ...object(row) as Record<string, Json>, ...own })) : placed) as NonNullable<Json>[]);
    if (error && !rows.some(row => object(row).ok === false)) results.push({ do: action, ok: false, error });
    // Lists such as the network log add up; the rest, such as the tree, keeps its last value.
    for (const [key, value] of Object.entries(rest)) {
      const before = extra[key];
      extra[key] = Array.isArray(before) && Array.isArray(value) ? [...before, ...value] : value;
    }
  }

  function* sequence(steps: Flow, tolerant = continueOnError): Program<string | undefined> {
    for (const node of steps) {
      let error: string | undefined;
      switch (node.do) {
        case 'if':
          error = yield* sequence((yield* matches(node.condition)) ? node.then : node.else ?? [], tolerant);
          break;
        case 'loop': case 'repeat': case 'while': {
          const limit = node.do === 'loop' ? node.times : node.maxIterations;
          for (let i = 0; i < limit && !error; i++) {
            if (node.do === 'while' && !(yield* matches(node.condition))) break;
            error = yield* sequence(node.steps, tolerant);
          }
          break;
        }
        case 'retry': {
          const limit = 'attempts' in node ? node.attempts : node.maxAttempts;
          for (let i = 0; i < limit; i++) {
            const before = results.length;
            error = yield* sequence(node.steps, false);
            if (!error || i === limit - 1) break;
            results.length = before;
          }
          break;
        }
        default: {
          const step: RunStep = node.do === 'extract'
            ? { do: 'read', ref: node.ref, find: node.find } : node;
          const reply = yield step;
          const outcome = inspect(reply);
          if (outcome.error) {
            keep(reply, node.do, outcome.error);
            if (/CANCELLED|PANIC|DEADLINE|EFFECT_UNKNOWN|ACTION_NOT_ALLOWED|ORIGIN|CONFLICT/.test(outcome.error)) {
              throw new Error(outcome.error);
            }
            error = outcome.error;
            break;
          }
          if (node.do === 'extract') values.set(node.name, outcome.item.text);
          keep(reply, node.do);
        }
      }
      if (error && !tolerant) return error;
      if (error) failed ??= error;
    }
    return undefined;
  }

  let error: string | undefined;
  try { error = (yield* sequence(nodes)) ?? failed; }
  catch (cause) { error = cause instanceof Error ? cause.message : 'JOB_FAILED'; }
  if (error && !results.length) return { ok: false, error };
  return { ok: true, result: { ...extra, ok: !error, ...(error && { error }), results } };
}

export function flowAdapter(nodes: Flow, dispatch: Dispatch, check: () => void, continueOnError = false): Adapter<object> {
  const iterator = program(nodes, continueOnError);
  let operations = 0;
  let waiting = false;
  return {
    next(_, receipt) {
      check();
      let next = iterator.next(waiting ? { ok: true, result: { ok: true, do: 'wait' } } : receipt as Reply);
      waiting = false;
      if (next.done) return { type: 'done', result: next.value };
      // An exists probe also consumes a dispatch, beyond the frozen static leaf count.
      if (++operations > FLOW_LIMITS.operations) {
        next = iterator.throw(new Error('FLOW_LIMIT_EXCEEDED'));
        if (next.done) return { type: 'done', result: next.value };
      }
      const step = next.value as RunStep;
      if (step.do === 'wait' && step.ms !== undefined && step.dialog === undefined) {
        waiting = true;
        return { type: 'wait', waitMs: step.ms };
      }
      return { type: 'command', execute: reservation => dispatch(reservation, step, operations) };
    },
  };
}
