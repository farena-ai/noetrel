/**
 * 7.17.0: One-Click "Why Did She Say That?" Turn Trace (`turn_traces` table).
 *
 * Compact, owner-only diagnostic snapshot persisted in its own dedicated SQLite table (never
 * mutating `messages.meta`, so `dialogue_epoch` and run provenance stay completely untouched).
 * Shows model, realism scope, intimacy/exclusivity gate, relationship graph edge, recalled
 * memories, People cards, rhythm brief, link/video context, and Discord multi-companion
 * coordination. Owner-only API (`GET /api/messages/:id/trace`); never exposed to members or demo.
 */
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';

export interface TurnTrace {
  model: string;
  scope: string;
  adultOn: boolean;
  intimacy: {
    mode: string;
    tier?: string;
    declined?: boolean;
  };
  relationship?: {
    entity: string;
    trust: number;
    warmth: number;
    respect: number;
    friction: number;
    interactions: number;
    impression: string;
  };
  memories: Array<{ id?: number; kind?: string; preview: string }>;
  people: string[];
  rhythm?: string;
  mediaAndLinks: string[];
  socialBroker?: {
    role: string;
    peers?: string[];
    reaction?: string;
  };
  followUpScheduled?: string;
  capturedAt: string;
}

const TRACE_SCHEMA = defineSchema('turn_traces', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS turn_traces (
      message_id INTEGER PRIMARY KEY,
      trace_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS turn_traces_created ON turn_traces(created_at);
  `);
});

export function compactTurnTrace(t: TurnTrace): TurnTrace {
  return {
    model: String(t.model ?? '').slice(0, 100),
    scope: String(t.scope ?? 'none').slice(0, 32),
    adultOn: Boolean(t.adultOn),
    intimacy: {
      mode: String(t.intimacy?.mode ?? 'owner').slice(0, 24),
      ...(t.intimacy?.tier ? { tier: String(t.intimacy.tier).slice(0, 24) } : {}),
      ...(t.intimacy?.declined ? { declined: true } : {}),
    },
    ...(t.relationship
      ? {
          relationship: {
            entity: String(t.relationship.entity ?? '').slice(0, 60),
            trust: Math.round(Number(t.relationship.trust ?? 0) * 100) / 100,
            warmth: Math.round(Number(t.relationship.warmth ?? 0) * 100) / 100,
            respect: Math.round(Number(t.relationship.respect ?? 0) * 100) / 100,
            friction: Math.round(Number(t.relationship.friction ?? 0) * 100) / 100,
            interactions: Math.max(0, Math.round(Number(t.relationship.interactions ?? 0))),
            impression: String(t.relationship.impression ?? '').slice(0, 180),
          },
        }
      : {}),
    memories: (t.memories ?? []).slice(0, 6).map((m) => ({
      ...(m.id !== undefined ? { id: Number(m.id) } : {}),
      ...(m.kind ? { kind: String(m.kind).slice(0, 24) } : {}),
      preview: String(m.preview ?? '').replace(/\s+/g, ' ').trim().slice(0, 140),
    })),
    people: (t.people ?? []).slice(0, 6).map((p) => String(p).slice(0, 60)),
    ...(t.rhythm ? { rhythm: String(t.rhythm).replace(/\s+/g, ' ').trim().slice(0, 260) } : {}),
    mediaAndLinks: (t.mediaAndLinks ?? []).slice(0, 6).map((x) => String(x).replace(/\s+/g, ' ').trim().slice(0, 160)),
    ...(t.socialBroker
      ? {
          socialBroker: {
            role: String(t.socialBroker.role).slice(0, 24),
            ...(t.socialBroker.peers?.length ? { peers: t.socialBroker.peers.slice(0, 4).map((p) => p.slice(0, 60)) } : {}),
            ...(t.socialBroker.reaction ? { reaction: t.socialBroker.reaction.slice(0, 16) } : {}),
          },
        }
      : {}),
    ...(t.followUpScheduled ? { followUpScheduled: String(t.followUpScheduled).slice(0, 120) } : {}),
    capturedAt: t.capturedAt,
  };
}

export class TurnTraceStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, TRACE_SCHEMA);
  }

  save(messageId: number, trace: TurnTrace): void {
    const compact = compactTurnTrace(trace);
    this.#db
      .prepare('INSERT OR REPLACE INTO turn_traces (message_id, trace_json, created_at) VALUES (?, ?, ?)')
      .run(messageId, JSON.stringify(compact), compact.capturedAt);
    // Keep the table bounded to the latest 2,000 turns per companion.
    this.#db.prepare('DELETE FROM turn_traces WHERE message_id NOT IN (SELECT message_id FROM turn_traces ORDER BY message_id DESC LIMIT 2000)').run();
  }

  get(messageId: number): TurnTrace | null {
    const row = this.#db.prepare('SELECT trace_json FROM turn_traces WHERE message_id = ?').get(messageId) as { trace_json?: string } | undefined;
    if (!row?.trace_json) return null;
    try {
      return JSON.parse(row.trace_json) as TurnTrace;
    } catch {
      return null;
    }
  }

  /** Fast bulk lookup of which message IDs in a page have saved traces (for owner UI `hasTrace`). */
  existingIds(ids: readonly number[]): Set<number> {
    const clean = ids.filter((id) => Number.isInteger(id) && id > 0);
    if (!clean.length) return new Set();
    const placeholders = clean.map(() => '?').join(',');
    const rows = this.#db
      .prepare(`SELECT message_id FROM turn_traces WHERE message_id IN (${placeholders})`)
      .all(...clean) as Array<{ message_id: number }>;
    return new Set(rows.map((r) => Number(r.message_id)));
  }
}

const stores = new WeakMap<DatabaseSync, TurnTraceStore>();
export function turnTraceOf(db: DatabaseSync): TurnTraceStore {
  let s = stores.get(db);
  if (!s) stores.set(db, (s = new TurnTraceStore(db)));
  return s;
}
