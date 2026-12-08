import { sameDocument } from '@browsen/core-protocol';
import type { DocumentRef } from '@browsen/core-protocol';
import type { CdpEvent, DriverScope } from './transport.js';

export interface NetworkEntry {
  origin: string;
  method: string;
  status: number;
  kind: 'json' | 'graphql';
}

interface InFlight {
  origin: string | undefined;
  method: string;
  graphql: boolean;
  observations: Observation[];
  response?: NetworkEntry;
}

interface Observation {
  document: DocumentRef;
  frameId: string;
  origin: string;
  entries: NetworkEntry[];
}

const methodNames = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

export class NetworkPeek {
  readonly #requests = new Map<number, Map<string, InFlight>>();
  readonly #activity = new Map<number, number>();
  readonly #observations = new Map<number, Map<string, Observation>>();

  bind(scope: DriverScope, frameId: string): void {
    let grants = this.#observations.get(scope.document.tabId);
    if (!grants) this.#observations.set(scope.document.tabId, grants = new Map());
    const prior = grants.get(scope.grantId);
    if (!prior || prior.frameId !== frameId || prior.origin !== scope.origin || !sameDocument(prior.document, scope.document)) {
      if (prior) this.#detach(scope.document.tabId, prior);
      grants.set(scope.grantId, { document: { ...scope.document }, frameId, origin: scope.origin, entries: [] });
    }
  }

  documentChanged(document: DocumentRef): void {
    const grants = this.#observations.get(document.tabId);
    if (!grants) return;
    for (const [grantId, observation] of grants) {
      if (observation.document.profileId === document.profileId && observation.document.frameId === document.frameId &&
          !sameDocument(observation.document, document)) {
        grants.delete(grantId);
        this.#detach(document.tabId, observation);
      }
    }
    if (grants.size === 0) this.#observations.delete(document.tabId);
  }

  releaseGrant(grantId: string): void {
    for (const [tabId, grants] of this.#observations) {
      const observation = grants.get(grantId);
      grants.delete(grantId);
      if (grants.size === 0) this.#observations.delete(tabId);
      if (observation) this.#detach(tabId, observation);
    }
  }

  releaseTab(tabId: number): void {
    this.#observations.delete(tabId);
    this.#requests.delete(tabId);
    this.#activity.delete(tabId);
  }

  entries(scope: DriverScope): NetworkEntry[] {
    const observation = this.#observations.get(scope.document.tabId)?.get(scope.grantId);
    if (!observation || observation.origin !== scope.origin || !sameDocument(observation.document, scope.document)) return [];
    return observation.entries.map(entry => ({ ...entry }));
  }

  activity(tabId: number): { pending: number; version: number } {
    return { pending: this.#requests.get(tabId)?.size ?? 0, version: this.#activity.get(tabId) ?? 0 };
  }

  observe({ tabId, sessionId, method, params }: CdpEvent): void {
    const { requestId, type } = params;
    if (typeof requestId !== 'string') return;
    const key = JSON.stringify([sessionId, requestId]);
    const requests = this.#requests.get(tabId) ?? new Map<string, InFlight>();

    switch (method) {
      case 'Network.requestWillBeSent': {
        const previous = requests.get(key);
        if (requests.delete(key)) this.#touch(tabId);
        if (type !== 'Fetch' && type !== 'XHR') break;
        const request = params.request as { url?: unknown; method?: unknown } | undefined;
        const verb = typeof request?.method === 'string' && methodNames.has(request.method) ? request.method : 'OTHER';
        const url = parseHttpUrl(request?.url);
        const frameId = typeof params.frameId === 'string' ? params.frameId : undefined;
        const observations = params.redirectResponse !== undefined
          ? (previous?.observations ?? []).filter(observation => observation.origin === url?.origin)
          : [...(this.#observations.get(tabId)?.values() ?? [])]
            .filter(observation => observation.frameId === frameId && observation.origin === url?.origin);
        requests.set(key, {
          origin: url?.origin, method: verb, observations,
          graphql: url ? /(?:^|\/)graphql(?:\/|$)/i.test(url.pathname) : false,
        });
        this.#requests.set(tabId, requests);
        this.#touch(tabId);
        break;
      }
      case 'Network.responseReceived': {
        const request = requests.get(key);
        const response = params.response as { url?: unknown; mimeType?: unknown; status?: unknown } | undefined;
        if (!request?.origin || parseHttpUrl(response?.url)?.origin !== request.origin ||
            typeof response?.status !== 'number' || !Number.isInteger(response.status) ||
            response.status < 100 || response.status > 599) break;
        const mime = typeof response.mimeType === 'string' ? response.mimeType.split(';')[0]?.trim() ?? '' : '';
        if (request.graphql || /^(?:application\/(?:[\w.+-]+\+)?json|text\/json)$/i.test(mime)) {
          request.response = { origin: request.origin, method: request.method, status: response.status,
            kind: request.graphql || /graphql/i.test(mime) ? 'graphql' : 'json' };
        }
        break;
      }
      case 'Network.loadingFinished':
      case 'Network.loadingFailed': {
        const request = requests.get(key);
        if (!request) break;
        requests.delete(key);
        this.#touch(tabId);
        if (method === 'Network.loadingFinished' && request.response) {
          for (const observation of request.observations) {
            if (observation.entries.length === 20) observation.entries.shift();
            observation.entries.push(request.response);
          }
        }
        break;
      }
    }
  }

  #touch(tabId: number): void {
    this.#activity.set(tabId, (this.#activity.get(tabId) ?? 0) + 1);
  }

  #detach(tabId: number, observation: Observation): void {
    for (const request of this.#requests.get(tabId)?.values() ?? []) {
      request.observations = request.observations.filter(active => active !== observation);
    }
  }
}

function parseHttpUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url;
  } catch { /* Malformed network metadata. */ }
}
