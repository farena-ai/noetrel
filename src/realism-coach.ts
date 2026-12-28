/**
 * 8.4.0 Pillar 3: Overnight "Realism Coach" & Autobiographical Life Timeline Distillation.
 *
 * Runs locally (zero external API calls required; 100% Private Local compatible):
 * 1. Audits recent Discord, Telegram, and web exchanges for 6 real human-realism metrics:
 *    - Peer Echo / Parroting rate (`isPeerEcho` across sibling companions)
 *    - Casual Length Bloat ratio (assistant words vs short casual user lines)
 *    - Self-Recycling rate (repeated openings / reused phrases across recent replies)
 *    - Robotic Helpdesk-Offer rate ("say so and I'll pull the notes", "let me know if you want me to...")
 *    - Forced Interview-Question rate (ending every casual reply with a question)
 *    - Timeout / Fallback Flip rate (fallback notices logged in recent window)
 *    Produces a 0–100 Realism Score + concrete 1-click tuning recommendations.
 * 2. Distills a clean, privacy-walled autobiographical Life Timeline (`life_timeline` table) from
 *    recent hangouts, milestones, and owner chats without ever mixing private owner notes into guest scopes.
 */
import type { DatabaseSync } from 'node:sqlite';
import { isPeerEcho } from './bridges/discord-social-broker.ts';
import type { AppContext } from './chat.ts';
import { hangoutAllowedFor, type CommunityStore } from './community.ts';
import { defineSchema, ensureSchema } from './db-schema.ts';

export const REALISM_COACH_SCHEMA = defineSchema('realism_coach', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS realism_audits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      score INTEGER NOT NULL,
      messages_scanned INTEGER NOT NULL DEFAULT 0,
      metrics_json TEXT NOT NULL DEFAULT '{}',
      recommendations_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS life_timeline (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_date TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'milestone',
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      companions_json TEXT NOT NULL DEFAULT '[]',
      source_key TEXT NOT NULL UNIQUE,
      private_only INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_life_timeline_date ON life_timeline(entry_date DESC, id DESC);
  `);
});

export interface RealismMetrics {
  echoCount: number;
  bloatRatio: number;
  selfRecycleRate: number;
  helpdeskOfferRate: number;
  forcedQuestionRate: number;
  fallbackFlipCount: number;
}

export interface RealismRecommendation {
  id: string;
  title: string;
  detail: string;
  action: 'raise_timeout' | 'tighten_texting' | 'enable_social' | 'info';
  patch?: Record<string, unknown>;
  applied?: boolean;
}

export interface RealismAuditRecord {
  id: number;
  score: number;
  messagesScanned: number;
  metrics: RealismMetrics;
  recommendations: RealismRecommendation[];
  createdAt: string;
}

export interface LifeTimelineEntry {
  id: number;
  date: string;
  category: 'milestone' | 'relationship' | 'project' | 'hangout' | 'inside-joke';
  title: string;
  summary: string;
  companions: string[];
  sourceKey: string;
  privateOnly: boolean;
  createdAt: string;
}

const HELPDESK_RE = /\b(?:say so and i['’]?ll|let me know if you['’]?d? (?:like|want) me to|if you want me to (?:look|pull|check|search)|feel free to ask|happy to help with that|just say the word and i['’]?ll)\b/i;

function openingSig(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .slice(0, 4)
    .join(' ');
}

function wordCount(text: string): number {
  return String(text ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

export class RealismCoachStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, REALISM_COACH_SCHEMA);
  }

  latestAudit(): RealismAuditRecord | undefined {
    const r = this.#db.prepare('SELECT * FROM realism_audits ORDER BY id DESC LIMIT 1').get() as Record<string, unknown> | undefined;
    return r ? this.#mapAudit(r) : undefined;
  }

  listAudits(limit = 10): RealismAuditRecord[] {
    const rows = this.#db.prepare('SELECT * FROM realism_audits ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(50, limit))) as Record<string, unknown>[];
    return rows.map((r) => this.#mapAudit(r));
  }

  #mapAudit(r: Record<string, unknown>): RealismAuditRecord {
    return {
      id: Number(r.id),
      score: Number(r.score),
      messagesScanned: Number(r.messages_scanned ?? 0),
      metrics: JSON.parse(String(r.metrics_json || '{}')) as RealismMetrics,
      recommendations: JSON.parse(String(r.recommendations_json || '[]')) as RealismRecommendation[],
      createdAt: String(r.created_at),
    };
  }

  saveAudit(input: { score: number; messagesScanned: number; metrics: RealismMetrics; recommendations: RealismRecommendation[]; nowIso: string }): RealismAuditRecord {
    const res = this.#db
      .prepare('INSERT INTO realism_audits (score, messages_scanned, metrics_json, recommendations_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(input.score, input.messagesScanned, JSON.stringify(input.metrics), JSON.stringify(input.recommendations), input.nowIso);
    return this.#mapAudit(this.#db.prepare('SELECT * FROM realism_audits WHERE id = ?').get(res.lastInsertRowid) as Record<string, unknown>);
  }

  markRecommendationApplied(auditId: number, recId: string): RealismAuditRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM realism_audits WHERE id = ?').get(auditId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const audit = this.#mapAudit(row);
    const updated = audit.recommendations.map((r) => (r.id === recId ? { ...r, applied: true } : r));
    this.#db.prepare('UPDATE realism_audits SET recommendations_json = ? WHERE id = ?').run(JSON.stringify(updated), auditId);
    return { ...audit, recommendations: updated };
  }

  listTimeline(limit = 40): LifeTimelineEntry[] {
    const rows = this.#db
      .prepare('SELECT * FROM life_timeline ORDER BY entry_date DESC, id DESC LIMIT ?')
      .all(Math.max(1, Math.min(200, limit))) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      date: String(r.entry_date),
      category: String(r.category) as LifeTimelineEntry['category'],
      title: String(r.title),
      summary: String(r.summary),
      companions: JSON.parse(String(r.companions_json || '[]')) as string[],
      sourceKey: String(r.source_key),
      privateOnly: Boolean(r.private_only),
      createdAt: String(r.created_at),
    }));
  }

  upsertTimelineEntry(entry: Omit<LifeTimelineEntry, 'id' | 'createdAt'>, nowIso: string): boolean {
    const res = this.#db
      .prepare(
        `INSERT INTO life_timeline (entry_date, category, title, summary, companions_json, source_key, private_only, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_key) DO UPDATE SET title = excluded.title, summary = excluded.summary`,
      )
      .run(
        entry.date,
        entry.category,
        entry.title.slice(0, 140),
        entry.summary.slice(0, 420),
        JSON.stringify(entry.companions.slice(0, 8)),
        entry.sourceKey,
        entry.privateOnly ? 1 : 0,
        nowIso,
      );
    return Number(res.changes) > 0;
  }
}

/** Run an offline, zero-cost human-realism audit over recent messages & room exchanges. */
export function runRealismAudit(app: AppContext, coachStore: RealismCoachStore, opts: { lookbackDays?: number } = {}): RealismAuditRecord {
  const now = app.now();
  const since = new Date(now.getTime() - (opts.lookbackDays ?? 7) * 86_400_000).toISOString();
  const rows = app.store.db
    .prepare(
      `SELECT m.id, m.conversation_id, c.channel, m.role, m.content, m.created_at
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE m.created_at >= ? AND m.role IN ('user', 'assistant', 'notice')
       ORDER BY m.conversation_id ASC, m.id ASC
       LIMIT 600`,
    )
    .all(since) as Array<{ id: number; conversation_id: string; channel: string; role: string; content: string; created_at: string }>;

  let assistantCount = 0;
  let helpdeskCount = 0;
  let questionEndCount = 0;
  let fallbackFlipCount = 0;
  let bloatSum = 0;
  let bloatSamples = 0;
  const openings = new Map<string, number>();
  let recycledCount = 0;
  let lastUserWords = 0;
  let lastConv = '';
  const recentAssistantByChannel: string[] = [];
  let echoCount = 0;

  for (const r of rows) {
    if (r.conversation_id !== lastConv) {
      lastConv = r.conversation_id;
      lastUserWords = 0;
    }
    const text = String(r.content ?? '').trim();
    if (!text) continue;
    if (r.role === 'notice') {
      if (text.startsWith('fallback:')) fallbackFlipCount++;
      continue;
    }
    if (r.role === 'user') {
      lastUserWords = wordCount(text);
      continue;
    }
    if (r.role === 'assistant') {
      assistantCount++;
      const aw = wordCount(text);
      if (HELPDESK_RE.test(text)) helpdeskCount++;
      if (/\?\s*["”')]*$/.test(text)) questionEndCount++;
      if (lastUserWords > 0 && lastUserWords <= 22 && (r.channel.startsWith('discord') || r.channel.startsWith('telegram'))) {
        bloatSum += aw / Math.max(4, lastUserWords);
        bloatSamples++;
      }
      const sig = openingSig(text);
      if (sig.length >= 10) {
        const prev = openings.get(sig) ?? 0;
        if (prev >= 1) recycledCount++;
        openings.set(sig, prev + 1);
      }
      if (r.channel.startsWith('discord')) {
        if (recentAssistantByChannel.length && isPeerEcho(recentAssistantByChannel.slice(-3), text)) {
          echoCount++;
        }
        recentAssistantByChannel.push(text);
      }
    }
  }

  const metrics: RealismMetrics = {
    echoCount,
    bloatRatio: bloatSamples > 0 ? Math.round((bloatSum / bloatSamples) * 100) / 100 : 1.0,
    selfRecycleRate: assistantCount > 0 ? Math.round((recycledCount / assistantCount) * 100) / 100 : 0,
    helpdeskOfferRate: assistantCount > 0 ? Math.round((helpdeskCount / assistantCount) * 100) / 100 : 0,
    forcedQuestionRate: assistantCount > 0 ? Math.round((questionEndCount / assistantCount) * 100) / 100 : 0,
    fallbackFlipCount,
  };

  // Weighted 0..100 human-realism score
  let score = 100;
  score -= Math.min(25, echoCount * 8);
  score -= Math.min(20, Math.max(0, Math.round((metrics.bloatRatio - 2.5) * 6)));
  score -= Math.min(15, Math.round(metrics.selfRecycleRate * 40));
  score -= Math.min(15, Math.round(metrics.helpdeskOfferRate * 50));
  score -= Math.min(10, Math.max(0, Math.round((metrics.forcedQuestionRate - 0.45) * 25)));
  score -= Math.min(15, fallbackFlipCount * 5);
  score = Math.max(0, Math.min(100, score));

  const s = app.settings.get();
  const recommendations: RealismRecommendation[] = [];
  if (fallbackFlipCount >= 1 && (s.fallbackAfterSec ?? 60) < 60) {
    recommendations.push({
      id: 'raise-fallback-timeout',
      title: 'Give local GPU models 60s before failing over',
      detail: `Detected ${fallbackFlipCount} mid-turn fallback flip(s) while fallbackAfterSec is ${s.fallbackAfterSec ?? 30}s.`,
      action: 'raise_timeout',
      patch: { fallbackAfterSec: 60 },
    });
  }
  if (metrics.bloatRatio > 3.5) {
    recommendations.push({
      id: 'tighten-casual-texting',
      title: 'Keep casual Discord replies punchier',
      detail: `Casual replies averaged ${metrics.bloatRatio}x the user's word count. Raising texting cadence trims essay replies.`,
      action: 'tighten_texting',
    });
  }
  if (s.intelligence?.social === false) {
    recommendations.push({
      id: 'enable-social-intelligence',
      title: 'Enable Discord Social Room Intelligence',
      detail: 'Allows multi-companion floor yielding, anti-echo, and natural channel pacing.',
      action: 'enable_social',
      patch: { intelligence: { ...(s.intelligence ?? {}), social: true } },
    });
  }
  if (!recommendations.length) {
    recommendations.push({
      id: 'realism-healthy',
      title: 'Conversation realism looks strong',
      detail: `Score ${score}/100 across ${assistantCount} recent assistant replies with minimal echoing or bot-like phrasing.`,
      action: 'info',
    });
  }

  return coachStore.saveAudit({
    score,
    messagesScanned: assistantCount,
    metrics,
    recommendations,
    nowIso: now.toISOString(),
  });
}

export function applyRealismRecommendation(app: AppContext, coachStore: RealismCoachStore, auditId: number, recId: string): { audit: RealismAuditRecord; applied: string } {
  const audits = coachStore.listAudits(20);
  const audit = audits.find((a) => a.id === auditId);
  if (!audit) throw new Error('Audit not found.');
  const rec = audit.recommendations.find((r) => r.id === recId);
  if (!rec) throw new Error('Recommendation not found.');
  if (rec.action === 'raise_timeout') {
    app.settings.update({ fallbackAfterSec: 60 });
  } else if (rec.action === 'enable_social') {
    const cur = app.settings.get().intelligence;
    if (cur) app.settings.update({ intelligence: { ...cur, social: true } });
  } else if (rec.action === 'tighten_texting') {
    app.persona.expression = { ...(app.persona.expression ?? {}), texting: Math.max(8, app.persona.expression?.texting ?? 7) };
  }
  const updated = coachStore.markRecommendationApplied(auditId, recId)!;
  return { audit: updated, applied: rec.title };
}

/** Distill recent hangouts and owner conversation milestones into a clean autobiographical Life Timeline. */
export function distillLifeTimeline(app: AppContext, coachStore: RealismCoachStore, commStore?: CommunityStore): { added: number; entries: LifeTimelineEntry[] } {
  const nowIso = app.now().toISOString();
  let added = 0;
  if (commStore) {
    for (const h of commStore.listHangouts(15)) {
      if (!hangoutAllowedFor(app, h)) continue;
      const summary = (h.synopsis || h.summary || '').trim();
      if (!summary) continue;
      if (
        coachStore.upsertTimelineEntry(
          {
            date: String(h.createdAt || nowIso).slice(0, 10),
            category: 'hangout',
            title: h.title || 'House Hangout',
            summary,
            companions: h.memberIds ?? [],
            sourceKey: `hangout:${h.id}`,
            privateOnly: true,
          },
          nowIso,
        )
      ) {
        added++;
      }
    }
  }

  // Distill titled owner web/project sessions (strictly excluding partner/guest chats!)
  const convs = app.store.db
    .prepare(
      `SELECT id, title, channel, updated_at FROM conversations
       WHERE partner IS NULL AND archived_at IS NULL AND title IS NOT NULL AND length(trim(title)) >= 8
       ORDER BY updated_at DESC LIMIT 12`,
    )
    .all() as Array<{ id: string; title: string; channel: string; updated_at: string }>;
  for (const c of convs) {
    if (/^(?:New chat|Discord|Telegram)\b/i.test(c.title)) continue;
    const lastMsg = app.store.messagesPage(c.id, { limit: 4 }).messages.findLast((m) => m.role === 'assistant');
    if (!lastMsg?.content?.trim()) continue;
    const summary = lastMsg.content.replace(/\s+/g, ' ').trim().slice(0, 220);
    if (
      coachStore.upsertTimelineEntry(
        {
          date: String(c.updated_at || nowIso).slice(0, 10),
          category: c.channel === 'web' ? 'project' : 'milestone',
          title: c.title,
          summary,
          companions: [app.persona.name],
          sourceKey: `conv:${c.id}`,
          privateOnly: true,
        },
        nowIso,
      )
    ) {
      added++;
    }
  }
  return { added, entries: coachStore.listTimeline(40) };
}
