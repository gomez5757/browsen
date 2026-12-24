import { clampNumber, E_DENIED, E_HAND, E_ORIGIN, evaluateIsolated, fail, INP_MOUSE, isErr, isHandedOver, isNum, isStr, jStr, min, mp, now, parseUrl, send, sleep, trackNetwork, type LiveExecContext, type TabSession } from './cdp-session.js';
import { startNetworkCapture, type CollectChunk } from './page-network.js';
import { whilePainting } from './page-screenshot.js';
import { batchApprovalEpoch, isDelicate, readLevel } from './permissions.js';
import { reload, runSteps } from './run-steps.js';
import { shadowReader } from './page-data.js';
import type { readList } from '../page/collect.js';

const approvals = mp<string, { approvedLabel?: string }>();

export async function collectPage(tab: TabSession, ctx: LiveExecContext, args: Record<string, unknown>) {
  const origin = args.expectedOrigin, site = isStr(origin) && /^https?:\/\//.test(origin) ? parseUrl(origin) : undefined;
  if (!site || site.origin !== origin) fail('INVALID_ORIGIN');
  const more = args.more as { name?: string; role?: string } | undefined;
  if (more && (!more.name || isDelicate('button', more.name))) fail('MORE_CONTROL_DELICATE');
  if ((more || args.fresh) && await readLevel() === 'read_only') fail(E_DENIED);
  const id = isStr(args.jobId) ? args.jobId : '', key = jStr([batchApprovalEpoch(), id, tab.tabId, origin, more]);
  const approval = approvals.get(key) ?? {};
  if (id && more) {
    if (approvals.size >= 32) approvals.delete(approvals.keys().next().value!);
    approvals.set(key, approval);
  }
  let closedShadow = false, visible = '', scrolled = false, responses = 0, transportFailed = false, rateLimited = false;
  const hostSuffix = '.' + site.hostname.replace(/^www\./, '');
  const allowUrl = (raw: string) => {
    const u = raw.length <= 2048 ? parseUrl(raw) : null;
    if (!u || (u.origin !== origin && (u.protocol !== site.protocol || u.port !== site.port || !u.hostname.endsWith(hostSuffix)))) return false;
    try { ctx.okSite?.(raw); return true; } catch { return false; }
  };
  const emit = (chunk: CollectChunk) => { if (ctx.sendCollect && !ctx.sendCollect(chunk)) transportFailed = true; };
  const readListScript = await shadowReader(13);
  const read = async (last?: string) => {
    tab.check();
    if (isHandedOver(tab.tabId)) fail(E_HAND);
    const state = await evaluateIsolated(tab, `(${readListScript})(${args.source !== 'api'},${jStr(last)})`) as ReturnType<typeof readList> & { closedShadow?: boolean };
    closedShadow ||= !!state?.closedShadow;
    if (state && /^\/(?:i\/flow\/login|login|signin|sign-in)(?:\/|$)/i.test(state.path)) fail('NEEDS_SIGN_IN');
    if (!state || state.origin !== origin) fail(E_ORIGIN);
    ctx.okSite?.(origin);
    if (state.visible !== visible) emit({ visible: visible = state.visible });
    return state;
  };
  const domOnly = args.source === 'dom';
  if (domOnly) await trackNetwork(tab);
  const capture = domOnly ? undefined : await startNetworkCapture(tab, {
    allowUrl, ...(isStr(args.match) && { urlContains: args.match }),
    stream: chunk => { responses++; if (chunk.status === 429) rateLimited = true; emit(chunk); },
  });
  const cursor = args.cursor as { idle?: number; still?: boolean; top?: boolean } | undefined;
  let rounds = 0, idle = cursor?.idle ?? 0;
  const idleLimit = clampNumber(Number(args.idle) || 5, 2, 20), settleMs = clampNumber(isNum(args.settleMs) ? args.settleMs : 2500, 0, 2500);
  const publish = (s: Awaited<ReturnType<typeof read>>) => { if (s.rows.length) emit({ dom: s.rows }); };
  try {
    return await whilePainting(tab.root, async () => {
      let state = await read(), still = !!cursor?.still, top = !!cursor?.top;
      if (args.fresh === true) {
        await reload(tab, false).catch((e: unknown) => { if (!isErr(e, 'WAIT_TIMEOUT')) throw e; });
        state = await read();
      }
      if (!cursor || cursor.idle === undefined) publish(state);
      while (idle < idleLimit && !rateLimited && !transportFailed && tab.left() > 3500 && rounds < (cursor ? 1 : 60)) {
        tab.check();
        const prevResp = responses, pressed = more && still;
        if (pressed) {
          const res = await runSteps(tab, { expectedOrigin: origin, snapshot: 'none', steps: [{ do: 'click', find: { ...more, exact: true } }] }, undefined, approval);
          if (res.ok === false) {
            const err = String(res.error ?? (res.results as { error?: string }[] | undefined)?.[0]?.error ?? 'COLLECT_FAILED');
            if (!/^(?:FIND_(?:NO_MATCH|NOT_FOUND)|ELEMENT_DISABLED)$/.test(err)) fail(err);
          }
        }
        tab.check();
        if (isHandedOver(tab.tabId)) fail(E_HAND);
        await send(tab.root, INP_MOUSE, { type: 'mouseWheel', x: state.x, y: state.y, deltaX: 0, deltaY: top ? -1e6 : state.by });
        const start = now();
        let quietSince = start, sawTraffic = false;
        do {
          await sleep(min(100, settleMs), tab.signal);
          tab.check();
          if (tab.reqs.size) { sawTraffic = true; quietSince = now(); }
        } while (!rateLimited && now() - start < settleMs && now() - quietSince < (pressed ? 1500 : sawTraffic ? still ? 750 : 400 : domOnly || !still ? 200 : 750));
        const next = await read(pressed ? state.rows.at(-1)?.key : undefined);
        publish(next);
        const moved = next.scroll !== state.scroll, same = next.rows.at(-1)?.key === state.rows.at(-1)?.key;
        still = !moved && same; top = next.gone;
        if (moved && !scrolled) { scrolled = true; emit({ scrolled: true }); }
        idle = moved || !same || responses !== prevResp ? 0 : idle + 1;
        state = next; rounds++;
      }
      if (transportFailed) fail('EXTENSION_DISCONNECTED');
      return { rounds, endOfList: idle >= idleLimit, ...(cursor && { cursor: { idle, still, top } }), ...(closedShadow && { closedShadow }) };
    });
  } finally { await capture?.stop(); }
}
