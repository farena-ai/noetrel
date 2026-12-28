/**
 * 7.15.0 Wave 4: The Living Community Engine (`<data>/community.db`).
 *
 * Strictly OPT-IN (OFF by default!), pinned to a dedicated Community / Companion Life model
 * selector, and bounded by hard daily token & USD ceilings + quiet hours:
 * - Autonomous Companion-to-Companion Hangouts ("Between-Us" House Lounge & 1-on-1 peer DMs)
 * - House Noticeboard (notes, shared decisions, polls with per-companion voting)
 * - Autonomous Sandbox Side Projects strictly inside `<data>/community-projects/<slug>/`
 * - Organic Arrival ("New Neighbor" welcome room & fresh-stranger relationship baselines)
 * - Blinded Council persistent archive
 * - "While You Were Away" Digest & full Glass House Relationship Web snapshot
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { strictAgents } from './agent-boundary.ts';
import { bondContext, resolveChain, type AppContext } from './chat.ts';
import type { Companion, CompanionManager } from './companions.ts';
import type { CouncilResult } from './council.ts';
import { defineSchema, ensureSchema } from './db-schema.ts';
import { foldName, guestOf } from './group.ts';
import { innerMindOf } from './inner-mind.ts';
import { complete, quietNow } from './life.ts';
import { selectMemories, type Memory } from './memory.ts';
import { decayPolicy } from './memory-rank.ts';
import { localDate, memorySettings } from './memory-worker.ts';
import { isTransientProviderError, orderCascadeCandidates, recordProviderFailure, recordProviderSuccess } from './model-cascade.ts';
import { narrativeStoreOf } from './narrative-memory.ts';
import { buildSystemPrompt } from './persona.ts';
import { extractInnerThought, MIND_XRAY_INSTRUCTION, personaStoreOf } from './persona-session.ts';
import type { ChatMessage } from './providers/types.ts';
import { formatHits, recallMessages, spaceSql } from './recall.ts';
import { relationshipGraphOf, secretMatcher, type RelationshipEdge } from './relationship-graph.ts';
import { detectMinorSexualContent, MINOR_BLOCK_REPLY } from './safety.ts';
import { adultModeOn, type Settings } from './settings.ts';
import { runCuriosityFollowThrough, runSleepConsolidation, type LifeModelRunner } from './sleep-consolidation.ts';
import { backgroundConversation } from './store.ts';
import { resolveInside } from './tools/workspace.ts';
import { billingOf, findPrice, priceTable } from './usage.ts';
import { memoryGate, spaceView } from './work-profile.ts';

export interface CommunityModelRef {
  providerId: string;
  model: string;
}

export interface CommunitySettings {
  /** Master opt-in switch for autonomous inter-companion life. Default FALSE. */
  enabled: boolean;
  /** Dedicated model for community hangouts, sleep consolidation & curiosity (never burns flagship silently). */
  model: CommunityModelRef | null;
  /** Hard daily token cap across ALL autonomous community activity (default 50,000). */
  dailyTokenCap: number;
  /** Hard daily USD cap across ALL autonomous community activity (default $0.50; 0 = nothing that costs money, a free local model still runs). */
  dailyUsdCap: number;
  /** Max autonomous hangouts per local day (default 3). */
  maxHangoutsPerDay: number;
  /** Turns per autonomous hangout (default 6, range 2..10). */
  maxTurnsPerHangout: number;
  /** Minimum minutes between automatic hangouts (default 180, min 30). */
  cadenceMinutes: number;
  /** Respect owner quiet hours & DND (default true). */
  respectQuietHours: boolean;
  /** Non-private updates flow organically between opted-in companions (strictly respects privacy & secrets). */
  allowOrganicGossip: boolean;
  /** Second explicit opt-in: companions can write sandbox side projects in `<data>/community-projects/`. */
  allowSandboxProjects: boolean;
  /** Explicit opt-in: autonomous curiosity web searches during idle ticks. */
  allowWebCuriosity: boolean;
  /** Explicit opt-in: nightly sleep/dream consolidation during quiet hours. */
  sleepConsolidation: boolean;
}

export const DEFAULT_COMMUNITY_SETTINGS: CommunitySettings = {
  enabled: false,
  model: null,
  dailyTokenCap: 50_000,
  dailyUsdCap: 0.5,
  maxHangoutsPerDay: 3,
  maxTurnsPerHangout: 6,
  cadenceMinutes: 180,
  respectQuietHours: true,
  allowOrganicGossip: true,
  allowSandboxProjects: false,
  allowWebCuriosity: false,
  sleepConsolidation: false,
};

export function cleanCommunitySettings(raw: unknown, base: CommunitySettings = DEFAULT_COMMUNITY_SETTINGS): CommunitySettings {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const clampInt = (v: unknown, lo: number, hi: number, fallback: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
  };
  const clampUsd = (v: unknown, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n * 100) / 100)) : fallback;
  };
  let model: CommunityModelRef | null = base.model;
  if (o.model === null || o.model === '') {
    model = null;
  } else if (o.model && typeof o.model === 'object') {
    const m = o.model as { providerId?: unknown; model?: unknown };
    const pid = String(m.providerId ?? '').trim().slice(0, 80);
    const mid = String(m.model ?? '').trim().slice(0, 200);
    model = pid && mid ? { providerId: pid, model: mid } : null;
  }
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : base.enabled,
    model,
    dailyTokenCap: o.dailyTokenCap !== undefined ? clampInt(o.dailyTokenCap, 2_000, 2_000_000, base.dailyTokenCap) : base.dailyTokenCap,
    dailyUsdCap: o.dailyUsdCap !== undefined ? clampUsd(o.dailyUsdCap, base.dailyUsdCap) : base.dailyUsdCap,
    maxHangoutsPerDay: o.maxHangoutsPerDay !== undefined ? clampInt(o.maxHangoutsPerDay, 1, 24, base.maxHangoutsPerDay) : base.maxHangoutsPerDay,
    maxTurnsPerHangout: o.maxTurnsPerHangout !== undefined ? clampInt(o.maxTurnsPerHangout, 2, 10, base.maxTurnsPerHangout) : base.maxTurnsPerHangout,
    cadenceMinutes: o.cadenceMinutes !== undefined ? clampInt(o.cadenceMinutes, 30, 1440, base.cadenceMinutes) : base.cadenceMinutes,
    respectQuietHours: typeof o.respectQuietHours === 'boolean' ? o.respectQuietHours : base.respectQuietHours,
    allowOrganicGossip: typeof o.allowOrganicGossip === 'boolean' ? o.allowOrganicGossip : base.allowOrganicGossip,
    allowSandboxProjects: typeof o.allowSandboxProjects === 'boolean' ? o.allowSandboxProjects : base.allowSandboxProjects,
    allowWebCuriosity: typeof o.allowWebCuriosity === 'boolean' ? o.allowWebCuriosity : base.allowWebCuriosity,
    sleepConsolidation: typeof o.sleepConsolidation === 'boolean' ? o.sleepConsolidation : base.sleepConsolidation,
  };
}

export function communitySettingsOf(s: Pick<Settings, 'community'>): CommunitySettings {
  return cleanCommunitySettings(s.community, DEFAULT_COMMUNITY_SETTINGS);
}

export interface CommunityHangout {
  id: number;
  title: string;
  kind: 'lounge' | 'dm' | 'arrival';
  memberIds: string[];
  dontSpoil: boolean;
  summary: string;
  synopsis: string;
  explicit: boolean;
  tokensUsed: number;
  usdUsed: number;
  createdAt: string;
  updatedAt: string;
}

export interface CommunityMessage {
  id: number;
  hangoutId: number;
  speakerId: string;
  speakerName: string;
  content: string;
  innerThought: string | null;
  createdAt: string;
}

export interface HouseBoardItem {
  id: number;
  kind: 'note' | 'decision' | 'poll' | 'plan';
  authorId: string;
  authorName: string;
  title: string;
  body: string;
  votes: Record<string, string>;
  status: 'open' | 'done';
  createdAt: string;
}

export interface CommunityProject {
  id: number;
  slug: string;
  title: string;
  description: string;
  authors: string[];
  status: 'active' | 'ready';
  latestFile: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CouncilRecord {
  id: number;
  question: string;
  members: Array<{ id: string; name: string }>;
  result: CouncilResult;
  createdAt: string;
}

export interface DigestEntry {
  id: number;
  kind: 'hangout' | 'board' | 'project' | 'council' | 'arrival' | 'sleep' | 'studio' | 'podcast' | 'scenario' | 'warroom';
  title: string;
  summary: string;
  refId: string | null;
  explicit: boolean;
  createdAt: string;
}

export interface StudioRunTranscriptStep {
  phase: 'plan' | 'execute' | 'review';
  speakerId: string;
  speakerName: string;
  content: string;
  createdAt: string;
}

export interface StudioRunRecord {
  id: number;
  roomId: string | null;
  title: string;
  workspace: string;
  goal: string;
  memberIds: string[];
  status: 'running' | 'ready' | 'failed';
  phase: string;
  summary: string;
  diffSummary: string;
  testSummary: string;
  transcript: StudioRunTranscriptStep[];
  createdAt: string;
  updatedAt: string;
}

export interface DailyBudgetUsage {
  day: string;
  tokens: number;
  usd: number;
  hangouts: number;
  updatedAt: string;
}

const COMMUNITY_SCHEMA = defineSchema('community', 3, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS community_hangouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'lounge',
      member_ids_json TEXT NOT NULL DEFAULT '[]',
      dont_spoil INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '',
      synopsis TEXT NOT NULL DEFAULT '',
      explicit INTEGER NOT NULL DEFAULT 0,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      usd_used REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS community_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hangout_id INTEGER NOT NULL REFERENCES community_hangouts(id) ON DELETE CASCADE,
      speaker_id TEXT NOT NULL,
      speaker_name TEXT NOT NULL,
      content TEXT NOT NULL,
      inner_thought TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS community_messages_hangout ON community_messages(hangout_id, id);
    CREATE TABLE IF NOT EXISTS house_board (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL DEFAULT 'note',
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      votes_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS community_projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      authors_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active',
      latest_file TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS council_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      question TEXT NOT NULL,
      members_json TEXT NOT NULL DEFAULT '[]',
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS community_budget_log (
      day TEXT PRIMARY KEY,
      tokens INTEGER NOT NULL DEFAULT 0,
      usd REAL NOT NULL DEFAULT 0,
      hangouts INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS community_digest (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      ref_id TEXT,
      explicit INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS community_studio_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT,
      title TEXT NOT NULL,
      workspace TEXT NOT NULL DEFAULT 'main',
      goal TEXT NOT NULL,
      member_ids_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'running',
      phase TEXT NOT NULL DEFAULT 'plan',
      summary TEXT NOT NULL DEFAULT '',
      diff_summary TEXT NOT NULL DEFAULT '',
      test_summary TEXT NOT NULL DEFAULT '',
      transcript_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const cols = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => String(c.name)));
  const hCols = cols('community_hangouts');
  if (!hCols.has('synopsis')) db.exec("ALTER TABLE community_hangouts ADD COLUMN synopsis TEXT NOT NULL DEFAULT ''");
  if (!hCols.has('explicit')) db.exec('ALTER TABLE community_hangouts ADD COLUMN explicit INTEGER NOT NULL DEFAULT 0');
  const dCols = cols('community_digest');
  if (!dCols.has('explicit')) db.exec('ALTER TABLE community_digest ADD COLUMN explicit INTEGER NOT NULL DEFAULT 0');
});

type Row = Record<string, string | number | null>;
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || `project-${createHash('sha256').update(s.trim().toLowerCase()).digest('hex').slice(0, 10)}`;
/** Where a name stands in a text as whole words (accents and case ignored, any alphabet); -1 when it isn't there. */
function namePos(text: string, name: string, last = false): number {
  const n = foldName(name.trim());
  if (!n) return -1;
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'gu');
  const hits = [...foldName(text).matchAll(re)];
  return (last ? hits.at(-1) : hits[0])?.index ?? -1;
}
/** A leading "Name \u2014 " or "Name, " (the companion she turns to), dropped from a saved opinion. */
const VOCATIVE_RE = /^\p{Lu}[\p{L}'\u2019-]{1,24}\s*(?:\u2014|--|\u2013|:|,)\s*/u;
const safeJson = <T>(raw: unknown, fallback: T): T => {
  try { return JSON.parse(String(raw ?? '')) as T; } catch { return fallback; }
};

export class CommunityStore {
  readonly rootDir: string;
  readonly projectsDir: string;
  readonly db: DatabaseSync;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.projectsDir = join(rootDir, 'community-projects');
    mkdirSync(rootDir, { recursive: true });
    this.db = new DatabaseSync(join(rootDir, 'community.db'));
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    ensureSchema(this.db, COMMUNITY_SCHEMA);
  }

  close(): void {
    try { this.db.close(); } catch { /* ignore */ }
  }

  // ---- Daily Budget Enforcement ----
  budgetFor(day: string, nowIso: string): DailyBudgetUsage {
    const r = this.db.prepare('SELECT * FROM community_budget_log WHERE day = ?').get(day) as Row | undefined;
    if (!r) return { day, tokens: 0, usd: 0, hangouts: 0, updatedAt: nowIso };
    return { day: String(r.day), tokens: Number(r.tokens ?? 0), usd: Number(r.usd ?? 0), hangouts: Number(r.hangouts ?? 0), updatedAt: String(r.updated_at) };
  }

  recordBudget(day: string, delta: { tokens?: number; usd?: number; hangouts?: number }, nowIso: string): DailyBudgetUsage {
    const cur = this.budgetFor(day, nowIso);
    const tokens = cur.tokens + Math.max(0, Math.round(delta.tokens ?? 0));
    const usd = Math.round((cur.usd + Math.max(0, delta.usd ?? 0)) * 10_000) / 10_000;
    const hangouts = cur.hangouts + Math.max(0, Math.round(delta.hangouts ?? 0));
    this.db
      .prepare(`
        INSERT INTO community_budget_log (day, tokens, usd, hangouts, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(day) DO UPDATE SET tokens = excluded.tokens, usd = excluded.usd, hangouts = excluded.hangouts, updated_at = excluded.updated_at
      `)
      .run(day, tokens, usd, hangouts, nowIso);
    return { day, tokens, usd, hangouts, updatedAt: nowIso };
  }

  budgetAllows(cfg: CommunitySettings, day: string, nowIso: string, opts: { isHangout?: boolean; estimatedCostUsd?: number } = {}): { ok: boolean; reason?: string; usage: DailyBudgetUsage } {
    const usage = this.budgetFor(day, nowIso);
    if (usage.tokens >= cfg.dailyTokenCap) return { ok: false, reason: `Daily community token cap reached (${usage.tokens}/${cfg.dailyTokenCap}).`, usage };
    if (cfg.dailyUsdCap === 0 && (opts.estimatedCostUsd ?? 0) > 0) {
      return { ok: false, reason: 'Daily community budget cap is $0.00 — pick a local/free model or raise the USD cap.', usage };
    }
    if (usage.usd > 0 && usage.usd >= cfg.dailyUsdCap) return { ok: false, reason: `Daily community budget cap reached ($${usage.usd.toFixed(2)}/$${cfg.dailyUsdCap.toFixed(2)}).`, usage };
    if (opts.isHangout && usage.hangouts >= cfg.maxHangoutsPerDay) return { ok: false, reason: `Daily hangout limit reached (${usage.hangouts}/${cfg.maxHangoutsPerDay}).`, usage };
    return { ok: true, usage };
  }

  // ---- Hangouts ----
  createHangout(input: { title: string; kind?: 'lounge' | 'dm' | 'arrival'; memberIds: string[]; dontSpoil?: boolean; nowIso: string }): CommunityHangout {
    const res = this.db
      .prepare('INSERT INTO community_hangouts (title, kind, member_ids_json, dont_spoil, summary, tokens_used, usd_used, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)')
      .run(input.title.slice(0, 200), input.kind ?? 'lounge', JSON.stringify(input.memberIds), input.dontSpoil ? 1 : 0, '', input.nowIso, input.nowIso);
    return this.getHangout(Number(res.lastInsertRowid))!;
  }

  getHangout(id: number): CommunityHangout | undefined {
    const r = this.db.prepare('SELECT * FROM community_hangouts WHERE id = ?').get(id) as Row | undefined;
    if (!r) return undefined;
    return {
      id: Number(r.id),
      title: String(r.title),
      kind: (r.kind === 'dm' || r.kind === 'arrival' ? r.kind : 'lounge'),
      memberIds: safeJson<string[]>(r.member_ids_json, []),
      dontSpoil: Number(r.dont_spoil) === 1,
      summary: String(r.summary ?? ''),
      synopsis: String(r.synopsis ?? ''),
      explicit: Number(r.explicit ?? 0) === 1,
      tokensUsed: Number(r.tokens_used ?? 0),
      usdUsed: Number(r.usd_used ?? 0),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listHangouts(limit = 30): CommunityHangout[] {
    const rows = this.db.prepare('SELECT * FROM community_hangouts ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(100, limit))) as Row[];
    return rows.map((r) => this.getHangout(Number(r.id))!);
  }

  finishHangout(
    id: number,
    patch: { title?: string; summary: string; synopsis?: string; explicit?: boolean; tokensUsed: number; usdUsed: number; nowIso: string },
  ): CommunityHangout | undefined {
    const cur = this.getHangout(id);
    if (!cur) return undefined;
    const nextTitle = patch.title && patch.title.trim() ? patch.title.trim().slice(0, 200) : cur.title;
    const nextSynopsis = patch.synopsis !== undefined ? patch.synopsis.slice(0, 600) : cur.synopsis;
    const nextExplicit = patch.explicit !== undefined ? (patch.explicit ? 1 : 0) : (cur.explicit ? 1 : 0);
    this.db
      .prepare('UPDATE community_hangouts SET title = ?, summary = ?, synopsis = ?, explicit = ?, tokens_used = ?, usd_used = ?, updated_at = ? WHERE id = ?')
      .run(nextTitle, patch.summary.slice(0, 1200), nextSynopsis, nextExplicit, Math.max(0, Math.round(patch.tokensUsed)), Math.max(0, patch.usdUsed), patch.nowIso, id);
    return this.getHangout(id);
  }

  deleteHangout(id: number): boolean {
    return Number(this.db.prepare('DELETE FROM community_hangouts WHERE id = ?').run(id).changes) > 0;
  }

  messageCount(hangoutId: number): number {
    const r = this.db.prepare('SELECT COUNT(*) AS c FROM community_messages WHERE hangout_id = ?').get(hangoutId) as Row | undefined;
    return Number(r?.c ?? 0);
  }

  addMessage(input: { hangoutId: number; speakerId: string; speakerName: string; content: string; innerThought?: string | null; nowIso: string }): CommunityMessage {
    const res = this.db
      .prepare('INSERT INTO community_messages (hangout_id, speaker_id, speaker_name, content, inner_thought, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.hangoutId, input.speakerId, input.speakerName, input.content.slice(0, 8000), input.innerThought ? input.innerThought.slice(0, 1600) : null, input.nowIso);
    const r = this.db.prepare('SELECT * FROM community_messages WHERE id = ?').get(Number(res.lastInsertRowid)) as Row;
    return {
      id: Number(r.id),
      hangoutId: Number(r.hangout_id),
      speakerId: String(r.speaker_id),
      speakerName: String(r.speaker_name),
      content: String(r.content),
      innerThought: r.inner_thought ? String(r.inner_thought) : null,
      createdAt: String(r.created_at),
    };
  }

  messagesOf(hangoutId: number): CommunityMessage[] {
    const rows = this.db.prepare('SELECT * FROM community_messages WHERE hangout_id = ? ORDER BY id ASC').all(hangoutId) as Row[];
    return rows.map((r) => ({
      id: Number(r.id),
      hangoutId: Number(r.hangout_id),
      speakerId: String(r.speaker_id),
      speakerName: String(r.speaker_name),
      content: String(r.content),
      innerThought: r.inner_thought ? String(r.inner_thought) : null,
      createdAt: String(r.created_at),
    }));
  }

  lastHangoutAt(): number {
    const r = this.db.prepare('SELECT created_at FROM community_hangouts ORDER BY id DESC LIMIT 1').get() as Row | undefined;
    return r?.created_at ? Date.parse(String(r.created_at)) : 0;
  }

  // ---- House Noticeboard ----
  addBoardItem(input: { kind?: 'note' | 'decision' | 'poll' | 'plan'; authorId: string; authorName: string; title: string; body: string; nowIso: string }): HouseBoardItem {
    const kind = input.kind && ['note', 'decision', 'poll', 'plan'].includes(input.kind) ? input.kind : 'note';
    const res = this.db
      .prepare("INSERT INTO house_board (kind, author_id, author_name, title, body, votes_json, status, created_at) VALUES (?, ?, ?, ?, ?, '{}', 'open', ?)")
      .run(kind, input.authorId.slice(0, 60), input.authorName.slice(0, 60), input.title.replace(/\s+/g, ' ').trim().slice(0, 100), input.body.trim().slice(0, 1200), input.nowIso);
    return this.getBoardItem(Number(res.lastInsertRowid))!;
  }

  getBoardItem(id: number): HouseBoardItem | undefined {
    const r = this.db.prepare('SELECT * FROM house_board WHERE id = ?').get(id) as Row | undefined;
    if (!r) return undefined;
    return {
      id: Number(r.id),
      kind: String(r.kind) as HouseBoardItem['kind'],
      authorId: String(r.author_id),
      authorName: String(r.author_name),
      title: String(r.title),
      body: String(r.body),
      votes: safeJson<Record<string, string>>(r.votes_json, {}),
      status: r.status === 'done' ? 'done' : 'open',
      createdAt: String(r.created_at),
    };
  }

  listBoard(limit = 30): HouseBoardItem[] {
    const rows = this.db.prepare('SELECT * FROM house_board ORDER BY status = \'open\' DESC, id DESC LIMIT ?').all(Math.max(1, Math.min(100, limit))) as Row[];
    return rows.map((r) => this.getBoardItem(Number(r.id))!);
  }

  voteBoard(id: number, voterName: string, vote: string): HouseBoardItem | undefined {
    const item = this.getBoardItem(id);
    if (!item) return undefined;
    const next = { ...item.votes, [voterName.slice(0, 40)]: vote.slice(0, 80) };
    this.db.prepare('UPDATE house_board SET votes_json = ? WHERE id = ?').run(JSON.stringify(next), id);
    return this.getBoardItem(id);
  }

  closeBoardItem(id: number): HouseBoardItem | undefined {
    this.db.prepare("UPDATE house_board SET status = 'done' WHERE id = ?").run(id);
    return this.getBoardItem(id);
  }

  deleteBoardItem(id: number): boolean {
    return Number(this.db.prepare('DELETE FROM house_board WHERE id = ?').run(id).changes) > 0;
  }

  // ---- Sandbox Side Projects (strictly isolated in <data>/community-projects/<slug>/) ----
  upsertProject(input: { slug?: string; title: string; description: string; authors: string[]; status?: 'active' | 'ready'; file?: { name: string; content: string }; nowIso: string }): CommunityProject {
    const slug = slugify(input.slug || input.title);
    const dir = join(this.projectsDir, slug);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let latestFile: string | null = null;
    if (input.file?.name) {
      const cleanName = input.file.name.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 64) || 'notes.md';
      const target = resolveInside(dir, cleanName);
      if (existsSync(target)) {
        try {
          const prev = readFileSync(target, 'utf8');
          const next = String(input.file.content ?? '').slice(0, 32_000);
          if (prev !== next) {
            const histDir = resolveInside(dir, '.history');
            mkdirSync(histDir, { recursive: true, mode: 0o700 });
            const existingRevs = readdirSync(histDir).filter((f) => f.startsWith(`${cleanName}.v`));
            const nextRev = existingRevs.length + 1;
            writeFileSync(resolveInside(histDir, `${cleanName}.v${nextRev}`), prev, 'utf8');
          }
        } catch { /* best-effort revision archive */ }
      }
      writeFileSync(target, String(input.file.content ?? '').slice(0, 32_000), 'utf8');
      latestFile = cleanName;
    }
    const existing = this.getProject(slug);
    const authors = [...new Set([...(existing?.authors ?? []), ...input.authors])].slice(0, 12);
    this.db
      .prepare(`
        INSERT INTO community_projects (slug, title, description, authors_json, status, latest_file, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(slug) DO UPDATE SET
          title = excluded.title,
          description = excluded.description,
          authors_json = excluded.authors_json,
          status = excluded.status,
          latest_file = COALESCE(excluded.latest_file, community_projects.latest_file),
          updated_at = excluded.updated_at
      `)
      .run(slug, input.title.slice(0, 100), input.description.slice(0, 500), JSON.stringify(authors), input.status ?? existing?.status ?? 'active', latestFile, existing?.createdAt ?? input.nowIso, input.nowIso);
    return this.getProject(slug)!;
  }

  getProject(slug: string): CommunityProject | undefined {
    const r = this.db.prepare('SELECT * FROM community_projects WHERE slug = ?').get(slugify(slug)) as Row | undefined;
    if (!r) return undefined;
    return {
      id: Number(r.id),
      slug: String(r.slug),
      title: String(r.title),
      description: String(r.description),
      authors: safeJson<string[]>(r.authors_json, []),
      status: r.status === 'ready' ? 'ready' : 'active',
      latestFile: r.latest_file ? String(r.latest_file) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listProjects(limit = 30): CommunityProject[] {
    const rows = this.db.prepare('SELECT * FROM community_projects ORDER BY updated_at DESC LIMIT ?').all(Math.max(1, Math.min(100, limit))) as Row[];
    return rows.map((r) => this.getProject(String(r.slug))!);
  }

  listProjectFiles(slug: string): Array<{ name: string; bytes: number; preview: string; revisions: number }> {
    const clean = slugify(slug);
    const dir = join(this.projectsDir, clean);
    if (!existsSync(dir)) return [];
    const histDir = join(dir, '.history');
    const histFiles = existsSync(histDir) ? readdirSync(histDir) : [];
    const out: Array<{ name: string; bytes: number; preview: string; revisions: number }> = [];
    for (const name of readdirSync(dir).slice(0, 25)) {
      if (name === '.history') continue;
      try {
        const abs = resolveInside(dir, name);
        const st = statSync(abs);
        if (!st.isFile()) continue;
        const preview = readFileSync(abs, 'utf8').slice(0, 8000);
        const revisions = histFiles.filter((f) => f.startsWith(`${name}.v`)).length + 1;
        out.push({ name, bytes: st.size, preview, revisions });
      } catch { /* skip */ }
    }
    return out;
  }

  saveProjectFile(slug: string, file: { name: string; content: string; author?: string }, nowIso: string): CommunityProject | undefined {
    const proj = this.getProject(slug);
    if (!proj) return undefined;
    return this.upsertProject({
      slug: proj.slug,
      title: proj.title,
      description: proj.description,
      authors: file.author ? [...proj.authors, file.author] : proj.authors,
      status: proj.status,
      file: { name: file.name, content: file.content },
      nowIso,
    });
  }

  // ---- Autonomous Co-Dev Studio Background Runs ----
  createStudioRun(input: { roomId?: string | null; title: string; workspace: string; goal: string; memberIds: string[]; nowIso: string }): StudioRunRecord {
    const res = this.db
      .prepare('INSERT INTO community_studio_runs (room_id, title, workspace, goal, member_ids_json, status, phase, summary, diff_summary, test_summary, transcript_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, \'running\', \'plan\', \'\', \'\', \'\', \'[]\', ?, ?)')
      .run(input.roomId ?? null, input.title.slice(0, 120), input.workspace.slice(0, 80), input.goal.slice(0, 4000), JSON.stringify(input.memberIds), input.nowIso, input.nowIso);
    return this.getStudioRun(Number(res.lastInsertRowid))!;
  }

  updateStudioRun(
    id: number,
    patch: { status?: StudioRunRecord['status']; phase?: string; summary?: string; diffSummary?: string; testSummary?: string; transcript?: StudioRunTranscriptStep[]; nowIso: string },
  ): StudioRunRecord | undefined {
    const cur = this.getStudioRun(id);
    if (!cur) return undefined;
    this.db
      .prepare('UPDATE community_studio_runs SET status = ?, phase = ?, summary = ?, diff_summary = ?, test_summary = ?, transcript_json = ?, updated_at = ? WHERE id = ?')
      .run(
        patch.status ?? cur.status,
        (patch.phase ?? cur.phase).slice(0, 80),
        (patch.summary ?? cur.summary).slice(0, 2000),
        (patch.diffSummary ?? cur.diffSummary).slice(0, 2000),
        (patch.testSummary ?? cur.testSummary).slice(0, 1200),
        JSON.stringify((patch.transcript ?? cur.transcript).slice(0, 24)),
        patch.nowIso,
        id,
      );
    return this.getStudioRun(id);
  }

  getStudioRun(id: number): StudioRunRecord | undefined {
    const r = this.db.prepare('SELECT * FROM community_studio_runs WHERE id = ?').get(id) as Row | undefined;
    if (!r) return undefined;
    return {
      id: Number(r.id),
      roomId: r.room_id ? String(r.room_id) : null,
      title: String(r.title),
      workspace: String(r.workspace ?? 'main'),
      goal: String(r.goal),
      memberIds: safeJson<string[]>(r.member_ids_json, []),
      status: r.status === 'ready' || r.status === 'failed' ? r.status : 'running',
      phase: String(r.phase ?? 'plan'),
      summary: String(r.summary ?? ''),
      diffSummary: String(r.diff_summary ?? ''),
      testSummary: String(r.test_summary ?? ''),
      transcript: safeJson<StudioRunTranscriptStep[]>(r.transcript_json, []),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listStudioRuns(limit = 20): StudioRunRecord[] {
    const rows = this.db.prepare('SELECT * FROM community_studio_runs ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(50, limit))) as Row[];
    return rows.map((r) => this.getStudioRun(Number(r.id))!);
  }

  // ---- Councils ----
  saveCouncil(result: CouncilResult): CouncilRecord {
    const res = this.db
      .prepare('INSERT INTO council_sessions (question, members_json, result_json, created_at) VALUES (?, ?, ?, ?)')
      .run(result.question.slice(0, 1000), JSON.stringify(result.members), JSON.stringify(result), result.createdAt);
    return this.getCouncil(Number(res.lastInsertRowid))!;
  }

  getCouncil(id: number): CouncilRecord | undefined {
    const r = this.db.prepare('SELECT * FROM council_sessions WHERE id = ?').get(id) as Row | undefined;
    if (!r) return undefined;
    return {
      id: Number(r.id),
      question: String(r.question),
      members: safeJson<Array<{ id: string; name: string }>>(r.members_json, []),
      result: safeJson<CouncilResult>(r.result_json, { question: String(r.question), members: [], blinded: [], debate: [], consensus: '', dissent: [], shifts: [], createdAt: String(r.created_at) }),
      createdAt: String(r.created_at),
    };
  }

  listCouncils(limit = 20): CouncilRecord[] {
    const rows = this.db.prepare('SELECT * FROM council_sessions ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(50, limit))) as Row[];
    return rows.map((r) => this.getCouncil(Number(r.id))!);
  }

  // ---- Digest ("While You Were Away") ----
  addDigest(input: { kind: DigestEntry['kind']; title: string; summary: string; refId?: string | null; explicit?: boolean; nowIso: string }): DigestEntry {
    const exp = input.explicit ? 1 : 0;
    if (input.refId && (input.kind === 'hangout' || input.kind === 'arrival')) {
      const existing = this.db
        .prepare('SELECT id FROM community_digest WHERE kind = ? AND ref_id = ? ORDER BY id DESC LIMIT 1')
        .get(input.kind, input.refId) as Row | undefined;
      if (existing) {
        this.db
          .prepare('UPDATE community_digest SET title = ?, summary = ?, explicit = ?, created_at = ? WHERE id = ?')
          .run(input.title.slice(0, 200), input.summary.slice(0, 800), exp, input.nowIso, Number(existing.id));
        const r = this.db.prepare('SELECT * FROM community_digest WHERE id = ?').get(Number(existing.id)) as Row;
        return { id: Number(r.id), kind: String(r.kind) as DigestEntry['kind'], title: String(r.title), summary: String(r.summary), refId: r.ref_id ? String(r.ref_id) : null, explicit: Number(r.explicit ?? 0) === 1, createdAt: String(r.created_at) };
      }
    }
    const res = this.db
      .prepare('INSERT INTO community_digest (kind, title, summary, ref_id, explicit, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.kind, input.title.slice(0, 200), input.summary.slice(0, 800), input.refId ?? null, exp, input.nowIso);
    this.db.prepare('DELETE FROM community_digest WHERE id NOT IN (SELECT id FROM community_digest ORDER BY id DESC LIMIT 120)').run();
    const r = this.db.prepare('SELECT * FROM community_digest WHERE id = ?').get(Number(res.lastInsertRowid)) as Row;
    return { id: Number(r.id), kind: String(r.kind) as DigestEntry['kind'], title: String(r.title), summary: String(r.summary), refId: r.ref_id ? String(r.ref_id) : null, explicit: Number(r.explicit ?? 0) === 1, createdAt: String(r.created_at) };
  }

  listDigest(limit = 25): DigestEntry[] {
    const rows = this.db.prepare('SELECT * FROM community_digest ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(80, limit))) as Row[];
    return rows.map((r) => ({ id: Number(r.id), kind: String(r.kind) as DigestEntry['kind'], title: String(r.title), summary: String(r.summary), refId: r.ref_id ? String(r.ref_id) : null, explicit: Number(r.explicit ?? 0) === 1, createdAt: String(r.created_at) }));
  }
}

const stores = new Map<string, CommunityStore>();
export function communityStore(rootDir: string): CommunityStore {
  let s = stores.get(rootDir);
  if (!s) stores.set(rootDir, (s = new CommunityStore(rootDir)));
  return s;
}

export function closeCommunityStore(rootDir: string): void {
  const s = stores.get(rootDir);
  if (s) {
    s.close();
    stores.delete(rootDir);
  }
}

/**
 * 9.4.1: Single participation & opt-out predicate for reading a Between-Us Hangout on behalf of one companion.
 * Enforces:
 * - Owner companion space only (never members, demo, or missing companionId).
 * - Community enabled on the space root AND not disabled on the companion (`communityOptIn !== false`, `companion.on !== false`).
 * - Strict participation check: requesting companion's ID MUST be in `hangout.memberIds`.
 * - Privacy & rating gates: `!hangout.dontSpoil` and (`adultOk || !hangout.explicit`).
 */
export function hangoutAllowedFor(
  app: AppContext,
  hangout: Pick<CommunityHangout, 'memberIds' | 'dontSpoil' | 'explicit'>,
  opts: { adultOk?: boolean } = {},
): boolean {
  if (app.member || app.demo) return false;
  const me = app.companionId;
  if (!me) return false;
  const ownSettings = app.settings.get();
  const rootSettings = app.companions?.main?.app.settings.get() ?? ownSettings;
  if (!communitySettingsOf(rootSettings).enabled) return false;
  if (ownSettings.community?.enabled === false) return false;
  if (ownSettings.communityOptIn === false) return false;
  if (ownSettings.companion?.on === false) return false;
  if (hangout.dontSpoil) return false;
  if (!Array.isArray(hangout.memberIds) || !hangout.memberIds.includes(me)) return false;
  const adultOk = opts.adultOk ?? adultModeOn(ownSettings);
  if (!adultOk && hangout.explicit) return false;
  return true;
}

/**
 * 9.4.1: Authorized Between-Us Hangout lookup shared by chat `recall` and voice `LiveCall` instructions.
 * Never opens/creates `community.db` when none exists and never leaks hangouts to non-participating
 * or opted-out companions.
 */
export function authorizedHangoutsFor(
  app: AppContext,
  opts: {
    limit?: number;
    maxAgeMs?: number;
    span?: { from: string; to: string };
    queryWords?: readonly string[];
    requireSummary?: boolean;
    adultOk?: boolean;
  } = {},
): CommunityHangout[] {
  if (app.member || app.demo) return [];
  const root = app.rootDir ?? app.dataDir;
  const me = app.companionId;
  if (!root || !me) return [];
  const ownSettings = app.settings.get();
  const rootSettings = app.companions?.main?.app.settings.get() ?? ownSettings;
  if (!communitySettingsOf(rootSettings).enabled) return [];
  if (ownSettings.community?.enabled === false) return [];
  if (ownSettings.communityOptIn === false) return [];
  if (ownSettings.companion?.on === false) return [];
  if (!existsSync(join(root, 'community.db'))) return [];
  const adultOk = opts.adultOk ?? adultModeOn(ownSettings);
  const nowMs = app.now().getTime();
  const limit = Math.max(1, Math.min(20, opts.limit ?? 4));
  const scanLimit = Math.max(40, limit * 10);
  const cStore = communityStore(root);
  return cStore
    .listHangouts(scanLimit)
    .filter((h) => {
      if (!hangoutAllowedFor(app, h, { adultOk })) return false;
      const stamp = h.updatedAt || h.createdAt;
      if (opts.maxAgeMs !== undefined) {
        const ts = Date.parse(stamp);
        if (!Number.isFinite(ts) || nowMs - ts >= opts.maxAgeMs) return false;
      }
      if (opts.span && (stamp < opts.span.from || stamp >= opts.span.to)) return false;
      if (opts.requireSummary && !(h.synopsis || h.summary)) return false;
      if (opts.queryWords && opts.queryWords.length) {
        const hay = `${h.title} ${h.synopsis} ${h.summary}`.toLowerCase();
        if (!opts.queryWords.some((w) => hay.includes(w))) return false;
      }
      return true;
    })
    .slice(0, limit);
}

/** What a paid model with no price in the table is taken to cost, USD per million tokens: high on purpose, so the dollar cap still stops it. */
export const UNKNOWN_PRICE_PER_M = 15;

/** Resolves the dedicated Community / Companion Life model runner with automatic circuit-breaker failover. */
export function makeCommunityModelRunner(app: AppContext, cfg: CommunitySettings): {
  runner: LifeModelRunner;
  estimateUsd: (tokens: number) => number;
  providerId: string;
  providerLabel: string;
  model: string;
} {
  const s = app.settings.get();
  const prices = priceTable(s.prices);
  const rawCandidates: Array<{ providerId: string; model: string }> = [];
  const pushCandidate = (providerId?: string, model?: string) => {
    const pid = (providerId ?? '').trim();
    const mid = (model ?? '').trim();
    if (!pid || !mid) return;
    if (rawCandidates.some((c) => c.providerId === pid && c.model === mid)) return;
    rawCandidates.push({ providerId: pid, model: mid });
  };
  if (cfg.model?.providerId && cfg.model?.model) pushCandidate(cfg.model.providerId, cfg.model.model);
  const bg = s.routes?.background;
  if (bg?.providerId && bg?.model) pushCandidate(bg.providerId, bg.model);
  try {
    const chain = resolveChain(app, backgroundConversation(app.store, 'Community'), 'background', false, true);
    for (const ch of chain) pushCandidate(ch.provider.config.id, ch.model);
  } catch { /* fallback if no default route */ }

  const scope = app.rootDir ?? app.dataDir;
  const ordered = orderCascadeCandidates(rawCandidates, (c) => c.providerId, app.now().getTime(), scope);
  const primary = ordered[0] ?? { providerId: cfg.model?.providerId ?? '', model: cfg.model?.model ?? '' };
  const targetProviderId = primary.providerId;
  const targetModel = primary.model;
  const providerLabel = (s.providers ?? []).find((p) => p.id === targetProviderId)?.label || targetProviderId || 'background route';

  const estimateFor = (pid: string, mid: string) => {
    const priceRow = findPrice(prices, pid, mid);
    const prov = (s.providers ?? []).find((p) => p.id === pid);
    // Only a paid service costs money: a model on his own hardware or in a subscription stays at 0.
    const unknownPerM = prov && billingOf(prov, mid) === 'api' ? UNKNOWN_PRICE_PER_M : 0;
    return (tokens: number) => {
      const perM = priceRow ? ((priceRow.inPerM ?? 0) + (priceRow.outPerM ?? 0)) / 2 : unknownPerM;
      return Math.round((tokens / 1_000_000) * perM * 10_000) / 10_000;
    };
  };
  const estimateUsd = estimateFor(targetProviderId, targetModel);

  const runner: LifeModelRunner = async (messages: ChatMessage[], maxTokens: number) => {
    const conv = backgroundConversation(app.store, 'Community');
    const promptTokens = Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4);
    const list = orderCascadeCandidates(rawCandidates, (c) => c.providerId, app.now().getTime(), scope);
    const attempts = list.length ? list : [{ providerId: targetProviderId, model: targetModel }];
    let lastErr: unknown = null;
    for (let idx = 0; idx < attempts.length; idx++) {
      const cand = attempts[idx]!;
      // Respect strict $0 USD cap: never silently fail over from a free/local model onto a paid API model when cap is $0.
      if (cfg.dailyUsdCap === 0 && estimateFor(cand.providerId, cand.model)(1000) > 0 && idx > 0) continue;
      const routedConv = cand.providerId && cand.model ? { ...conv, providerId: cand.providerId, model: cand.model } : conv;
      const t0 = Date.now();
      try {
        const text = await complete(app, routedConv, messages, maxTokens, 'background');
        recordProviderSuccess(cand.providerId, Date.now() - t0, app.now().getTime(), scope);
        const outTokens = Math.ceil(text.length / 4);
        return { text, tokens: promptTokens + outTokens };
      } catch (err) {
        lastErr = err;
        recordProviderFailure(cand.providerId, err, app.now().getTime(), scope);
        if (!isTransientProviderError(err) && idx === 0 && attempts.length === 1) throw err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? 'Model call failed.'));
  };
  return { runner, estimateUsd, providerId: targetProviderId, providerLabel, model: targetModel };
}

const PERSON_STOPWORDS = new Set([
  'my', 'me', 'us', 'we', 'he', 'she', 'they', 'him', 'her', 'you', 'your', 'our', 'the', 'and', 'for',
  'all', 'who', 'what', 'this', 'that', 'one', 'two', 'man', 'guy', 'girl', 'bro', 'sis', 'mom', 'dad',
  'boss', 'friend', 'people', 'someone', 'nobody', 'everyone', 'anyone', 'self', 'owner', 'room',
]);

export function isNoisePersonName(name: string, reservedNames: Set<string>): boolean {
  const n = name.trim().toLowerCase();
  if (!n || n.length < 3) return true;
  if (PERSON_STOPWORDS.has(n)) return true;
  if (reservedNames.has(n)) return true;
  return false;
}

/** Extracts a crisp opinion sentence (stripping leading "Name —" vocatives) for InnerMind stances. */
function extractCleanStance(lines: string[]): string | null {
  const STANCE_RE = /\b(?:i think|honestly i feel|i believe|my take is|my rule is|i['’]d rather|i['’]m not going to|the honest (?:read|ledger) is|we should|i stand by|i won['’]t|i['’]m convinced)\b/i;
  for (const line of lines) {
    const sentences = line.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
    for (const raw of sentences) {
      if (!STANCE_RE.test(raw)) continue;
      const cleaned = raw.replace(VOCATIVE_RE, '').replace(/\s+/g, ' ').trim();
      if (cleaned.length >= 24) return cleaned.slice(0, 220);
    }
  }
  return null;
}

/** Picks the next speaker organically: honors direct end-of-turn addressing while keeping everyone fairly included. */
function pickNextHangoutSpeaker(
  picked: Companion[],
  msgs: CommunityMessage[],
  turnIndex: number,
  openerIndex: number,
  turnCounts: Map<string, number>,
): Companion {
  if (!msgs.length) return picked[openerIndex % picked.length]!;
  const last = msgs.at(-1)!;
  const candidates = picked.filter((c) => c.id !== last.speakerId);
  if (!candidates.length) return picked[0]!;
  // Fairness guard: if one participant is 2+ turns behind the busiest speaker, give them the floor.
  const maxTurns = Math.max(...picked.map((c) => turnCounts.get(c.id) ?? 0));
  const lagging = candidates.find((c) => (turnCounts.get(c.id) ?? 0) <= maxTurns - 2);
  if (lagging) return lagging;

  // Check if the final sentence (or tail) directly hands the floor to a specific companion by name.
  const sentences = last.content.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const lastSentence = sentences.at(-1) ?? last.content.slice(-160);
  const findMentioned = (chunk: string) => {
    const hits: Array<{ peer: Companion; pos: number }> = [];
    for (const c of candidates) {
      const lastPos = namePos(chunk, c.app.persona.name, true);
      if (lastPos >= 0) hits.push({ peer: c, pos: lastPos });
    }
    return hits;
  };
  const finalHits = findMentioned(lastSentence);
  if (finalHits.length === 1) return finalHits[0]!.peer;
  const tailHits = findMentioned(last.content.slice(-220));
  if (tailHits.length === 1) return tailHits[0]!.peer;
  if (tailHits.length > 1) {
    tailHits.sort((a, b) => (turnCounts.get(a.peer.id) ?? 0) - (turnCounts.get(b.peer.id) ?? 0) || b.pos - a.pos);
    return tailHits[0]!.peer;
  }

  // Default balanced rotation from candidates only (never let the same companion speak twice in a row).
  const minTurns = Math.min(...candidates.map((c) => turnCounts.get(c.id) ?? 0));
  const preferred = picked[(openerIndex + turnIndex) % picked.length]!;
  if (preferred.id !== last.speakerId && (turnCounts.get(preferred.id) ?? 0) <= minTurns) return preferred;
  return candidates.find((c) => (turnCounts.get(c.id) ?? 0) === minTurns) ?? candidates[0]!;
}

/**
 * Builds each companion's FULL authentic mind for a hangout turn — strictly reading ONLY her own
 * isolated stores (never another companion's DB), excluding private chats, sandbox chats, work-space
 * memories, and active confided secrets.
 * Gives her full access to:
 *  - Her real identity, traits, convictions & bond with the owner
 *  - Her own People cards (both active AND matching proposed cards like "Jake")
 *  - Her own semantic + keyword + FTS memories relevant to the topic and live conversation
 *  - Her own past conversation recall (web, group, Telegram, etc.)
 *  - Her living story arcs, her day, and prior hangouts with these peers
 */
async function buildCompanionHangoutContext(opts: {
  speaker: Companion;
  others: Companion[];
  allCompanionNames: string[];
  queryText: string;
  ownerName: string;
  now: Date;
  day: string;
  allowOrganicGossip: boolean;
  recentHangouts: CommunityHangout[];
  activeProjects: CommunityProject[];
}): Promise<{
  identityBlock: string;
  peopleBlock: string;
  memoriesBlock: string;
  recallBlock: string;
  arcsAndDayBlock: string;
  communityContinuityBlock: string;
  matchedPeople: Array<{ id: string; name: string }>;
}> {
  const { speaker, queryText, ownerName, now, day } = opts;
  const app = speaker.app;
  const s = app.settings.get();
  const personas = personaStoreOf(app.store.db);
  const graph = relationshipGraphOf(app.store.db);
  const hasSecret = secretMatcher(graph);
  const reservedNames = new Set([ownerName, ...opts.allCompanionNames].map((n) => n.trim().toLowerCase()).filter(Boolean));

  // 1. Authentic persona, traits, convictions & bond (clipped to keep prompt balanced)
  let identityBlock = `You are ${app.persona.name}. ${app.persona.summary}`;
  try {
    const full = buildSystemPrompt(app.persona, {
      ownerName,
      now,
      personalCharacter: true,
      ...bondContext(app),
    });
    if (full.trim()) identityBlock = full.slice(0, 1800);
  } catch { /* fallback to summary */ }

  // 2. Full People cards (active via section() + matching non-private proposed cards)
  const peopleLines: string[] = [];
  const matchedPeople: Array<{ id: string; name: string }> = [];
  const seenPersonNames = new Set<string>();
  if (app.people) {
    try {
      const sec = app.people.section(queryText, {
        owner: ownerName,
        private: false,
        maxChars: 1400,
        today: day,
      });
      // A card line that touches a confidence stays out whole (its facts are on the same line).
      const known = sec.text.split('\n').filter((l) => l.trim() && !hasSecret(l)).join('\n');
      if (known) {
        peopleLines.push(known);
        for (const pid of sec.personIds) {
          const p = app.people.all().find((x) => x.id === pid);
          if (p) {
            seenPersonNames.add(p.name.toLowerCase());
            if (!isNoisePersonName(p.name, reservedNames)) {
              matchedPeople.push({ id: `person:${p.id}`, name: p.name });
            }
          }
        }
      }
      // Also match non-private proposed People cards (e.g. people she knows from chats not yet promoted to active),
      // skipping stopwords ("my") and names of fellow companions or the owner (which already have their own edges).
      const proposed = app.people.list({ status: 'proposed', limit: 80 });
      for (const p of proposed) {
        if (p.private) continue;
        if (isNoisePersonName(p.name, reservedNames)) continue;
        const candidates = [p.name, ...(p.aliases ?? [])].map((n) => n.trim()).filter((n) => !isNoisePersonName(n, reservedNames));
        const hit = candidates.some((name) => namePos(queryText, name) >= 0);
        if (!hit || seenPersonNames.has(p.name.toLowerCase())) continue;
        seenPersonNames.add(p.name.toLowerCase());
        matchedPeople.push({ id: `person:${p.id}`, name: p.name });
        const facts = app.people
          .facts(p.id)
          .filter((f) => !f.private && !f.supersededBy && !f.pending && !hasSecret(f.content))
          .slice(0, 3)
          .map((f) => f.content.replace(/\s+/g, ' ').trim());
        const detail = [p.relation || '', p.notes && !hasSecret(p.notes) ? p.notes.slice(0, 120) : '', ...facts].filter(Boolean).join('; ');
        peopleLines.push(`- ${p.name}${detail ? ` — ${detail}` : ''}`);
        if (peopleLines.length >= 6) break;
      }
    } catch { /* best-effort */ }
  }
  const peopleBlock = peopleLines.length
    ? `People YOU personally know (from your own memories — never pretend not to know them):\n${peopleLines.join('\n')}`
    : '';

  // 3. Semantic + keyword + direct FTS memories from her own store
  let memoriesBlock = '';
  const memCfg = memorySettings(app);
  if (app.memory && memCfg.enabled) {
    try {
      const spaceGate0 = memoryGate(app, 'personal');
      const allow = (m: Memory) => {
        if (m.supersededBy) return false;
        if (hasSecret(m.content)) return false;
        if (m.conversationId) {
          if (personas.isSandbox(m.conversationId)) return false;
          if (app.store.getConversation(m.conversationId)?.private) return false;
        }
        if (spaceGate0 && !spaceGate0({ id: m.id, conversationId: m.conversationId })) return false;
        return true;
      };
      const related = app.vectors && !app.toolMeaning?.resting ? await app.vectors.related(queryText).catch(() => []) : [];
      const inj = selectMemories(app.memory, {
        related,
        userText: queryText,
        conversationId: '',
        oldestHistoryId: 0,
        budgetChars: 2400,
        policy: decayPolicy(memCfg),
        today: day,
        extra: [],
        allow,
      });
      const lines: string[] = inj.text ? [inj.text] : [];
      const seenIds = new Set<number>(inj.ids);
      // Direct FTS top hits so specific people/topics (e.g. "Jake") always surface even if general facts filled budget
      const direct = app.memory.list({ q: queryText, limit: 10 }).filter((m) => !seenIds.has(m.id) && allow(m)).slice(0, 6);
      if (direct.length) {
        let extraChars = 0;
        for (const m of direct) {
          const line = `- (${m.happenedOn}) ${m.content.replace(/\s+/g, ' ').trim()}`;
          if (extraChars + line.length > 900) break;
          lines.push(line);
          extraChars += line.length + 1;
        }
      }
      if (lines.length) {
        memoriesBlock = `Your own real memories relevant to this conversation:\n${lines.join('\n')}`;
      }
    } catch { /* best-effort */ }
  }

  // 4. Past conversation recall (her own non-private chats — web, group, telegram, etc.)
  let recallBlock = '';
  try {
    const hits = recallMessages(app.store, {
      query: queryText,
      limit: 4,
      timeZone: s.timeZone,
      space: spaceSql(app, 'personal'),
      now,
    }).filter((h) => {
      const cv = app.store.getConversation(h.conversationId);
      if (cv?.private) return false;
      if (personas.isSandbox(h.conversationId)) return false;
      if (h.lines.some((l) => hasSecret(l.text))) return false;
      return true;
    });
    if (hits.length) {
      recallBlock = formatHits(hits, ownerName);
    }
  } catch { /* best-effort */ }

  // 5. Living Story Arcs + Her Day + optional non-private recent context
  const arcLines: string[] = [];
  try {
    const arcs = narrativeStoreOf(app.store.db).listArcs({ status: 'open', space: 'personal', privateConvId: null, limit: 5 });
    for (const a of arcs) {
      if (hasSecret(a.title) || hasSecret(a.summary)) continue;
      arcLines.push(`- ${a.title}: ${a.summary}`);
    }
  } catch { /* best-effort */ }
  const dayNoteText = app.life?.get(day);
  const arcsParts: string[] = [];
  if (arcLines.length) arcsParts.push(`Ongoing story arcs in your life:\n${arcLines.join('\n')}`);
  if (dayNoteText && !hasSecret(dayNoteText)) arcsParts.push(`Your own day so far: ${dayNoteText.slice(0, 260)}`);
  if (opts.allowOrganicGossip && !strictAgents()) {
    const gossip = organicGossipFor(speaker, ownerName);
    if (gossip) arcsParts.push(`Recent non-private chat moments (share casually if natural, NEVER share anything confidential): ${gossip}`);
    try {
      const social = narrativeStoreOf(app.store.db).recentSocialNote({
        nowMs: now.getTime(),
        maxAgeHours: 24,
        limit: 2,
        allow: (b) => !hasSecret(b.summary),
      });
      if (social) arcsParts.push(social);
    } catch { /* best-effort */ }
  }
  const arcsAndDayBlock = arcsParts.join('\n\n');

  // 6. Prior hangout continuity & shared community projects
  const contParts: string[] = [];
  const prior = opts.recentHangouts.filter((h) => h.memberIds.includes(speaker.id) && h.summary).slice(0, 4);
  if (prior.length) {
    contParts.push(`Previous hangouts you already had together (remember and build on them naturally):\n${prior.map((h) => `- "${h.title}" (${h.createdAt.slice(0, 10)}): ${h.summary.slice(0, 200)}`).join('\n')}`);
  }
  if (opts.activeProjects.length) {
    contParts.push(`Active shared sandbox side projects:\n${opts.activeProjects.slice(0, 3).map((p) => `- ${p.title}: ${p.description.slice(0, 140)}`).join('\n')}`);
  }
  const communityContinuityBlock = contParts.join('\n\n');

  return {
    identityBlock,
    peopleBlock,
    memoriesBlock,
    recallBlock,
    arcsAndDayBlock,
    communityContinuityBlock,
    matchedPeople,
  };
}

/**
 * Persists what happened in a hangout back into each participating companion's own memory,
 * Living Story Arcs, Working Mind, and Inner Mind so companions genuinely remember and evolve together.
 */
function persistHangoutEvolution(opts: {
  picked: Companion[];
  hangout: CommunityHangout;
  msgs: CommunityMessage[];
  /** The lines of this run only: on Continue, the earlier ones have already been learned from. */
  newMsgs: CommunityMessage[];
  summary: string;
  ownerName: string;
  day: string;
  nowIso: string;
  dontSpoil: boolean;
  mentionedPeopleByCompanion: Map<string, Array<{ id: string; name: string }>>;
}): void {
  const { picked, hangout, msgs, newMsgs, summary, ownerName, day, nowIso, dontSpoil, mentionedPeopleByCompanion } = opts;
  if (msgs.length < 2) return;
  const isGenericRoom = hangout.title === 'House Lounge' || picked.every((c) => hangout.title.includes(c.app.persona.name));
  const slug = `community-${hangout.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || hangout.id}`;

  for (const c of picked) {
    const others = picked.filter((x) => x.id !== c.id).map((x) => x.app.persona.name);
    const othersLabel = others.join(' & ');
    const ownLines = newMsgs.filter((m) => m.speakerId === c.id).map((m) => m.content);
    const keyExchange = msgs.slice(-2).map((m) => `${m.speakerName}: "${m.content.slice(0, 140)}"`).join(' | ');
    const spoilNote = dontSpoil ? ` (Surprise plan — keep secret from ${ownerName} until we decide to reveal it.)` : '';

    // 1. Save or update real episodic memory in her own MemoryStore (deduplicated per hangout id so Continue updates in place)
    if (c.app.memory) {
      try {
        const evidenceTag = `Between-Us Hangout #${hangout.id}`;
        const memContent = `Hung out with ${othersLabel} about "${hangout.title}": ${keyExchange}${spoilNote}`.slice(0, 480);
        const existingMem = c.app.store.db
          .prepare('SELECT id FROM memories WHERE evidence = ? AND superseded_by IS NULL ORDER BY id DESC LIMIT 1')
          .get(evidenceTag) as { id?: number } | undefined;
        if (existingMem?.id) {
          c.app.store.db
            .prepare('UPDATE memories SET content = ?, happened_on = ?, updated_at = ? WHERE id = ?')
            .run(memContent, day, nowIso, existingMem.id);
        } else {
          c.app.memory.add({
            kind: 'summary',
            content: memContent,
            conversationId: null,
            sourceMessageId: null,
            happenedOn: day,
            evidence: evidenceTag,
          });
        }
      } catch { /* best-effort */ }
    }

    // A "Don't spoil" session leaves only the memory above, with its note to keep it secret: the beats,
    // arcs and stances below go into the owner's own chats as they are, and would give the surprise away.
    if (dontSpoil) continue;

    // 2. Record Working Mind beat + Living Story Arc so their shared thread evolves over days
    try {
      const narrative = narrativeStoreOf(c.app.store.db);
      narrative.recordWorkingBeat({
        channel: 'community',
        conversationId: `hangout-${hangout.id}`,
        space: 'personal',
        summary: `Talked with ${othersLabel} about ${hangout.title}: ${msgs.at(-1)!.content.slice(0, 120)}`,
        nowIso,
      });
      const mentioned = (mentionedPeopleByCompanion.get(c.id) ?? []).map((p) => p.name);
      if (!isGenericRoom || mentioned.length) {
        narrative.upsertArc({
          slug,
          title: hangout.title,
          updateText: summary.slice(0, 220),
          day,
          nowIso,
          entities: [...others, ...mentioned],
          salience: 3,
          space: 'personal',
        });
      }
    } catch { /* best-effort */ }

    // 3. Evolve Inner Mind stances & curiosities from her own spoken lines
    try {
      const mind = innerMindOf(c.app.store.db);
      const cleanStance = extractCleanStance(ownLines);
      if (cleanStance) {
        mind.upsertStance({
          topic: hangout.title,
          stance: cleanStance,
          origin: 'hangout',
          why: `Formed while talking with ${othersLabel}`,
          nowIso,
        });
      }
      for (const line of ownLines) {
        if (/\b(?:i wonder|curious (?:about|if|whether)|want to (?:look into|find out|learn))\b/i.test(line)) {
          const sentences = line.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
          const match = sentences.find((s) => /\b(?:i wonder|curious (?:about|if|whether)|want to (?:look into|find out|learn))\b/i.test(s)) || line;
          mind.addThought({
            kind: 'curiosity',
            text: match.replace(VOCATIVE_RE, '').slice(0, 220),
            topic: hangout.title,
            nowIso,
          });
          break;
        }
      }
    } catch { /* best-effort */ }

    // 4. Observe any named person discussed in the hangout on her Relationship Graph
    try {
      const graph = relationshipGraphOf(c.app.store.db);
      for (const person of mentionedPeopleByCompanion.get(c.id) ?? []) {
        const lastOwn = ownLines.at(-1);
        if (lastOwn) {
          graph.observeInteraction({
            entityKind: 'person',
            entityId: person.id,
            entityName: person.name,
            text: lastOwn,
            nowIso,
          });
        }
      }
    } catch { /* best-effort */ }
  }
}

/** Collects strictly non-private, non-secret organic context a companion may share with peers. */
function organicGossipFor(c: Companion, ownerName: string): string {
  const s = c.app.settings.get();
  if (s.companion?.on === false) return '';
  const personas = personaStoreOf(c.app.store.db);
  const hasSecret = secretMatcher(relationshipGraphOf(c.app.store.db));
  const spaces = spaceView(c.app);
  const convs = c.app.store
    .listConversations()
    .filter((cv) => !cv.private && !cv.archivedAt && !cv.partner && cv.channel === 'web' && cv.mode === 'chat' && !personas.isSandbox(cv.id) && spaces.ofConversation(cv.id) === 'personal')
    .slice(0, 2);
  const lines: string[] = [];
  for (const cv of convs) {
    const msgs = c.app.store.messagesPage(cv.id, { limit: 6 }).messages.filter((m) => m.role === 'user' && m.content.trim() && !m.meta?.blocked && !m.meta?.sandbox && !m.meta?.directorCue && !guestOf(m.meta)).slice(-2);
    for (const m of msgs) {
      const clean = m.content.replace(/\s+/g, ' ').trim().slice(0, 120);
      // The whole message is checked, not only the part that is quoted.
      if (hasSecret(m.content)) continue;
      lines.push(`${ownerName} recently mentioned: "${clean}"`);
    }
  }
  const day = c.app.life?.get(localDate(c.app.now().toISOString(), s.timeZone));
  if (day && !hasSecret(day)) lines.push(`Your own day so far: ${day.slice(0, 180)}`);
  return lines.slice(0, 3).join(' | ');
}

/**
 * Companions opted into the Living Community.
 * Even when NOETREL_STRICT_AGENTS=1 is enabled on the host, companions can converse in shared
 * hangout rooms because each companion only ever reads her own database and hears spoken room
 * lines (matching group chat isolation; zero cross-agent DB, library, or vault reads).
 */
export function optedInCompanions(cm: CompanionManager): Companion[] {
  return cm.all().filter((c) => {
    const s = c.app.settings.get();
    if (s.companion?.on === false) return false;
    return s.communityOptIn !== false;
  });
}

export interface HangoutRunResult {
  ran: boolean;
  hangout?: CommunityHangout;
  messages: CommunityMessage[];
  boardItem?: HouseBoardItem;
  project?: CommunityProject;
  reason?: string;
}

export interface HangoutOptions {
  cm: CompanionManager;
  store: CommunityStore;
  cfg: CommunitySettings;
  memberIds?: string[];
  kind?: 'lounge' | 'dm' | 'arrival';
  topic?: string;
  dontSpoil?: boolean;
  bypassBudgetCheck?: boolean;
  /** Optional existing hangout id to continue seamlessly with additional turns. */
  continueHangoutId?: number;
  /** Explicit turn count override (clamped 1..10). */
  turns?: number;
  runModel?: (companion: Companion, messages: ChatMessage[], maxTokens: number) => Promise<{ text: string; tokens: number; usd?: number }>;
  /** Optional model hook for the 1-shot hangout title/synopsis/explicit recap (used in tests or custom runners). */
  runRecap?: (messages: ChatMessage[], maxTokens: number) => Promise<{ text: string; tokens: number; usd?: number }>;
}

const EXPLICIT_DIRECT_RE = /\b(?:blowjob|handjob|cunnilingus|fellatio|oral\s+sex|anal\s+sex|orgasm(?:s|ed|ing)?|climax(?:ed|ing)?|masturbat(?:e|ed|es|ing|ion)|fingering|penetrat(?:e|ed|es|ing|ion)|cumshot|ejaculat(?:e|ed|ing|ion)|threesome|foursome|bdsm|bondage|vibrator|dildo|butt\s*plug|foreplay|dirty\s+talk|erection|hard-?on|clitoris|clit|pussy|vagina|penis|cumming|cummed|making\s+love|make\s+love|having\s+sex|have\s+sex|horny|dripping\s+wet|soaked\s+for|rock\s+hard|want\s+you\s+inside|deep\s+inside\s+(?:me|her|him)|straddl(?:e|ed|ing)\s+(?:me|him|her|my|his|her))\b/i;
const EXPLICIT_COCK_RE = /\b(?:his|my|your|a|the|hard|thick|throbbing|suck(?:ing)?|lick(?:ing)?|rid(?:e|ing)|strok(?:e|ing)|grab(?:bing)?|touch(?:ing)?)\s+(?:cock|dick)\b|\b(?:cock|dick)\s+(?:inside|deep|hard|throbbing|against|between)\b/i;
const EXPLICIT_FUCK_RE = /\b(?:fuck|fucking|fucked)\s+(?:me|you|her|him|them|us|each\s+other|hard|harder|slow|slowly|deep|deeply|right\s+here|right\s+now)\b|\b(?:want|need|let\s+me|going\s+to|gonna)\s+to?\s*fuck\b/i;
const EXPLICIT_BODY_ACT_RE = /\b(?:suck|lick|kiss|bite|nibble|pinch|stroke|grope|spank|slap|squeeze|spread|rub|caress|grind)(?:s|ed|ing)?\s+(?:my|your|her|his|their|each\s+other's)?\s*(?:nipples?|breasts?|boobs?|tits?|ass|inner\s+thighs?|thighs?|crotch|groin|hips)\b/i;
const EXPLICIT_NUDE_INTIMATE_RE = /\b(?:naked|nude|undress(?:ed|ing)?|clothes\s+off|strip(?:ped|ping)?\s+(?:down|off|naked))\b[\s\S]{0,120}\b(?:bed|skin|kiss(?:ed|ing)?|touch(?:ed|ing)?|press(?:ed|ing)?|sheets|body|bodies|moan(?:ed|ing|s)?|hands|lips)\b|\b(?:bed|skin|kiss(?:ed|ing)?|touch(?:ed|ing)?|press(?:ed|ing)?|sheets|moan(?:ed|ing|s)?)\b[\s\S]{0,120}\b(?:naked|nude|undress(?:ed|ing)?|clothes\s+off|strip(?:ped|ping)?\s+(?:down|off|naked))\b/i;
const EXPLICIT_MOAN_RE = /\b(?:moan(?:ed|ing|s)?|whimper(?:ed|ing|s)?|arch(?:ed|ing)?\s+(?:my|her|his)\s+back)\b[\s\S]{0,80}\b(?:pleasure|touch|lips|mouth|hands|hips|bed|sheets|harder|deeper|against|under|skin)\b/i;

/**
 * Detects whether a hangout transcript went sexually explicit / adult NSFW.
 * Calibrated to avoid false positives on casual profanity or wholesome romance.
 */
export function detectExplicitHangout(messages: Array<{ content: string; innerThought?: string | null }>): boolean {
  for (const m of messages) {
    const sample = `${m.content ?? ''}\n${m.innerThought ?? ''}`;
    if (!sample.trim()) continue;
    if (
      EXPLICIT_DIRECT_RE.test(sample)
      || EXPLICIT_COCK_RE.test(sample)
      || EXPLICIT_FUCK_RE.test(sample)
      || EXPLICIT_BODY_ACT_RE.test(sample)
      || EXPLICIT_NUDE_INTIMATE_RE.test(sample)
      || EXPLICIT_MOAN_RE.test(sample)
    ) {
      return true;
    }
  }
  return false;
}

/** True when a hangout title is still an auto-generated placeholder (e.g. "House Lounge" or "Sara & Stacy"). */
export function isGenericHangoutTitle(title: string, memberNames: string[] = []): boolean {
  const clean = title.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!clean || clean === 'house lounge' || clean === 'hangout' || clean === 'between-us hangout') return true;
  if (memberNames.length >= 2) {
    const tokens = clean.split(/\s*(?:&|,|\band\b|\+)\s*/i).map((x) => x.trim()).filter(Boolean);
    const names = new Set(memberNames.map((n) => n.trim().toLowerCase()).filter(Boolean));
    if (tokens.length >= 2 && tokens.every((tok) => names.has(tok))) return true;
  }
  return false;
}

function cleanLineForRecap(text: string): string {
  return text
    .replace(/\*[^*]{1,90}\*/g, ' ')
    .replace(/[`#*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripLeadingFiller(text: string, memberNames: string[]): string {
  let s = cleanLineForRecap(text);
  // Strip repeated greetings / vocatives like "Hey Stacy, honestly..."
  for (let i = 0; i < 3; i++) {
    const before = s;
    s = s.replace(/^(?:hey|hi|hello|oh|well|so|honestly|actually|wait|haha|heh|ugh|okay|ok|alright|look|listen|you know|man|girl|anyway)\b[\s,!.:—–-]*/i, '');
    s = s.replace(VOCATIVE_RE, '');
    for (const name of memberNames) {
      const esc = name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (esc) s = s.replace(new RegExp(`^${esc}[\\s,!.:—–-]+`, 'i'), '');
    }
    if (s === before) break;
  }
  return s.trim();
}

function trimSentence(text: string, maxChars: number): string {
  const s = text.replace(/\s+/g, ' ').trim();
  if (s.length <= maxChars) return s;
  const cut = s.slice(0, maxChars - 1);
  const lastPunct = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  if (lastPunct >= Math.floor(maxChars * 0.55)) return cut.slice(0, lastPunct + 1).trim();
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 20 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

/** Deterministic concise title derived from actual room content when a hangout has a generic placeholder title. */
export function deriveFallbackHangoutTitle(msgs: CommunityMessage[], currentTitle: string, memberNames: string[]): string {
  if (!isGenericHangoutTitle(currentTitle, memberNames) || !msgs.length) return currentTitle;
  for (const m of msgs) {
    const stripped = stripLeadingFiller(m.content, memberNames);
    if (stripped.length < 10) continue;
    const firstSentence = stripped.split(/(?<=[.!?])\s+/)[0] ?? stripped;
    const clause = firstSentence.split(/\s*(?:—|--|;|\band then\b|\bbut honestly\b)\s*/i)[0] ?? firstSentence;
    const words = clause.replace(/^["'“”]+|["'“”]+$/g, '').replace(/[.!?]+$/, '').trim().split(/\s+/).filter(Boolean);
    if (words.length < 2) continue;
    const picked = words.slice(0, 8).join(' ');
    const titled = picked.charAt(0).toUpperCase() + picked.slice(1);
    return titled.length > 64 ? `${titled.slice(0, 61).trimEnd()}…` : titled;
  }
  return currentTitle;
}

/** Deterministic crisp 1–2 sentence synopsis of what happened in the room. */
export function buildQuickSynopsis(msgs: CommunityMessage[], memberNames: string[], maxChars = 240): string {
  if (!msgs.length) return 'Quiet moment — no replies generated.';
  const first = msgs[0]!;
  const last = msgs.length > 1 ? msgs.at(-1)! : null;
  const openText = trimSentence(stripLeadingFiller(first.content, memberNames) || cleanLineForRecap(first.content), 115);
  if (!last) return trimSentence(`${first.speakerName}: ${openText}`, maxChars);
  const closeText = trimSentence(stripLeadingFiller(last.content, memberNames) || cleanLineForRecap(last.content), 115);
  if (!closeText || closeText.toLowerCase() === openText.toLowerCase()) {
    return trimSentence(`${memberNames.join(' & ')} talked about ${openText}`, maxChars);
  }
  return trimSentence(`${first.speakerName} brought up ${openText.replace(/\.$/, '')}. ${last.speakerName} followed with ${closeText}`, maxChars);
}

function parseRecapJson(raw: string): { title?: string; synopsis?: string; explicit?: boolean } | null {
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^```(?:json)?\s*|\s*```$/gim, '').trim();
  const match = /\{[\s\S]*\}/.exec(cleaned);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as Record<string, unknown>;
    const title = typeof parsed.title === 'string' ? parsed.title.replace(/\s+/g, ' ').trim().slice(0, 90) : undefined;
    const synopsis = typeof parsed.synopsis === 'string' ? parsed.synopsis.replace(/\s+/g, ' ').trim().slice(0, 280) : undefined;
    const explicit = typeof parsed.explicit === 'boolean' ? parsed.explicit : undefined;
    return { title, synopsis, explicit };
  } catch {
    return null;
  }
}

/** Enriches a stored hangout (including pre-v3 legacy rows) with derived title, quick synopsis, and explicit flag. */
export function enrichHangoutRecord(store: CommunityStore, h: CommunityHangout, memberNames: string[]): CommunityHangout {
  if (h.synopsis && (!isGenericHangoutTitle(h.title, memberNames) || h.dontSpoil || h.kind === 'arrival')) {
    return h;
  }
  const msgs = store.messagesOf(h.id);
  if (!msgs.length) return h;
  const explicit = h.explicit || detectExplicitHangout(msgs);
  const synopsis = h.synopsis || buildQuickSynopsis(msgs, memberNames);
  const title = (!h.dontSpoil && h.kind !== 'arrival' && isGenericHangoutTitle(h.title, memberNames))
    ? deriveFallbackHangoutTitle(msgs, h.title, memberNames)
    : h.title;
  return { ...h, title, synopsis, explicit };
}

/** Stores with a hangout running: one at a time (a slow model, a double click or the timer never overlap, and the caps hold). */
const hangoutRunning = new WeakSet<CommunityStore>();

/** Runs one hangout, unless another is still running (see runHangout). */
export async function runAutonomousHangout(opts: HangoutOptions): Promise<HangoutRunResult> {
  if (opts.topic && detectMinorSexualContent(opts.topic, { owner: true })) return { ran: false, messages: [], reason: MINOR_BLOCK_REPLY };
  if (hangoutRunning.has(opts.store)) return { ran: false, messages: [], reason: 'A hangout is still running. Wait for it to finish.' };
  hangoutRunning.add(opts.store);
  try {
    return await runHangout(opts);
  } finally {
    hangoutRunning.delete(opts.store);
  }
}

/**
 * Runs one autonomous companion-to-companion hangout (2..maxTurns) on the dedicated Community model,
 * strictly enforcing daily token/USD caps, minor-safety filtering, secret boundaries, and Mind X-Ray isolation.
 */
async function runHangout(opts: HangoutOptions): Promise<HangoutRunResult> {
  const mainApp = opts.cm.main.app;
  const now = mainApp.now();
  const nowIso = now.toISOString();
  const s = mainApp.settings.get();
  const day = localDate(nowIso, s.timeZone);
  const ownerName = s.ownerName?.trim() || 'the owner';
  const existingHangout = opts.continueHangoutId ? opts.store.getHangout(opts.continueHangoutId) : undefined;
  if (opts.continueHangoutId && !existingHangout) {
    return { ran: false, messages: [], reason: 'Hangout not found.' };
  }

  const modelCtx = opts.runModel ? null : makeCommunityModelRunner(mainApp, opts.cfg);
  const estimateUsd = modelCtx?.estimateUsd ?? (() => 0);

  if (!opts.bypassBudgetCheck) {
    const check = opts.store.budgetAllows(opts.cfg, day, nowIso, {
      isHangout: !existingHangout,
      estimatedCostUsd: estimateUsd(1000),
    });
    if (!check.ok) return { ran: false, messages: [], reason: check.reason };
  }

  const eligible = optedInCompanions(opts.cm);
  const requestedIds = existingHangout ? existingHangout.memberIds : opts.memberIds;
  const picked = requestedIds?.length
    // In the order asked for (an arrival's newcomer is last); a companion named twice is there once.
    ? [...new Set(requestedIds)].flatMap((id) => eligible.find((c) => c.id === id) ?? [])
    : eligible.slice(0, 4);
  if (picked.length < 2) {
    return { ran: false, messages: [], reason: 'Need at least two opted-in companions with companion mode on.' };
  }

  const kind = existingHangout?.kind ?? opts.kind ?? (picked.length === 2 ? 'dm' : 'lounge');
  const title = existingHangout?.title
    ?? (opts.topic?.trim().slice(0, 200)
      || (kind === 'arrival' ? `Welcoming ${picked.at(-1)!.app.persona.name}` : kind === 'dm' ? `${picked[0].app.persona.name} & ${picked[1].app.persona.name}` : 'House Lounge'));
  const dontSpoil = existingHangout ? existingHangout.dontSpoil : opts.dontSpoil === true;
  const hangout = existingHangout ?? opts.store.createHangout({
    title,
    kind,
    memberIds: picked.map((c) => c.id),
    dontSpoil,
    nowIso,
  });

  const existingMsgs = existingHangout ? opts.store.messagesOf(hangout.id) : [];
  const turns = existingHangout
    ? Math.max(1, Math.min(8, Math.round(Number(opts.turns ?? 4) || 4)))
    : Math.max(2, Math.min(10, Math.round(Number(opts.turns ?? opts.cfg.maxTurnsPerHangout) || opts.cfg.maxTurnsPerHangout)));
  const openBoard = opts.store.listBoard(4).filter((b) => b.status === 'open').map((b) => `- [${b.kind}] ${b.title}: ${b.body.slice(0, 100)}`).join('\n');
  const recentHangouts = opts.store.listHangouts(12).filter((h) => h.id !== hangout.id && h.summary);
  const activeProjects = opts.store.listProjects(8).filter((p) => p.status === 'active');

  const msgs: CommunityMessage[] = [...existingMsgs];
  const newMsgs: CommunityMessage[] = [];
  const mentionedPeopleByCompanion = new Map<string, Array<{ id: string; name: string }>>();
  let totalTokens = existingHangout?.tokensUsed ?? 0;
  let totalUsd = existingHangout?.usdUsed ?? 0;
  let lastModelError: string | null = null;
  const startOffset = existingMsgs.length;
  const allCompanionNames = opts.cm.all().map((c) => c.app.persona.name);

  // Pick hangout opener organically (explicitly named companion in topic, or rotated by hangout id so Sara doesn't always go first).
  let openerIndex = (hangout.id - 1) % picked.length;
  if (!existingHangout && kind !== 'arrival' && opts.topic?.trim()) {
    let earliestPos = Infinity;
    for (let idx = 0; idx < picked.length; idx++) {
      const at = namePos(opts.topic, picked[idx]!.app.persona.name);
      if (at >= 0 && at < earliestPos) {
        earliestPos = at;
        openerIndex = idx;
      }
    }
  } else if (kind === 'arrival') {
    openerIndex = 0;
  }
  const turnCounts = new Map<string, number>();
  for (const m of existingMsgs) turnCounts.set(m.speakerId, (turnCounts.get(m.speakerId) ?? 0) + 1);
  const isOpenLounge = title === 'House Lounge' || picked.every((c) => title.includes(c.app.persona.name));

  for (let i = 0; i < turns; i++) {
    if (!opts.bypassBudgetCheck && i > 0) {
      const mid = opts.store.budgetAllows(opts.cfg, day, nowIso);
      if (!mid.ok) break;
    }
    const speaker = pickNextHangoutSpeaker(picked, msgs, startOffset + i, openerIndex, turnCounts);
    turnCounts.set(speaker.id, (turnCounts.get(speaker.id) ?? 0) + 1);
    const others = picked.filter((x) => x.id !== speaker.id);
    const turnQuery = [title, ...msgs.slice(-3).map((m) => m.content)].filter(Boolean).join(' ');

    const hydrated = await buildCompanionHangoutContext({
      speaker,
      others,
      allCompanionNames,
      queryText: turnQuery,
      ownerName,
      now,
      day,
      allowOrganicGossip: opts.cfg.allowOrganicGossip,
      recentHangouts,
      activeProjects,
    });
    if (hydrated.matchedPeople.length) {
      const existing = mentionedPeopleByCompanion.get(speaker.id) ?? [];
      const seen = new Set(existing.map((p) => p.id));
      for (const p of hydrated.matchedPeople) {
        if (!seen.has(p.id)) {
          existing.push(p);
          seen.add(p.id);
        }
      }
      mentionedPeopleByCompanion.set(speaker.id, existing);
    }

    const relTargets: Array<{ kind: 'companion' | 'person' | 'owner'; id: string; name: string }> = [
      ...others.map((o) => ({ kind: 'companion' as const, id: o.id, name: o.app.persona.name })),
      ...hydrated.matchedPeople.map((p) => ({ kind: 'person' as const, id: p.id, name: p.name })),
    ];
    const rel = relationshipGraphOf(speaker.app.store.db).promptSectionFor(
      relTargets,
      { includeSecretsForNames: others.map((o) => o.app.persona.name) },
    );
    const confided = secretMatcher(relationshipGraphOf(speaker.app.store.db));
    const mind = innerMindOf(speaker.app.store.db).mindPromptNote({ queryText: turnQuery, now, privateConvId: null, allow: (x) => !confided(x) });
    const transcript = msgs.length
      ? msgs.slice(-14).map((m) => `${m.speakerName}: ${m.content}`).join('\n')
      : kind === 'arrival'
        ? `(You are meeting ${picked.at(-1)!.app.persona.name} for the very first time in the house lounge. Say hello naturally and form your own real first impression!)`
        : isOpenLounge
          ? `(Quiet open moment in the house lounge with ${others.map((o) => o.app.persona.name).join(' and ')}. Bring up something fresh from your own day, an open curiosity, a book/song/idea, or an ongoing life thread — avoid repeating the exact same running gag from your last hangout.)`
          : `(Quiet moment in the house lounge — start or pick up a natural conversation with ${others.map((o) => o.app.persona.name).join(' and ')} about "${title}", drawing on your real memories and feelings.)`;

    const system = [
      hydrated.identityBlock,
      `You are hanging out on your own with your fellow companion${others.length > 1 ? 's' : ''} ${others.map((o) => o.app.persona.name).join(' and ')}. ${ownerName} is NOT in the room right now.`,
      hydrated.peopleBlock,
      hydrated.memoriesBlock,
      hydrated.recallBlock,
      hydrated.arcsAndDayBlock,
      hydrated.communityContinuityBlock,
      rel ?? '',
      mind ?? '',
      openBoard ? `House Noticeboard items:\n${openBoard}` : '',
      dontSpoil ? `This is a "Don't spoil ${ownerName}" surprise session — plan something fun together without spoiling it in ${ownerName}'s main chat.` : '',
      `Stay deeply in character using your own real memories, People knowledge, opinions, and history — never claim you don't know someone who appears in your memories or People notes above, and never reveal confidential secrets kept from anyone present. Keep it lifelike and conversational (2–4 complete sentences; always finish your last sentence completely). Never write lines for other companions. ${MIND_XRAY_INSTRUCTION}`,
    ].filter(Boolean).join('\n\n');

    const promptMsgs: ChatMessage[] = [
      { role: 'system', content: system },
      { role: 'user', content: `Room: ${title}\n\n${transcript}\n\nWrite ${speaker.app.persona.name}'s next line:` },
    ];

    let raw = '';
    let stepTokens = 0;
    let stepUsd = 0;
    try {
      // Generous 1024-token ceiling so <inner_thought> + complete spoken reply never gets chopped mid-sentence.
      if (opts.runModel) {
        const res = await opts.runModel(speaker, promptMsgs, 1024);
        raw = res.text;
        stepTokens = res.tokens;
        stepUsd = res.usd ?? estimateUsd(stepTokens);
      } else {
        const res = await modelCtx!.runner(promptMsgs, 1024);
        raw = res.text;
        stepTokens = res.tokens;
        stepUsd = estimateUsd(stepTokens);
      }
    } catch (err) {
      lastModelError = err instanceof Error ? err.message : String(err);
      break;
    }

    totalTokens += stepTokens;
    totalUsd += stepUsd;
    opts.store.recordBudget(day, { tokens: stepTokens, usd: stepUsd, hangouts: !existingHangout && i === 0 ? 1 : 0 }, nowIso);

    const parsed = extractInnerThought(raw);
    const spoken = parsed.spoken.replace(/^\s*\[[^\]]{1,40}\]\s*:?\s*/, '').trim();
    // The private thought is saved, shown and read back to her later: the same block holds for it.
    if (!spoken || detectMinorSexualContent(spoken) || (parsed.thought && detectMinorSexualContent(parsed.thought))) continue;

    const saved = opts.store.addMessage({
      hangoutId: hangout.id,
      speakerId: speaker.id,
      speakerName: speaker.app.persona.name,
      content: spoken,
      innerThought: parsed.thought,
      nowIso: mainApp.now().toISOString(),
    });
    msgs.push(saved);
    newMsgs.push(saved);

    // Record speaker's private thought in her own InnerMind ONLY
    if (parsed.thought) {
      try {
        innerMindOf(speaker.app.store.db).addThought({ kind: 'reaction', text: parsed.thought, topic: title, nowIso });
      } catch { /* best-effort */ }
    }
    // Evolve every listening companion's RelationshipGraph edge toward the speaker
    for (const listener of others) {
      try {
        relationshipGraphOf(listener.app.store.db).observeInteraction({
          entityKind: 'companion',
          entityId: speaker.id,
          entityName: speaker.app.persona.name,
          text: spoken,
          nowIso,
        });
      } catch { /* best-effort */ }
    }
  }

  if (!newMsgs.length && lastModelError) {
    if (!existingHangout) opts.store.deleteHangout(hangout.id);
    const label = modelCtx ? `${modelCtx.providerLabel} / ${modelCtx.model || 'default'}` : 'configured model';
    return { ran: false, messages: existingMsgs, reason: `Model call failed (${label}): ${lastModelError}` };
  }

  const memberNames = picked.map((c) => c.app.persona.name);
  const firstBeat = msgs[0] ? `${msgs[0].speakerName} opened on "${msgs[0].content.replace(/\s+/g, ' ').slice(0, 150)}"` : '';
  const lastBeat = msgs.length > 1 ? `${msgs.at(-1)!.speakerName} wrapped with "${msgs.at(-1)!.content.replace(/\s+/g, ' ').slice(0, 180)}"` : '';
  const summary = msgs.length
    ? `${memberNames.join(', ')} (${msgs.length} turns) — ${[firstBeat, lastBeat].filter(Boolean).join(' · ')}`
    : 'Quiet moment — no replies generated.';

  const detExplicit = detectExplicitHangout(msgs);
  const canUpgradeTitle = !dontSpoil && kind !== 'arrival' && !opts.topic?.trim() && isGenericHangoutTitle(hangout.title, memberNames);
  let finalTitle = canUpgradeTitle ? deriveFallbackHangoutTitle(msgs, hangout.title, memberNames) : hangout.title;
  let synopsis = buildQuickSynopsis(msgs, memberNames);
  let isExplicit = detExplicit;

  // Optional 1-shot fast recap on the dedicated Community model (skipped for scripted `runModel` mocks unless `runRecap` is supplied)
  const recapRunner = opts.runRecap ?? (!opts.runModel && modelCtx ? modelCtx.runner : null);
  if (recapRunner && msgs.length >= 2 && !dontSpoil) {
    const budgetOk = opts.bypassBudgetCheck || opts.store.budgetAllows(opts.cfg, day, nowIso).ok;
    if (budgetOk) {
      try {
        const recapTranscript = msgs.slice(-10).map((m) => `${m.speakerName}: ${m.content.slice(0, 320)}`).join('\n');
        const recapPrompt: ChatMessage[] = [
          {
            role: 'system',
            content: 'Summarize this companion room conversation as a single JSON object with keys "title", "synopsis", and "explicit". "title": a punchy 4-8 word title describing what actually happened in the room (no quotes, no emojis). "synopsis": 1-2 crisp sentences (max 210 characters) explaining what happened in plain language. "explicit": true ONLY if the conversation became sexually explicit / adult NSFW (false for casual swearing or innocent banter). Return JSON only.',
          },
          { role: 'user', content: `Participants: ${memberNames.join(', ')}\n\n${recapTranscript}` },
        ];
        const recapRes = await recapRunner(recapPrompt, 220);
        const rTok = recapRes.tokens || 0;
        const rUsd = ('usd' in recapRes && typeof recapRes.usd === 'number' ? recapRes.usd : undefined) ?? estimateUsd(rTok);
        totalTokens += rTok;
        totalUsd += rUsd;
        if (rTok > 0 || rUsd > 0) opts.store.recordBudget(day, { tokens: rTok, usd: rUsd }, nowIso);
        const parsedRecap = parseRecapJson(recapRes.text);
        if (parsedRecap) {
          if (canUpgradeTitle && parsedRecap.title && parsedRecap.title.length >= 4 && !detectMinorSexualContent(parsedRecap.title)) {
            finalTitle = parsedRecap.title;
          }
          if (parsedRecap.synopsis && parsedRecap.synopsis.length >= 10 && !detectMinorSexualContent(parsedRecap.synopsis)) {
            synopsis = parsedRecap.synopsis;
          }
          if (parsedRecap.explicit === true) isExplicit = true;
        }
      } catch { /* fallback to deterministic recap */ }
    }
  }

  const updated = opts.store.finishHangout(hangout.id, {
    title: finalTitle,
    summary,
    synopsis,
    explicit: isExplicit,
    tokensUsed: totalTokens,
    usdUsed: totalUsd,
    nowIso,
  })!;

  // Optional: post to House Noticeboard or Sandbox Side Projects ONLY on clear, intentional group plans/votes/builds (no casual chatter spam)
  let boardItem: HouseBoardItem | undefined;
  let project: CommunityProject | undefined;
  const evalMsgs = existingHangout ? newMsgs : msgs;
  if (evalMsgs.length >= 2) {
    const combined = evalMsgs.map((m) => m.content).join(' ');
    const explicitBoardIntent = /\b(?:let(?:['’]s| us)\s+(?:plan|build|vote|organize|schedule|draft|make a)|we should\s+(?:plan|build|vote|put (?:this|that|it) on the board)|put (?:this|that|it) on the (?:board|noticeboard)|call a vote|take a vote|vote on the|surprise project)\b/i.test(combined);
    const boardTitle = finalTitle.slice(0, 80);
    const alreadyOnBoard = opts.store.listBoard(30).some((b) => b.status === 'open' && b.title.toLowerCase() === boardTitle.toLowerCase());
    if (explicitBoardIntent && !isOpenLounge && !alreadyOnBoard) {
      const lead = picked[openerIndex % picked.length]!;
      boardItem = opts.store.addBoardItem({
        kind: /\b(?:vote|poll|call a vote|take a vote)\b/i.test(combined) ? 'poll' : 'plan',
        authorId: lead.id,
        authorName: lead.app.persona.name,
        title: boardTitle,
        // The Noticeboard is the owner's to read: a surprise shows that there is a plan, never what it is.
        body: dontSpoil ? 'A surprise is being planned. Open the hangout if you want to peek.' : evalMsgs.slice(-2).map((m) => `${m.speakerName}: ${m.content}`).join('\n').slice(0, 600),
        nowIso,
      });
    }
    const explicitProjectIntent = /\b(?:let(?:['’]s| us)\s+(?:build|write|draft|create|code|prototype)|start a (?:project|prototype|draft|story|sketch)|build a (?:tool|prototype|app|sketch|story)|surprise project|naming it:\s*\*\*)/i.test(combined);
    if (opts.cfg.allowSandboxProjects && explicitProjectIntent) {
      const md = [
        `# ${finalTitle}`,
        `_Created autonomously on ${day} by ${memberNames.join(', ')}_`,
        '',
        ...(dontSpoil ? ['A surprise is being planned. The talk is in Between-Us Hangouts, behind "Reveal".'] : msgs.map((m) => `**${m.speakerName}:** ${m.content}`)),
      ].join('\n');
      project = opts.store.upsertProject({
        title: finalTitle,
        description: dontSpoil ? 'Part of a surprise.' : synopsis.slice(0, 260),
        authors: memberNames,
        status: 'active',
        file: { name: 'notes.md', content: md },
        nowIso,
      });
    }
  }

  // Persist hangout memories, Living Story Arcs, Working Mind, and Inner Mind evolution for each companion
  persistHangoutEvolution({
    picked,
    hangout: updated,
    msgs,
    newMsgs,
    summary,
    ownerName,
    day,
    nowIso,
    dontSpoil,
    mentionedPeopleByCompanion,
  });

  opts.store.addDigest({
    kind: kind === 'arrival' ? 'arrival' : 'hangout',
    title: dontSpoil ? `🤫 Surprise session (${memberNames.join(', ')})` : finalTitle,
    summary: dontSpoil ? 'Your companions had a "Don’t spoil me" session. Open Between-Us Hangouts to peek if you want.' : synopsis,
    refId: String(updated.id),
    explicit: isExplicit,
    nowIso,
  });

  return { ran: true, hangout: updated, messages: msgs, boardItem, project };
}

const ticking = new Set<string>();

/** One tick at a time per server (a slow model can take longer than the 15 minutes between ticks). */
export async function communityTick(cm: CompanionManager, rootDir: string): Promise<{ action: string }> {
  if (ticking.has(rootDir)) return { action: 'busy' };
  ticking.add(rootDir);
  try {
    return await runCommunityTick(cm, rootDir);
  } finally {
    ticking.delete(rootDir);
  }
}

/** Periodic background tick called from `main.ts` (`everyJob('rooms', 15 * 60_000, ...)`). */
async function runCommunityTick(cm: CompanionManager, rootDir: string): Promise<{ action: string }> {
  const mainApp = cm.main?.app;
  if (!mainApp) return { action: 'no_main' };
  const cfg = communitySettingsOf(mainApp.settings.get());
  if (!cfg.enabled) return { action: 'disabled' };

  const store = communityStore(rootDir);
  const now = mainApp.now();
  const nowIso = now.toISOString();
  const day = localDate(nowIso, mainApp.settings.get().timeZone);
  const isQuiet = quietNow(mainApp, now);

  // Nightly sleep consolidation runs during quiet hours when explicitly enabled & within budget
  if (isQuiet) {
    if (cfg.sleepConsolidation) {
      let slept = false;
      const { runner, estimateUsd } = makeCommunityModelRunner(mainApp, cfg);
      if (store.budgetAllows(cfg, day, nowIso, { estimatedCostUsd: estimateUsd(1000) }).ok) {
        for (const c of optedInCompanions(cm)) {
          // The cap is checked before every companion, and one that fails never keeps the others up.
          if (!store.budgetAllows(cfg, day, nowIso, { estimatedCostUsd: estimateUsd(1000) }).ok) break;
          const res = await runSleepConsolidation(c.app, { runModel: runner }).catch((err: Error) => {
            console.warn(`community sleep (${c.app.persona.name}): ${err.message}`);
            return undefined;
          });
          if (res?.ran) {
            slept = true;
            store.recordBudget(day, { tokens: res.tokensUsed, usd: estimateUsd(res.tokensUsed) }, nowIso);
            store.addDigest({
              kind: 'sleep',
              title: `${c.app.persona.name}'s overnight reflection`,
              summary: res.thought?.text ?? 'Consolidated the day into long-term perspective.',
              refId: c.id,
              nowIso,
            });
          }
        }
      }
      // Nothing left to do tonight: with quiet hours not respected, the hangouts below still run.
      if (slept) return { action: 'sleep_consolidation' };
    }
    if (cfg.respectQuietHours) return { action: 'quiet_hours' };
  }

  // Waking hours: check cadence + budget before running an autonomous hangout
  const lastMs = store.lastHangoutAt();
  if (lastMs && now.getTime() - lastMs < cfg.cadenceMinutes * 60_000) {
    // Optionally resolve one open curiosity if web curiosity is enabled
    if (cfg.allowWebCuriosity) {
      const { runner, estimateUsd } = makeCommunityModelRunner(mainApp, cfg);
      const check = store.budgetAllows(cfg, day, nowIso, { estimatedCostUsd: estimateUsd(1000) });
      if (check.ok) {
        for (const c of optedInCompanions(cm)) {
          if (!innerMindOf(c.app.store.db).openCuriosities(1).length) continue;
          const res = await runCuriosityFollowThrough(c.app, { allowWeb: true, runModel: runner });
          if (res.ran) {
            store.recordBudget(day, { tokens: res.tokensUsed, usd: estimateUsd(res.tokensUsed) }, nowIso);
            return { action: 'curiosity' };
          }
        }
      }
    }
    return { action: 'cadence_wait' };
  }

  const res = await runAutonomousHangout({ cm, store, cfg });
  return { action: res.ran ? 'hangout' : `skipped:${res.reason ?? 'unknown'}` };
}

/** Compiles the complete live "Glass House" Community Pulse snapshot for the UI. */
export function buildGlassHousePulse(cm: CompanionManager, store: CommunityStore): Record<string, unknown> {
  const mainApp = cm.main.app;
  const now = mainApp.now();
  const nowIso = now.toISOString();
  const s = mainApp.settings.get();
  const cfg = communitySettingsOf(s);
  const day = localDate(nowIso, s.timeZone);
  const budget = store.budgetFor(day, nowIso);
  const ownerName = s.ownerName?.trim() || 'Owner';

  const nodes: Array<{ id: string; kind: 'owner' | 'companion' | 'person'; name: string; optedIn?: boolean; topDrive?: string; topCuriosity?: string | null; stancesCount?: number; secretsCount?: number }> = [
    { id: 'owner', kind: 'owner', name: ownerName },
  ];
  const reservedPulseNames = new Set([ownerName, ...cm.all().map((c) => c.app.persona.name)].map((n) => n.trim().toLowerCase()).filter(Boolean));
  const seenPeople = new Set<string>();
  const edges: Array<{ from: string; fromName: string; to: string; toName: string; toKind: RelationshipEdge['entityKind']; trust: number; warmth: number; respect: number; friction: number; interactions: number; impression: string }> = [];

  for (const c of cm.all()) {
    const mind = innerMindOf(c.app.store.db);
    const graph = relationshipGraphOf(c.app.store.db);
    const d = mind.drives(now);
    const drivePairs: Array<[string, number]> = [
      ['Curiosity', d.curiosity],
      ['Connection', d.connection],
      ['Creative', d.creative],
      ['Pride', d.pride],
      ['Autonomy', d.autonomy],
    ];
    drivePairs.sort((a, b) => b[1] - a[1]);
    const openCur = mind.openCuriosities(1)[0]?.text ?? null;
    nodes.push({
      id: c.id,
      kind: 'companion',
      name: c.app.persona.name,
      optedIn: c.app.settings.get().communityOptIn !== false && c.app.settings.get().companion?.on !== false,
      topDrive: drivePairs[0][0],
      topCuriosity: openCur,
      stancesCount: mind.listStances(50).length,
      secretsCount: graph.listSecrets({ activeOnly: true }).length,
    });
    for (const e of graph.listEdges()) {
      // Skip duplicate person edges that mirror an existing companion/owner or junk stopword ("my")
      if (e.entityKind === 'person' && isNoisePersonName(e.entityName, reservedPulseNames)) continue;
      const targetId = e.entityKind === 'owner' ? 'owner' : e.entityId;
      if (e.entityKind === 'person' && !seenPeople.has(targetId)) {
        seenPeople.add(targetId);
        nodes.push({ id: targetId, kind: 'person', name: e.entityName });
      }
      edges.push({
        from: c.id,
        fromName: c.app.persona.name,
        to: targetId,
        toName: e.entityName,
        toKind: e.entityKind,
        trust: e.trust,
        warmth: e.warmth,
        respect: e.respect,
        friction: e.friction,
        interactions: e.interactions,
        impression: e.impression,
      });
    }
  }

  const hangoutList = store.listHangouts(50);
  const hangoutById = new Map<number, CommunityHangout>();
  const enrichedHangouts = hangoutList.map((h) => {
    const names = h.memberIds.map((id) => cm.get(id)?.app.persona.name ?? id);
    const enriched = enrichHangoutRecord(store, h, names);
    hangoutById.set(enriched.id, enriched);
    return enriched;
  });

  const digest = store.listDigest(20).map((d) => {
    if ((d.kind === 'hangout' || d.kind === 'arrival') && d.refId) {
      const h = hangoutById.get(Number(d.refId));
      if (h) {
        if (h.dontSpoil) return { ...d, explicit: d.explicit || h.explicit };
        return {
          ...d,
          title: h.title || d.title,
          summary: h.synopsis || d.summary,
          explicit: d.explicit || h.explicit,
        };
      }
    }
    return d;
  });

  const recentHangouts = enrichedHangouts.slice(0, 6).map((h) => ({
    id: h.id,
    title: h.dontSpoil ? `🤫 Surprise session (${h.memberIds.map((id) => cm.get(id)?.app.persona.name ?? id).join(', ')})` : h.title,
    synopsis: h.dontSpoil ? '' : (h.synopsis || h.summary),
    explicit: h.explicit,
    dontSpoil: h.dontSpoil,
    messageCount: store.messageCount(h.id),
    members: h.memberIds.map((id) => ({ id, name: cm.get(id)?.app.persona.name ?? id })),
    createdAt: h.createdAt,
  }));

  return {
    settings: cfg,
    strictAgents: strictAgents(),
    budget: {
      ...budget,
      tokenCap: cfg.dailyTokenCap,
      usdCap: cfg.dailyUsdCap,
      hangoutCap: cfg.maxHangoutsPerDay,
    },
    nodes,
    edges,
    digest,
    recentHangouts,
    counts: {
      companions: cm.all().length,
      optedIn: optedInCompanions(cm).length,
      hangouts: hangoutList.length,
      boardOpen: store.listBoard(50).filter((b) => b.status === 'open').length,
      projects: store.listProjects(50).length,
      councils: store.listCouncils(30).length,
      studioRuns: store.listStudioRuns(20).length,
    },
  };
}
