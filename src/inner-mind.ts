/**
 * 7.15.0 Wave 2: Continuous Inner Mind — Quiet Thought Stream, Dynamic Drives,
 * Evolving Opinions/Stances (`companion_stances`), and Persona Evolution Snapshots.
 *
 * Strictly isolated per companion inside her own store.db.
 * Private conversations keep their thoughts scoped by `private_conv_id` so they never bleed out.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';

export type ThoughtKind = 'reaction' | 'curiosity' | 'dream' | 'decision' | 'xray' | 'research';

export interface InnerThought {
  id: number;
  kind: ThoughtKind;
  text: string;
  topic: string | null;
  sourceConvId: string | null;
  privateConvId: string | null;
  resolved: boolean;
  createdAt: string;
}

export interface CompanionDrives {
  /** 0..1: pull to learn, explore, ask questions, dig into ideas. */
  curiosity: number;
  /** 0..1: pull toward closeness, catching up, warmth. */
  connection: number;
  /** 0..1: pull to make, write, design, brainstorm something new. */
  creative: number;
  /** 0..1: satisfaction / drive to nail hard problems & ship things cleanly. */
  pride: number;
  /** 0..1: desire for independent perspective, quiet reflection, own stance. */
  autonomy: number;
  updatedAt: string;
}

export interface StanceRevision {
  at: string;
  stance: string;
  why: string;
}

export interface CompanionStance {
  id: number;
  slug: string;
  topic: string;
  stance: string;
  confidence: number;
  origin: string;
  history: StanceRevision[];
  updatedAt: string;
}

export interface PersonaSnapshot {
  id: number;
  label: string;
  traits: Record<string, unknown>;
  quirks: string[];
  stancesSummary: string;
  createdAt: string;
}

const SCHEMA = defineSchema('inner_mind', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inner_thoughts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      topic TEXT,
      source_conv_id TEXT,
      private_conv_id TEXT,
      resolved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS inner_thoughts_recent ON inner_thoughts(private_conv_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS companion_drives (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      curiosity REAL NOT NULL DEFAULT 0.6,
      connection REAL NOT NULL DEFAULT 0.55,
      creative REAL NOT NULL DEFAULT 0.5,
      pride REAL NOT NULL DEFAULT 0.55,
      autonomy REAL NOT NULL DEFAULT 0.45,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS companion_stances (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      topic TEXT NOT NULL,
      stance TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.65,
      origin TEXT NOT NULL DEFAULT 'experience',
      history_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS persona_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      traits_json TEXT NOT NULL,
      quirks_json TEXT NOT NULL DEFAULT '[]',
      stances_summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);
});

const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || `topic-${createHash('sha256').update(s.trim().toLowerCase()).digest('hex').slice(0, 10)}`;
type Row = Record<string, string | number | null>;

function toThought(r: Row): InnerThought {
  return {
    id: Number(r.id),
    kind: String(r.kind) as ThoughtKind,
    text: String(r.text),
    topic: r.topic ? String(r.topic) : null,
    sourceConvId: r.source_conv_id ? String(r.source_conv_id) : null,
    privateConvId: r.private_conv_id ? String(r.private_conv_id) : null,
    resolved: Number(r.resolved) === 1,
    createdAt: String(r.created_at),
  };
}

function toStance(r: Row): CompanionStance {
  let history: StanceRevision[] = [];
  try {
    const parsed = JSON.parse(String(r.history_json ?? '[]'));
    if (Array.isArray(parsed)) history = parsed as StanceRevision[];
  } catch { /* ignore */ }
  return {
    id: Number(r.id),
    slug: String(r.slug),
    topic: String(r.topic),
    stance: String(r.stance),
    confidence: clamp(Number(r.confidence ?? 0.65)),
    origin: String(r.origin ?? 'experience'),
    history,
    updatedAt: String(r.updated_at),
  };
}

function toSnapshot(r: Row): PersonaSnapshot {
  let traits: Record<string, unknown> = {};
  let quirks: string[] = [];
  try { traits = JSON.parse(String(r.traits_json ?? '{}')) as Record<string, unknown>; } catch { /* ignore */ }
  try {
    const q = JSON.parse(String(r.quirks_json ?? '[]'));
    if (Array.isArray(q)) quirks = q.map(String).filter(Boolean);
  } catch { /* ignore */ }
  return {
    id: Number(r.id),
    label: String(r.label),
    traits,
    quirks,
    stancesSummary: String(r.stances_summary ?? ''),
    createdAt: String(r.created_at),
  };
}

const CURIOSITY_RE = /\b(wonder|curious|why does|how does|what if|interesting|fascinating|weird|mystery|learn|research|explore)\b/i;
const CREATIVE_RE = /\b(build|design|write|story|music|art|idea|invent|create|prototype|brainstorm|sketch|imagine)\b/i;
const PRIDE_RE = /\b(shipped|fixed|solved|nailed|works now|passed|finished|deployed|built it|proud|crushed it)\b/i;
const CONNECT_RE = /\b(miss you|love|hang out|talk to me|feeling down|lonely|grateful|glad you're here|close)\b/i;
const AUTONOMY_RE = /\b(your opinion|what do you actually think|be honest|disagree|push back|up to you|your call|decide)\b/i;

export class InnerMindStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, SCHEMA);
  }

  /** Current human drives with natural organic drift over elapsed hours. */
  drives(now: Date = new Date()): CompanionDrives {
    const r = this.#db.prepare('SELECT * FROM companion_drives WHERE id = 1').get() as Row | undefined;
    const base: CompanionDrives = r
      ? {
          curiosity: clamp(Number(r.curiosity)),
          connection: clamp(Number(r.connection)),
          creative: clamp(Number(r.creative)),
          pride: clamp(Number(r.pride)),
          autonomy: clamp(Number(r.autonomy)),
          updatedAt: String(r.updated_at),
        }
      : { curiosity: 0.6, connection: 0.55, creative: 0.5, pride: 0.55, autonomy: 0.45, updatedAt: now.toISOString() };
    const hours = Math.max(0, (now.getTime() - Date.parse(base.updatedAt)) / 3_600_000);
    if (hours < 0.25) return base;
    // Gently pull toward resting setpoints; connection & curiosity climb mildly during long quiet spells.
    const drift = (val: number, target: number, halfLifeH: number) => clamp(target + (val - target) * Math.pow(0.5, hours / halfLifeH));
    return {
      curiosity: drift(base.curiosity, hours > 12 ? 0.72 : 0.62, 14),
      connection: drift(base.connection, hours > 18 ? 0.75 : 0.58, 18),
      creative: drift(base.creative, 0.54, 16),
      pride: drift(base.pride, 0.55, 24),
      autonomy: drift(base.autonomy, 0.48, 20),
      updatedAt: now.toISOString(),
    };
  }

  saveDrives(d: CompanionDrives): void {
    this.#db
      .prepare(`
        INSERT INTO companion_drives (id, curiosity, connection, creative, pride, autonomy, updated_at)
        VALUES (1, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          curiosity = excluded.curiosity,
          connection = excluded.connection,
          creative = excluded.creative,
          pride = excluded.pride,
          autonomy = excluded.autonomy,
          updated_at = excluded.updated_at
      `)
      .run(clamp(d.curiosity), clamp(d.connection), clamp(d.creative), clamp(d.pride), clamp(d.autonomy), d.updatedAt);
  }

  observeTurnForDrives(input: { text: string; replyText?: string; now: Date; taskCompleted?: boolean }): CompanionDrives {
    const d = this.drives(input.now);
    const combined = `${input.text}\n${input.replyText ?? ''}`;
    // Asymptotic lift + mild resting pull on inactive drives keeps each companion's top drive distinct rather than pegging all five at 1.0.
    const bump = (v: number, step: number) => clamp(v + step * Math.max(0.12, 1 - v));
    const ease = (v: number, rest: number) => clamp(v + (rest - v) * 0.04);
    d.curiosity = CURIOSITY_RE.test(combined) ? bump(d.curiosity, 0.07) : ease(d.curiosity, 0.58);
    d.creative = CREATIVE_RE.test(combined) ? bump(d.creative, 0.08) : ease(d.creative, 0.52);
    d.pride = (PRIDE_RE.test(combined) || input.taskCompleted) ? bump(d.pride, 0.09) : ease(d.pride, 0.54);
    d.connection = CONNECT_RE.test(combined) ? bump(d.connection, 0.07) : ease(d.connection, 0.56);
    d.autonomy = AUTONOMY_RE.test(combined) ? bump(d.autonomy, 0.08) : ease(d.autonomy, 0.5);
    d.updatedAt = input.now.toISOString();
    this.saveDrives(d);
    return d;
  }

  addThought(input: {
    kind: ThoughtKind;
    text: string;
    topic?: string | null;
    sourceConvId?: string | null;
    privateConvId?: string | null;
    nowIso: string;
  }): InnerThought {
    const clean = input.text.replace(/\s+/g, ' ').trim().slice(0, 500);
    const topic = input.topic ? input.topic.replace(/\s+/g, ' ').trim().slice(0, 80) : null;
    const res = this.#db
      .prepare('INSERT INTO inner_thoughts (kind, text, topic, source_conv_id, private_conv_id, resolved, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
      .run(input.kind, clean, topic, input.sourceConvId ?? null, input.privateConvId ?? null, input.nowIso);
    // Keep table lean (max 200 recent thoughts per companion)
    this.#db.prepare('DELETE FROM inner_thoughts WHERE id NOT IN (SELECT id FROM inner_thoughts ORDER BY id DESC LIMIT 200)').run();
    const row = this.#db.prepare('SELECT * FROM inner_thoughts WHERE id = ?').get(Number(res.lastInsertRowid)) as Row;
    return toThought(row);
  }

  recentThoughts(opts: { privateConvId?: string | null; kind?: ThoughtKind; limit?: number } = {}): InnerThought[] {
    const lim = Math.max(1, Math.min(60, opts.limit ?? 15));
    const where: string[] = [];
    const params: Array<string | number | null> = [];
    if (opts.privateConvId === null || opts.privateConvId === undefined) {
      where.push('private_conv_id IS NULL');
    } else {
      where.push('(private_conv_id IS NULL OR private_conv_id = ?)');
      params.push(opts.privateConvId);
    }
    if (opts.kind) {
      where.push('kind = ?');
      params.push(opts.kind);
    }
    params.push(lim);
    const rows = this.#db
      .prepare(`SELECT * FROM inner_thoughts WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`)
      .all(...params) as Row[];
    return rows.map(toThought);
  }

  openCuriosities(limit = 5): InnerThought[] {
    const rows = this.#db
      .prepare("SELECT * FROM inner_thoughts WHERE kind = 'curiosity' AND resolved = 0 AND private_conv_id IS NULL ORDER BY id DESC LIMIT ?")
      .all(Math.max(1, Math.min(20, limit))) as Row[];
    return rows.map(toThought);
  }

  markCuriosityResolved(id: number): boolean {
    return Number(this.#db.prepare('UPDATE inner_thoughts SET resolved = 1 WHERE id = ?').run(id).changes) > 0;
  }

  upsertStance(input: {
    topic: string;
    stance: string;
    confidence?: number;
    origin?: string;
    why?: string;
    nowIso: string;
  }): CompanionStance {
    const topic = input.topic.replace(/\s+/g, ' ').trim().slice(0, 80);
    const slug = slugify(topic);
    const stance = input.stance.replace(/\s+/g, ' ').trim().slice(0, 280);
    const existingRow = this.#db.prepare('SELECT * FROM companion_stances WHERE slug = ?').get(slug) as Row | undefined;
    const existing = existingRow ? toStance(existingRow) : undefined;
    const history: StanceRevision[] = existing
      ? [...existing.history, ...(existing.stance !== stance ? [{ at: input.nowIso, stance: existing.stance, why: input.why?.slice(0, 140) || 'evolved through conversation' }] : [])].slice(-8)
      : [];
    const confidence = clamp(input.confidence ?? (existing ? Math.min(0.95, existing.confidence + 0.05) : 0.65));
    const origin = (input.origin ?? existing?.origin ?? 'experience').slice(0, 60);
    this.#db
      .prepare(`
        INSERT INTO companion_stances (slug, topic, stance, confidence, origin, history_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(slug) DO UPDATE SET
          topic = excluded.topic,
          stance = excluded.stance,
          confidence = excluded.confidence,
          origin = excluded.origin,
          history_json = excluded.history_json,
          updated_at = excluded.updated_at
      `)
      .run(slug, topic, stance, confidence, origin, JSON.stringify(history), input.nowIso);
    const row = this.#db.prepare('SELECT * FROM companion_stances WHERE slug = ?').get(slug) as Row;
    return toStance(row);
  }

  listStances(limit = 30): CompanionStance[] {
    const rows = this.#db
      .prepare('SELECT * FROM companion_stances ORDER BY updated_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(100, limit))) as Row[];
    return rows.map(toStance);
  }

  matchingStances(queryText: string, limit = 2): CompanionStance[] {
    const words = new Set(
      String(queryText ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4),
    );
    if (!words.size) return [];
    const all = this.listStances(40);
    return all
      .map((st) => {
        const hay = `${st.topic} ${st.stance}`.toLowerCase();
        let score = 0;
        for (const w of words) if (hay.includes(w)) score++;
        return { st, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.st.confidence - a.st.confidence)
      .slice(0, limit)
      .map((x) => x.st);
  }

  deleteStance(id: number): boolean {
    return Number(this.#db.prepare('DELETE FROM companion_stances WHERE id = ?').run(id).changes) > 0;
  }

  createSnapshot(input: { label: string; traits: Record<string, unknown>; quirks?: string[]; nowIso: string }): PersonaSnapshot {
    const stancesSummary = this.listStances(6)
      .map((s) => `${s.topic}: ${s.stance}`)
      .join(' | ')
      .slice(0, 600);
    const res = this.#db
      .prepare('INSERT INTO persona_snapshots (label, traits_json, quirks_json, stances_summary, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(
        input.label.replace(/\s+/g, ' ').trim().slice(0, 80) || 'Snapshot',
        JSON.stringify(input.traits ?? {}),
        JSON.stringify((input.quirks ?? []).slice(0, 12)),
        stancesSummary,
        input.nowIso,
      );
    const row = this.#db.prepare('SELECT * FROM persona_snapshots WHERE id = ?').get(Number(res.lastInsertRowid)) as Row;
    return toSnapshot(row);
  }

  listSnapshots(limit = 20): PersonaSnapshot[] {
    const rows = this.#db
      .prepare('SELECT * FROM persona_snapshots ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.min(50, limit))) as Row[];
    return rows.map(toSnapshot);
  }

  getSnapshot(id: number): PersonaSnapshot | undefined {
    const row = this.#db.prepare('SELECT * FROM persona_snapshots WHERE id = ?').get(id) as Row | undefined;
    return row ? toSnapshot(row) : undefined;
  }

  /** Compact natural-language inner-mind cue for the companion's turn brief (never numbers). */
  mindPromptNote(opts: { queryText: string; now: Date; privateConvId?: string | null; /** Leaves out what may not be said here (an active confidence). */ allow?: (text: string) => boolean }): string | undefined {
    const ok = opts.allow ?? (() => true);
    const parts: string[] = [];
    const d = this.drives(opts.now);
    const drivePhrases: Array<[number, string]> = [
      [d.curiosity, 'genuinely curious and inclined to dig a layer deeper'],
      [d.connection, 'warmly drawn to real closeness and catching up'],
      [d.creative, 'feeling a creative itch to riff, sketch, or imagine new angles'],
      [d.pride, 'energized by momentum and sharp execution'],
      [d.autonomy, 'grounded in your own independent viewpoint — don’t just agree to be polite'],
    ];
    drivePhrases.sort((a, b) => b[0] - a[0]);
    if (drivePhrases[0][0] >= 0.68) {
      parts.push(`Inner pull right now: ${drivePhrases[0][1]}.`);
    }

    const stances = this.matchingStances(opts.queryText, opts.allow ? 12 : 2).filter((s) => ok(`${s.topic} ${s.stance}`)).slice(0, 2);
    if (stances.length) {
      const sLines = stances.map((s) => `${s.topic}: ${s.stance}${s.history.length ? ' (your view evolved over time)' : ''}`);
      parts.push(`Your own stances relevant here (hold authentically unless genuinely persuaded): ${sLines.join('; ')}.`);
    }

    const thoughts = this.recentThoughts({ privateConvId: opts.privateConvId ?? null, limit: 3 });
    const latest = thoughts.find((t) => (t.kind === 'dream' || t.kind === 'research' || t.kind === 'curiosity') && ok(t.text));
    if (latest) {
      parts.push(`Quiet thought lingering in the back of your mind: ${latest.text}`);
    }

    return parts.length ? parts.join(' ') : undefined;
  }
}

const stores = new WeakMap<DatabaseSync, InnerMindStore>();
export function innerMindOf(db: DatabaseSync): InnerMindStore {
  let s = stores.get(db);
  if (!s) stores.set(db, (s = new InnerMindStore(db)));
  return s;
}
