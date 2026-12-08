import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PolicyPackLoader, policySigningBytes } from '../src/enterprise/policy-pack.js';
import type { PolicyPack } from '../src/enterprise/policy-pack.js';
import { TeamRecipeHub, createTeamCredentials } from '../src/enterprise/team-hub.js';
import type { RecipePacket, TeamTransport } from '../src/enterprise/team-hub.js';
import { LocalRoiMetrics, SiemAuditExporter, verifyAudit } from '../src/enterprise/siem-audit.js';

function checkpoint() {
  let highest = 0;
  let digest = '';
  return {
    accept(next: number, hash: string) {
      if (next < highest || (next === highest && hash !== digest)) return false;
      highest = next;
      digest = hash;
      return true;
    },
  };
}

describe('signed managed policy', () => {
  const enabled = { allowRemote: true, allowInteractive: true, allowRecipeSync: true, allowDiagnostics: true };
  const denied = { allowRemote: false, allowInteractive: false, allowRecipeSync: false, allowDiagnostics: false };

  function setup() {
    const keys = generateKeyPairSync('ed25519');
    const organization = randomUUID();
    let now = 10_000;
    const state = checkpoint();
    const open = () => new PolicyPackLoader(organization, keys.publicKey, state, () => now);
    const pack: PolicyPack = {
      version: 1, organization, revision: 2, issuedAt: 9_000, expiresAt: 11_000,
      settings: { ...denied, allowRecipeSync: true },
    };
    return {
      open, pack, advance: (value: number) => { now = value; },
      signed: (policy = pack) => ({ policy, signature: sign(null, policySigningBytes(policy), keys.privateKey).toString('hex') }),
    };
  }

  it('has strict precedence and denies managed capabilities without a current policy', async () => {
    const { open, signed, advance } = setup();
    const loader = open();
    expect(loader.effective(enabled)).toEqual(denied);
    expect(loader.load(signed())).toBe(true);
    expect(loader.effective({ ...enabled, allowRecipeSync: false, theme: 'dark' })).toEqual({
      ...denied, allowRecipeSync: true, theme: 'dark',
    });
    advance(11_000);
    expect(loader.effective(enabled)).toEqual(denied);
    advance(10_000);
    expect(loader.effective(enabled)).toEqual(denied);
    await expect(loader.loadFile('Z:/missing-managed-policy.json')).resolves.toBe(false);
  });

  it('rejects tampering, foreign signatures, wrong organization and future policy', () => {
    const { open, signed, pack } = setup();
    const loader = open();
    const authentic = signed();
    expect(loader.load(authentic)).toBe(true);
    expect(loader.load({ ...authentic, policy: { ...pack, settings: enabled } })).toBe(false);
    expect(loader.effective(enabled)).toEqual(denied);
    const other = generateKeyPairSync('ed25519');
    expect(loader.load({ ...authentic, signature: sign(null, policySigningBytes(pack), other.privateKey).toString('hex') })).toBe(false);
    expect(loader.load(signed({ ...pack, organization: randomUUID() }))).toBe(false);
    expect(loader.load(signed({ ...pack, issuedAt: 10_001 }))).toBe(false);
    expect(loader.load({ ...authentic, extra: true })).toBe(false);
  });

  it('checks rollback and same-revision substitution across loader instances', () => {
    const { open, signed, pack } = setup();
    expect(open().load(signed())).toBe(true);
    const reloaded = open();
    expect(reloaded.load(signed({ ...pack, revision: 1 }))).toBe(false);
    expect(reloaded.load(signed({ ...pack, settings: enabled }))).toBe(false);
    expect(reloaded.load(signed())).toBe(true);
  });
});

describe('encrypted team recipe sync', () => {
  function setup() {
    const ownerKeys = createTeamCredentials();
    const team = randomUUID();
    const aliceKeys = createTeamCredentials();
    const bobKeys = createTeamCredentials();
    const aliceState = checkpoint();
    let now = 10_000;
    const openAlice = () => new TeamRecipeHub(team, aliceKeys, ownerKeys.identity, aliceState, () => now);
    const bob = new TeamRecipeHub(team, bobKeys, ownerKeys.identity, checkpoint(), () => now);
    const owner = new TeamRecipeHub(team, ownerKeys, ownerKeys.identity, checkpoint(), () => now);
    const initial = owner.initialize();
    const alice = openAlice();
    const withAlice = owner.addMember(aliceKeys.identity);
    let roster = owner.addMember(bobKeys.identity);
    const packets: RecipePacket[] = [];
    const transport: TeamTransport = {
      roster: async () => roster,
      download: async (_team, epoch) => packets.filter(packet => packet.epoch === epoch),
      upload: async packet => { packets.push(packet); },
      commitRotation: async (next, snapshot) => {
        roster = next;
        packets.push(...snapshot);
      },
    };
    return {
      owner, alice, bob, initial, withAlice, openAlice, transport, packets,
      roster: () => roster, revoke: () => owner.revokeMember(alice.member),
      expire: () => { now = roster.expiresAt; },
    };
  }

  it('syncs opaque versioned recipes between members and deduplicates stale versions', async () => {
    const { alice, bob, transport, packets } = setup();
    const recipe = { id: randomUUID(), version: 1, content: 'private recipe with a URL https://private.example/' };
    await alice.publish(transport, recipe);
    expect(JSON.stringify(packets)).not.toContain(recipe.content);
    await bob.sync(transport);
    expect(bob.recipes()).toEqual([recipe]);
    const second = { ...recipe, version: 2, content: 'revision two' };
    await alice.publish(transport, second);
    await bob.sync(transport);
    expect(bob.recipes()).toEqual([second]);
    expect(bob.receive(packets[0])).toBe(false);
    expect(() => bob.seal(recipe)).toThrow('Stale recipe version');
  });

  it('checks the owner roster, rejects forged packets, and detects version conflicts', async () => {
    const { alice, bob, transport, roster, packets } = setup();
    expect(() => alice.installRoster({ ...roster(), expiresAt: roster().expiresAt - 1 })).toThrow();
    const recipe = { id: randomUUID(), version: 1, content: 'private' };
    await alice.publish(transport, recipe);
    await bob.sync(transport);
    const packet = packets[0]!;
    expect(() => bob.receive({ ...packet, author: bob.member })).toThrow();
    const changed = (packet.ciphertext[0] === '0' ? '1' : '0') + packet.ciphertext.slice(1);
    expect(() => bob.receive({ ...packet, ciphertext: changed })).toThrow();
    expect(() => bob.seal({ ...recipe, content: 'conflict' })).toThrow('conflict');
    expect(() => bob.revokeMember(alice.member)).toThrow();
  });

  it('rotates on revocation, rejects old epochs after restart, and expires access', async () => {
    const { alice, bob, owner, transport, packets, openAlice, withAlice, revoke, roster, expire } = setup();
    const recipe = { id: randomUUID(), version: 1, content: 'prior revision' };
    await alice.publish(transport, recipe);
    await owner.sync(transport);
    await owner.publishRotation(transport, revoke());
    await bob.sync(transport);
    expect(bob.recipes()).toEqual([recipe]);
    const latest = { ...recipe, version: 2, content: 'rotated revision' };
    await owner.publish(transport, latest);
    await expect(alice.sync(transport)).rejects.toThrow('Team access unavailable');
    expect(() => alice.receive(packets[1])).toThrow();
    expect(() => alice.seal(latest)).toThrow();
    expect(() => alice.recipes()).toThrow();
    expect(() => openAlice().installRoster(withAlice)).toThrow('rollback');
    await bob.sync(transport);
    expect(bob.recipes()).toEqual([latest]);
    expect(() => bob.receive(packets[0])).toThrow();
    expect(roster().members).toHaveLength(2);
    expire();
    expect(() => bob.recipes()).toThrow();
  });
});

describe('privacy-preserving audit and ROI', () => {
  it('exports allowlisted fields, retries failed delivery, and detects tampering, insertion and truncation', async () => {
    const before = { chain: randomUUID(), sequence: 0, hash: '0'.repeat(64) };
    const log = new SiemAuditExporter(before);
    const first = log.append('policy_applied', 'success', 3_600_123);
    const second = log.append('recipe_run', 'denied', 3_600_124);
    expect(() => log.append('cookie=session' as 'recipe_run', 'success')).toThrow();
    expect(Object.keys(first).sort()).toEqual(['chain', 'hash', 'hour', 'kind', 'outcome', 'previous', 'sequence']);
    expect(first.hour).toBe(1);
    await expect(log.flush({ append: async () => { throw new Error('SIEM offline'); } })).rejects.toThrow('SIEM offline');
    const append = vi.fn(async () => {});
    await log.flush({ append });
    const after = { chain: before.chain, sequence: 2, hash: second.hash };
    expect(append).toHaveBeenCalledWith([first, second], after);
    expect(verifyAudit([first, second], before, after)).toBe(true);
    expect(verifyAudit([first], before, after)).toBe(false);
    expect(verifyAudit([first, first, second], before, after)).toBe(false);
    expect(verifyAudit([second, first], before, after)).toBe(false);
    expect(verifyAudit([first, { ...second, outcome: 'success' }], before, after)).toBe(false);
    expect(verifyAudit([first, { ...second, cookie: 'private' }], before, after)).toBe(false);
    await log.flush({ append });
    expect(append).toHaveBeenCalledTimes(1);
  });

  it('computes net saved hours and tokens locally, including negative savings', () => {
    const roi = new LocalRoiMetrics();
    roi.record(7_200_000, 1_800_000, 800, 300);
    roi.record(0, 1_800_000, 0, 200);
    expect(() => roi.record(-1, 0, 0, 0)).toThrow();
    expect(roi.totals()).toEqual({ hoursSaved: 1, tokensSaved: 300 });
  });
});
