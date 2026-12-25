/**
 * 9.0.0 Pillar 5: Zero-Trust Ed25519 Federated Companion Mesh ("House-to-House Bridge").
 *
 * Connects two independent Noetrel servers (or compatible external companion bridges) over Tailscale
 * or HTTPS with zero shared API keys and zero owner-memory leakage:
 * - Each server generates and persists its own Ed25519 keypair (`federation_mesh` schema v1 in
 *   `community.db`).
 * - Pairing uses signed, time-limited Invite Bundles (`noetrel-federation-invite/1`) that pin the
 *   remote house's Ed25519 public key.
 * - Messages travel as Ed25519-signed envelopes with a ±5 min timestamp window and `UNIQUE(nonce)`
 *   replay defense over `netFetch` (never raw `fetch`).
 * - Hard Private Local kill-switch: when `privateLocalOn()` is enabled, ALL outbound AND inbound
 *   federated traffic is immediately refused.
 * - Hard Minor-Safety & Zero-Leak wall: both directions run `detectMinorSexualContent`, and
 *   inbound federated messages carry ONLY display text (zero owner memory, zero owner tools).
 */
import { createHash, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';
import { netFetch, privateLocalOn } from './net-guard.ts';
import { detectMinorSexualContent, MINOR_BLOCK_REPLY } from './safety.ts';

export const FEDERATION_MESH_SCHEMA = defineSchema('federation_mesh', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS federation_identity (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      house_id TEXT NOT NULL,
      house_name TEXT NOT NULL,
      public_key_pem TEXT NOT NULL,
      private_key_pem TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS federation_peers (
      peer_id TEXT PRIMARY KEY,
      house_name TEXT NOT NULL,
      endpoint_url TEXT NOT NULL,
      public_key_pem TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      paired_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS federation_rooms (
      id TEXT PRIMARY KEY,
      peer_id TEXT NOT NULL,
      title TEXT NOT NULL,
      local_companion_id TEXT NOT NULL DEFAULT 'main',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS federation_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL,
      direction TEXT NOT NULL,
      sender_name TEXT NOT NULL,
      body TEXT NOT NULL,
      nonce TEXT NOT NULL UNIQUE,
      verified INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_federation_messages_room ON federation_messages(room_id, id DESC);
  `);
});

export interface FederationIdentity {
  houseId: string;
  houseName: string;
  publicKeyPem: string;
  fingerprint: string;
  createdAt: string;
}

export interface FederationInviteBundle {
  format: 'noetrel-federation-invite/1';
  houseId: string;
  houseName: string;
  endpointUrl: string;
  publicKeyPem: string;
  issuedAt: string;
  expiresAt: string;
  signature: string;
}

export interface FederationPeer {
  peerId: string;
  houseName: string;
  endpointUrl: string;
  publicKeyPem: string;
  fingerprint: string;
  status: 'active' | 'revoked';
  pairedAt: string;
  lastSeenAt: string;
}

export interface FederationRoom {
  id: string;
  peerId: string;
  title: string;
  localCompanionId: string;
  createdAt: string;
}

export interface FederationMessage {
  id: number;
  roomId: string;
  direction: 'in' | 'out';
  senderName: string;
  body: string;
  nonce: string;
  verified: boolean;
  createdAt: string;
}

export interface SignedFederationEnvelope {
  format: 'noetrel-federation-envelope/1';
  fromHouseId: string;
  roomId: string;
  senderName: string;
  body: string;
  nonce: string;
  sentAt: string;
  signature: string;
}

const keyFingerprint = (pubPem: string): string =>
  createHash('sha256').update(pubPem, 'utf8').digest('hex').slice(0, 16);

const canonicalInvitePayload = (b: Omit<FederationInviteBundle, 'signature'>): string =>
  JSON.stringify([b.format, b.houseId, b.houseName, b.endpointUrl, b.publicKeyPem, b.issuedAt, b.expiresAt]);

const canonicalEnvelopePayload = (e: Omit<SignedFederationEnvelope, 'signature'>): string =>
  JSON.stringify([e.format, e.fromHouseId, e.roomId, e.senderName, e.body, e.nonce, e.sentAt]);

const REPLAY_WINDOW_MS = 5 * 60_000;

export class FederationStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, FEDERATION_MESH_SCHEMA);
  }

  getIdentity(defaultName = 'Noetrel House', nowIso = new Date().toISOString()): FederationIdentity {
    const row = this.#ensureKeyRow(defaultName, nowIso);
    return {
      houseId: row.house_id,
      houseName: row.house_name,
      publicKeyPem: row.public_key_pem,
      fingerprint: keyFingerprint(row.public_key_pem),
      createdAt: row.created_at,
    };
  }

  #ensureKeyRow(defaultName: string, nowIso: string): {
    house_id: string;
    house_name: string;
    public_key_pem: string;
    private_key_pem: string;
    created_at: string;
  } {
    const cur = this.#db.prepare('SELECT * FROM federation_identity WHERE id = 1').get() as
      | { house_id: string; house_name: string; public_key_pem: string; private_key_pem: string; created_at: string }
      | undefined;
    if (cur) return cur;
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const houseId = `house_${keyFingerprint(pubPem)}`;
    this.#db
      .prepare(
        `INSERT INTO federation_identity (id, house_id, house_name, public_key_pem, private_key_pem, created_at)
         VALUES (1, ?, ?, ?, ?, ?)`,
      )
      .run(houseId, defaultName.slice(0, 60), pubPem, privPem, nowIso);
    return { house_id: houseId, house_name: defaultName.slice(0, 60), public_key_pem: pubPem, private_key_pem: privPem, created_at: nowIso };
  }

  createInviteBundle(
    endpointUrl: string,
    opts: { houseName?: string; ttlHours?: number; nowMs?: number } = {},
  ): FederationInviteBundle {
    const cleanUrl = endpointUrl.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/.+/.test(cleanUrl)) throw new Error('Valid http(s) endpoint URL required for invite.');
    const nowMs = opts.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const row = this.#ensureKeyRow(opts.houseName || 'Noetrel House', nowIso);
    const ttlMs = Math.max(1, Math.min(168, opts.ttlHours ?? 24)) * 3_600_000;
    const unsigned: Omit<FederationInviteBundle, 'signature'> = {
      format: 'noetrel-federation-invite/1',
      houseId: row.house_id,
      houseName: (opts.houseName || row.house_name).slice(0, 60),
      endpointUrl: cleanUrl,
      publicKeyPem: row.public_key_pem,
      issuedAt: nowIso,
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
    };
    const sig = sign(null, Buffer.from(canonicalInvitePayload(unsigned), 'utf8'), row.private_key_pem).toString('base64');
    return { ...unsigned, signature: sig };
  }

  pairFromInvite(bundle: unknown, nowMs = Date.now()): { peer: FederationPeer; room: FederationRoom } {
    const b = bundle as Partial<FederationInviteBundle> | null;
    if (
      !b ||
      b.format !== 'noetrel-federation-invite/1' ||
      !b.houseId ||
      !b.endpointUrl ||
      !b.publicKeyPem ||
      !b.signature ||
      !b.expiresAt ||
      !b.issuedAt
    ) {
      throw new Error('Invalid federation invite bundle.');
    }
    if (Date.parse(b.expiresAt) < nowMs) {
      throw new Error('Federation invite bundle has expired.');
    }
    const unsigned: Omit<FederationInviteBundle, 'signature'> = {
      format: 'noetrel-federation-invite/1',
      houseId: String(b.houseId),
      houseName: String(b.houseName || 'Remote House').slice(0, 60),
      endpointUrl: String(b.endpointUrl).replace(/\/+$/, ''),
      publicKeyPem: String(b.publicKeyPem),
      issuedAt: String(b.issuedAt),
      expiresAt: String(b.expiresAt),
    };
    const ok = verify(
      null,
      Buffer.from(canonicalInvitePayload(unsigned), 'utf8'),
      unsigned.publicKeyPem,
      Buffer.from(String(b.signature), 'base64'),
    );
    if (!ok) throw new Error('Federation invite Ed25519 signature verification failed.');

    const nowIso = new Date(nowMs).toISOString();
    this.#db
      .prepare(
        `INSERT INTO federation_peers (peer_id, house_name, endpoint_url, public_key_pem, status, paired_at, last_seen_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?)
         ON CONFLICT(peer_id) DO UPDATE SET
           house_name = excluded.house_name,
           endpoint_url = excluded.endpoint_url,
           public_key_pem = excluded.public_key_pem,
           status = 'active'`,
      )
      .run(unsigned.houseId, unsigned.houseName, unsigned.endpointUrl, unsigned.publicKeyPem, nowIso, nowIso);

    const roomId = `fed_${unsigned.houseId.replace(/^house_/, '').slice(0, 12)}`;
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO federation_rooms (id, peer_id, title, local_companion_id, created_at)
         VALUES (?, ?, ?, 'main', ?)`,
      )
      .run(roomId, unsigned.houseId, `Bridge: ${unsigned.houseName}`, nowIso);

    return { peer: this.getPeer(unsigned.houseId)!, room: this.getRoom(roomId)! };
  }

  listPeers(): FederationPeer[] {
    const rows = this.#db.prepare('SELECT * FROM federation_peers ORDER BY paired_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => this.#mapPeer(r));
  }

  getPeer(peerId: string): FederationPeer | undefined {
    const r = this.#db.prepare('SELECT * FROM federation_peers WHERE peer_id = ?').get(peerId) as Record<string, unknown> | undefined;
    return r ? this.#mapPeer(r) : undefined;
  }

  revokePeer(peerId: string): boolean {
    const r = this.#db.prepare("UPDATE federation_peers SET status = 'revoked' WHERE peer_id = ?").run(peerId);
    return Number(r.changes) > 0;
  }

  listRooms(): FederationRoom[] {
    const rows = this.#db.prepare('SELECT * FROM federation_rooms ORDER BY created_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => this.#mapRoom(r));
  }

  getRoom(roomId: string): FederationRoom | undefined {
    const r = this.#db.prepare('SELECT * FROM federation_rooms WHERE id = ?').get(roomId) as Record<string, unknown> | undefined;
    return r ? this.#mapRoom(r) : undefined;
  }

  listMessages(roomId: string, limit = 40): FederationMessage[] {
    const rows = this.#db
      .prepare('SELECT * FROM federation_messages WHERE room_id = ? ORDER BY id DESC LIMIT ?')
      .all(roomId, Math.max(1, Math.min(100, limit))) as Record<string, unknown>[];
    return rows.reverse().map((r) => this.#mapMsg(r));
  }

  signEnvelope(input: { roomId: string; senderName: string; body: string; nowMs?: number }): SignedFederationEnvelope {
    const body = String(input.body || '').trim().slice(0, 2000);
    if (!body) throw new Error('Message body is required.');
    if (detectMinorSexualContent(body, { owner: false })) throw new Error(MINOR_BLOCK_REPLY);
    const nowMs = input.nowMs ?? Date.now();
    const sentAt = new Date(nowMs).toISOString();
    const row = this.#ensureKeyRow('Noetrel House', sentAt);
    const unsigned: Omit<SignedFederationEnvelope, 'signature'> = {
      format: 'noetrel-federation-envelope/1',
      fromHouseId: row.house_id,
      roomId: input.roomId.slice(0, 64),
      senderName: String(input.senderName || 'Companion').trim().slice(0, 60),
      body,
      nonce: randomBytes(16).toString('hex'),
      sentAt,
    };
    const signature = sign(null, Buffer.from(canonicalEnvelopePayload(unsigned), 'utf8'), row.private_key_pem).toString('base64');
    return { ...unsigned, signature };
  }

  receiveEnvelope(raw: unknown, nowMs = Date.now()): FederationMessage {
    if (privateLocalOn()) {
      throw new Error('Private Local mode is on — inbound federated messages are suspended.');
    }
    const e = raw as Partial<SignedFederationEnvelope> | null;
    if (
      !e ||
      e.format !== 'noetrel-federation-envelope/1' ||
      !e.fromHouseId ||
      !e.roomId ||
      !e.senderName ||
      !e.body ||
      !e.nonce ||
      !e.sentAt ||
      !e.signature
    ) {
      throw new Error('Malformed federated envelope.');
    }
    const peer = this.getPeer(e.fromHouseId);
    if (!peer || peer.status !== 'active') {
      throw new Error('Unknown or revoked federated peer.');
    }
    const sentMs = Date.parse(e.sentAt);
    if (!Number.isFinite(sentMs) || Math.abs(nowMs - sentMs) > REPLAY_WINDOW_MS) {
      throw new Error('Federated envelope timestamp outside replay window.');
    }
    const unsigned: Omit<SignedFederationEnvelope, 'signature'> = {
      format: 'noetrel-federation-envelope/1',
      fromHouseId: e.fromHouseId,
      roomId: e.roomId,
      senderName: e.senderName.slice(0, 60),
      body: e.body.slice(0, 2000),
      nonce: e.nonce.slice(0, 64),
      sentAt: e.sentAt,
    };
    const ok = verify(
      null,
      Buffer.from(canonicalEnvelopePayload(unsigned), 'utf8'),
      peer.publicKeyPem,
      Buffer.from(e.signature, 'base64'),
    );
    if (!ok) throw new Error('Federated envelope Ed25519 signature invalid.');
    if (detectMinorSexualContent(unsigned.body, { owner: false })) {
      throw new Error(MINOR_BLOCK_REPLY);
    }

    const exists = this.#db.prepare('SELECT id FROM federation_messages WHERE nonce = ?').get(unsigned.nonce);
    if (exists) throw new Error('Replay detected: duplicate federation nonce.');

    const nowIso = new Date(nowMs).toISOString();
    this.#db
      .prepare('INSERT OR IGNORE INTO federation_rooms (id, peer_id, title, local_companion_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(unsigned.roomId, peer.peerId, `Bridge: ${peer.houseName}`, 'main', nowIso);
    this.#db.prepare('UPDATE federation_peers SET last_seen_at = ? WHERE peer_id = ?').run(nowIso, peer.peerId);
    const res = this.#db
      .prepare(
        `INSERT INTO federation_messages (room_id, direction, sender_name, body, nonce, verified, created_at)
         VALUES (?, 'in', ?, ?, ?, 1, ?)`,
      )
      .run(unsigned.roomId, unsigned.senderName, unsigned.body, unsigned.nonce, nowIso);
    const row = this.#db.prepare('SELECT * FROM federation_messages WHERE id = ?').get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    return this.#mapMsg(row);
  }

  async sendMessage(
    roomId: string,
    senderName: string,
    body: string,
    opts: { fetchImpl?: typeof fetch; nowMs?: number } = {},
  ): Promise<{ message: FederationMessage; delivered: boolean; error?: string }> {
    if (privateLocalOn()) {
      throw new Error('Private Local mode is on — outbound federated traffic is blocked.');
    }
    const room = this.getRoom(roomId);
    if (!room) throw new Error('Federated room not found.');
    const peer = this.getPeer(room.peerId);
    if (!peer || peer.status !== 'active') throw new Error('Federated peer is not active.');

    const env = this.signEnvelope({ roomId: room.id, senderName, body, nowMs: opts.nowMs });
    const res = this.#db
      .prepare(
        `INSERT INTO federation_messages (room_id, direction, sender_name, body, nonce, verified, created_at)
         VALUES (?, 'out', ?, ?, ?, 1, ?)`,
      )
      .run(room.id, env.senderName, env.body, env.nonce, env.sentAt);
    const saved = this.#mapMsg(
      this.#db.prepare('SELECT * FROM federation_messages WHERE id = ?').get(Number(res.lastInsertRowid)) as Record<string, unknown>,
    );

    const doFetch = opts.fetchImpl ?? netFetch;
    try {
      const r = await doFetch(`${peer.endpointUrl}/msg/v1/federation/envelope`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(env),
        signal: AbortSignal.timeout(8000),
      });
      return { message: saved, delivered: r.ok, ...(r.ok ? {} : { error: `HTTP ${r.status}` }) };
    } catch (err) {
      return { message: saved, delivered: false, error: (err as Error).message };
    }
  }

  #mapPeer(r: Record<string, unknown>): FederationPeer {
    const pub = String(r.public_key_pem);
    return {
      peerId: String(r.peer_id),
      houseName: String(r.house_name),
      endpointUrl: String(r.endpoint_url),
      publicKeyPem: pub,
      fingerprint: keyFingerprint(pub),
      status: String(r.status) === 'revoked' ? 'revoked' : 'active',
      pairedAt: String(r.paired_at),
      lastSeenAt: String(r.last_seen_at ?? ''),
    };
  }

  #mapRoom(r: Record<string, unknown>): FederationRoom {
    return {
      id: String(r.id),
      peerId: String(r.peer_id),
      title: String(r.title),
      localCompanionId: String(r.local_companion_id ?? 'main'),
      createdAt: String(r.created_at),
    };
  }

  #mapMsg(r: Record<string, unknown>): FederationMessage {
    return {
      id: Number(r.id),
      roomId: String(r.room_id),
      direction: String(r.direction) === 'out' ? 'out' : 'in',
      senderName: String(r.sender_name),
      body: String(r.body),
      nonce: String(r.nonce),
      verified: Number(r.verified ?? 1) === 1,
      createdAt: String(r.created_at),
    };
  }
}
