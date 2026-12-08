import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import type { BatchActionRequest, BatchActionStep, Principal, SequencedEvent } from '@browsen/core-protocol';
import { CdpDriver, DeclarativeSlimRules, runBatch } from '../src/index.js';
import type { Bitmap, CdpDriverOptions, CdpEvent, CdpTransport, DriverOperation, DriverScope, LiveTarget } from '../src/index.js';

const origin = 'https://app.example';
const documentRef = { profileId: 'profile', tabId: 3, frameId: 0, documentId: 'doc', generation: 1 };
const principal: Principal = { clientId: 'client', deviceId: 'device' };
const scope: DriverScope = { document: documentRef, origin, grantId: 'grant', principal };
const element = { ref: '@e5', document: documentRef };
const signal = () => new AbortController().signal;

class MockTransport implements CdpTransport {
  target: LiveTarget = {
    document: documentRef, origin, state: 'active', mode: 'interactive', uniqueContextId: 'isolated-world', cdpFrameId: 'F3',
  };
  decisions: (scope: DriverScope, operation: DriverOperation) => ReturnType<CdpTransport['authorize']> = () => 'allow';
  context: Record<string, unknown> = {};
  #events = new Set<(event: CdpEvent) => void>();
  #lifecycle = new Set<(event: SequencedEvent) => void>();

  evaluate = vi.fn(async (tabId: number, method: string, params: Record<string, unknown>, abort: AbortSignal) => {
    abort.throwIfAborted();
    expect({ tabId, method, context: params.uniqueContextId, wait: params.awaitPromise, value: params.returnByValue })
      .toEqual({ tabId: 3, method: 'Runtime.evaluate', context: 'isolated-world', wait: true, value: true });
    return { result: { value: await runInNewContext(String(params.expression), {
      location: { origin: this.target.origin }, URL, TextDecoder, AbortSignal, performance, setTimeout, ...this.context,
    }) } };
  });
  async send<Result>(tabId: number, method: string, params: Record<string, unknown>, abort: AbortSignal): Promise<Result> {
    return await this.evaluate(tabId, method, params, abort) as Result;
  }
  liveTarget = () => this.target;
  authorize: CdpTransport['authorize'] = (scope, operation) => this.decisions(scope, operation);
  onEvent(listener: (event: CdpEvent) => void) {
    this.#events.add(listener);
    return () => { this.#events.delete(listener); };
  }
  onLifecycle(listener: (event: SequencedEvent) => void) {
    this.#lifecycle.add(listener);
    return () => { this.#lifecycle.delete(listener); };
  }
  emit(method: string, params: Record<string, unknown>, tabId = 3) {
    for (const listener of this.#events) listener({ method, tabId, params });
  }
  revoke(grantId: string) {
    for (const listener of this.#lifecycle) listener({
      type: 'grant_revoked', streamId: 'stream', sequence: 1, timestamp: new Date().toISOString(), grantId,
    });
  }
  navigate(document: LiveTarget['document']) {
    this.target = { ...this.target, document };
    for (const listener of this.#lifecycle) listener({
      type: 'document_changed', streamId: 'stream', sequence: 2, timestamp: new Date().toISOString(), document,
    });
  }
}

function fixture() {
  const transport = new MockTransport();
  const grants = new Set<string>();
  const rules = new Map<string, number>();
  const dispose = vi.fn(async () => {});
  const createIsolatedBlank = vi.fn(async () => ({ tabId: 22 }));
  const capture = vi.fn(async () => ({
    bitmap: { width: 6, height: 2, rgba: new Uint8ClampedArray(6 * 2 * 4).fill(222) },
    elementBounds: { x: 1, y: 0, width: 4, height: 2 },
    sensitive: [{ x: 2.25, y: 0.25, width: 1.5, height: 0.5 }],
    unredactable: false,
  }));
  const encode = vi.fn(async (bitmap: Bitmap) => Uint8Array.from(bitmap.rgba));
  const install = vi.fn(async (tabId: number, lease: string) => { rules.set(lease, tabId); });
  const remove = vi.fn(async (_tabId: number, lease: string) => { rules.delete(lease); });
  const dispatch = vi.fn(async (_scope: DriverScope, step: BatchActionStep) => ({
    stepId: step.stepId, outcome: 'applied' as const,
  }));
  const batch = vi.fn((request: BatchActionRequest, principal: Principal, signal: AbortSignal) =>
    runBatch(transport, dispatch, request, principal, signal));
  transport.decisions = (scope) => grants.has(scope.grantId) ? 'GRANT_REVOKED' : 'allow';
  const options: CdpDriverOptions = {
    transport, batches: { batch },
    sanitizeFetch: result => ({ ...result, body: result.body.replace('secret', '[masked]') }),
    blankTabs: { createIsolatedBlank, dispose }, screenshots: { capture, encode }, slimRules: { install, remove },
    trackerDomains: ['metrics.example'],
  };
  const driver = new CdpDriver(options);
  return { driver, transport, batch, dispatch, grants, rules, install, remove, capture, encode, createIsolatedBlank, dispose };
}

const command = { requestId: 'req', idempotencyKey: 'key', grantId: 'grant', timeoutMs: 1000 };
function batchRequest(...actions: BatchActionStep['action'][]): BatchActionRequest {
  return { ...command, steps: actions.map((action, index) => ({
    stepId: 's' + index, action, document: documentRef, origin,
  })) };
}

function request(transport: MockTransport, requestId: string, path = '/json', tabId = 3) {
  const url = origin + path;
  transport.emit('Network.requestWillBeSent', {
    requestId, frameId: 'F3', type: 'Fetch',
    request: { url, method: 'POST', headers: { Authorization: 'secret', Cookie: 'secret' }, postData: 'secret' },
  }, tabId);
  return (status = 200, success = true) => {
    transport.emit('Network.responseReceived', {
      requestId, type: 'Fetch', response: { url, status, mimeType: 'application/json', headers: { 'Set-Cookie': 'secret' } },
    }, tabId);
    transport.emit(success ? 'Network.loadingFinished' : 'Network.loadingFailed', { requestId }, tabId);
  };
}

describe('CDP driver', () => {
  it('lets the same batch key retry after cancellation before dispatch', async () => {
    const { transport, dispatch } = fixture();
    const input = batchRequest({ kind: 'click', element }, { kind: 'click', element });
    const abort = new AbortController();
    const first = runBatch(transport, dispatch, input, principal, abort.signal);
    abort.abort();
    expect((await first).steps.map(step => step.outcome)).toEqual(['pending', 'pending']);
    expect(dispatch).not.toHaveBeenCalled();
    const retry = await runBatch(transport, dispatch, input, principal, signal());
    expect(retry.steps.map(step => step.outcome)).toEqual(['applied', 'applied']);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it.each(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const)(
    'blocks a %s response after the grant is revoked during the request', async method => {
      const { driver, transport, grants } = fixture();
      const fetch = vi.fn(async () => {
        grants.add(scope.grantId);
        return { url: origin + '/api', status: 200 };
      });
      transport.context = { fetch };
      await expect(driver.fetchInSession(scope, { url: '/api', method }, signal())).rejects.toMatchObject({
        code: method === 'GET' || method === 'HEAD' ? 'GRANT_REVOKED' : 'UNKNOWN_RESULT',
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps only the original document observations across redirects', () => {
    const { driver, transport } = fixture();
    const redirect = (requestId: string) => {
      const url = origin + '/redirected';
      transport.emit('Network.requestWillBeSent', {
        requestId, frameId: 'F3', type: 'Fetch', redirectResponse: { status: 302 }, request: { url, method: 'GET' },
      });
      transport.emit('Network.responseReceived', { requestId, response: { url, status: 200, mimeType: 'application/json' } });
      transport.emit('Network.loadingFinished', { requestId });
    };
    driver.observeNetwork(scope);
    request(transport, 'same-document');
    redirect('same-document');
    expect(driver.networkPeek(scope)).toHaveLength(1);

    request(transport, 'old-document');
    const document = { ...documentRef, generation: documentRef.generation + 1 };
    transport.navigate(document);
    const next = { ...scope, document };
    driver.observeNetwork(next);
    redirect('old-document');
    redirect('missing-request');
    expect(driver.networkPeek(next)).toEqual([]);
  });
  it('settles only after real observer quiet, spinner and business condition checks plus CDP network completion', async () => {
    const { driver, transport } = fixture();
    const finish = request(transport, 'critical');
    let spinner = true;
    let ready = false;
    let mutation: (() => void) | undefined;
    const disconnect = vi.fn();
    const visible = { getClientRects: () => [{ width: 1, height: 1 }] };
    transport.context = {
      document: { querySelectorAll: (selector: string) => selector === '#ready' ? (ready ? [visible] : []) : (spinner ? [visible] : []) },
      getComputedStyle: () => ({ visibility: 'visible' }),
      MutationObserver: class {
        constructor(callback: () => void) { mutation = callback; }
        observe() {}
        takeRecords() { return []; }
        disconnect = disconnect;
      },
    };
    const wait = driver.waitSettled(scope, {
      timeoutMs: 700, quietMs: 20, spinnerSelectors: ['#busy'], condition: { selector: '#ready', state: 'visible' },
    }, signal());
    setTimeout(() => { spinner = false; ready = true; mutation?.(); finish(); }, 15);
    await expect(wait).resolves.toEqual({ settled: true });
    expect(disconnect).toHaveBeenCalled();
    expect(transport.evaluate.mock.calls.length).toBeGreaterThan(1);
  });

  it('returns all current blockers at the deadline', async () => {
    const { driver, transport } = fixture();
    request(transport, 'slow');
    const visible = { getClientRects: () => [{ width: 1, height: 1 }] };
    transport.context = {
      document: { querySelectorAll: (selector: string) => selector === '#ready' ? [] : [visible] },
      getComputedStyle: () => ({ visibility: 'visible' }),
      MutationObserver: class {
        observe() {}
        takeRecords() { return [{}]; }
        disconnect() {}
      },
    };
    await expect(driver.waitSettled(scope, {
      timeoutMs: 250, quietMs: 20, condition: { selector: '#ready', state: 'present' },
    }, signal())).resolves.toEqual({
      settled: false, code: 'TIMEOUT', reasons: ['dom_busy', 'network_pending', 'spinner_visible', 'condition_unmet'],
    });
  });

  it('sends a single batch and leaves subsequent steps pending after an origin change', async () => {
    const { driver, batch, dispatch, transport } = fixture();
    dispatch.mockImplementationOnce(async (_scope, step) => {
      transport.target = { ...transport.target, origin: 'https://different.example' };
      return { stepId: step.stepId, outcome: 'applied' };
    });
    const result = await driver.batchAct(batchRequest({ kind: 'click', element }, { kind: 'click', element }), principal, signal());
    expect(batch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(result.steps).toEqual([{ stepId: 's0', outcome: 'applied' }, { stepId: 's1', outcome: 'pending' }]);
  });

  it('pauses for human approval and reports a lost write receipt as uncertain without retry', async () => {
    const { driver, dispatch } = fixture();
    const result = await driver.batchAct(batchRequest({ kind: 'send', recipient: 'user', element }, { kind: 'click', element }),
      principal, signal());
    expect(result.steps).toMatchObject([
      { stepId: 's0', outcome: 'failed', error: { code: 'APPROVAL_REQUIRED' } }, { stepId: 's1', outcome: 'pending' },
    ]);
    expect(dispatch).not.toHaveBeenCalled();
    dispatch.mockRejectedValueOnce(new Error('disconnected with secret'));
    const lost = await driver.batchAct({
      ...batchRequest({ kind: 'click', element }, { kind: 'click', element }), idempotencyKey: 'other-key',
    }, principal, signal());
    expect(lost.steps).toMatchObject([
      { outcome: 'unknown_result', error: { code: 'UNKNOWN_RESULT', retryable: false } }, { outcome: 'pending' },
    ]);
    expect(JSON.stringify(lost)).not.toContain('secret');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('revalidates document binding and forwards lifecycle events through BrowserDriver', async () => {
    const { driver, dispatch, transport } = fixture();
    const listener = vi.fn();
    const unsubscribe = driver.subscribe(listener);
    transport.revoke('other-grant');
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: 'grant_revoked', grantId: 'other-grant' }));
    unsubscribe();
    transport.revoke('another');
    expect(listener).toHaveBeenCalledTimes(1);
    const step = { principal, document: documentRef, origin, stepId: 'single', action: { kind: 'click', element } as const };
    await expect(driver.execute(command, step, signal())).resolves.toMatchObject({ outcome: 'applied' });
    transport.target = { ...transport.target, document: { ...documentRef, generation: 2 } };
    await expect(driver.execute({ ...command, idempotencyKey: 'fresh-key' }, step, signal()))
      .resolves.toMatchObject({ outcome: 'failed', error: { code: 'STALE_REF' } });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('coalesces retries in flight, rejects conflicts, and replays the receipt after navigation', async () => {
    const { driver, dispatch, transport } = fixture();
    const batch = batchRequest({ kind: 'click', element });
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    dispatch.mockImplementationOnce(async (_scope, step) => {
      await held;
      return { stepId: step.stepId, outcome: 'applied' };
    });
    const first = driver.batchAct(batch, principal, signal());
    const [step] = batch.steps;
    const retry = driver.batchAct({
      ...batch, requestId: 'retry',
      steps: [{ action: { element, kind: 'click' }, origin, document: documentRef, stepId: step!.stepId }],
    }, principal, signal());
    const conflict = { steps: [{ outcome: 'failed', error: {
      code: 'INVALID_REQUEST', message: expect.stringContaining('IDEMPOTENCY_CONFLICT'),
    } }] };
    await expect(driver.batchAct(batch, { ...principal, deviceId: 'other' }, signal())).resolves.toMatchObject(conflict);
    await expect(driver.batchAct({ ...batch, grantId: 'other' }, principal, signal())).resolves.toMatchObject(conflict);
    expect(dispatch).toHaveBeenCalledTimes(1);
    finish();
    const receipt = await first;
    await expect(retry).resolves.toEqual({ ...receipt, requestId: 'retry' });
    const document = { ...documentRef, documentId: 'next', generation: 2 };
    transport.navigate(document);
    await expect(driver.batchAct(batch, principal, signal())).resolves.toEqual(receipt);
    await expect(driver.batchAct({
      ...batch, steps: [{ ...step!, document, action: { kind: 'click', element: { ...element, document } } }],
    }, principal, signal())).resolves.toMatchObject(conflict);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('recovers the stored receipt after the endpoint reply is lost', async () => {
    const { driver, batch, dispatch, transport } = fixture();
    const input = batchRequest({ kind: 'click', element });
    batch.mockImplementationOnce(async (request, caller, abort) => {
      await runBatch(transport, dispatch, request, caller, abort);
      throw new Error('reply lost');
    });
    await expect(driver.batchAct(input, principal, signal())).resolves.toMatchObject({
      steps: [{ outcome: 'unknown_result' }],
    });
    await expect(driver.batchAct(input, principal, signal())).resolves.toMatchObject({
      steps: [{ outcome: 'applied' }],
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('bounds receipts and expires completed entries after ten minutes', async () => {
    const { driver, dispatch } = fixture();
    const time = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      const input = batchRequest({ kind: 'click', element });
      for (let index = 0; index < 500; index++) {
        await driver.batchAct({ ...input, idempotencyKey: String(index) }, principal, signal());
      }
      time.mockReturnValue(599_999);
      await expect(driver.batchAct(input, principal, signal())).resolves.toMatchObject({
        steps: [{ outcome: 'failed', error: { code: 'RATE_LIMITED' } }],
      });
      await driver.batchAct({ ...input, idempotencyKey: '0' }, principal, signal());
      expect(dispatch).toHaveBeenCalledTimes(500);
      time.mockReturnValue(600_000);
      await expect(driver.batchAct(input, principal, signal())).resolves.toMatchObject({ steps: [{ outcome: 'applied' }] });
      expect(dispatch).toHaveBeenCalledTimes(501);
    } finally {
      time.mockRestore();
    }
  });

  it('blocks strict read, denied grants and different origins before any in-session fetch', async () => {
    const { driver, transport, grants } = fixture();
    transport.target = { ...transport.target, mode: 'strict_read' };
    await expect(driver.fetchInSession(scope, { url: '/api' }, signal())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    transport.target = { ...transport.target, mode: 'interactive' };
    await expect(driver.fetchInSession(scope, { url: 'https://app.example:8443/api' }, signal())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    grants.add(scope.grantId);
    await expect(driver.fetchInSession(scope, { url: '/api' }, signal())).rejects.toMatchObject({ code: 'GRANT_REVOKED' });
    expect(transport.evaluate).not.toHaveBeenCalled();
  });

  it('uses browser credentials and refuses redirects before reading a response body', async () => {
    const { driver, transport } = fixture();
    const fetchMock = vi.fn(async (): Promise<{
      type: string; redirected: boolean; url: string; status: number;
      body: null | { getReader(): ReadableStreamDefaultReader<Uint8Array> };
    }> => ({
      type: 'basic', redirected: false, url: origin + '/api', status: 200,
      body: new Response('secret result').body,
    }));
    transport.context = { fetch: fetchMock };
    await expect(driver.fetchInSession(scope, { url: '/api' }, signal())).resolves.toEqual({ status: 200, body: '[masked] result' });
    expect(fetchMock).toHaveBeenCalledWith(origin + '/api', expect.objectContaining({
      mode: 'same-origin', redirect: 'manual', credentials: 'same-origin',
    }));
    const getReader = vi.fn(() => { throw new Error('redirect body was read'); });
    fetchMock.mockResolvedValueOnce({ type: 'opaqueredirect', redirected: false, url: '', status: 0,
      body: { getReader } });
    await expect(driver.fetchInSession(scope, { url: '/api' }, signal())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(getReader).not.toHaveBeenCalled();
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)('reports an uncertain %s after its redirect is blocked', async method => {
    const { driver, transport } = fixture();
    const getReader = vi.fn();
    const fetch = vi.fn(async () => ({ type: 'opaqueredirect', url: '', body: { getReader } }));
    transport.context = { fetch, location: { origin: 'https://other.example' } };
    await expect(driver.fetchInSession(scope, { url: '/api', method }, signal())).rejects.toMatchObject({
      code: 'POLICY_DENIED',
    });
    expect(fetch).not.toHaveBeenCalled();
    transport.context = { fetch };
    await expect(driver.fetchInSession(scope, { url: '/api', method }, signal())).rejects.toMatchObject({
      code: 'UNKNOWN_RESULT',
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(origin + '/api', expect.objectContaining({ method, redirect: 'manual' }));
    expect(getReader).not.toHaveBeenCalled();
  });

  it('keeps the last 20 completed JSON/GraphQL requests per tab and grant with no secrets', () => {
    const { driver, transport } = fixture();
    driver.observeNetwork(scope);
    request(transport, 'old')();
    const other = { ...scope, grantId: 'other' };
    driver.observeNetwork(other);
    expect(driver.networkPeek(other)).toEqual([]);
    request(transport, 'failed')(200, false);
    request(transport, 'another tab', '/json', 77)();
    for (let index = 0; index < 21; index++) request(transport, 'r' + index, '/graphql?token=secret')(200 + index);
    const entries = driver.networkPeek(scope);
    expect(entries).toHaveLength(20);
    expect(entries[0]).toEqual({ origin, method: 'POST', status: 201, kind: 'graphql' });
    expect(entries.at(-1)?.status).toBe(220);
    expect(JSON.stringify(entries)).not.toMatch(/secret|token|authorization|cookie|header|body/i);
    transport.revoke(other.grantId);
    expect(driver.networkPeek(other)).toEqual([]);
    expect(driver.networkPeek(scope)).toHaveLength(20);
  });

  it.each([
    { ...documentRef, documentId: 'next' },
    { ...documentRef, generation: 2 },
  ])('drops old requests after same-origin navigation to $documentId generation $generation', document => {
    const { driver, transport } = fixture();
    driver.observeNetwork(scope);
    request(transport, 'old')();
    const finishOld = request(transport, 'old-in-flight');
    expect(driver.networkPeek(scope)).toHaveLength(1);
    transport.navigate(document);
    expect(() => driver.networkPeek(scope)).toThrow(expect.objectContaining({ code: 'STALE_REF' }));
    const next = { ...scope, document };
    expect(driver.networkPeek(next)).toEqual([]);
    finishOld();
    request(transport, 'new')(201);
    expect(driver.networkPeek(next)).toEqual([{ origin, method: 'POST', status: 201, kind: 'json' }]);
  });

  it('restores only its own slim rules after an operation error and a partial install', async () => {
    const { driver, rules, install, remove } = fixture();
    rules.set('other-owner', 3);
    await expect(driver.slimMode(scope, async () => {
      expect([...rules.values()]).toEqual([3, 3]);
      throw new Error('operation failed');
    }, signal())).rejects.toThrow('operation failed');
    expect(install).toHaveBeenCalledWith(3, expect.any(String), {
      resourceTypes: ['media', 'font'], trackerDomains: ['metrics.example'],
    });
    install.mockImplementationOnce(async (tab, lease) => {
      rules.set(lease, tab);
      throw new Error('partial install');
    });
    const operation = vi.fn();
    await expect(driver.slimMode(scope, operation, signal())).rejects.toThrow('partial install');
    expect(operation).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledTimes(2);
    expect([...rules]).toEqual([['other-owner', 3]]);
  });

  it('warms at most one blank tab concurrently and disposes it when the driver closes', async () => {
    const { driver, createIsolatedBlank, dispose } = fixture();
    const pool = driver.speculativeTabPool;
    await Promise.all([pool.warm(), pool.warm(), pool.warm()]);
    expect(createIsolatedBlank).toHaveBeenCalledTimes(1);
    expect(await pool.take()).toEqual({ tabId: 22 });
    expect(await pool.take()).toBeUndefined();
    const warming = pool.warm();
    await warming;
    await driver.close();
    expect(createIsolatedBlank).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledExactlyOnceWith({ tabId: 22 });
    await pool.warm();
    expect(await pool.take()).toBeUndefined();
  });

  it('builds tab-scoped declarative rules and removes only the reserved IDs', async () => {
    const update = vi.fn(async () => {});
    const backend = new DeclarativeSlimRules(update, () => [101, 102]);
    await backend.install(3, 'lease', { resourceTypes: ['media', 'font'], trackerDomains: ['metrics.example'] });
    await backend.remove(3, 'lease');
    expect(update.mock.calls).toEqual([[{ addRules: [
      { id: 101, action: { type: 'block' }, condition: { tabIds: [3], resourceTypes: ['media', 'font'] } },
      { id: 102, action: { type: 'block' }, condition: { tabIds: [3], requestDomains: ['metrics.example'] } },
    ] }], [{ removeRuleIds: [101, 102] }]]);
  });

  it('masks fractional sensitive pixels with opaque black before calling the image encoder', async () => {
    const { driver, capture, encode } = fixture();
    const result = await driver.screenshot(scope, element, signal());
    expect(capture).toHaveBeenCalledWith(scope, expect.objectContaining({ uniqueContextId: 'isolated-world' }), element, expect.any(AbortSignal));
    expect(result).toMatchObject({ width: 4, height: 2, mediaType: 'image/webp' });
    expect(encode.mock.calls[0]?.[0].rgba.slice(0, 16)).toEqual(Uint8ClampedArray.from([
      222, 222, 222, 222, 0, 0, 0, 255, 0, 0, 0, 255, 222, 222, 222, 222,
    ]));
    expect(result.bytes.slice(16)).toEqual(Uint8Array.from(Array(16).fill(222)));
  });

  it('restricts the long edge and refuses unredactable regions before encoding', async () => {
    const { driver, capture, encode } = fixture();
    capture.mockResolvedValueOnce({
      bitmap: { width: 2048, height: 4, rgba: new Uint8ClampedArray(2048 * 4 * 4).fill(255) },
      elementBounds: { x: 0, y: 0, width: 2048, height: 4 },
      sensitive: [{ x: 0, y: 0, width: 1, height: 1 }],
      unredactable: false,
    });
    const image = await driver.screenshot(scope, element, signal(), 'jpeg');
    expect(image).toMatchObject({ width: 1024, height: 2, mediaType: 'image/jpeg' });
    expect(image.bytes.slice(0, 4)).toEqual(Uint8Array.of(0, 0, 0, 255));
    const frame = await capture();
    capture.mockResolvedValueOnce({ ...frame, unredactable: true });
    await expect(driver.screenshot(scope, element, signal())).rejects.toMatchObject({ code: 'POLICY_DENIED' });
    expect(encode).toHaveBeenCalledTimes(1);
  });
});
