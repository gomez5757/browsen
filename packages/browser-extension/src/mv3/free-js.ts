import { E_DOC, E_INV, E_STALE, E_AUTH, dataEval, fail, frameTree, interruptible, isArr, isInt, isRecord, isolatedWorld, jParse, jStr, min, nonEmpty, sendQ, type TabSession } from './cdp-session.js';
import { ownership } from './ownership.js';
import { readLevel } from './permissions.js';

type Args = Record<string, unknown>;

export function evalSteps(action: string, args: Args) {
  return action === 'tab.eval' ? [args] : action === 'tab.run' && isArr(args.steps)
    ? args.steps.filter((s): s is Args => isRecord(s) && s.do === 'eval') : [];
}

export async function checkEval({ code, world = 'ISOLATED', timeoutMs = 5000 }: Args, id: number, owner?: string) {
  if (await readLevel() !== 'no_ask') fail('EVAL_REQUIRES_NO_ASK');
  if (!owner || ownership(id)?.ownerId !== owner) fail(E_AUTH);
  if (!nonEmpty(code) || code.length > 65536 || world !== 'MAIN' && world !== 'ISOLATED'
    || !isInt(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) fail(E_INV);
  return { code, world, timeoutMs };
}

export async function freeJs(tab: TabSession, args: Args): Promise<Args> {
  const { root, tabId, signal } = tab;
  const { code, world, timeoutMs } = await checkEval(args, tabId, tab.ownerId);
  const owner = ownership(tabId), start = owner?.frames.get(0);
  let stopped = false;
  const check = () => {
    tab.check();
    if (stopped || !owner || owner !== ownership(tabId) || owner.frames.get(0) !== start) fail(E_STALE);
  };
  return interruptible(signal, async () => {
    check();
    const { frame } = await frameTree(root);
    check();
    const contextId = world === 'MAIN' ? undefined : await isolatedWorld(root, frame.id, 'browsen-eval');
    if (!frame.loaderId || world !== 'MAIN' && !isInt(contextId)) fail(E_STALE);
    check();
    // This expression is evaluated only in the page. Bound the JSON before CDP copies it.
    const max = args.saveResult === true ? 2e6 : 65536;
    const expression = 'Promise.resolve((0,eval)(' + jStr(code) + ')).then(x=>JSON.stringify(x??null).slice(0,' + (max + 1) + '))';
    const result = await dataEval<string>(root, { expression, contextId, awaitPromise: true, timeout: timeoutMs });
    check();
    if ((await frameTree(root)).frame.loaderId !== frame.loaderId) fail(E_DOC);
    check();
    if (!nonEmpty(result) || result.length > max) fail('RESULT_TOO_LARGE');
    return { value: jParse(result), ...(args.saveResult === true && { save: true }) };
  }, {
    left: () => min(timeoutMs, tab.left()),
    stop() { stopped = true; void sendQ(root, 'Runtime.terminateExecution'); },
  });
}
