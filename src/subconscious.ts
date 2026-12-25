/**
 * 9.0.0 Pillar 1: Always-On Subconscious Cognitive Loop & Live "Glass Brain" Telemetry.
 *
 * Gives companions a bounded, local-first 24/7 internal attention stream (`subconscious_os` schema v1
 * in `community.db`) that connects recent conversations, open tasks, House hangouts, and circadian
 * energy without spamming the owner:
 * - Salience-gated "Knock on the Door": only crosses into an active reach-out when
 *   `salience >= threshold`, anti-spam cooldown has elapsed, AND `AmbientPresenceStore` is not
 *   holding proactive alerts (Focus / Gaming holds are strictly honored unless salience >= 95).
 * - Strictly honors Private Local mode (deterministic local synthesis, zero external calls) and
 *   minor-safety checks on every generated thought.
 */
import type { DatabaseSync } from 'node:sqlite';
import { type AmbientPresenceStore, shouldHoldProactiveForAmbient } from './ambient-presence.ts';
import type { CompanionManager } from './companions.ts';
import { defineSchema, ensureSchema } from './db-schema.ts';
import { HouseMomentumStore } from './house-momentum.ts';
import { privateLocalOn } from './net-guard.ts';
import { detectMinorSexualContent } from './safety.ts';

export const SUBCONSCIOUS_SCHEMA = defineSchema('subconscious_os', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS subconscious_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 1,
      salience_threshold INTEGER NOT NULL DEFAULT 75,
      cooldown_min INTEGER NOT NULL DEFAULT 90,
      respect_ambient_hold INTEGER NOT NULL DEFAULT 1,
      last_knock_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS subconscious_thoughts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      companion_id TEXT NOT NULL,
      companion_name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'curiosity',
      thought TEXT NOT NULL,
      salience INTEGER NOT NULL DEFAULT 50,
      source_hint TEXT NOT NULL DEFAULT '',
      knocked INTEGER NOT NULL DEFAULT 0,
      held_reason TEXT NOT NULL DEFAULT '',
      followed_up INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_subconscious_thoughts_created ON subconscious_thoughts(id DESC);
  `);
});

export type ThoughtCategory = 'curiosity' | 'connection' | 'care' | 'alert' | 'creative';

export interface SubconsciousConfig {
  enabled: boolean;
  salienceThreshold: number;
  cooldownMin: number;
  respectAmbientHold: boolean;
  lastKnockAt: string;
  updatedAt: string;
}

export interface SubconsciousThought {
  id: number;
  companionId: string;
  companionName: string;
  category: ThoughtCategory;
  thought: string;
  salience: number;
  sourceHint: string;
  knocked: boolean;
  heldReason: string;
  followedUp: boolean;
  createdAt: string;
}

export class SubconsciousStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, SUBCONSCIOUS_SCHEMA);
  }

  getConfig(nowIso = new Date().toISOString()): SubconsciousConfig {
    const r = this.#db.prepare('SELECT * FROM subconscious_config WHERE id = 1').get() as Record<string, unknown> | undefined;
    if (!r) {
      return {
        enabled: true,
        salienceThreshold: 75,
        cooldownMin: 90,
        respectAmbientHold: true,
        lastKnockAt: '',
        updatedAt: nowIso,
      };
    }
    return {
      enabled: Number(r.enabled ?? 1) === 1,
      salienceThreshold: Number(r.salience_threshold ?? 75),
      cooldownMin: Number(r.cooldown_min ?? 90),
      respectAmbientHold: Number(r.respect_ambient_hold ?? 1) === 1,
      lastKnockAt: String(r.last_knock_at ?? ''),
      updatedAt: String(r.updated_at || nowIso),
    };
  }

  updateConfig(patch: Partial<Omit<SubconsciousConfig, 'updatedAt'>>, nowIso = new Date().toISOString()): SubconsciousConfig {
    const cur = this.getConfig(nowIso);
    const next: SubconsciousConfig = {
      enabled: patch.enabled ?? cur.enabled,
      salienceThreshold: Math.max(40, Math.min(98, Math.round(Number(patch.salienceThreshold ?? cur.salienceThreshold) || 75))),
      cooldownMin: Math.max(5, Math.min(720, Math.round(Number(patch.cooldownMin ?? cur.cooldownMin) || 90))),
      respectAmbientHold: patch.respectAmbientHold ?? cur.respectAmbientHold,
      lastKnockAt: patch.lastKnockAt ?? cur.lastKnockAt,
      updatedAt: nowIso,
    };
    this.#db
      .prepare(
        `INSERT INTO subconscious_config (id, enabled, salience_threshold, cooldown_min, respect_ambient_hold, last_knock_at, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           enabled = excluded.enabled,
           salience_threshold = excluded.salience_threshold,
           cooldown_min = excluded.cooldown_min,
           respect_ambient_hold = excluded.respect_ambient_hold,
           last_knock_at = excluded.last_knock_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        next.enabled ? 1 : 0,
        next.salienceThreshold,
        next.cooldownMin,
        next.respectAmbientHold ? 1 : 0,
        next.lastKnockAt,
        next.updatedAt,
      );
    return next;
  }

  listThoughts(limit = 25): SubconsciousThought[] {
    const rows = this.#db
      .prepare('SELECT * FROM subconscious_thoughts ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.min(100, limit))) as Record<string, unknown>[];
    return rows.map((r) => this.#map(r));
  }

  recordThought(input: Omit<SubconsciousThought, 'id'>): SubconsciousThought {
    if (detectMinorSexualContent(input.thought, { owner: true })) {
      throw new Error('Blocked unsafe subconscious thought.');
    }
    const res = this.#db
      .prepare(
        `INSERT INTO subconscious_thoughts (companion_id, companion_name, category, thought, salience, source_hint, knocked, held_reason, followed_up, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.companionId,
        input.companionName.slice(0, 60),
        input.category,
        input.thought.slice(0, 400),
        Math.max(0, Math.min(100, Math.round(input.salience))),
        input.sourceHint.slice(0, 120),
        input.knocked ? 1 : 0,
        input.heldReason.slice(0, 160),
        input.followedUp ? 1 : 0,
        input.createdAt,
      );
    if (input.knocked) {
      this.updateConfig({ lastKnockAt: input.createdAt }, input.createdAt);
    }
    const row = this.#db.prepare('SELECT * FROM subconscious_thoughts WHERE id = ?').get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    return this.#map(row);
  }

  markFollowedUp(id: number): boolean {
    const r = this.#db.prepare('UPDATE subconscious_thoughts SET followed_up = 1 WHERE id = ?').run(id);
    return Number(r.changes) > 0;
  }

  #map(r: Record<string, unknown>): SubconsciousThought {
    return {
      id: Number(r.id),
      companionId: String(r.companion_id),
      companionName: String(r.companion_name),
      category: String(r.category) as ThoughtCategory,
      thought: String(r.thought),
      salience: Number(r.salience ?? 50),
      sourceHint: String(r.source_hint ?? ''),
      knocked: Number(r.knocked ?? 0) === 1,
      heldReason: String(r.held_reason ?? ''),
      followedUp: Number(r.followed_up ?? 0) === 1,
      createdAt: String(r.created_at),
    };
  }
}

export interface SubconsciousTickInput {
  companionId?: string;
  hint?: string;
  forcedSalience?: number;
  category?: ThoughtCategory;
}

/**
 * Run one bounded subconscious cognitive tick: connects recent owner context + circadian phase,
 * evaluates salience against threshold + cooldown + Ambient Focus/Gaming holds, and records the thought.
 */
export function runSubconsciousTick(
  cm: CompanionManager,
  subStore: SubconsciousStore,
  ambientStore: AmbientPresenceStore,
  momentumStore: HouseMomentumStore,
  input: SubconsciousTickInput = {},
): { thought: SubconsciousThought; knocked: boolean; privateLocal: boolean } {
  const target = (input.companionId ? cm.get(input.companionId) : undefined) ?? cm.main;
  const app = target.app;
  const now = app.now();
  const nowIso = now.toISOString();
  const cfg = subStore.getConfig(nowIso);
  const ambient = ambientStore.getState(nowIso);
  const circ = momentumStore.getCircadianState(target.id, app.persona.name, now, app.settings.get().timeZone);

  // Pull most recent owner-only conversation title as context anchor (never partner/guest rooms)
  const recentOwnerConv = app.store
    .listConversations()
    .find((c) => !c.partner && !c.private && c.title && !c.title.startsWith('New chat'));

  const category: ThoughtCategory =
    input.category ??
    (circ.phase === 'late-night' ? 'care' : circ.phase === 'morning' ? 'curiosity' : recentOwnerConv ? 'connection' : 'creative');

  const sourceHint = (input.hint || recentOwnerConv?.title || `${circ.phase} reflection`).slice(0, 120);
  const thoughtText = input.hint
    ? `Connecting "${input.hint.slice(0, 100)}" with ${circ.phase} momentum (${circ.energy}% energy) — worth keeping warm for the next check-in.`
    : recentOwnerConv
      ? `Still thinking about "${recentOwnerConv.title.slice(0, 80)}" during ${circ.phase} (${circ.mood}) — spotted a clean angle to bring up when the moment is right.`
      : `Quiet ${circ.phase} pulse (${circ.energy}% energy, ${circ.mood}): scanning the House mood and keeping a thoughtful thread ready.`;

  const salience = Math.max(
    10,
    Math.min(100, Math.round(input.forcedSalience ?? (recentOwnerConv ? 68 : 54) + (circ.phase === 'morning' ? 8 : 0))),
  );

  let knocked = false;
  let heldReason = '';

  if (!cfg.enabled) {
    heldReason = 'Subconscious knocking is paused.';
  } else if (salience < cfg.salienceThreshold) {
    heldReason = `Quiet thought (salience ${salience} < threshold ${cfg.salienceThreshold}).`;
  } else {
    const hold = cfg.respectAmbientHold ? shouldHoldProactiveForAmbient(ambient, now.getTime()) : { hold: false };
    const lastMs = cfg.lastKnockAt ? Date.parse(cfg.lastKnockAt) : NaN;
    const cooldownActive = Number.isFinite(lastMs) && now.getTime() - lastMs < cfg.cooldownMin * 60_000;
    if (hold.hold && salience < 95) {
      heldReason = hold.reason || 'Held by Ambient Focus/Gaming state.';
    } else if (cooldownActive && salience < 95) {
      heldReason = `Anti-spam cooldown active (${cfg.cooldownMin}m window).`;
    } else {
      knocked = true;
    }
  }

  const thought = subStore.recordThought({
    companionId: target.id,
    companionName: app.persona.name,
    category,
    thought: thoughtText,
    salience,
    sourceHint,
    knocked,
    heldReason,
    followedUp: false,
    createdAt: nowIso,
  });

  return { thought, knocked, privateLocal: privateLocalOn() };
}
