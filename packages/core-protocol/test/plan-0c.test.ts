import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import * as p from '../src/index.js';

function roundtrip(schema: z.ZodType, value: object) {
  expect(schema.parse(JSON.parse(JSON.stringify(schema.parse(value))))).toEqual(value);
  expect(schema.safeParse({ ...value, extra: true }).success).toBe(false);
}

describe('opt-in v3', () => {
  const full = { minVersion: 1, maxVersion: 3, capabilities: { features: [...p.V3_CAPABILITIES], security: [] } };
  it('keeps old peers compatible without granting v3 capabilities', () => {
    for (const version of [1, 2]) {
      const capabilities = { features: [], security: [] };
      const peer = { minVersion: version, maxVersion: version, capabilities };
      const result = p.negotiateCapabilities(full, peer);
      expect(result).toEqual({ ok: true, version, capabilities });
      expect(p.requireCapability(result, 'flow-v1')).toEqual({ ok: false, code: 'VERSION_INCOMPATIBLE' });
    }
    expect(p.negotiateCapabilities({ ...full, requiredFeatures: ['flow-v1'] }, { ...full, maxVersion: 2 }))
      .toEqual({ ok: false, code: 'CAPABILITY_INCOMPATIBLE' });
  });
  it('checks individual capabilities even on v3', () => {
    const result = p.negotiateCapabilities(full, full);
    expect(result).toMatchObject({ ok: true, version: 3 });
    for (const cap of p.V3_CAPABILITIES) expect(p.requireCapability(result, cap)).toEqual(result);
    const missing = p.negotiateCapabilities(full, { ...full, capabilities: { features: [], security: [] } });
    expect(p.requireCapability(missing, 'free-js-v1')).toEqual({ ok: false, code: 'CAPABILITY_INCOMPATIBLE' });
  });
  it('binds owner and document identities', () => {
    const owner = { ownerId: 'o', connectionId: 'c', modeEpoch: 0, browser: 'chrome', profileId: 'p', spaceId: 's' };
    roundtrip(p.OwnerContextSchema, owner);
    for (const modeEpoch of [-1, 0.1]) expect(p.OwnerContextSchema.safeParse({ ...owner, modeEpoch }).success).toBe(false);
    roundtrip(p.DocumentIdentitySchema, { profileId: 'p', tabId: 1, frameId: 0, documentId: 'd', generation: 1 });
    roundtrip(p.CollectSnapshotSchema, { snapshotId: 's' });
    roundtrip(p.CollectSnapshotSchema, { snapshotId: 's', ownerId: 'o' });
  });
});

it('separates simple, batch and follow-up tree requests and preserves order', () => {
  const open = { url: 'https://example.test', reuseExisting: false };
  const items = [{ key: 'a', tabId: 0 }, { key: 'b', open }];
  const follow = { jobId: 'j', afterVersion: 1, waitMs: 20, cancel: false };
  for (const value of [{ tabId: 0 }, { items }, follow]) roundtrip(p.TreeInputSchema, value);
  for (const value of [
    { items: [] }, { items: Array.from({ length: 11 }, (_, i) => ({ key: String(i), tabId: i })) },
    { items: [items[0], items[0]] }, { items: [{ key: 'a', tabId: 0, open }] }, { items: [{ key: 'a' }] },
    { items, ...follow }, { items, tabId: 1 }, { tabId: 0, ...follow },
  ]) expect(p.TreeInputSchema.safeParse(value).success).toBe(false);
  const response = p.BatchTreeResponseSchema.parse({ version: 1, done: true,
    items: items.map(({ key }) => ({ key, status: 'ok', truncated: false, confirmed: true })) });
  roundtrip(p.BatchTreeResponseSchema, response);
  expect(p.matchesBatchOrder(items, response)).toBe(true);
  expect(p.matchesBatchOrder([...items].reverse(), response)).toBe(false);
});

describe('run', () => {
  const leaf = { do: 'tree' };
  const loop = (times: number, ...steps: unknown[]) => ({ do: 'loop', times, steps });
  const retry = (attempts: number, ...steps: unknown[]) => ({ do: 'retry', attempts, steps });
  it('bounds the expanded worst branch and nesting', () => {
    const fifty = loop(5, loop(5, leaf, leaf));
    const branch = { do: 'if', condition: { exists: 'e1' }, then: [leaf], else: [fifty] };
    roundtrip(p.RunInputSchema, { tabId: 1, flow: [branch] });
    roundtrip(p.RunInputSchema, { tabId: 1, steps: [{ do: 'click', ref: 'e1' }] });
    for (const flow of [[branch, leaf], [loop(1, branch)], [loop(6, leaf)], [retry(4, leaf)],
      [retry(3, loop(5, leaf, leaf, leaf, leaf))], []]) {
      expect(p.RunInputSchema.safeParse({ tabId: 1, flow }).success).toBe(false);
    }
    for (const args of [{}, { steps: [leaf], flow: [leaf] }]) {
      expect(p.RunInputSchema.safeParse({ tabId: 1, ...args }).success).toBe(false);
    }
    for (const name of ['__proto__', 'prototype', 'constructor']) {
      expect(p.FlowSchema.safeParse([{ do: 'extract', name, ref: 'e1' }]).success).toBe(false);
    }
  });
  it('admits strict eval syntax and restricts permission to no_ask', () => {
    const step = { do: 'eval', code: 'document.title' };
    expect(p.EvalStepSchema.parse(step).world).toBe('ISOLATED');
    for (const key of ['steps', 'flow']) {
      const accepts = (fields: object) => p.RunInputSchema.safeParse({ tabId: 0, [key]: [{ ...step, ...fields }] }).success;
      expect(accepts({ world: 'MAIN' })).toBe(true);
      for (const bad of [{ world: 'other' }, { extra: true }, { code: ' ' }, { code: 'a'.repeat(32769) }]) {
        expect(accepts(bad)).toBe(false);
      }
    }
    for (const mode of ['read_only', 'ask_all', 'ask_sensitive'] as const) {
      expect(p.checkEvalMode(mode)).toEqual({ ok: false, code: 'EVAL_REQUIRES_NO_ASK' });
    }
    expect(p.checkEvalMode('no_ask')).toEqual({ ok: true });
  });
});

it('roundtrips strict receipts with consistent verification', () => {
  const receipt = { sessionId: 's', jobId: 'j', branchKey: 'b', actionId: 'a', payloadHash: 'hash',
    modeEpoch: 2, state: 'verified', verified: true, createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:01Z' };
  for (const schema of [p.JobReceiptSchema, p.ActionReceiptSchema]) {
    roundtrip(schema, receipt);
    expect(schema.safeParse({ ...receipt, state: 'effect_unknown' }).success).toBe(false);
    expect(schema.safeParse(Object.create(receipt)).success).toBe(false);
  }
});

it('roundtrips diagnostic summaries without source or heap contents', () => {
  const network = { latencyMs: 0, downBps: 100, upBps: 50 };
  roundtrip(p.EmulateSchema, { cpuRate: 6, network });
  expect(p.EmulateSchema.safeParse({ cpuRate: 3 }).success).toBe(false);
  for (const upBps of [-1, Infinity, NaN]) expect(p.EmulateSchema.safeParse({ network: { ...network, upBps } }).success).toBe(false);
  roundtrip(p.WaterfallSchema, { queueMs: null, dnsMs: null, connectMs: 2, tlsMs: 1, sendMs: 0,
    ttfbMs: 3, downloadMs: 1, estimated: false, incomplete: true });
  roundtrip(p.MemorySchema, { beforeBytes: 10, afterBytes: 5, deltaBytes: -5 });
  const sheet = { styleSheetId: 's', ranges: [{ start: 0, end: 4 }] };
  roundtrip(p.CssCoverageSchema, { sheets: [sheet] });
  for (const bad of [{ ...sheet, source: 'css' }, { ...sheet, ranges: [...sheet.ranges, { start: 3, end: 5 }] }]) {
    expect(p.CssCoverageSchema.safeParse({ sheets: [bad] }).success).toBe(false);
  }
  roundtrip(p.AuditSchema, { version: 1, evidence: ['e1'], confidence: 0.8 });
});
