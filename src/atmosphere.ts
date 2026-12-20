/**
 * 7.14.0: Rolling Implicit Atmosphere & Subtext Reader (per companion, stored in store.db).
 * - Fast deterministic observer runs on every owner turn (zero latency): catches sudden brevity
 *   drops, energy/punctuation shifts, late-night quietness, playful bursts, and tension carry.
 * - Optional non-blocking async post-turn model pass (`realism.asyncAtmosphere`): runs after the
 *   reply finishes, strictly respects private/local-only gates, never runs on demo/partner/replay.
 */
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';
import type { AppContext } from './chat.ts';
import type { Conversation, StoredMessage } from './store.ts';
import { complete } from './life.ts';
import { privateLocalOn } from './net-guard.ts';
import { onThisComputer } from './private-local.ts';
import { resolveChain } from './chat.ts';
import { stripSpeakerPrefix } from './conversation-flow.ts';

export type AtmosphereWants = 'listen' | 'banter' | 'solve' | 'company' | 'space' | 'neutral';

export interface AtmosphereSnapshot {
  conversationId: string;
  tone: string;
  energy: 'low' | 'steady' | 'high';
  wants: AtmosphereWants;
  hint: string;
  source: 'deterministic' | 'async';
  updatedAt: string;
  expiresAt: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversation_atmosphere (
  conversation_id TEXT PRIMARY KEY,
  tone TEXT NOT NULL,
  energy TEXT NOT NULL,
  wants TEXT NOT NULL,
  hint TEXT NOT NULL,
  source TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
`;

const ATMOSPHERE_SCHEMA = defineSchema('conversation_atmosphere', 1, (db) => {
  db.exec(SCHEMA);
});

const STORES = new WeakMap<DatabaseSync, AtmosphereStore>();

export function atmosphereStoreOf(db: DatabaseSync): AtmosphereStore {
  let st = STORES.get(db);
  if (!st) {
    st = new AtmosphereStore(db);
    STORES.set(db, st);
  }
  return st;
}

type Row = Record<string, string | number | null>;

function toSnapshot(r: Row): AtmosphereSnapshot {
  return {
    conversationId: String(r.conversation_id),
    tone: String(r.tone),
    energy: (r.energy === 'low' || r.energy === 'high' ? r.energy : 'steady'),
    wants: (['listen', 'banter', 'solve', 'company', 'space'].includes(String(r.wants)) ? String(r.wants) : 'neutral') as AtmosphereWants,
    hint: String(r.hint),
    source: r.source === 'async' ? 'async' : 'deterministic',
    updatedAt: String(r.updated_at),
    expiresAt: String(r.expires_at),
  };
}

export class AtmosphereStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, ATMOSPHERE_SCHEMA);
  }

  get(conversationId: string, nowMs: number): AtmosphereSnapshot | undefined {
    const r = this.#db.prepare('SELECT * FROM conversation_atmosphere WHERE conversation_id = ?').get(conversationId) as Row | undefined;
    if (!r) return undefined;
    const snap = toSnapshot(r);
    if (Date.parse(snap.expiresAt) <= nowMs) return undefined;
    return snap;
  }

  save(snap: AtmosphereSnapshot): void {
    this.#db.prepare(
      `INSERT INTO conversation_atmosphere (conversation_id, tone, energy, wants, hint, source, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         tone = excluded.tone,
         energy = excluded.energy,
         wants = excluded.wants,
         hint = excluded.hint,
         source = excluded.source,
         updated_at = excluded.updated_at,
         expires_at = excluded.expires_at`,
    ).run(snap.conversationId, snap.tone, snap.energy, snap.wants, snap.hint, snap.source, snap.updatedAt, snap.expiresAt);
  }

  clear(conversationId: string): void {
    this.#db.prepare('DELETE FROM conversation_atmosphere WHERE conversation_id = ?').run(conversationId);
  }
}

const TTL_MS = 2 * 3_600_000;

/**
 * Deterministic zero-latency implicit signal observer: catches brevity drops, late-night wind-down,
 * playful bursts, or terse low-energy beats that explicit emotion regexes miss.
 */
export function observeDeterministicAtmosphere(
  db: DatabaseSync,
  input: { conversationId: string; recent: readonly StoredMessage[]; userText: string; localHour: number; now: Date; hasHeavyOpenArc?: boolean },
): AtmosphereSnapshot | undefined {
  const text = stripSpeakerPrefix(input.userText);
  if (!text) return undefined;
  const store = atmosphereStoreOf(db);
  const existing = store.get(input.conversationId, input.now.getTime());

  const prevUser = input.recent
    .filter((m) => m.role === 'user' && stripSpeakerPrefix(m.content).length > 0)
    .slice(-6, -1);
  const avgLen = prevUser.length >= 2 ? prevUser.reduce((n, m) => n + stripSpeakerPrefix(m.content).length, 0) / prevUser.length : 0;
  const brevityDrop = avgLen >= 70 && text.length <= Math.max(20, avgLen * 0.3) && !/[!?]/.test(text);
  const playfulBurst = /(?:😂|🤣|😆|\blmao\b|\blol\b|\bhaha+\b|!{2,})/iu.test(text);
  const lateNight = input.localHour >= 23 || input.localHour < 5;
  const trailingOff = /\.{2,}$|…$/.test(text) && text.length <= 100;

  let tone = '';
  let energy: 'low' | 'steady' | 'high' = 'steady';
  let wants: AtmosphereWants = 'neutral';
  let hint = '';

  if (brevityDrop && !playfulBurst) {
    tone = 'quiet-terse';
    energy = 'low';
    wants = 'listen';
    hint = 'Their reply suddenly got much shorter than usual; keep your tone gentle, unhurried, and low-pressure without interrogating them.';
  } else if (trailingOff && input.hasHeavyOpenArc) {
    tone = 'weighed-down';
    energy = 'low';
    wants = 'listen';
    hint = 'They sound a bit weighed down; offer warm, grounded presence without rushing into advice.';
  } else if (playfulBurst) {
    tone = 'playful-upbeat';
    energy = 'high';
    wants = 'banter';
    hint = 'The energy is light and playful right now; match their warmth and wit naturally.';
  } else if (lateNight && text.length <= 120) {
    tone = 'late-night-quiet';
    energy = 'low';
    wants = 'company';
    hint = 'It is late at night; keep the pace calm, cozy, and concise.';
  } else {
    return existing;
  }

  // Keep a fresher async classification if it is still valid and not contradicted by a sharp energy flip.
  if (existing?.source === 'async' && existing.energy === energy) return existing;

  const snap: AtmosphereSnapshot = {
    conversationId: input.conversationId,
    tone,
    energy,
    wants,
    hint,
    source: 'deterministic',
    updatedAt: input.now.toISOString(),
    expiresAt: new Date(input.now.getTime() + TTL_MS).toISOString(),
  };
  store.save(snap);
  return snap;
}

/**
 * Optional non-blocking post-turn model pass to read subtle unspoken subtext for the NEXT turn.
 * Strictly respects private/local-only boundaries and never blocks or fails the active reply.
 */
export async function refreshAtmosphereAsync(app: AppContext, conv: Conversation, recent: readonly StoredMessage[]): Promise<void> {
  if (app.demo || conv.partner || conv.mode !== 'chat') return;
  const mustBeLocal = Boolean(conv.private || privateLocalOn());
  const chain = resolveChain(app, conv, 'quick');
  if (!chain.length) return;
  if (mustBeLocal && !onThisComputer(chain[0].provider.config, chain[0].model)) return;

  const excerpt = recent
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim())
    .slice(-6)
    .map((m) => `${m.role === 'user' ? 'User' : 'Companion'}: ${m.content.replace(/\s+/g, ' ').slice(0, 220)}`)
    .join('\n');
  if (!excerpt) return;

  const prompt = `Read the emotional atmosphere of these recent messages. Return ONLY compact JSON:
{"tone":"2-4 word mood","energy":"low|steady|high","wants":"listen|banter|solve|company|space|neutral","hint":"one concise sentence (<=140 chars) for how the companion should tune her pacing next turn, without mentioning analysis"}
Messages:
${excerpt}`;

  const raw = await complete(app, conv, [{ role: 'user', content: prompt }], 140, 'quick');
  const m = /\{[\s\S]*\}/.exec(raw);
  if (!m) return;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(m[0]) as Record<string, unknown>;
  } catch {
    return;
  }
  const hint = typeof parsed.hint === 'string' ? parsed.hint.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
  if (!hint || /\b(?:as an ai|language model)\b/i.test(hint)) return;
  const energy = parsed.energy === 'low' || parsed.energy === 'high' ? parsed.energy : 'steady';
  const wants = (['listen', 'banter', 'solve', 'company', 'space'].includes(String(parsed.wants)) ? String(parsed.wants) : 'neutral') as AtmosphereWants;
  const tone = typeof parsed.tone === 'string' ? parsed.tone.trim().slice(0, 40) : 'steady';
  const now = app.now();
  atmosphereStoreOf(app.store.db).save({
    conversationId: conv.id,
    tone,
    energy,
    wants,
    hint,
    source: 'async',
    updatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + TTL_MS).toISOString(),
  });
}

export function atmosphereCue(snap: AtmosphereSnapshot | undefined): string | undefined {
  if (!snap?.hint) return undefined;
  return snap.hint;
}
