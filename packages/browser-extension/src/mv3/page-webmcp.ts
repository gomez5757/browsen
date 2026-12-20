import { debuggerLost, E_DEADLINE, E_HAND, E_ORIGIN, evaluate, fail, frameTree, interruptible, isBool, isErr, isFin, isHandedOver, isNum, isRecord, isStr, jParse, jStr, max, min, nop, now, pageCall, quiet, sleep, type LiveExecContext, type TabSession } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { approveAction, classifyAction, isDelicate, readLevel, requireWrite } from './permissions.js';
import { redactJson } from './page-network.js';
import { REDACTED, redactSensitiveText } from './redact-sensitive.js';
import type { WebmcpCallResult, WebmcpListResult } from '../page/webmcp.js';

type Scope = { expectedOrigin?: string };
const W = 'WEBMCP_', E_FAIL = W + 'FAILED', E_DOC = 'DOCUMENT_CHANGED';

async function discover(s: TabSession, expectedOrigin?: string) {
  const expr = pageCall(`async e=>e!==null&&location.origin!==e?null:{url:location.href,timeOrigin:performance.timeOrigin,list:await(${await pageScript(12)})(12)}`, expectedOrigin ?? null);
  const read = async () => {
    s.check();
    const res = await evaluate(s.root, expr).catch(e => { if (debuggerLost(e)) throw e; fail(E_FAIL); }) as { url: string; timeOrigin: number; list: WebmcpListResult } | null;
    s.check();
    return res === null ? fail(E_ORIGIN) : res?.list ? res : fail(E_FAIL);
  };
  const first = await read();
  if (!first.list.available || first.list.tools.length) return first;
  await sleep(min(1000, s.remaining()), s.signal);
  const second = await read();
  if (second.url !== first.url || second.timeOrigin !== first.timeOrigin) fail(E_DOC);
  return second;
}

export async function listWebmcpTools(s: TabSession, { expectedOrigin }: Scope = {}) {
  const { list } = await discover(s, expectedOrigin);
  return { available: list.available, tools: list.tools.map(t => ({ ...t, untrusted: true as const })), untrusted: true as const };
}

export async function callWebmcpTool(
  s: TabSession, { name, input = {}, expectedOrigin }: Scope & { name: string; input?: unknown },
  authorizeTab?: LiveExecContext['authorizeTab'],
) {
  let json: string;
  try {
    if (!isRecord(input)) fail('');
    json = jStr(input, (_, v: unknown) => v === null || isStr(v) || isBool(v) || (isNum(v) && isFin(v)) || typeof v === 'object' ? v : fail(''));
    if (!json.startsWith('{')) fail('');
  } catch { fail('INVALID_' + W + 'INPUT'); }
  s.check();
  const { frame } = await frameTree(s.root), origin = new URL(frame.url).origin;
  if (expectedOrigin !== undefined && expectedOrigin !== origin) fail(E_ORIGIN);
  const { list, url, timeOrigin } = await discover(s, origin);
  if (!list.available) fail(W + 'UNAVAILABLE');
  const tool = list.tools.find(c => c.name === name) ?? fail(W + 'TOOL_NOT_FOUND');
  const ann = tool.annotations, label = `${name} ${tool.title}`, kind = classifyAction(frame.url, 'tool', label);
  const readOnly = ann.readOnlyHint === true && !kind, consequential = ann.consequentialHint === true;
  if (!readOnly) {
    const level = await readLevel();
    requireWrite(level);
    if (isHandedOver(s.tabId)) fail(E_HAND);
    await authorizeTab?.(s.tabId, 'write', { origin });
    s.check();
    await approveAction(level, 'webmcp', {
      url: frame.url, delicate: consequential || isDelicate('button', label), label: tool.title || name, ...(kind && { kind, force: true }),
    }, s);
  }
  const script = await pageScript(12);
  s.check();
  const cur = (await frameTree(s.root)).frame;
  if (cur.id !== frame.id || cur.loaderId !== frame.loaderId || cur.url !== frame.url) fail(E_DOC);
  s.check();
  if (!readOnly && isHandedOver(s.tabId)) fail(E_HAND);
  const timeoutMs = min(30_000, s.remaining()), deadline = now() + timeoutMs;
  const expr = pageCall(`(n,j,t,g)=>(${script})(12,n,JSON.parse(j),t,g)`, name, json, timeoutMs,
    { url, timeOrigin, readOnly: ann.readOnlyHint === true, consequential, title: tool.title });
  const trust = { untrusted: true as const, ...(ann.untrustedContentHint !== undefined && { untrustedContentHint: ann.untrustedContentHint }) };
  let res: WebmcpCallResult;
  try {
    res = await interruptible(s.signal, () => evaluate(s.root, expr) as Promise<WebmcpCallResult>, { remaining: () => max(0, deadline - now()), stop: nop });
  } catch (e) {
    s.check();
    if (isErr(e, E_DEADLINE)) fail(W + 'TIMEOUT');
    if (e instanceof Error && /execution context was destroyed|cannot find context/i.test(e.message) && (await quiet(frameTree(s.root)))?.frame.loaderId !== cur.loaderId) {
      return { status: 'navigated' as const, ...trust };
    }
    fail(E_FAIL);
  }
  if (!res) fail(E_FAIL);
  if (res.status === 'error') fail(/^(?:WEBMCP_(?:TIMEOUT|UNAVAILABLE|TOOL_(?:NOT_FOUND|CHANGED))|DOCUMENT_CHANGED)$/.test(res.error) ? res.error : E_FAIL);
  if (res.status === 'navigated') return { status: res.status, ...trust };
  const clean = cleanOutput(res.output);
  return { status: res.status, output: clean.slice(0, 20_000), truncated: clean.length > 20_000, ...trust };
}

function cleanOutput(output: unknown): string {
  let value: unknown = output ?? null;
  if (isStr(output)) {
    if (/^\s*[[{]/.test(output)) try { value = jParse(output); } catch { return redactSensitiveText(output, { preserveNewlines: true }); }
    else return redactSensitiveText(output, { preserveNewlines: true });
  }
  return jStr(redactJson(value), (_, e: unknown) => isNum(e) && redactSensitiveText(String(e)) !== String(e) ? REDACTED : e);
}
