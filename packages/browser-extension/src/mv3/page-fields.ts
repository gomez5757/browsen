import { all, callPage, domObject, fail, isolatedWorld, listTabFrames, pageFunction, quiet, releaseGroup, type TabSession } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { lookupRef } from './page-tree.js';
import { secretNameSource } from './redact-sensitive.js';

type Selector = { label: string } | { ref: string };
export type Candidate = string | null | false | 0 | 1;

export async function extractFields(s: TabSession, selectors: Selector[]): Promise<Candidate[]> {
  const E = 'FIELD_LOOKUP_FAILED', frames = await listTabFrames(s), main = frames[0]?.frame ?? fail(E);
  const mainOrigin = main.securityOrigin ?? new URL(main.url).origin;
  const labels = selectors.map(sel => 'label' in sel ? sel.label : null);
  const refs = selectors.map(sel => { if ('ref' in sel) try { return lookupRef(s.tabId, sel.ref); } catch {} });
  const results: Candidate[] = selectors.map(() => null), readable: typeof frames = [];
  const inFrame = (ref: (typeof refs)[number], fk: string, id: string) => !!ref && ref.frameKey === fk && (ref.frameId ?? main.id) === id;
  let skipped = false;
  const readerFn = pageFunction(await pageScript(6), '6', secretNameSource());
  for (const e of frames) {
    const { frame, frameKey } = e;
    if (frame !== main && (mainOrigin === 'null' || (frame.securityOrigin !== undefined && frame.securityOrigin !== mainOrigin))) {
      skipped = true;
      refs.forEach((r, i) => { if (inFrame(r, frameKey, frame.id)) results[i] = 1; });
    } else readable.push(e);
  }
  const perFrame = await all(readable.map(async ({ frame, target, frameKey }) => {
    s.check();
    const objectGroup = 'browsen-fields-' + frame.id;
    let hasGroup = false;
    try {
      const ctx = await isolatedWorld(target, frame.id, 'browsen-data');
      const matching = refs.map((r, i) => [r, i] as const).filter(([r]) => inFrame(r, frameKey, frame.id) && !(r!.loaderId && r!.loaderId !== frame.loaderId));
      const resolved = matching.length ? await all(matching.map(async ([r, i]) => [i, await quiet(domObject(target, r!.backendNodeId, ctx, objectGroup))] as const)) : [];
      const indexes: number[] = [], objects: string[] = [];
      for (const [i, oid] of resolved) if (oid) { indexes.push(i); objects.push(oid); }
      hasGroup = objects.length > 0;
      const r = await callPage<Candidate[]>(target, { executionContextId: ctx }, readerFn, [
        { value: frame === main ? null : mainOrigin }, { value: labels }, { value: indexes }, ...objects.map(objectId => ({ objectId })),
      ]);
      if (!r.result?.value || r.exceptionDetails) fail(E);
      return r.result.value;
    } catch { s.check(); if (frame === main) fail(E); } finally {
      if (hasGroup) void releaseGroup(target, objectGroup);
    }
  }));
  for (const vals of perFrame) if (vals) for (const [i, c] of vals.entries()) if (c !== null) results[i] = results[i] === null ? c : false;
  return skipped ? results.map((r, i) => r === null && labels[i] !== null ? 1 : r) : results;
}
