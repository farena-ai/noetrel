/**
 * 7.18.0 Pillar 8: Ambient Real-World Presence & Hardware / Stream Deck Triggers.
 *
 * Bridges physical presence and one-tap hardware triggers (Stream Deck, Apple Shortcuts,
 * Home Assistant webhooks, or local desktop scripts over loopback/Tailscale) directly into Noetrel:
 * - Tracks live owner activity state (`coding | gaming | away | home | focus | winding-down | awake`).
 * - Zero-annoyance timing: automatically holds non-urgent proactive check-ins during `focus` or
 *   `gaming`, and flags warm "welcome back" transitions when returning from `away`.
 * - Scoped local hardware trigger tokens (stored ONLY as SHA-256 hashes!) allow Stream Deck or
 *   Shortcuts to fire safe actions (`set_activity`, `summon_voice`, `morning_podcast`,
 *   `toggle_private_local`, `director_whisper`, `quick_nudge`) in one tap.
 *
 * Persisted in `community.db` via `defineSchema('ambient_presence', 1, ...)`.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';

const AMBIENT_SCHEMA = defineSchema('ambient_presence', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ambient_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      activity TEXT NOT NULL DEFAULT 'awake',
      source TEXT NOT NULL DEFAULT 'manual',
      note TEXT NOT NULL DEFAULT '',
      hold_in_focus INTEGER NOT NULL DEFAULT 1,
      hold_in_gaming INTEGER NOT NULL DEFAULT 1,
      greet_on_return INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ambient_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      last_used_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ambient_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      source TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      result TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ambient_events_created ON ambient_events(id DESC);
  `);
});

export const AMBIENT_ACTIVITIES = ['awake', 'coding', 'gaming', 'focus', 'home', 'away', 'winding-down'] as const;
export type AmbientActivity = (typeof AMBIENT_ACTIVITIES)[number];

export const AMBIENT_ACTIONS = [
  'set_activity',
  'summon_voice',
  'morning_podcast',
  'toggle_private_local',
  'director_whisper',
  'quick_nudge',
] as const;
export type AmbientAction = (typeof AMBIENT_ACTIONS)[number];

export interface AmbientState {
  activity: AmbientActivity;
  source: string;
  note: string;
  holdInFocus: boolean;
  holdInGaming: boolean;
  greetOnReturn: boolean;
  updatedAt: string;
}

export interface AmbientEvent {
  id: number;
  action: string;
  source: string;
  detail: string;
  result: string;
  createdAt: string;
}

export interface AmbientTokenView {
  id: number;
  label: string;
  lastUsedAt: string | null;
  createdAt: string;
}

const hashToken = (raw: string): string => createHash('sha256').update(raw, 'utf8').digest('hex');

export function isAmbientActivity(v: unknown): v is AmbientActivity {
  return typeof v === 'string' && (AMBIENT_ACTIVITIES as readonly string[]).includes(v);
}

export function isAmbientAction(v: unknown): v is AmbientAction {
  return typeof v === 'string' && (AMBIENT_ACTIONS as readonly string[]).includes(v);
}

/**
 * Zero-annoyance proactive gate: holds non-urgent check-ins while owner is in `focus` or `gaming`
 * (within 4 hours of the signal so a forgotten status never silences companions forever).
 */
export function shouldHoldProactiveForAmbient(state: AmbientState, nowMs = Date.now()): { hold: boolean; reason?: string } {
  const ageMs = nowMs - Date.parse(state.updatedAt || '');
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > 4 * 3_600_000) return { hold: false };
  if (state.activity === 'focus' && state.holdInFocus) {
    return { hold: true, reason: 'Owner is currently in Focus mode.' };
  }
  if (state.activity === 'gaming' && state.holdInGaming) {
    return { hold: true, reason: 'Owner is currently Gaming.' };
  }
  return { hold: false };
}

/** Build ready-to-paste Stream Deck / curl / PowerShell setup snippets for a user. */
export function buildHardwareSnippets(baseUrl: string, tokenPlaceholder = 'YOUR_TRIGGER_TOKEN'): Record<string, { label: string; method: string; url: string; body: string; curl: string; powershell: string }> {
  const cleanUrl = `${baseUrl.replace(/\/+$/, '')}/api/ambient/trigger`;
  const mk = (label: string, payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload);
    return {
      label,
      method: 'POST',
      url: cleanUrl,
      body,
      curl: `curl -s -X POST "${cleanUrl}" -H "Content-Type: application/json" -H "X-Ambient-Token: ${tokenPlaceholder}" -d '${body}'`,
      powershell: `Invoke-RestMethod -Method Post -Uri "${cleanUrl}" -Headers @{"X-Ambient-Token"="${tokenPlaceholder}"} -ContentType "application/json" -Body '${body}'`,
    };
  };
  return {
    focus: mk('Toggle Focus (Quiet Check-ins)', { action: 'set_activity', activity: 'focus', source: 'stream-deck' }),
    coding: mk('Late-Night Coding Session', { action: 'set_activity', activity: 'coding', source: 'stream-deck' }),
    gaming: mk('Gaming Mode (Hold Nudges)', { action: 'set_activity', activity: 'gaming', source: 'stream-deck' }),
    home: mk('Just Got Home', { action: 'set_activity', activity: 'home', source: 'stream-deck' }),
    podcast: mk('Generate Morning House Podcast', { action: 'morning_podcast', source: 'stream-deck' }),
    privacy: mk('Toggle Private Local Kill-Switch', { action: 'toggle_private_local', source: 'stream-deck' }),
  };
}

export class AmbientPresenceStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, AMBIENT_SCHEMA);
  }

  getState(nowIso = new Date().toISOString()): AmbientState {
    const r = this.#db.prepare('SELECT * FROM ambient_state WHERE id = 1').get() as Record<string, unknown> | undefined;
    if (!r) {
      return {
        activity: 'awake',
        source: 'default',
        note: '',
        holdInFocus: true,
        holdInGaming: true,
        greetOnReturn: true,
        updatedAt: nowIso,
      };
    }
    return {
      activity: isAmbientActivity(r.activity) ? r.activity : 'awake',
      source: String(r.source ?? 'manual'),
      note: String(r.note ?? ''),
      holdInFocus: Boolean(r.hold_in_focus),
      holdInGaming: Boolean(r.hold_in_gaming),
      greetOnReturn: Boolean(r.greet_on_return),
      updatedAt: String(r.updated_at ?? nowIso),
    };
  }

  setActivity(input: { activity: AmbientActivity; source?: string; note?: string; nowIso: string }): { state: AmbientState; returnedFromAway: boolean } {
    const prev = this.getState(input.nowIso);
    const returnedFromAway = prev.activity === 'away' && (input.activity === 'home' || input.activity === 'awake' || input.activity === 'coding');
    this.#db
      .prepare(
        `INSERT INTO ambient_state (id, activity, source, note, hold_in_focus, hold_in_gaming, greet_on_return, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET activity = excluded.activity, source = excluded.source, note = excluded.note, updated_at = excluded.updated_at`,
      )
      .run(
        input.activity,
        (input.source ?? 'manual').slice(0, 48),
        (input.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
        prev.holdInFocus ? 1 : 0,
        prev.holdInGaming ? 1 : 0,
        prev.greetOnReturn ? 1 : 0,
        input.nowIso,
      );
    return { state: this.getState(input.nowIso), returnedFromAway };
  }

  updateSettings(patch: { holdInFocus?: boolean; holdInGaming?: boolean; greetOnReturn?: boolean; nowIso: string }): AmbientState {
    const cur = this.getState(patch.nowIso);
    this.#db
      .prepare(
        `INSERT INTO ambient_state (id, activity, source, note, hold_in_focus, hold_in_gaming, greet_on_return, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET hold_in_focus = excluded.hold_in_focus, hold_in_gaming = excluded.hold_in_gaming, greet_on_return = excluded.greet_on_return`,
      )
      .run(
        cur.activity,
        cur.source,
        cur.note,
        (patch.holdInFocus ?? cur.holdInFocus) ? 1 : 0,
        (patch.holdInGaming ?? cur.holdInGaming) ? 1 : 0,
        (patch.greetOnReturn ?? cur.greetOnReturn) ? 1 : 0,
        cur.updatedAt,
      );
    return this.getState(patch.nowIso);
  }

  /** Issue a new scoped local hardware trigger token (plaintext returned ONCE; only SHA-256 hash stored). */
  issueToken(label: string, nowIso: string): { id: number; label: string; token: string } {
    const cleanLabel = label.replace(/\s+/g, ' ').trim().slice(0, 60) || 'Stream Deck';
    const token = `ntr_amb_${randomBytes(24).toString('base64url')}`;
    const digest = hashToken(token);
    const r = this.#db
      .prepare('INSERT INTO ambient_tokens (label, token_hash, created_at) VALUES (?, ?, ?)')
      .run(cleanLabel, digest, nowIso);
    return { id: Number(r.lastInsertRowid), label: cleanLabel, token };
  }

  /** Constant-time verification of a hardware trigger token. */
  verifyToken(raw: string, nowIso: string): { id: number; label: string } | null {
    const clean = String(raw ?? '').trim();
    if (!clean) return null;
    const candidate = Buffer.from(hashToken(clean), 'hex');
    const rows = this.#db.prepare('SELECT id, label, token_hash FROM ambient_tokens').all() as Array<{ id: number; label: string; token_hash: string }>;
    for (const r of rows) {
      const stored = Buffer.from(r.token_hash, 'hex');
      if (stored.length === candidate.length && timingSafeEqual(stored, candidate)) {
        this.#db.prepare('UPDATE ambient_tokens SET last_used_at = ? WHERE id = ?').run(nowIso, r.id);
        return { id: r.id, label: r.label };
      }
    }
    return null;
  }

  listTokens(): AmbientTokenView[] {
    const rows = this.#db.prepare('SELECT id, label, last_used_at, created_at FROM ambient_tokens ORDER BY id DESC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      label: String(r.label ?? ''),
      lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
      createdAt: String(r.created_at ?? ''),
    }));
  }

  revokeToken(id: number): boolean {
    const r = this.#db.prepare('DELETE FROM ambient_tokens WHERE id = ?').run(id);
    return Number(r.changes ?? 0) > 0;
  }

  recordEvent(input: { action: string; source: string; detail?: string; result?: string; nowIso: string }): AmbientEvent {
    const r = this.#db
      .prepare('INSERT INTO ambient_events (action, source, detail, result, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(
        input.action.slice(0, 48),
        input.source.slice(0, 48),
        (input.detail ?? '').slice(0, 220),
        (input.result ?? '').slice(0, 220),
        input.nowIso,
      );
    // Keep latest 50 events
    this.#db.prepare('DELETE FROM ambient_events WHERE id NOT IN (SELECT id FROM ambient_events ORDER BY id DESC LIMIT 50)').run();
    return {
      id: Number(r.lastInsertRowid),
      action: input.action,
      source: input.source,
      detail: input.detail ?? '',
      result: input.result ?? '',
      createdAt: input.nowIso,
    };
  }

  recentEvents(limit = 20): AmbientEvent[] {
    const rows = this.#db
      .prepare('SELECT * FROM ambient_events ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.min(50, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      action: String(r.action ?? ''),
      source: String(r.source ?? ''),
      detail: String(r.detail ?? ''),
      result: String(r.result ?? ''),
      createdAt: String(r.created_at ?? ''),
    }));
  }
}
