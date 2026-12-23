/**
 * 7.17.0: Natural Time-Aware Human Follow-Throughs (`social_followups`).
 *
 * Deterministically notices meaningful upcoming life moments mentioned in 1-on-1 chats or Discord
 * ("job interview at 2pm", "vet appointment tomorrow", "big presentation this afternoon",
 * "flight lands at 6") and schedules a natural, warm human check-in afterward ("Hey, how did the
 * interview go?") — strictly isolated per companion, never crosses private walls, respects quiet
 * hours, and caps at 1 natural follow-up per person per 24 hours.
 */
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';
import { zonedParts } from './planner.ts';
import type { AppContext } from './chat.ts';
import { ownChat } from './home-chat.ts';

export type FollowUpPersonKind = 'owner' | 'discord' | 'telegram';
export type FollowUpStatus = 'pending' | 'sent' | 'cancelled';

export interface SocialFollowUp {
  id: number;
  personKind: FollowUpPersonKind;
  personId: string;
  personName: string;
  channel: string;
  channelKey: string;
  topic: string;
  eventSummary: string;
  dueAt: string;
  status: FollowUpStatus;
  createdAt: string;
  sentAt: string | null;
}

const SCHEMA = defineSchema('social_followups', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS social_followups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      person_kind TEXT NOT NULL,
      person_id TEXT NOT NULL,
      person_name TEXT NOT NULL,
      channel TEXT NOT NULL,
      channel_key TEXT NOT NULL DEFAULT '',
      topic TEXT NOT NULL,
      event_summary TEXT NOT NULL,
      due_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      sent_at TEXT
    );
    CREATE INDEX IF NOT EXISTS social_followups_due ON social_followups(status, due_at);
    CREATE INDEX IF NOT EXISTS social_followups_person ON social_followups(person_kind, person_id, created_at);
  `);
});

type Row = Record<string, string | number | null>;
function toFollowUp(r: Row): SocialFollowUp {
  return {
    id: Number(r.id),
    personKind: (r.person_kind === 'discord' || r.person_kind === 'telegram' ? r.person_kind : 'owner') as FollowUpPersonKind,
    personId: String(r.person_id ?? ''),
    personName: String(r.person_name ?? ''),
    channel: String(r.channel ?? 'web'),
    channelKey: String(r.channel_key ?? ''),
    topic: String(r.topic ?? ''),
    eventSummary: String(r.event_summary ?? ''),
    dueAt: String(r.due_at ?? ''),
    status: (r.status === 'sent' || r.status === 'cancelled' ? r.status : 'pending') as FollowUpStatus,
    createdAt: String(r.created_at ?? ''),
    sentAt: r.sent_at ? String(r.sent_at) : null,
  };
}

const LIFE_MOMENT_RE =
  /\b(?:(?:job\s+)?interview|presentation|pitch|exam|test|defense|audition|doctor(?:'s)?\s+(?:visit|appointment)|dentist|vet\s+(?:visit|appointment)|surgery|checkup|first\s+date|date\s+night|flight|drive\s+to|road\s+trip|meeting\s+with\s+(?:the\s+)?(?:boss|client|ceo|director)|big\s+(?:meeting|game|match|launch|deploy|demo))\b/i;

const FUTURE_CUES_RE =
  /\b(?:today|tonight|this\s+(?:morning|afternoon|evening)|tomorrow|in\s+\d+\s+(?:hours?|hrs?)|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?|heading\s+(?:to|out\s+for)|about\s+to|got\s+(?:a|my)|have\s+(?:a|my))\b/i;

const PAST_CUES_RE = /\b(?:went\s+well|was\s+great|just\s+finished|already\s+had|yesterday|last\s+week|ago)\b/i;

export interface DetectedFollowUp {
  topic: string;
  eventSummary: string;
  dueAt: string;
}

/**
 * Deterministically detects a real upcoming life event and computes a natural post-event check-in
 * timestamp (never during quiet hours 22:00–08:00 local time).
 */
export function detectFollowUpMoment(rawText: string, now: Date, timeZone?: string): DetectedFollowUp | null {
  const s = String(rawText ?? '')
    .replace(/^\[[^\]\n]{1,80}\]:\s*/, '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length < 12 || s.length > 360 || s.endsWith('?')) return null;
  if (PAST_CUES_RE.test(s)) return null;
  const moment = LIFE_MOMENT_RE.exec(s);
  if (!moment || !FUTURE_CUES_RE.test(s)) return null;

  const topic = moment[0].replace(/\s+/g, ' ').trim();
  const local = zonedParts(now, timeZone);
  let offsetMs = 2.5 * 3_600_000; // default: ~2.5 hours from now

  const inHours = /\bin\s+(\d{1,2})\s*(?:hours?|hrs?)\b/i.exec(s);
  const atClock = /\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(s);
  const tomorrow = /\btomorrow\b/i.test(s);

  if (tomorrow) {
    // Follow up tomorrow afternoon (~18h–26h out, adjusted out of quiet hours)
    offsetMs = 24 * 3_600_000;
    if (atClock) {
      let h = Number(atClock[1]);
      const mer = (atClock[3] ?? '').toLowerCase();
      if (mer === 'pm' && h < 12) h += 12;
      else if (mer === 'am' && h === 12) h = 0;
      else if (!mer && h >= 1 && h <= 7) h += 12;
      const targetLocalH = Math.min(20, h + 2);
      const hoursUntil = (24 - local.h) + targetLocalH;
      offsetMs = Math.max(12, hoursUntil) * 3_600_000;
    }
  } else if (inHours) {
    const hrs = Math.max(1, Math.min(12, Number(inHours[1])));
    offsetMs = (hrs + 1.5) * 3_600_000;
  } else if (atClock) {
    let h = Number(atClock[1]);
    const mer = (atClock[3] ?? '').toLowerCase();
    if (mer === 'pm' && h < 12) h += 12;
    else if (mer === 'am' && h === 12) h = 0;
    else if (!mer && h >= 1 && h <= 7) h += 12;
    const diff = h - local.h;
    if (diff >= 0 && diff <= 12) {
      offsetMs = (diff + 1.5) * 3_600_000;
    }
  } else if (/\btonight|this\s+evening\b/i.test(s)) {
    // Evening event: check in next morning ~10am local
    const hoursToMorning = (24 - local.h) + 10;
    offsetMs = Math.max(4, hoursToMorning) * 3_600_000;
  } else if (/\bthis\s+afternoon\b/i.test(s)) {
    offsetMs = Math.max(2, 17 - local.h) * 3_600_000;
  }

  let due = new Date(now.getTime() + offsetMs);
  // Respect quiet hours (22:00 - 08:59 local -> push to 09:30 local next morning)
  const dueLocal = zonedParts(due, timeZone);
  if (dueLocal.h >= 22) {
    due = new Date(due.getTime() + ((24 - dueLocal.h) + 9.5) * 3_600_000);
  } else if (dueLocal.h < 9) {
    due = new Date(due.getTime() + (9.5 - dueLocal.h) * 3_600_000);
  }

  return {
    topic,
    eventSummary: s.slice(0, 180),
    dueAt: due.toISOString(),
  };
}

export class FollowThroughStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, SCHEMA);
  }

  /** Schedule a natural check-in (deduplicated per person + topic within 24h). */
  schedule(input: {
    personKind: FollowUpPersonKind;
    personId: string;
    personName: string;
    channel: string;
    channelKey: string;
    topic: string;
    eventSummary: string;
    dueAt: string;
    nowIso: string;
  }): SocialFollowUp | undefined {
    const cutoff = new Date(Date.parse(input.nowIso) - 24 * 3_600_000).toISOString();
    const recent = this.#db
      .prepare(
        "SELECT id FROM social_followups WHERE person_kind = ? AND person_id = ? AND status != 'cancelled' AND created_at >= ? LIMIT 1",
      )
      .get(input.personKind, input.personId, cutoff);
    if (recent) return undefined; // Max 1 follow-up per person per 24h so she never feels spammy.

    const res = this.#db
      .prepare(
        `INSERT INTO social_followups (person_kind, person_id, person_name, channel, channel_key, topic, event_summary, due_at, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        input.personKind,
        input.personId.slice(0, 64),
        input.personName.slice(0, 60),
        input.channel.slice(0, 40),
        input.channelKey.slice(0, 80),
        input.topic.slice(0, 80),
        input.eventSummary.slice(0, 180),
        input.dueAt,
        input.nowIso,
      );
    const row = this.#db.prepare('SELECT * FROM social_followups WHERE id = ?').get(Number(res.lastInsertRowid)) as Row;
    return toFollowUp(row);
  }

  list(opts: { status?: FollowUpStatus; limit?: number } = {}): SocialFollowUp[] {
    const lim = Math.max(1, Math.min(50, opts.limit ?? 20));
    const rows = opts.status
      ? (this.#db.prepare('SELECT * FROM social_followups WHERE status = ? ORDER BY due_at ASC LIMIT ?').all(opts.status, lim) as Row[])
      : (this.#db.prepare('SELECT * FROM social_followups ORDER BY created_at DESC LIMIT ?').all(lim) as Row[]);
    return rows.map(toFollowUp);
  }

  due(nowIso: string, limit = 5): SocialFollowUp[] {
    const rows = this.#db
      .prepare("SELECT * FROM social_followups WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC LIMIT ?")
      .all(nowIso, limit) as Row[];
    return rows.map(toFollowUp);
  }

  markSent(id: number, nowIso: string): boolean {
    return Number(this.#db.prepare("UPDATE social_followups SET status = 'sent', sent_at = ? WHERE id = ? AND status = 'pending'").run(nowIso, id).changes) > 0;
  }

  cancel(id: number): boolean {
    return Number(this.#db.prepare("UPDATE social_followups SET status = 'cancelled' WHERE id = ? AND status = 'pending'").run(id).changes) > 0;
  }
}

const followStores = new WeakMap<DatabaseSync, FollowThroughStore>();
export function followThroughOf(db: DatabaseSync): FollowThroughStore {
  let s = followStores.get(db);
  if (!s) followStores.set(db, (s = new FollowThroughStore(db)));
  return s;
}

/** Human-sounding check-in phrasing (never a robotic reminder alert). */
export function buildNaturalCheckInLine(f: SocialFollowUp): string {
  const who = f.personKind === 'owner' ? '' : `${f.personName}, `;
  const topic = f.topic.toLowerCase();
  if (/interview|presentation|pitch|exam|test|audition|defense|demo/.test(topic)) {
    return `Hey ${who}how did the ${topic} go?`;
  }
  if (/flight|road trip|drive/.test(topic)) {
    return `Hey ${who}did you make it safely?`;
  }
  if (/vet|doctor|dentist|surgery|checkup/.test(topic)) {
    return `Hey ${who}just checking in — how did the ${topic} go?`;
  }
  if (/date/.test(topic)) {
    return `Hey ${who}how did your ${topic} go?`;
  }
  return `Hey ${who}how did the ${topic} end up going?`;
}

/**
 * Delivers any due natural follow-throughs (invoked on the reminder scheduler tick).
 * Owner follow-ups land cleanly in her home chat (and mirror if enabled); Discord follow-ups post
 * only when the owner explicitly enabled `discord.followUpCheckIns`.
 */
export async function deliverFollowThroughs(app: AppContext, now: Date): Promise<number> {
  if (app.demo || app.offRecord || app.member) return 0;
  const nowIso = now.toISOString();
  const store = followThroughOf(app.store.db);
  const due = store.due(nowIso, 3);
  if (!due.length) return 0;
  let sent = 0;
  for (const item of due) {
    const line = buildNaturalCheckInLine(item);
    if (item.personKind === 'owner') {
      const conv = ownChat(app);
      if (!conv || app.isBusy?.(conv.id)) continue;
      if (!store.markSent(item.id, nowIso)) continue;
      const msg = app.store.addMessage(conv.id, 'assistant', line, { proactive: 'followup', followUpId: item.id });
      app.events?.publish({ type: 'message', conversationId: conv.id, message: msg, reason: 'proactive', ...(app.companionId ? { companion: app.companionId } : {}) });
      sent++;
    } else if (item.personKind === 'discord') {
      const followUpsOn = app.settings.get().discord?.followUpCheckIns === true;
      if (!followUpsOn || !item.channelKey || !app.bridges?.discord?.status().running) {
        if (now.getTime() - Date.parse(item.dueAt) > 24 * 3_600_000) store.cancel(item.id);
        continue;
      }
      if (!store.markSent(item.id, nowIso)) continue;
      await app.bridges.discord.postToChannel(item.channelKey, line).catch(() => undefined);
      sent++;
    } else {
      if (now.getTime() - Date.parse(item.dueAt) > 24 * 3_600_000) store.cancel(item.id);
    }
  }
  return sent;
}
