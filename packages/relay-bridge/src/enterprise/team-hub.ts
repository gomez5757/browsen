import {
  createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync,
  hkdfSync, randomBytes, sign, verify,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { z } from 'zod';

const hex = (length: number) => z.string().length(length * 2).regex(/^[0-9a-f]+$/);
const id = hex(32);
const uuid = z.string().uuid();
const counter = z.number().int().positive();
const identitySchema = z.strictObject({ signing: hex(44), agreement: hex(44) });
export type TeamIdentity = z.infer<typeof identitySchema>;
export interface TeamCredentials {
  readonly identity: Readonly<TeamIdentity>;
  readonly signing: KeyObject;
  readonly agreement: KeyObject;
}
type Box = { nonce: string; ciphertext: string; tag: string };
const boxFields = { nonce: hex(12), tag: hex(16) };
const slot = z.strictObject({
  identity: identitySchema, ...boxFields, ciphertext: hex(32),
});
const rosterSchema = z.strictObject({
  team: uuid, epoch: counter, issuedAt: z.number().int().nonnegative(), expiresAt: counter,
  members: z.array(slot).min(1).max(128), signature: hex(64),
});
export type TeamRoster = z.infer<typeof rosterSchema>;
const recipeSchema = z.strictObject({
  id: uuid, version: counter,
  // The caller supplies the serialized recipe and validates its execution schema separately.
  content: z.string().max(48_000),
});
export type TeamRecipe = z.infer<typeof recipeSchema>;
const packetSchema = z.strictObject({
  team: uuid, epoch: counter, author: id, ...boxFields,
  ciphertext: z.string().min(2).max(600_000).regex(/^(?:[a-f0-9]{2})+$/),
  signature: hex(64),
});
export type RecipePacket = z.infer<typeof packetSchema>;

const data = (...items: unknown[]) => Buffer.from(JSON.stringify(items));
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');
const fingerprint = (identity: TeamIdentity) => digest(data('browsen-team-device-v1', identity.signing, identity.agreement));
const publicDer = (key: KeyObject) => key.export({ format: 'der', type: 'spki' }).toString('hex');
function publicKey(value: string, type: 'ed25519' | 'x25519') {
  const key = createPublicKey({ key: Buffer.from(value, 'hex'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== type || publicDer(key) !== value) throw new Error('Invalid team key');
  return key;
}

export function createTeamCredentials(): TeamCredentials {
  const signing = generateKeyPairSync('ed25519');
  const agreement = generateKeyPairSync('x25519');
  return Object.freeze({
    identity: Object.freeze({ signing: publicDer(signing.publicKey), agreement: publicDer(agreement.publicKey) }),
    signing: signing.privateKey, agreement: agreement.privateKey,
  });
}

function encrypt(key: Buffer, aad: Buffer, plaintext: Buffer): Box {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  return {
    nonce: nonce.toString('hex'), ciphertext: Buffer.concat([cipher.update(plaintext), cipher.final()]).toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
  };
}

function decrypt(key: Buffer, aad: Buffer, box: Box): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.nonce, 'hex'));
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(box.tag, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(box.ciphertext, 'hex')), decipher.final()]);
}

function wrapKey(credentials: TeamCredentials, peer: TeamIdentity, aad: Buffer): Buffer {
  const shared = diffieHellman({ privateKey: credentials.agreement, publicKey: publicKey(peer.agreement, 'x25519') });
  return Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), aad, 32));
}

const wrapContext = (team: string, epoch: number, owner: string, recipient: string) =>
  data('browsen-team-wrap-v1', team, epoch, owner, recipient);
const rosterBytes = (roster: Omit<TeamRoster, 'signature'>) =>
  data('browsen-team-roster-v1', roster.team, roster.epoch, roster.issuedAt, roster.expiresAt,
    roster.members.map(({ identity, nonce, ciphertext, tag }) => [identity.signing, identity.agreement, nonce, ciphertext, tag]));
const recipeContext = (packet: Pick<RecipePacket, 'team' | 'epoch' | 'author'>) =>
  data('browsen-team-recipe-v1', packet.team, packet.epoch, packet.author);
const recipeProof = (packet: Omit<RecipePacket, 'signature'>) =>
  data('browsen-team-packet-v1', packet.team, packet.epoch, packet.author, packet.nonce, packet.ciphertext, packet.tag);
const recipeKey = (key: Buffer, aad: Buffer) => Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), aad, 32));
const rosterTtlMs = 24 * 60 * 60 * 1000;

export interface TeamCheckpoint {
  // Persist the newest epoch and digest for this team. Equal epochs require equal digests.
  accept(epoch: number, digest: string): boolean;
}

export interface TeamTransport {
  roster(team: string): Promise<unknown>;
  download(team: string, epoch: number): Promise<readonly unknown[]>;
  upload(packet: RecipePacket): Promise<void>;
  // Publish the roster and its recipe packets atomically. Reject older epochs.
  // A retry with the same signed roster must leave any subsequent uploads intact.
  commitRotation(roster: TeamRoster, recipes: readonly RecipePacket[]): Promise<void>;
}

export class TeamRecipeHub {
  readonly team: string;
  readonly member: string;
  readonly #owner: Readonly<TeamIdentity>;
  readonly #ownerId: string;
  #epoch = 0;
  #digest = '';
  #expiresAt = 0;
  #key: Buffer | undefined;
  #members = new Map<string, TeamIdentity>();
  #recipes = new Map<string, TeamRecipe>();

  constructor(
    team: string,
    private readonly credentials: TeamCredentials,
    owner: TeamIdentity,
    private readonly checkpoint: TeamCheckpoint,
    private readonly clock: () => number = Date.now,
  ) {
    this.team = uuid.parse(team);
    this.member = fingerprint(credentials.identity);
    this.#owner = Object.freeze(identitySchema.parse(owner));
    this.#ownerId = fingerprint(this.#owner);
  }

  initialize(): TeamRoster {
    if (this.#epoch !== 0) throw new Error('Team already initialized');
    return this.rotate([this.#owner]);
  }

  addMember(input: TeamIdentity): TeamRoster {
    this.requireKey();
    const identity = identitySchema.parse(input);
    if (this.#members.has(fingerprint(identity))) throw new Error('Team member already exists');
    return this.rotate([...this.#members.values(), identity]);
  }

  revokeMember(member: string): TeamRoster {
    this.requireKey();
    if (member === this.#ownerId || !this.#members.has(member)) throw new Error('Cannot revoke this member');
    return this.rotate([...this.#members].filter(([key]) => key !== member).map(([, identity]) => identity));
  }

  renew(): TeamRoster {
    if (this.#epoch === 0 || !this.#members.size) throw new Error('Unknown team membership');
    return this.rotate([...this.#members.values()]);
  }

  private rotate(identities: TeamIdentity[]): TeamRoster {
    if (this.member !== this.#ownerId || identities.length > 128) throw new Error('Team owner required or team full');
    const epoch = this.#epoch + 1;
    const issuedAt = this.clock();
    const key = randomBytes(32);
    try {
      const members = identities.map(identity => {
        publicKey(identity.signing, 'ed25519');
        const aad = wrapContext(this.team, epoch, this.#ownerId, fingerprint(identity));
        return { identity, ...encrypt(wrapKey(this.credentials, identity, aad), aad, key) };
      });
      const roster = { team: this.team, epoch, issuedAt, expiresAt: issuedAt + rosterTtlMs, members };
      const signed = { ...roster, signature: sign(null, rosterBytes(roster), this.credentials.signing).toString('hex') };
      this.installRoster(signed);
      return signed;
    } finally {
      key.fill(0);
    }
  }

  installRoster(input: unknown): void {
    const roster = rosterSchema.parse(input);
    const now = this.clock();
    const encoded = rosterBytes(roster);
    const hash = digest(encoded);
    if (roster.team !== this.team || roster.issuedAt > now || roster.expiresAt <= now ||
        roster.expiresAt - roster.issuedAt > rosterTtlMs ||
        roster.epoch < this.#epoch || (roster.epoch === this.#epoch && hash !== this.#digest) ||
        !verify(null, encoded, publicKey(this.#owner.signing, 'ed25519'), Buffer.from(roster.signature, 'hex'))) {
      throw new Error('Invalid team roster');
    }
    if (roster.epoch === this.#epoch) return;
    const members = new Map(roster.members.map(({ identity }) => [fingerprint(identity), identity]));
    if (members.size !== roster.members.length || !members.has(this.#ownerId)) throw new Error('Invalid team membership');
    const slot = roster.members.find(({ identity }) => fingerprint(identity) === this.member);
    const aad = wrapContext(this.team, roster.epoch, this.#ownerId, this.member);
    const key = slot ? decrypt(wrapKey(this.credentials, this.#owner, aad), aad, slot) : undefined;
    try {
      if (!this.checkpoint.accept(roster.epoch, hash)) throw new Error('Team roster rollback');
    } catch (error) {
      key?.fill(0);
      throw error;
    }
    this.#key?.fill(0);
    this.#key = key;
    this.#members = members;
    this.#epoch = roster.epoch;
    this.#digest = hash;
    this.#expiresAt = roster.expiresAt;
    if (!key) this.#recipes.clear();
  }

  private requireKey(): Buffer {
    if (!this.#key || this.#expiresAt <= this.clock()) throw new Error('Team access unavailable');
    return this.#key;
  }

  seal(input: TeamRecipe): RecipePacket {
    const recipe = recipeSchema.parse(input);
    const current = this.#recipes.get(recipe.id);
    if (current && recipe.version < current.version) throw new Error('Stale recipe version');
    const packet = this.encryptRecipe(recipe);
    this.remember(recipe);
    return packet;
  }

  private encryptRecipe(recipe: TeamRecipe): RecipePacket {
    const packet = { team: this.team, epoch: this.#epoch, author: this.member };
    const aad = recipeContext(packet);
    const box = encrypt(recipeKey(this.requireKey(), aad), aad, data(recipe));
    const signed = { ...packet, ...box };
    return packetSchema.parse({ ...signed, signature: sign(null, recipeProof(signed), this.credentials.signing).toString('hex') });
  }

  receive(input: unknown): boolean {
    const packet = packetSchema.parse(input);
    const member = this.#members.get(packet.author);
    if (packet.team !== this.team || packet.epoch !== this.#epoch || !member ||
        !verify(null, recipeProof(packet), publicKey(member.signing, 'ed25519'), Buffer.from(packet.signature, 'hex'))) {
      throw new Error('Invalid team recipe packet');
    }
    const aad = recipeContext(packet);
    const plaintext = decrypt(recipeKey(this.requireKey(), aad), aad, packet);
    const [recipe] = z.tuple([recipeSchema]).parse(JSON.parse(plaintext.toString('utf8')));
    return this.remember(recipe);
  }

  private remember(recipe: TeamRecipe): boolean {
    const current = this.#recipes.get(recipe.id);
    if (current && current.version >= recipe.version) {
      if (current.version === recipe.version && current.content !== recipe.content) throw new Error('Recipe version conflict');
      return false;
    }
    this.#recipes.set(recipe.id, Object.freeze(recipe));
    return true;
  }

  recipes(): readonly Readonly<TeamRecipe>[] {
    this.requireKey();
    return [...this.#recipes.values()];
  }

  async sync(transport: TeamTransport): Promise<void> {
    this.installRoster(await transport.roster(this.team));
    this.requireKey();
    const epoch = this.#epoch;
    const packets = await transport.download(this.team, epoch);
    if (this.#epoch !== epoch) throw new Error('Team epoch changed during sync');
    for (const packet of packets) this.receive(packet);
  }

  async publish(transport: TeamTransport, recipe: TeamRecipe): Promise<void> {
    this.installRoster(await transport.roster(this.team));
    await transport.upload(this.seal(recipe));
  }

  async publishRotation(transport: TeamTransport, input: TeamRoster): Promise<void> {
    const roster = rosterSchema.parse(input);
    if (this.member !== this.#ownerId || roster.epoch !== this.#epoch) throw new Error('Current owner roster required');
    this.installRoster(roster);
    this.requireKey();
    // Sync before changing membership to include the latest recipes from other members.
    await transport.commitRotation(roster, [...this.#recipes.values()].map(recipe => this.encryptRecipe(recipe)));
  }
}
