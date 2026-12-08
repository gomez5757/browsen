import { randomUUID } from 'node:crypto';
import {
  ActionSchema, DocumentTargetSchema, OriginSchema, PrincipalSchema, actionMatchesDocument, sameDocument,
} from '@browsen/core-protocol';
import type { ActionDecision, DocumentRef, Principal } from '@browsen/core-protocol';
import { z } from 'zod';
import type { GrantStore } from '../security/grant-store.js';

const ExtraAction = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('fetch_in_session'), url: z.string() }),
  z.strictObject({ kind: z.literal('webmcp_call'), tool: z.string() }),
  z.strictObject({ kind: z.literal('clipboard_write'), text: z.string() }),
  z.strictObject({ kind: z.literal('cookie_delete'), name: z.string().min(1).optional() }),
  z.strictObject({ kind: z.literal('raw_cdp') }),
  z.strictObject({ kind: z.literal('eval') }),
]);
const Request = DocumentTargetSchema.extend({
  principal: PrincipalSchema,
  grantId: z.string().min(1),
  action: z.union([ActionSchema, ExtraAction]),
});
type Request = z.infer<typeof Request>;
export type BridgeActionKind = Request['action']['kind'];

export interface LiveTarget {
  principal: Principal;
  document: DocumentRef;
  origin: string;
  connection: 'local' | 'remote';
  diagnosticConsent: boolean;
  testProfile: boolean;
}

export interface GuardianOptions {
  policyVersion: string;
  blockedDomains?: readonly string[];
  allowedActions: (grantId: string) => ReadonlySet<BridgeActionKind>;
  cancelQueues: () => void | Promise<void>;
}

const sensitive = new Set(['payment', 'send', 'oauth', 'sensitive_change', 'webmcp_call', 'clipboard_write']);
const deny = (code: Extract<ActionDecision, { decision: 'deny' }>['code'] = 'POLICY_DENIED'): ActionDecision =>
  ({ decision: 'deny', code });
const normalizedHost = (url: URL): string => url.hostname.toLowerCase().replace(/^\.+|\.+$/g, '');

export class Guardian {
  private panicked = false;
  private readonly blockedDomains: readonly string[];
  private readonly approvals = new Map<string, { binding: string; expiresAt: number; bulk: boolean }>();

  constructor(private readonly store: GrantStore, private readonly options: GuardianOptions) {
    this.blockedDomains = (options.blockedDomains ?? []).map(domain => {
      if (!/^\.?[\p{L}\p{N}.-]+(?::[0-9]+)?$/u.test(domain)) throw new Error('Invalid blocked domain');
      const host = normalizedHost(new URL('https://' + domain));
      if (!host) throw new Error('Invalid blocked domain');
      return host;
    });
  }

  private blocked(value: string): boolean {
    const parsed = OriginSchema.safeParse(value);
    if (!parsed.success) return true;
    const host = normalizedHost(new URL(parsed.data));
    return this.blockedDomains.some(domain => host === domain || host.endsWith(`.${domain}`));
  }

  private binding(request: Request, expiresAt: number): string {
    return JSON.stringify([this.options.policyVersion, expiresAt, request]);
  }

  // Called by the local approval UI after the person confirms the displayed request.
  createApproval(input: unknown, expiresAt: number): string {
    return this.issue(input, expiresAt, false);
  }

  // Called only by the local confirmation UI, outside the agent/MCP transport.
  createBulkCookieConfirmation(input: unknown, expiresAt: number): string {
    return this.issue(input, expiresAt, true);
  }

  private issue(input: unknown, expiresAt: number, bulk: boolean): string {
    const now = Date.now();
    if (this.panicked || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + 300_000) {
      throw new Error('Invalid approval expiry or guardian state');
    }
    const request = Request.parse(input);
    if (bulk && (request.action.kind !== 'cookie_delete' || request.action.name !== undefined)) {
      throw new Error('Expected a bulk cookie deletion');
    }
    for (const [id, approval] of this.approvals) {
      if (approval.expiresAt <= now) this.approvals.delete(id);
    }
    if (this.approvals.size >= 1024) throw new Error('Too many pending approvals');
    const id = randomUUID();
    this.approvals.set(id, { binding: this.binding(request, expiresAt), expiresAt, bulk });
    return id;
  }

  verifyApproval(id: string, input: unknown, expiresAt: number): boolean {
    const parsed = Request.safeParse(input);
    if (!parsed.success || !this.matches(id, parsed.data, expiresAt, false)) return false;
    const grant = this.store.get(parsed.data.grantId);
    return !this.panicked && grant !== undefined && Date.parse(grant.expiresAt) > Date.now();
  }

  private matches(id: string, request: Request, expiresAt: number, bulk: boolean): boolean {
    const approval = this.approvals.get(id);
    return !this.panicked && approval !== undefined && approval.bulk === bulk &&
      approval.expiresAt === expiresAt && expiresAt > Date.now() &&
      approval.binding === this.binding(request, expiresAt);
  }

  // Live target and consent are supplied by the bridge/driver, never by the request sender.
  authorize(input: unknown, live: LiveTarget,
    approval?: { id: string; expiresAt: number }): ActionDecision {
    if (this.panicked) return deny('GRANT_REVOKED');
    const parsed = Request.safeParse(input);
    if (!parsed.success) return deny();
    const request = parsed.data;
    const { action, grantId, origin, document, principal } = request;
    if (this.blocked(origin) || this.blocked(live.origin)) return deny();
    if (origin !== live.origin || !sameDocument(document, live.document) ||
        ('element' in action && !actionMatchesDocument(action, document))) return deny('STALE_REF');

    const grant = this.store.get(grantId);
    if (!grant) return this.store.isRevoked(grantId) ? deny('GRANT_REVOKED') : deny();
    if (!(Date.parse(grant.expiresAt) > Date.now())) return deny('GRANT_EXPIRED');
    if (principal.clientId !== live.principal.clientId || principal.deviceId !== live.principal.deviceId ||
        grant.clientId !== principal.clientId || grant.deviceId !== principal.deviceId ||
        grant.profileId !== document.profileId || grant.tabId !== document.tabId ||
        grant.origin !== origin || grant.policyVersion !== this.options.policyVersion) return deny();

    if (this.panicked) return deny('GRANT_REVOKED');
    if (grant.mode === 'strict_read') return action.kind === 'snapshot' ? { decision: 'allow' } : deny();
    if (grant.mode === 'advanced_diagnostic' &&
        (live.connection !== 'local' || live.diagnosticConsent !== true || live.testProfile !== true)) return deny();
    if ((action.kind === 'raw_cdp' || action.kind === 'eval') && grant.mode !== 'advanced_diagnostic') return deny();
    if (!this.options.allowedActions(grantId).has(action.kind)) return deny();

    if ('url' in action) {
      try {
        const target = new URL(action.url);
        if ((target.protocol !== 'http:' && target.protocol !== 'https:') ||
            target.origin !== origin || target.username || target.password) return deny();
      } catch {
        return deny();
      }
    }

    // Policy evaluation can invoke bridge code that revokes the grant or stops the guardian.
    if (this.panicked) return deny('GRANT_REVOKED');
    const currentGrant = this.store.get(grantId);
    if (this.panicked) return deny('GRANT_REVOKED');
    if (!currentGrant) return this.store.isRevoked(grantId) ? deny('GRANT_REVOKED') : deny();
    if (!(Date.parse(currentGrant.expiresAt) > Date.now())) return deny('GRANT_EXPIRED');

    const bulk = action.kind === 'cookie_delete' && action.name === undefined;
    if (bulk || sensitive.has(action.kind) || action.kind === 'cookie_delete') {
      if (!approval || !this.matches(approval.id, request, approval.expiresAt, bulk)) {
        return { decision: 'handover_required', code: 'HANDOVER_REQUIRED' };
      }
      this.approvals.delete(approval.id);
    }
    return { decision: 'allow' };
  }

  async triggerPanic(): Promise<void> {
    this.panicked = true;
    this.approvals.clear();
    // Start cancelling before entering the synchronous DPAPI persistence path.
    const cancellation = Promise.resolve().then(() => this.options.cancelQueues());
    await Promise.all([cancellation, Promise.resolve().then(() => this.store.revokeAll())]);
  }
}
