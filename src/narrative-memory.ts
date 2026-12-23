/**
 * 7.14.0: Narrative & associative memory per companion (all tables live in the companion's own
 * store.db, strictly isolated per agent, per personal/work space, and per private conversation):
 * - Salience & emotion inference for newly saved memories
 * - Living Story Arcs (`story_arcs`): open → updated → resolved multi-day life threads
 * - Shared Lore & Inside Jokes (`shared_lore`): callbacks/nicknames/stances with cooldown
 * - Cross-Channel Working Mind (`working_mind`): lightweight top-of-mind strip across channels
 */
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';
import type { Memory, MemoryKind, MemoryStore } from './memory.ts';
import { queryWords } from './memory-rank.ts';

export type MemoryEmotion = 'warm' | 'joy' | 'heavy' | 'proud' | 'anxious' | 'funny';
export type ArcStatus = 'open' | 'resolved' | 'dormant';
export type LoreKind = 'joke' | 'nickname' | 'callback' | 'stance';

export interface StoryArcUpdate {
  day: string;
  text: string;
}

export interface StoryArc {
  id: number;
  slug: string;
  title: string;
  status: ArcStatus;
  summary: string;
  updates: StoryArcUpdate[];
  entities: string[];
  salience: number;
  space: 'personal' | 'work';
  privateConvId: string | null;
  lastAskedAt: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface SharedLore {
  id: number;
  kind: LoreKind;
  content: string;
  triggers: string[];
  cooldownDays: number;
  lastUsedAt: string | null;
  useCount: number;
  privateConvId: string | null;
  createdAt: string;
}

export interface WorkingBeat {
  id: number;
  channel: string;
  conversationId: string;
  space: 'personal' | 'work' | 'social';
  summary: string;
  createdAt: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS story_arcs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  summary TEXT NOT NULL,
  updates_json TEXT NOT NULL DEFAULT '[]',
  entities_json TEXT NOT NULL DEFAULT '[]',
  salience INTEGER NOT NULL DEFAULT 3,
  space TEXT NOT NULL DEFAULT 'personal',
  private_conv_id TEXT,
  last_asked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS story_arcs_status ON story_arcs(status, space, updated_at);
CREATE TABLE IF NOT EXISTS shared_lore (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT 'callback',
  content TEXT NOT NULL,
  triggers_json TEXT NOT NULL DEFAULT '[]',
  cooldown_days INTEGER NOT NULL DEFAULT 7,
  last_used_at TEXT,
  use_count INTEGER NOT NULL DEFAULT 0,
  private_conv_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS working_mind (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  space TEXT NOT NULL DEFAULT 'personal',
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS working_mind_space ON working_mind(space, created_at);
`;

const HIGH_SALIENCE = /\b(?:died|passed away|funeral|grief|grieving|diagnosed|surgery|hospital|cancer|pregnant|engaged|married|divorced|promoted|laid off|fired|new job|started a (?:company|business)|bought a (?:house|home)|moving to|graduated|anniversary|birthday|allergic|allergy|heartbroken|scared|terrified)\b/i;
const MED_HIGH_SALIENCE = /\b(?:interview|exam|presentation|doctor|dentist|vet|flight|trip|vacation|remodel|renovation|project|launch|deadline|race|marathon|adoption|puppy|kitten|apartment|lease|mortgage)\b/i;
const LOW_SALIENCE = /\b(?:dark mode|light mode|font size|weather today|had coffee|ate lunch|watching tv|scrolled)\b/i;

/** Deterministic salience (1–5) and emotional tone inference for a memory note. */
export function inferSalience(content: string, kind: MemoryKind): { salience: number; emotion: MemoryEmotion | null } {
  const s = String(content ?? '').trim();
  let salience = 3;
  if (kind === 'milestone' || kind === 'date') salience = 4;
  else if (kind === 'promise') salience = 4;
  else if (kind === 'lesson') salience = 3;

  if (HIGH_SALIENCE.test(s)) salience = 5;
  else if (MED_HIGH_SALIENCE.test(s)) salience = Math.max(salience, 4);
  else if (LOW_SALIENCE.test(s) && kind === 'fact') salience = 2;

  let emotion: MemoryEmotion | null = null;
  if (/\b(?:died|passed away|funeral|grief|heartbroken|cancer|hospital|laid off|fired|divorced)\b/i.test(s)) emotion = 'heavy';
  else if (/\b(?:worried|anxious|nervous|stressed|scared|surgery|diagnosed)\b/i.test(s)) emotion = 'anxious';
  else if (/\b(?:promoted|graduated|launched|shipped|won|passed|proud|got the job)\b/i.test(s)) emotion = 'proud';
  else if (/\b(?:engaged|married|pregnant|vacation|excited|thrilled|birthday|anniversary|puppy|kitten)\b/i.test(s)) emotion = 'joy';
  else if (/\b(?:hilarious|inside joke|cracked up|laughing|funny)\b/i.test(s)) emotion = 'funny';
  else if (/\b(?:grateful|thankful|loved|sweet|cherish)\b/i.test(s)) emotion = 'warm';

  return { salience, emotion };
}

const ARC_PATTERNS: { slug: string; title: string; re: RegExp; salience: number }[] = [
  { slug: 'job-interview', title: 'Job interview', re: /\b(?:my |an |the )?(?:job )?interview\b/i, salience: 4 },
  { slug: 'health-visit', title: 'Medical appointment', re: /\b(?:doctor(?:'s)?|dentist|hospital|surgery|specialist|mri|scan|biopsy|physical therapy)\b/i, salience: 5 },
  { slug: 'pet-health', title: 'Pet health', re: /\b(?:vet|veterinarian|dog|cat|puppy|kitten)\b[\s\S]{0,60}\b(?:sick|hurt|surgery|vet|meds|checkup|limping|better)\b|\b(?:sick|hurt|vet)\b[\s\S]{0,60}\b(?:dog|cat|puppy|kitten)\b/i, salience: 5 },
  { slug: 'upcoming-trip', title: 'Upcoming trip', re: /\b(?:flying to|flight to|trip to|vacation|traveling to|heading to|road trip)\b/i, salience: 4 },
  { slug: 'home-project', title: 'Home project', re: /\b(?:remodel|renovation|roof|plumber|electrician|contractor|moving (?:into|to|out)|closing on (?:the |a )?house|apartment hunt)\b/i, salience: 4 },
  { slug: 'big-deadline', title: 'Big presentation or launch', re: /\b(?:big presentation|pitch|product launch|board meeting|final exam|defense|bar exam|certification exam)\b/i, salience: 4 },
  { slug: 'car-repair', title: 'Car repair', re: /\b(?:mechanic|car (?:broke|repair|in the shop)|transmission|brakes|flat tire)\b/i, salience: 3 },
];

const ARC_RESOLVE = /\b(?:went (?:really |so )?(?:well|great|smoothly|okay|ok|fine)|it(?:'s| is) (?:finally )?(?:over|done|finished|fixed|sorted|settled|all good)|got the (?:job|offer|keys|house|approval)|passed the|back from (?:the |my )?(?:trip|vacation|hospital|vet)|all clear|cancelled|canceled|decided not to|called it off|false alarm)\b/i;

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

type Row = Record<string, string | number | null>;

function toArc(r: Row): StoryArc {
  return {
    id: Number(r.id),
    slug: String(r.slug),
    title: String(r.title),
    status: (r.status === 'resolved' || r.status === 'dormant' ? r.status : 'open') as ArcStatus,
    summary: String(r.summary),
    updates: parseJson<StoryArcUpdate[]>(r.updates_json, []),
    entities: parseJson<string[]>(r.entities_json, []),
    salience: Number(r.salience ?? 3),
    space: r.space === 'work' ? 'work' : 'personal',
    privateConvId: (r.private_conv_id as string | null) ?? null,
    lastAskedAt: (r.last_asked_at as string | null) ?? null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    resolvedAt: (r.resolved_at as string | null) ?? null,
  };
}

function toLore(r: Row): SharedLore {
  return {
    id: Number(r.id),
    kind: (r.kind === 'joke' || r.kind === 'nickname' || r.kind === 'stance' ? r.kind : 'callback') as LoreKind,
    content: String(r.content),
    triggers: parseJson<string[]>(r.triggers_json, []),
    cooldownDays: Number(r.cooldown_days ?? 7),
    lastUsedAt: (r.last_used_at as string | null) ?? null,
    useCount: Number(r.use_count ?? 0),
    privateConvId: (r.private_conv_id as string | null) ?? null,
    createdAt: String(r.created_at),
  };
}

function toBeat(r: Row): WorkingBeat {
  return {
    id: Number(r.id),
    channel: String(r.channel),
    conversationId: String(r.conversation_id),
    space: r.space === 'work' ? 'work' : r.space === 'social' ? 'social' : 'personal',
    summary: String(r.summary),
    createdAt: String(r.created_at),
  };
}

const NARRATIVE_SCHEMA = defineSchema('narrative_memory', 1, (db) => {
  db.exec(SCHEMA);
});

const STORES = new WeakMap<DatabaseSync, NarrativeStore>();

export function narrativeStoreOf(db: DatabaseSync): NarrativeStore {
  let st = STORES.get(db);
  if (!st) {
    st = new NarrativeStore(db);
    STORES.set(db, st);
  }
  return st;
}

export class NarrativeStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, NARRATIVE_SCHEMA);
  }

  // ---- Living Story Arcs ----

  listArcs(opts: { status?: ArcStatus; space?: 'personal' | 'work'; privateConvId?: string | null; limit?: number } = {}): StoryArc[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts.status) { clauses.push('status = ?'); params.push(opts.status); }
    if (opts.space) { clauses.push('space = ?'); params.push(opts.space); }
    if (opts.privateConvId === null) {
      clauses.push('private_conv_id IS NULL');
    } else if (typeof opts.privateConvId === 'string') {
      clauses.push('(private_conv_id IS NULL OR private_conv_id = ?)');
      params.push(opts.privateConvId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(50, opts.limit ?? 20));
    const rows = this.#db.prepare(`SELECT * FROM story_arcs ${where} ORDER BY salience DESC, updated_at DESC LIMIT ?`).all(...params, limit) as Row[];
    return rows.map(toArc);
  }

  getArc(id: number): StoryArc | undefined {
    const r = this.#db.prepare('SELECT * FROM story_arcs WHERE id = ?').get(id) as Row | undefined;
    return r ? toArc(r) : undefined;
  }

  upsertArc(input: {
    slug: string;
    title: string;
    updateText: string;
    day: string;
    nowIso: string;
    entities?: string[];
    salience?: number;
    space?: 'personal' | 'work';
    privateConvId?: string | null;
    resolve?: boolean;
  }): StoryArc {
    const space = input.space === 'work' ? 'work' : 'personal';
    const priv = input.privateConvId ?? null;
    const existing = (priv
      ? this.#db.prepare('SELECT * FROM story_arcs WHERE slug = ? AND status = \'open\' AND space = ? AND private_conv_id = ? ORDER BY id DESC LIMIT 1').get(input.slug, space, priv)
      : this.#db.prepare('SELECT * FROM story_arcs WHERE slug = ? AND status = \'open\' AND space = ? AND private_conv_id IS NULL ORDER BY id DESC LIMIT 1').get(input.slug, space)) as Row | undefined;

    const cleanUpdate = input.updateText.replace(/\s+/g, ' ').trim().slice(0, 220);
    const entities = [...new Set((input.entities ?? []).map((e) => e.trim()).filter(Boolean))].slice(0, 8);
    const salience = Math.max(1, Math.min(5, Math.round(input.salience ?? 3)));

    if (existing) {
      const cur = toArc(existing);
      const dup = cur.updates.at(-1)?.text.toLowerCase() === cleanUpdate.toLowerCase();
      const updates = dup ? cur.updates : [...cur.updates, { day: input.day, text: cleanUpdate }].slice(-8);
      const mergedEntities = [...new Set([...cur.entities, ...entities])].slice(0, 8);
      const nextStatus: ArcStatus = input.resolve ? 'resolved' : cur.status;
      const resolvedAt = input.resolve ? input.nowIso : cur.resolvedAt;
      this.#db.prepare(
        'UPDATE story_arcs SET summary = ?, updates_json = ?, entities_json = ?, salience = ?, status = ?, updated_at = ?, resolved_at = ? WHERE id = ?',
      ).run(cleanUpdate, JSON.stringify(updates), JSON.stringify(mergedEntities), Math.max(cur.salience, salience), nextStatus, input.nowIso, resolvedAt, cur.id);
      return this.getArc(cur.id)!;
    }

    const status: ArcStatus = input.resolve ? 'resolved' : 'open';
    const updates: StoryArcUpdate[] = [{ day: input.day, text: cleanUpdate }];
    const r = this.#db.prepare(
      'INSERT INTO story_arcs (slug, title, status, summary, updates_json, entities_json, salience, space, private_conv_id, created_at, updated_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      input.slug.slice(0, 60),
      input.title.slice(0, 120),
      status,
      cleanUpdate,
      JSON.stringify(updates),
      JSON.stringify(entities),
      salience,
      space,
      priv,
      input.nowIso,
      input.nowIso,
      input.resolve ? input.nowIso : null,
    );
    return this.getArc(Number(r.lastInsertRowid))!;
  }

  resolveArc(id: number, nowIso: string): StoryArc | undefined {
    const cur = this.getArc(id);
    if (!cur) return undefined;
    this.#db.prepare('UPDATE story_arcs SET status = \'resolved\', updated_at = ?, resolved_at = ? WHERE id = ?').run(nowIso, nowIso, id);
    return this.getArc(id);
  }

  markArcAsked(id: number, nowIso: string): void {
    this.#db.prepare('UPDATE story_arcs SET last_asked_at = ? WHERE id = ?').run(nowIso, id);
  }

  deleteArc(id: number): boolean {
    return Number(this.#db.prepare('DELETE FROM story_arcs WHERE id = ?').run(id).changes) > 0;
  }

  /** Observe a direct owner message to open, update, or resolve living story arcs. */
  observeMessage(text: string, opts: { day: string; nowIso: string; space: 'personal' | 'work'; privateConvId: string | null; entities?: string[] }): StoryArc[] {
    const s = String(text ?? '').trim();
    if (!s || s.length > 1500) return [];
    const touched: StoryArc[] = [];
    const resolving = ARC_RESOLVE.test(s);

    // 1. Check if the message matches any open arc's keywords/title/entities.
    const open = this.listArcs({ status: 'open', space: opts.space, privateConvId: opts.privateConvId, limit: 15 });
    const msgWords = new Set(queryWords(s));
    for (const arc of open) {
      const arcWords = queryWords(`${arc.title} ${arc.summary} ${arc.entities.join(' ')}`);
      const overlap = arcWords.filter((w) => msgWords.has(w)).length;
      const pattern = ARC_PATTERNS.find((p) => p.slug === arc.slug);
      if ((pattern && pattern.re.test(s)) || overlap >= 2 || (resolving && overlap >= 1)) {
        touched.push(this.upsertArc({
          slug: arc.slug,
          title: arc.title,
          updateText: s.slice(0, 220),
          day: opts.day,
          nowIso: opts.nowIso,
          entities: opts.entities,
          salience: arc.salience,
          space: opts.space,
          privateConvId: opts.privateConvId,
          resolve: resolving,
        }));
      }
    }

    // 2. Open a new arc when a first-person ongoing life event is mentioned (and not already resolved in one shot).
    const firstPerson = /\b(?:i|i'm|i’m|my|we|our)\b/i.test(s);
    if (firstPerson && !resolving && !s.trim().endsWith('?')) {
      for (const p of ARC_PATTERNS) {
        if (!p.re.test(s)) continue;
        if (touched.some((a) => a.slug === p.slug)) continue;
        touched.push(this.upsertArc({
          slug: p.slug,
          title: p.title,
          updateText: s.slice(0, 220),
          day: opts.day,
          nowIso: opts.nowIso,
          entities: opts.entities,
          salience: p.salience,
          space: opts.space,
          privateConvId: opts.privateConvId,
        }));
      }
    }
    return touched;
  }

  /** Format up to 3 open story arcs relevant to the turn for the Unified Turn Brief. */
  activeArcsNote(opts: { space: 'personal' | 'work'; privateConvId: string | null; userText: string; nowMs: number; allow?: (arc: StoryArc) => boolean }): string | undefined {
    const open = this.listArcs({ status: 'open', space: opts.space, privateConvId: opts.privateConvId, limit: 10 })
      .filter((a) => !opts.allow || opts.allow(a));
    if (!open.length) return undefined;
    const msgWords = new Set(queryWords(opts.userText));
    const scored = open
      .filter((a) => opts.nowMs - Date.parse(a.updatedAt) <= 30 * 86_400_000)
      .map((a) => {
        const aw = queryWords(`${a.title} ${a.summary} ${a.entities.join(' ')}`);
        const hits = aw.filter((w) => msgWords.has(w)).length;
        const recentBoost = opts.nowMs - Date.parse(a.updatedAt) <= 3 * 86_400_000 ? 1 : 0;
        return { arc: a, score: hits * 4 + a.salience + recentBoost };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    if (!scored.length) return undefined;
    const bits = scored.map(({ arc }) => `${arc.title} (${arc.updates.at(-1)?.day ?? arc.updatedAt.slice(0, 10)}: ${arc.summary.slice(0, 90)})`);
    return `Ongoing threads in their life (reference only if natural, never force): ${bits.join('; ')}.`;
  }

  /** Pick an open arc ready for a thoughtful proactive check-in (at least 4h old, not asked in 48h). */
  dueProactiveArc(nowMs: number): StoryArc | undefined {
    const open = this.listArcs({ status: 'open', space: 'personal', privateConvId: null, limit: 10 });
    return open.find((a) => {
      const ageH = (nowMs - Date.parse(a.updatedAt)) / 3_600_000;
      if (ageH < 4 || ageH > 168) return false;
      if (a.lastAskedAt && (nowMs - Date.parse(a.lastAskedAt)) < 48 * 3_600_000) return false;
      return a.salience >= 4;
    });
  }

  // ---- Shared Lore & Inside Jokes ----

  listLore(opts: { privateConvId?: string | null; limit?: number } = {}): SharedLore[] {
    const limit = Math.max(1, Math.min(100, opts.limit ?? 40));
    if (opts.privateConvId === null) {
      return (this.#db.prepare('SELECT * FROM shared_lore WHERE private_conv_id IS NULL ORDER BY id DESC LIMIT ?').all(limit) as Row[]).map(toLore);
    }
    if (typeof opts.privateConvId === 'string') {
      return (this.#db.prepare('SELECT * FROM shared_lore WHERE private_conv_id IS NULL OR private_conv_id = ? ORDER BY id DESC LIMIT ?').all(opts.privateConvId, limit) as Row[]).map(toLore);
    }
    return (this.#db.prepare('SELECT * FROM shared_lore ORDER BY id DESC LIMIT ?').all(limit) as Row[]).map(toLore);
  }

  addLore(input: { kind: LoreKind; content: string; triggers?: string[]; cooldownDays?: number; privateConvId?: string | null; nowIso: string }): SharedLore {
    const content = input.content.replace(/\s+/g, ' ').trim().slice(0, 260);
    const triggers = (input.triggers?.length ? input.triggers : queryWords(content).slice(0, 6))
      .map((w) => w.toLowerCase().trim())
      .filter((w) => w.length >= 3)
      .slice(0, 8);
    const cooldownDays = Math.max(1, Math.min(90, Math.round(input.cooldownDays ?? 7)));
    const r = this.#db.prepare(
      'INSERT INTO shared_lore (kind, content, triggers_json, cooldown_days, private_conv_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(input.kind, content, JSON.stringify(triggers), cooldownDays, input.privateConvId ?? null, input.nowIso);
    const row = this.#db.prepare('SELECT * FROM shared_lore WHERE id = ?').get(Number(r.lastInsertRowid)) as Row;
    return toLore(row);
  }

  deleteLore(id: number): boolean {
    return Number(this.#db.prepare('DELETE FROM shared_lore WHERE id = ?').run(id).changes) > 0;
  }

  /** Find at most 1 shared lore callback whose trigger matches AND whose cooldown has elapsed. */
  matchingLoreNote(opts: { userText: string; privateConvId: string | null; nowMs: number; markUsed?: boolean; allow?: (item: SharedLore) => boolean }): string | undefined {
    const words = new Set(queryWords(opts.userText));
    if (!words.size) return undefined;
    const all = this.listLore({ privateConvId: opts.privateConvId, limit: 50 });
    for (const item of all) {
      if (opts.allow && !opts.allow(item)) continue;
      if (item.lastUsedAt && (opts.nowMs - Date.parse(item.lastUsedAt)) < item.cooldownDays * 86_400_000) continue;
      const matched = item.triggers.some((tr) => words.has(tr) || opts.userText.toLowerCase().includes(tr));
      if (!matched) continue;
      if (opts.markUsed) {
        this.#db.prepare('UPDATE shared_lore SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?').run(new Date(opts.nowMs).toISOString(), item.id);
      }
      return `Shared callback (${item.kind}, touch lightly if it fits): ${item.content}`;
    }
    return undefined;
  }

  // ---- Cross-Channel "Top of Mind" Working Buffer ----

  recordWorkingBeat(input: { channel: string; conversationId: string; space: 'personal' | 'work' | 'social'; summary: string; nowIso: string }): void {
    const summary = input.summary.replace(/\s+/g, ' ').trim().slice(0, 180);
    if (!summary) return;
    this.#db.prepare('INSERT INTO working_mind (channel, conversation_id, space, summary, created_at) VALUES (?, ?, ?, ?, ?)').run(
      input.channel.slice(0, 32),
      input.conversationId,
      input.space,
      summary,
      input.nowIso,
    );
    // Keep only the latest 12 beats per space so the buffer stays tiny and ephemeral.
    this.#db.prepare(
      'DELETE FROM working_mind WHERE space = ? AND id NOT IN (SELECT id FROM working_mind WHERE space = ? ORDER BY id DESC LIMIT 12)',
    ).run(input.space, input.space);
  }

  /**
   * When continuing with the same companion on a DIFFERENT channel/conversation within 4 hours,
   * surface the last 1–2 beats from the other channel so switching phone <-> web feels seamless.
   */
  topOfMindNote(opts: { channel: string; conversationId: string; space: 'personal' | 'work'; nowMs: number; allow?: (beat: WorkingBeat) => boolean }): string | undefined {
    const rows = (this.#db.prepare('SELECT * FROM working_mind WHERE space = ? ORDER BY id DESC LIMIT 6').all(opts.space) as Row[]).map(toBeat);
    const cross = rows.filter((b) => b.conversationId !== opts.conversationId && b.channel !== opts.channel && (opts.nowMs - Date.parse(b.createdAt)) <= 4 * 3_600_000 && (!opts.allow || opts.allow(b))).slice(0, 2);
    if (!cross.length) return undefined;
    const latest = cross[0];
    const mins = Math.max(1, Math.round((opts.nowMs - Date.parse(latest.createdAt)) / 60_000));
    const where = latest.channel === 'web' ? 'web chat' : latest.channel;
    return `Top of mind from your ${where} chat ${mins}m ago: ${cross.map((b) => b.summary).join(' / ')}`;
  }

  /**
   * 7.17.0: One-way social carryover from Discord/Telegram rooms into the owner's 1-on-1 chats and
   * Living Community hangouts. Never called in partner/external chats.
   */
  recentSocialNote(opts: { nowMs: number; maxAgeHours?: number; limit?: number; allow?: (beat: WorkingBeat) => boolean }): string | undefined {
    const maxAgeMs = (opts.maxAgeHours ?? 12) * 3_600_000;
    const lim = Math.max(1, Math.min(4, opts.limit ?? 2));
    const rows = (this.#db.prepare("SELECT * FROM working_mind WHERE space = 'social' ORDER BY id DESC LIMIT 10").all() as Row[]).map(toBeat);
    const fresh = rows
      .filter((b) => opts.nowMs - Date.parse(b.createdAt) <= maxAgeMs && (!opts.allow || opts.allow(b)))
      .slice(0, lim);
    if (!fresh.length) return undefined;
    return `Recent social moments from chat rooms (mention casually only if natural): ${fresh.map((b) => b.summary).join(' / ')}`;
  }
}

/**
 * 1-Hop Associative Recall: given entities/people mentioned in the current message, find up to 3
 * linked memories (via FTS on entity names and linked arc entities) that direct query words missed.
 * Respects `allow` gate (privacy, space, partner, and app-sharing walls).
 */
export function expandAssociativeRecall(
  memory: MemoryStore,
  opts: {
    entityNames: string[];
    alreadyIds: Set<number>;
    allow?: (m: Memory) => boolean;
    maxItems?: number;
  },
): Memory[] {
  const names = [...new Set(opts.entityNames.map((n) => n.trim()).filter((n) => n.length >= 2))].slice(0, 4);
  if (!names.length) return [];
  const limit = opts.maxItems ?? 3;
  const found: Memory[] = [];
  const seen = new Set<number>(opts.alreadyIds);
  for (const name of names) {
    if (found.length >= limit) break;
    const hits = memory.search(name, 4);
    for (const h of hits) {
      if (found.length >= limit) break;
      const m = h.memory;
      if (seen.has(m.id) || m.supersededBy || m.archived) continue;
      if (opts.allow && !opts.allow(m)) continue;
      seen.add(m.id);
      found.push(m);
    }
  }
  return found;
}
