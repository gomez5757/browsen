import { Buffer } from 'node:buffer';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Grant } from '@browsen/core-protocol';
import { expect, it } from 'vitest';
import { IntentLocatorCache } from '../src/recipes/locator-cache.js';
import { createDpapiCodec } from '../src/security/dpapi.js';
import { GrantStore } from '../src/security/grant-store.js';
import type { CapturedNode, FrameDocument } from '../src/snapshot/cleaner.js';
import { buildSnapshot, diffSnapshots, validateRef } from '../src/snapshot/engine.js';

const document: FrameDocument = {
  profileId: 'profile', tabId: 1, frameId: 0, documentId: 'bench', generation: 0,
  origin: 'https://browsen.test',
};
const capture = (children: CapturedNode[], generation = 0) => ({
  document: { ...document, generation }, root: { children },
});
const estimate = (text: string) => Math.ceil(Buffer.byteLength(text) / 4);
const button = (index: number): CapturedNode => ({
  tag: 'button', key: 'button-' + index, name: 'Open   account   ' + index,
});

it('reduces an inflated tree while preserving its controls, table cells and text', () => {
  const source = capture([
    { tag: 'h1', text: 'Account   overview' },
    ...Array.from({ length: 400 }, (_, i) => ({
      tag: 'div', key: 'outer-' + i, inViewport: true,
      children: [{ tag: 'span', key: 'inner-' + i, inViewport: true, children: [button(i)] }],
    })),
    { tag: 'table', children: [{ tag: 'tr', children: [
      { tag: 'td', text: '' }, { tag: 'td', text: 'North\nDivision' },
    ] }] },
  ]);
  const raw = estimate(JSON.stringify(source));
  const snapshot = buildSnapshot(source);
  const reduction = 100 * (1 - snapshot.tokenCount / raw);
  console.log(`Snapshot token estimate: ${raw} → ${snapshot.tokenCount} (${reduction.toFixed(2)}% reduction)`);
  expect(reduction).toBeGreaterThanOrEqual(75);
  expect(snapshot.refs.size).toBe(400);
  expect(snapshot.text).toContain('@e400 button "Open account 399"');
  expect(snapshot.text).toContain('heading "Account overview"');
  expect(snapshot.text).toContain('row ["","North\\nDivision"]');
});

it('emits a small wire diff for a single changed control on a large page', () => {
  const controls = Array.from({ length: 1000 }, (_, i) => button(i));
  const base = buildSnapshot(capture(controls));
  controls[499] = { ...controls[499], name: 'Review account 499' };
  const next = buildSnapshot(capture(controls, 1), { previous: base });
  const start = performance.now();
  const diff = diffSnapshots(base, next, 0);
  const elapsed = performance.now() - start;
  const serialized = JSON.stringify(diff);
  const tokenReduction = 100 * (1 - estimate(serialized) / next.tokenCount);
  const characterReduction = 100 * (1 - serialized.length / next.text.length);
  console.log(`Diff: ${tokenReduction.toFixed(2)}% fewer estimated tokens, ${characterReduction.toFixed(2)}% fewer characters, ${elapsed.toFixed(2)} ms`);
  expect(tokenReduction).toBeGreaterThanOrEqual(85);
  expect(characterReduction).toBeGreaterThanOrEqual(85);
  expect(diff.added).toEqual([]);
  expect(diff.removed).toEqual([]);
  expect(diff.changed.map(element => element.ref)).toEqual(['@e500']);
  expect(diff.frames[0]?.upserted).toMatchObject([{ name: 'Review account 499' }]);
});

it('fits a strict budget for 2,000 controls and expands the omitted refs', () => {
  const source = capture(Array.from({ length: 2000 }, (_, i) => button(i)));
  const maxTokens = 384;
  const start = performance.now();
  const snapshot = buildSnapshot(source, { maxTokens });
  const elapsed = performance.now() - start;
  console.log(`Budgeted snapshot: ${snapshot.tokenCount}/${maxTokens} estimated tokens, ${elapsed.toFixed(2)} ms`);
  expect(elapsed).toBeLessThan(200);
  expect(estimate(snapshot.text)).toBeLessThanOrEqual(maxTokens);
  expect(snapshot.budgetExceeded).toBe(false);
  expect(snapshot.text).toContain('scope @s1');
  expect(snapshot.refs.size).toBeGreaterThan(0);
  const expanded = buildSnapshot(source, { previous: snapshot, scope: '@s1' });
  expect(expanded.refs.size + snapshot.refs.size).toBe(2000);
  expect(validateRef('@e2000', expanded, document).ref).toBe('@e2000');
});

it('expands omitted parent text without repeating its already visible control', () => {
  const source = capture([{ tag: 'div', text: 'Detail '.repeat(100), children: [button(1)] }]);
  const snapshot = buildSnapshot(source, { maxTokens: 40 });
  expect(snapshot.refs.has('@e1')).toBe(true);
  const expanded = buildSnapshot(source, { previous: snapshot, scope: '@s1' });
  expect(expanded.text).toContain('Detail Detail');
  expect(expanded.refs.size).toBe(0);
});

it('reuses normalized locators locally in 1,000 queries and evicts the least recent entry', () => {
  const cache = new IntentLocatorCache(1000);
  const key = { origin: document.origin, route: '/archive/../accounts', intent: 'open', policyVersion: 'v1' };
  const structure = 'main > form > button[name=open]';
  for (let i = 0; i < 1000; i++) cache.set({ ...key, intent: 'open-' + i }, '#open-' + i, structure);
  const queries = Array.from({ length: 1000 }, (_, i) => ({
    ...key, route: document.origin + '/accounts', intent: 'open-' + i,
  }));
  let hits = 0;
  const start = performance.now();
  for (const [i, query] of queries.entries()) {
    if (cache.get(query, structure) === '#open-' + i) hits++;
  }
  const elapsed = performance.now() - start;
  console.log(`Locator cache: ${hits / 10}% hits, ${elapsed.toFixed(2)} ms for 1,000 queries`);
  expect(hits / queries.length).toBeGreaterThanOrEqual(0.95);
  expect(elapsed).toBeLessThan(50);
  expect(cache.get(queries[0]!, structure)).toBe('#open-0');
  cache.set(key, '#new', structure);
  expect(cache.get(queries[1]!, structure)).toBeUndefined();
  expect(cache.get(queries[0]!, structure)).toBe('#open-0');
});

it('reads 100 cached grants quickly and reloads persisted changes', () => {
  const directory = mkdtempSync(fileURLToPath(new URL('./.optimization-grants-', import.meta.url)));
  const path = join(directory, 'grants');
  const windows = process.platform === 'win32';
  const codec = createDpapiCodec({ testMode: !windows });
  const store = new GrantStore(path, codec);
  const grant: Grant = {
    id: 'optimization-grant', clientId: 'client', deviceId: 'device',
    profileId: document.profileId, tabId: document.tabId, origin: document.origin,
    mode: 'strict_read', expiresAt: new Date(Date.now() + 60_000).toISOString(),
    revocable: true, policyVersion: 'v1',
  };
  try {
    store.add(grant);
    if (windows) expect(readFileSync(path).includes(Buffer.from(grant.id))).toBe(false);
    const reader = new GrantStore(path, codec);
    const reloadStart = performance.now();
    reader.reload();
    const reloadElapsed = performance.now() - reloadStart;
    expect(reader.get(grant.id)).toEqual(grant);
    const copy = reader.get(grant.id)!;
    copy.mode = 'interactive';

    let hits = 0;
    const start = performance.now();
    for (let i = 0; i < 100; i++) {
      if (reader.get(grant.id)?.mode === grant.mode) hits++;
    }
    const elapsed = performance.now() - start;
    console.log(`GrantStore (${windows ? 'DPAPI' : 'test codec'}): ${elapsed.toFixed(2)} ms for 100 reads, ${reloadElapsed.toFixed(2)} ms to reload`);
    expect(hits).toBe(100);
    expect(elapsed).toBeLessThan(50);

    store.revoke(grant.id);
    expect(reader.get(grant.id)).toBeUndefined();
    reader.reload();
    expect(reader.isRevoked(grant.id)).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 90_000);
