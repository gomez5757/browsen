import type { DatabaseSync } from 'node:sqlite';
import { counterSchema, deviceId, Endpoint, envelopeSchema, identitySchema, idSchema,
  MAX_PENDING_RECEIVED, PENDING_RECEIVE_BATCH } from './crypto.js';
import type { EndpointState, Identity, PendingReceived, PublicIdentity } from './crypto.js';

/** Open with a local file-backed database in autocommit mode and retain it for the lifetime of these keys. */
export async function openNodeEndpoint(database: DatabaseSync, identity: Identity, route?: string) {
  const local = await deviceId(identity.publicKeys);
  const routingId = idSchema.parse(route ?? local);
  const state = new SqliteEndpointState(database, local, routingId);
  const endpoint = await Endpoint.open(identity, state, routingId);
  return {
    endpoint,
    reserveControl: () => state.reserve('control'),
    listPendingReceived: () => endpoint.listPendingReceived(),
    ackProcessed: (id: string) => endpoint.ackProcessed(id),
  };
}

class SqliteEndpointState implements EndpointState {
  constructor(private readonly db: DatabaseSync, private readonly local: string, private readonly route: string) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS browsen_relay_counters (
        local TEXT NOT NULL, route TEXT NOT NULL, kind TEXT NOT NULL, sequence INTEGER NOT NULL,
        PRIMARY KEY (local, route, kind)
      );
      CREATE TABLE IF NOT EXISTS browsen_relay_peers (
        local TEXT NOT NULL, route TEXT NOT NULL, peer TEXT NOT NULL,
        signing TEXT, agreement TEXT, received INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (local, route, peer)
      );
      CREATE TABLE IF NOT EXISTS browsen_relay_pending (
        ordinal INTEGER PRIMARY KEY,
        local TEXT NOT NULL, route TEXT NOT NULL, id TEXT NOT NULL,
        envelope TEXT NOT NULL, identity TEXT NOT NULL,
        UNIQUE (local, route, id)
      );
      CREATE INDEX IF NOT EXISTS browsen_relay_pending_order ON browsen_relay_pending (local, route, ordinal);
    `);
    // Older versions left received entries behind when a peer was revoked.
    db.prepare(`
      DELETE FROM browsen_relay_pending AS pending WHERE local = ? AND route = ?
        AND NOT EXISTS (
          SELECT 1 FROM browsen_relay_peers AS peer WHERE peer.local = pending.local AND peer.route = pending.route
            AND peer.peer = substr(pending.id, 1, 64) AND peer.signing IS NOT NULL
        )
    `).run(local, route);
  }

  reserve(kind: 'send' | 'control'): number {
    if (this.db.isTransaction) throw new Error('Endpoint reservations require autocommit');
    const row = this.db.prepare(`
      INSERT INTO browsen_relay_counters VALUES (?, ?, ?, 1)
      ON CONFLICT (local, route, kind) DO UPDATE SET sequence = sequence + 1 WHERE sequence < ?
      RETURNING sequence
    `).get(this.local, this.route, kind, Number.MAX_SAFE_INTEGER);
    return counterSchema.parse(row?.sequence);
  }

  reserveSend() { return this.reserve('send'); }

  peer(id: string) {
    const row = this.db.prepare(`
      SELECT signing, agreement FROM browsen_relay_peers WHERE local = ? AND route = ? AND peer = ?
        AND signing IS NOT NULL
    `).get(this.local, this.route, id);
    return row && identitySchema.parse(row);
  }

  pin(id: string, input: PublicIdentity) {
    if (this.db.isTransaction) throw new Error('Endpoint pinning requires autocommit');
    const { signing, agreement } = identitySchema.parse(input);
    this.db.prepare(`
      INSERT INTO browsen_relay_peers (local, route, peer, signing, agreement) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING
    `).run(this.local, this.route, id, signing, agreement);
    const pinned = this.peer(id);
    if (!pinned || pinned.signing !== signing || pinned.agreement !== agreement) throw new Error('Device revoked or changed');
  }

  revoke(id: string) {
    idSchema.parse(id);
    if (this.db.isTransaction) throw new Error('Endpoint revocation requires autocommit');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT INTO browsen_relay_peers (local, route, peer) VALUES (?, ?, ?)
        ON CONFLICT (local, route, peer) DO UPDATE SET signing = NULL, agreement = NULL
      `).run(this.local, this.route, id);
      this.db.prepare(`DELETE FROM browsen_relay_pending WHERE local = ? AND route = ? AND id >= ? AND id < ?`)
        .run(this.local, this.route, id + ':', id + ';');
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  acceptReceive({ id, envelope, peer }: PendingReceived): boolean {
    if (this.db.isTransaction) throw new Error('Endpoint replay checks require autocommit');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const { sender, sequence } = envelope;
      const advanced = this.db.prepare(`
        UPDATE browsen_relay_peers SET received = ? WHERE local = ? AND route = ? AND peer = ?
          AND signing = ? AND agreement = ? AND received < ?
          AND NOT EXISTS (
            SELECT 1 FROM browsen_relay_pending WHERE local = ? AND route = ? LIMIT 1 OFFSET ?
          )
      `).run(sequence, this.local, this.route, sender, peer.signing, peer.agreement, sequence,
        this.local, this.route, MAX_PENDING_RECEIVED - 1);
      if (advanced.changes === 0) {
        const pending = this.db.prepare(`
          SELECT pending.envelope FROM browsen_relay_pending AS pending
          JOIN browsen_relay_peers AS peer ON peer.local = pending.local AND peer.route = pending.route
          WHERE pending.local = ? AND pending.route = ? AND pending.id = ?
            AND peer.peer = ? AND peer.signing = ? AND peer.agreement = ?
        `).get(this.local, this.route, id, sender, peer.signing, peer.agreement);
        this.db.exec('ROLLBACK');
        return pending?.envelope === JSON.stringify(envelope);
      }
      this.db.prepare(`
        INSERT INTO browsen_relay_pending (local, route, id, envelope, identity) VALUES (?, ?, ?, ?, ?)
      `).run(this.local, this.route, id, JSON.stringify(envelope), JSON.stringify(peer));
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listPendingReceived(): PendingReceived[] {
    return this.db.prepare(`
      SELECT id, envelope, identity FROM browsen_relay_pending WHERE local = ? AND route = ? ORDER BY ordinal LIMIT ?
    `).all(this.local, this.route, PENDING_RECEIVE_BATCH).map(row => ({
      id: String(row.id),
      envelope: envelopeSchema.parse(JSON.parse(String(row.envelope))),
      peer: identitySchema.parse(JSON.parse(String(row.identity))),
    }));
  }

  ackProcessed(id: string) {
    if (this.db.isTransaction) throw new Error('Endpoint acknowledgments require autocommit');
    this.db.prepare('DELETE FROM browsen_relay_pending WHERE local = ? AND route = ? AND id = ?')
      .run(this.local, this.route, id);
  }
}
