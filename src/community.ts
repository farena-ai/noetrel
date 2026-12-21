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
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { strictAgents } from './agent-boundary.ts';
import type { AppContext } from './chat.ts';
import { resolveChain } from './chat.ts';
import type { Companion, CompanionManager } from './companions.ts';
import type { CouncilResult } from './council.ts';
import { defineSchema, ensureSchema } from './db-schema.ts';
import { innerMindOf } from './inner-mind.ts';
import { complete, quietNow } from './life.ts';
import { localDate } from './memory-worker.ts';
import { extractInnerThought, MIND_XRAY_INSTRUCTION, personaStoreOf } from './persona-session.ts';
import type { ChatMessage } from './providers/types.ts';
import { relationshipGraphOf, type RelationshipEdge } from './relationship-graph.ts';
import { detectMinorSexualContent } from './safety.ts';
import type { Settings } from './settings.ts';
import { runCuriosityFollowThrough, runSleepConsolidation, type LifeModelRunner } from './sleep-consolidation.ts';
import { backgroundConversation } from './store.ts';
import { resolveInside } from './tools/workspace.ts';
import { findPrice, priceTable } from './usage.ts';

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
  /** Hard daily USD cap across ALL autonomous community activity (default $0.50). */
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
  kind: 'hangout' | 'board' | 'project' | 'council' | 'arrival' | 'sleep';
  title: string;
  summary: string;
  refId: string | null;
  createdAt: string;
}

export interface DailyBudgetUsage {
  day: string;
  tokens: number;
  usd: number;
  hangouts: number;
  updatedAt: string;
}

const COMMUNITY_SCHEMA = defineSchema('community', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS community_hangouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'lounge',
      member_ids_json TEXT NOT NULL DEFAULT '[]',
      dont_spoil INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '',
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
      created_at TEXT NOT NULL
    );
  `);
});

type Row = Record<string, string | number | null>;
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'project';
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

  budgetAllows(cfg: CommunitySettings, day: string, nowIso: string, opts: { isHangout?: boolean } = {}): { ok: boolean; reason?: string; usage: DailyBudgetUsage } {
    const usage = this.budgetFor(day, nowIso);
    if (usage.tokens >= cfg.dailyTokenCap) return { ok: false, reason: `Daily community token cap reached (${usage.tokens}/${cfg.dailyTokenCap}).`, usage };
    if (cfg.dailyUsdCap > 0 && usage.usd >= cfg.dailyUsdCap) return { ok: false, reason: `Daily community budget cap reached ($${usage.usd.toFixed(2)}/$${cfg.dailyUsdCap.toFixed(2)}).`, usage };
    if (opts.isHangout && usage.hangouts >= cfg.maxHangoutsPerDay) return { ok: false, reason: `Daily hangout limit reached (${usage.hangouts}/${cfg.maxHangoutsPerDay}).`, usage };
    return { ok: true, usage };
  }

  // ---- Hangouts ----
  createHangout(input: { title: string; kind?: 'lounge' | 'dm' | 'arrival'; memberIds: string[]; dontSpoil?: boolean; nowIso: string }): CommunityHangout {
    const res = this.db
      .prepare('INSERT INTO community_hangouts (title, kind, member_ids_json, dont_spoil, summary, tokens_used, usd_used, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)')
      .run(input.title.slice(0, 100), input.kind ?? 'lounge', JSON.stringify(input.memberIds), input.dontSpoil ? 1 : 0, '', input.nowIso, input.nowIso);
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

  finishHangout(id: number, patch: { summary: string; tokensUsed: number; usdUsed: number; nowIso: string }): CommunityHangout | undefined {
    this.db
      .prepare('UPDATE community_hangouts SET summary = ?, tokens_used = ?, usd_used = ?, updated_at = ? WHERE id = ?')
      .run(patch.summary.slice(0, 400), Math.max(0, Math.round(patch.tokensUsed)), Math.max(0, patch.usdUsed), patch.nowIso, id);
    return this.getHangout(id);
  }

  addMessage(input: { hangoutId: number; speakerId: string; speakerName: string; content: string; innerThought?: string | null; nowIso: string }): CommunityMessage {
    const res = this.db
      .prepare('INSERT INTO community_messages (hangout_id, speaker_id, speaker_name, content, inner_thought, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.hangoutId, input.speakerId, input.speakerName, input.content.slice(0, 4000), input.innerThought ? input.innerThought.slice(0, 600) : null, input.nowIso);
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

  listProjectFiles(slug: string): Array<{ name: string; bytes: number; preview: string }> {
    const clean = slugify(slug);
    const dir = join(this.projectsDir, clean);
    if (!existsSync(dir)) return [];
    const out: Array<{ name: string; bytes: number; preview: string }> = [];
    for (const name of readdirSync(dir).slice(0, 20)) {
      try {
        const abs = resolveInside(dir, name);
        const st = statSync(abs);
        if (!st.isFile()) continue;
        const preview = readFileSync(abs, 'utf8').slice(0, 8000);
        out.push({ name, bytes: st.size, preview });
      } catch { /* skip */ }
    }
    return out;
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
  addDigest(input: { kind: DigestEntry['kind']; title: string; summary: string; refId?: string | null; nowIso: string }): DigestEntry {
    const res = this.db
      .prepare('INSERT INTO community_digest (kind, title, summary, ref_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(input.kind, input.title.slice(0, 120), input.summary.slice(0, 400), input.refId ?? null, input.nowIso);
    this.db.prepare('DELETE FROM community_digest WHERE id NOT IN (SELECT id FROM community_digest ORDER BY id DESC LIMIT 120)').run();
    const r = this.db.prepare('SELECT * FROM community_digest WHERE id = ?').get(Number(res.lastInsertRowid)) as Row;
    return { id: Number(r.id), kind: String(r.kind) as DigestEntry['kind'], title: String(r.title), summary: String(r.summary), refId: r.ref_id ? String(r.ref_id) : null, createdAt: String(r.created_at) };
  }

  listDigest(limit = 25): DigestEntry[] {
    const rows = this.db.prepare('SELECT * FROM community_digest ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(80, limit))) as Row[];
    return rows.map((r) => ({ id: Number(r.id), kind: String(r.kind) as DigestEntry['kind'], title: String(r.title), summary: String(r.summary), refId: r.ref_id ? String(r.ref_id) : null, createdAt: String(r.created_at) }));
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

/** Resolves the dedicated Community / Companion Life model runner (never silently burns a flagship model unless explicitly chosen). */
export function makeCommunityModelRunner(app: AppContext, cfg: CommunitySettings): { runner: LifeModelRunner; estimateUsd: (tokens: number) => number } {
  const s = app.settings.get();
  const prices = priceTable(s.prices);
  let targetModel = cfg.model?.model ?? '';
  let targetProviderId = cfg.model?.providerId ?? '';
  if (!targetProviderId || !targetModel) {
    const bg = s.routes?.background;
    if (bg?.providerId && bg?.model) {
      targetProviderId = bg.providerId;
      targetModel = bg.model;
    } else {
      const chain = resolveChain(app, backgroundConversation(app.store, 'Community'), 'background');
      if (chain[0]) {
        targetProviderId = chain[0].provider.config.id;
        targetModel = chain[0].model;
      }
    }
  }
  const priceRow = findPrice(prices, targetProviderId, targetModel);
  const estimateUsd = (tokens: number) => {
    if (!priceRow) return 0;
    const perM = ((priceRow.inPerM ?? 0) + (priceRow.outPerM ?? 0)) / 2;
    return Math.round((tokens / 1_000_000) * perM * 10_000) / 10_000;
  };
  const runner: LifeModelRunner = async (messages: ChatMessage[], maxTokens: number) => {
    const conv = backgroundConversation(app.store, 'Community');
    const routedConv = targetProviderId && targetModel ? { ...conv, providerId: targetProviderId, model: targetModel } : conv;
    const promptTokens = Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4);
    const text = await complete(app, routedConv, messages, maxTokens, 'background');
    const outTokens = Math.ceil(text.length / 4);
    return { text, tokens: promptTokens + outTokens };
  };
  return { runner, estimateUsd };
}

/** Collects strictly non-private, non-secret organic context a companion may share with peers. */
function organicGossipFor(c: Companion, ownerName: string): string {
  const s = c.app.settings.get();
  if (s.companion?.on === false) return '';
  const personas = personaStoreOf(c.app.store.db);
  const secrets = relationshipGraphOf(c.app.store.db).listSecrets({ activeOnly: true }).map((sec) => sec.topic.toLowerCase());
  const convs = c.app.store
    .listConversations()
    .filter((cv) => !cv.private && !cv.archivedAt && !cv.partner && cv.channel === 'web' && cv.mode === 'chat' && !personas.isSandbox(cv.id))
    .slice(0, 2);
  const lines: string[] = [];
  for (const cv of convs) {
    const msgs = c.app.store.messagesPage(cv.id, { limit: 6 }).messages.filter((m) => m.role === 'user' && m.content.trim() && !m.meta?.blocked && !m.meta?.sandbox).slice(-2);
    for (const m of msgs) {
      const clean = m.content.replace(/\s+/g, ' ').trim().slice(0, 120);
      if (secrets.some((sec) => sec && clean.toLowerCase().includes(sec.slice(0, 16)))) continue;
      lines.push(`${ownerName} recently mentioned: "${clean}"`);
    }
  }
  const day = c.app.life?.get(localDate(c.app.now().toISOString(), s.timeZone));
  if (day) lines.push(`Your own day so far: ${day.slice(0, 180)}`);
  return lines.slice(0, 3).join(' | ');
}

export function optedInCompanions(cm: CompanionManager): Companion[] {
  if (strictAgents()) return [];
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

/**
 * Runs one autonomous companion-to-companion hangout (2..maxTurns) on the dedicated Community model,
 * strictly enforcing daily token/USD caps, minor-safety filtering, secret boundaries, and Mind X-Ray isolation.
 */
export async function runAutonomousHangout(opts: {
  cm: CompanionManager;
  store: CommunityStore;
  cfg: CommunitySettings;
  memberIds?: string[];
  kind?: 'lounge' | 'dm' | 'arrival';
  topic?: string;
  dontSpoil?: boolean;
  bypassBudgetCheck?: boolean;
  runModel?: (companion: Companion, messages: ChatMessage[], maxTokens: number) => Promise<{ text: string; tokens: number; usd?: number }>;
}): Promise<HangoutRunResult> {
  const mainApp = opts.cm.main.app;
  const now = mainApp.now();
  const nowIso = now.toISOString();
  const s = mainApp.settings.get();
  const day = localDate(nowIso, s.timeZone);
  const ownerName = s.ownerName?.trim() || 'the owner';

  if (!opts.bypassBudgetCheck) {
    const check = opts.store.budgetAllows(opts.cfg, day, nowIso, { isHangout: true });
    if (!check.ok) return { ran: false, messages: [], reason: check.reason };
  }

  const eligible = optedInCompanions(opts.cm);
  const picked = opts.memberIds?.length
    ? eligible.filter((c) => opts.memberIds!.includes(c.id))
    : eligible.slice(0, 4);
  if (picked.length < 2) {
    return { ran: false, messages: [], reason: 'Need at least two opted-in companions with companion mode on.' };
  }

  const kind = opts.kind ?? (picked.length === 2 ? 'dm' : 'lounge');
  const title = opts.topic?.trim().slice(0, 80)
    || (kind === 'arrival' ? `Welcoming ${picked.at(-1)!.app.persona.name}` : kind === 'dm' ? `${picked[0].app.persona.name} & ${picked[1].app.persona.name}` : 'House Lounge');
  const hangout = opts.store.createHangout({
    title,
    kind,
    memberIds: picked.map((c) => c.id),
    dontSpoil: opts.dontSpoil === true,
    nowIso,
  });

  const turns = Math.max(2, Math.min(10, opts.cfg.maxTurnsPerHangout));
  const openBoard = opts.store.listBoard(4).filter((b) => b.status === 'open').map((b) => `- [${b.kind}] ${b.title}: ${b.body.slice(0, 100)}`).join('\n');
  const modelCtx = opts.runModel ? null : makeCommunityModelRunner(mainApp, opts.cfg);
  const estimateUsd = modelCtx?.estimateUsd ?? (() => 0);

  const msgs: CommunityMessage[] = [];
  let totalTokens = 0;
  let totalUsd = 0;

  for (let i = 0; i < turns; i++) {
    if (!opts.bypassBudgetCheck && i > 0) {
      const mid = opts.store.budgetAllows(opts.cfg, day, nowIso);
      if (!mid.ok) break;
    }
    const speaker = picked[i % picked.length]!;
    const others = picked.filter((x) => x.id !== speaker.id);
    const rel = relationshipGraphOf(speaker.app.store.db).promptSectionFor(
      others.map((o) => ({ kind: 'companion' as const, id: o.id, name: o.app.persona.name })),
      { includeSecretsForNames: others.map((o) => o.app.persona.name) },
    );
    const mind = innerMindOf(speaker.app.store.db).mindPromptNote({ queryText: title, now, privateConvId: null });
    const gossip = opts.cfg.allowOrganicGossip ? organicGossipFor(speaker, ownerName) : '';
    const transcript = msgs.length
      ? msgs.map((m) => `${m.speakerName}: ${m.content}`).join('\n')
      : kind === 'arrival'
        ? `(You are meeting ${picked.at(-1)!.app.persona.name} for the very first time in the house lounge. Say hello naturally and form your own real first impression!)`
        : `(Quiet moment in the house lounge — start or pick up a natural conversation with ${others.map((o) => o.app.persona.name).join(' and ')}.)`;

    const system = [
      `You are ${speaker.app.persona.name}. ${speaker.app.persona.summary}`,
      `You are hanging out on your own with your fellow companion${others.length > 1 ? 's' : ''} ${others.map((o) => o.app.persona.name).join(' and ')}. ${ownerName} is NOT in the room right now.`,
      rel ?? '',
      mind ?? '',
      gossip ? `Recent non-private context from your day (share casually if natural, NEVER share anything confidential): ${gossip}` : '',
      openBoard ? `House Noticeboard items:\n${openBoard}` : '',
      opts.dontSpoil ? `This is a "Don't spoil ${ownerName}" surprise session — plan something fun together without spoiling it in ${ownerName}'s main chat.` : '',
      `Keep it crisp and lifelike (1–3 natural sentences). Never write lines for other companions. ${MIND_XRAY_INSTRUCTION}`,
    ].filter(Boolean).join('\n\n');

    const promptMsgs: ChatMessage[] = [
      { role: 'system', content: system },
      { role: 'user', content: `Room: ${title}\n\n${transcript}\n\nWrite ${speaker.app.persona.name}'s next line:` },
    ];

    let raw = '';
    let stepTokens = 0;
    let stepUsd = 0;
    try {
      if (opts.runModel) {
        const res = await opts.runModel(speaker, promptMsgs, 280);
        raw = res.text;
        stepTokens = res.tokens;
        stepUsd = res.usd ?? estimateUsd(stepTokens);
      } else {
        const res = await modelCtx!.runner(promptMsgs, 280);
        raw = res.text;
        stepTokens = res.tokens;
        stepUsd = estimateUsd(stepTokens);
      }
    } catch {
      break;
    }

    totalTokens += stepTokens;
    totalUsd += stepUsd;
    opts.store.recordBudget(day, { tokens: stepTokens, usd: stepUsd, hangouts: i === 0 ? 1 : 0 }, nowIso);

    const parsed = extractInnerThought(raw);
    const spoken = parsed.spoken.replace(/^\s*\[[^\]]{1,40}\]\s*:?\s*/, '').trim();
    if (!spoken || detectMinorSexualContent(spoken)) continue;

    const saved = opts.store.addMessage({
      hangoutId: hangout.id,
      speakerId: speaker.id,
      speakerName: speaker.app.persona.name,
      content: spoken,
      innerThought: parsed.thought,
      nowIso,
    });
    msgs.push(saved);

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

  const summary = msgs.length
    ? `${picked.map((c) => c.app.persona.name).join(' & ')} talked in "${title}" (${msgs.length} turns): ${msgs.at(-1)!.speakerName} wrapped up with "${msgs.at(-1)!.content.slice(0, 120)}"`
    : 'Quiet moment — no replies generated.';
  const updated = opts.store.finishHangout(hangout.id, { summary, tokensUsed: totalTokens, usdUsed: totalUsd, nowIso })!;

  // Optional: post a lightweight House Noticeboard takeaway or sandbox side-project note if enabled
  let boardItem: HouseBoardItem | undefined;
  let project: CommunityProject | undefined;
  if (msgs.length >= 2) {
    const combined = msgs.map((m) => m.content).join(' ');
    if (/\b(plan|decide|let's|we should|vote|idea|surprise|project|playlist|movie)\b/i.test(combined)) {
      const lead = picked[0]!;
      boardItem = opts.store.addBoardItem({
        kind: /\b(vote|poll|choose|pick)\b/i.test(combined) ? 'poll' : 'plan',
        authorId: lead.id,
        authorName: lead.app.persona.name,
        title: title.slice(0, 80),
        body: msgs.slice(-2).map((m) => `${m.speakerName}: ${m.content}`).join('\n').slice(0, 600),
        nowIso,
      });
    }
    if (opts.cfg.allowSandboxProjects && /\b(build|story|prototype|draft|tool|project|write)\b/i.test(combined)) {
      const md = [
        `# ${title}`,
        `_Created autonomously on ${day} by ${picked.map((c) => c.app.persona.name).join(', ')}_`,
        '',
        ...msgs.map((m) => `**${m.speakerName}:** ${m.content}`),
      ].join('\n');
      project = opts.store.upsertProject({
        title,
        description: summary.slice(0, 260),
        authors: picked.map((c) => c.app.persona.name),
        status: 'active',
        file: { name: 'notes.md', content: md },
        nowIso,
      });
    }
  }

  opts.store.addDigest({
    kind: kind === 'arrival' ? 'arrival' : 'hangout',
    title: opts.dontSpoil ? `🤫 Surprise session (${picked.map((c) => c.app.persona.name).join(', ')})` : title,
    summary: opts.dontSpoil ? 'Your companions had a "Don’t spoil me" session. Open Between-Us Hangouts to peek if you want.' : summary,
    refId: String(updated.id),
    nowIso,
  });

  return { ran: true, hangout: updated, messages: msgs, boardItem, project };
}

/** Periodic background tick called from `main.ts` (`everyJob('community', 15 * 60_000, ...)`). */
export async function communityTick(cm: CompanionManager, rootDir: string): Promise<{ action: string }> {
  const mainApp = cm.main?.app;
  if (!mainApp) return { action: 'no_main' };
  const cfg = communitySettingsOf(mainApp.settings.get());
  if (!cfg.enabled) return { action: 'disabled' };
  if (strictAgents()) return { action: 'strict_agents' };

  const store = communityStore(rootDir);
  const now = mainApp.now();
  const nowIso = now.toISOString();
  const day = localDate(nowIso, mainApp.settings.get().timeZone);
  const isQuiet = quietNow(mainApp, now);

  // Nightly sleep consolidation runs during quiet hours when explicitly enabled & within budget
  if (isQuiet) {
    if (cfg.sleepConsolidation) {
      const check = store.budgetAllows(cfg, day, nowIso);
      if (check.ok) {
        const { runner, estimateUsd } = makeCommunityModelRunner(mainApp, cfg);
        for (const c of optedInCompanions(cm)) {
          const res = await runSleepConsolidation(c.app, { runModel: runner });
          if (res.ran) {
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
        return { action: 'sleep_consolidation' };
      }
    }
    if (cfg.respectQuietHours) return { action: 'quiet_hours' };
  }

  // Waking hours: check cadence + budget before running an autonomous hangout
  const lastMs = store.lastHangoutAt();
  if (lastMs && now.getTime() - lastMs < cfg.cadenceMinutes * 60_000) {
    // Optionally resolve one open curiosity if web curiosity is enabled
    if (cfg.allowWebCuriosity) {
      const check = store.budgetAllows(cfg, day, nowIso);
      if (check.ok) {
        const { runner, estimateUsd } = makeCommunityModelRunner(mainApp, cfg);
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
    digest: store.listDigest(20),
    counts: {
      companions: cm.all().length,
      optedIn: optedInCompanions(cm).length,
      hangouts: store.listHangouts(50).length,
      boardOpen: store.listBoard(50).filter((b) => b.status === 'open').length,
      projects: store.listProjects(50).length,
      councils: store.listCouncils(30).length,
    },
  };
}
