/**
 * 8.5.0 Pillar 4: Autonomous House 2.0 — Circadian Energy Momentum & Shared Media Divergent Activities.
 *
 * - Computes live Circadian Energy & Mood Momentum per companion (morning clarity -> afternoon drive ->
 *   evening warmth -> late-night loose banter) with persisted momentum nudges (`house_momentum` schema v1).
 * - Runs Shared Activity sessions (reacting together to a YouTube clip, article, or debate topic) with
 *   explicit anti-consensus archetype divergence so companions form genuinely different takes instead of
 *   polite AI agreement.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { CompanionManager } from './companions.ts';
import { defineSchema, ensureSchema } from './db-schema.ts';
import { detectMinorSexualContent, MINOR_BLOCK_REPLY } from './safety.ts';

export const HOUSE_MOMENTUM_SCHEMA = defineSchema('house_momentum', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companion_momentum (
      companion_id TEXT PRIMARY KEY,
      energy INTEGER NOT NULL DEFAULT 70,
      mood TEXT NOT NULL DEFAULT 'warm',
      lingering_topic TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shared_activities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt_text TEXT NOT NULL,
      participants_json TEXT NOT NULL DEFAULT '[]',
      takes_json TEXT NOT NULL DEFAULT '[]',
      divergence_score INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_shared_activities_created ON shared_activities(id DESC);
  `);
});

export type CircadianPhase = 'morning' | 'afternoon' | 'evening' | 'late-night';

export interface CircadianState {
  companionId: string;
  companionName: string;
  phase: CircadianPhase;
  energy: number; // 15..100
  mood: string;
  vibeCue: string;
  lingeringTopic: string;
  updatedAt: string;
}

export interface SharedActivityTake {
  companionId: string;
  companionName: string;
  stance: string;
  text: string;
}

export interface SharedActivityRecord {
  id: number;
  kind: 'video' | 'article' | 'game' | 'debate';
  title: string;
  promptText: string;
  participants: string[];
  takes: SharedActivityTake[];
  divergenceScore: number;
  createdAt: string;
}

export function circadianPhaseForHour(hour: number): { phase: CircadianPhase; baseEnergy: number; vibeCue: string } {
  const h = ((hour % 24) + 24) % 24;
  if (h >= 5 && h < 12) return { phase: 'morning', baseEnergy: 78, vibeCue: 'fresh morning clarity, sharp and upbeat' };
  if (h >= 12 && h < 17) return { phase: 'afternoon', baseEnergy: 84, vibeCue: 'focused afternoon drive, direct and pragmatic' };
  if (h >= 17 && h < 22) return { phase: 'evening', baseEnergy: 68, vibeCue: 'relaxed evening warmth, playful and unhurried' };
  return { phase: 'late-night', baseEnergy: 48, vibeCue: 'loose late-night lounge banter, candid and low-key' };
}

export class HouseMomentumStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, HOUSE_MOMENTUM_SCHEMA);
  }

  getCircadianState(companionId: string, companionName: string, now: Date, timeZone?: string): CircadianState {
    let hour = now.getHours();
    try {
      const p = new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, ...(timeZone ? { timeZone } : {}) }).formatToParts(now);
      const parsed = Number(p.find((x) => x.type === 'hour')?.value);
      if (Number.isFinite(parsed)) hour = parsed % 24;
    } catch {
      /* fallback local */
    }
    const base = circadianPhaseForHour(hour);
    const row = this.#db
      .prepare('SELECT energy, mood, lingering_topic, updated_at FROM companion_momentum WHERE companion_id = ?')
      .get(companionId) as { energy?: number; mood?: string; lingering_topic?: string; updated_at?: string } | undefined;
    const energy = row?.energy != null ? Math.max(15, Math.min(100, Math.round((row.energy + base.baseEnergy) / 2))) : base.baseEnergy;
    return {
      companionId,
      companionName,
      phase: base.phase,
      energy,
      mood: row?.mood || (base.phase === 'late-night' ? 'relaxed' : 'warm'),
      vibeCue: base.vibeCue,
      lingeringTopic: row?.lingering_topic || '',
      updatedAt: row?.updated_at || now.toISOString(),
    };
  }

  setMomentum(companionId: string, patch: { energy?: number; mood?: string; lingeringTopic?: string }, nowIso: string): void {
    const cur = this.#db
      .prepare('SELECT energy, mood, lingering_topic FROM companion_momentum WHERE companion_id = ?')
      .get(companionId) as { energy?: number; mood?: string; lingering_topic?: string } | undefined;
    const energy = Math.max(15, Math.min(100, Math.round(patch.energy ?? cur?.energy ?? 70)));
    const mood = String(patch.mood ?? cur?.mood ?? 'warm').trim().slice(0, 40) || 'warm';
    const topic = String(patch.lingeringTopic ?? cur?.lingering_topic ?? '').trim().slice(0, 160);
    this.#db
      .prepare(
        `INSERT INTO companion_momentum (companion_id, energy, mood, lingering_topic, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(companion_id) DO UPDATE SET energy = excluded.energy, mood = excluded.mood, lingering_topic = excluded.lingering_topic, updated_at = excluded.updated_at`,
      )
      .run(companionId, energy, mood, topic, nowIso);
  }

  listActivities(limit = 15): SharedActivityRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM shared_activities ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.min(50, limit))) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      kind: String(r.kind) as SharedActivityRecord['kind'],
      title: String(r.title),
      promptText: String(r.prompt_text),
      participants: JSON.parse(String(r.participants_json || '[]')) as string[],
      takes: JSON.parse(String(r.takes_json || '[]')) as SharedActivityTake[],
      divergenceScore: Number(r.divergence_score ?? 0),
      createdAt: String(r.created_at),
    }));
  }

  saveActivity(input: Omit<SharedActivityRecord, 'id'>): SharedActivityRecord {
    const res = this.#db
      .prepare(
        `INSERT INTO shared_activities (kind, title, prompt_text, participants_json, takes_json, divergence_score, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.kind,
        input.title.slice(0, 140),
        input.promptText.slice(0, 1500),
        JSON.stringify(input.participants),
        JSON.stringify(input.takes),
        input.divergenceScore,
        input.createdAt,
      );
    return { id: Number(res.lastInsertRowid), ...input };
  }
}

const STANCES = ['skeptical pragmatist', 'enthusiastic experimenter', 'contrarian realist', 'playful provocateur'] as const;

/** Score how distinct two or more companion takes are (0 = identical consensus, 100 = genuinely divergent). */
export function computeDivergenceScore(takes: SharedActivityTake[]): number {
  if (takes.length < 2) return 0;
  const wordSet = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 4));
  let totalDist = 0;
  let pairs = 0;
  for (let i = 0; i < takes.length; i++) {
    for (let j = i + 1; j < takes.length; j++) {
      const a = wordSet(takes[i]!.text);
      const b = wordSet(takes[j]!.text);
      const union = new Set([...a, ...b]).size;
      let inter = 0;
      for (const w of a) if (b.has(w)) inter++;
      totalDist += union > 0 ? 1 - inter / union : 0;
      pairs++;
    }
  }
  return Math.max(0, Math.min(100, Math.round((totalDist / Math.max(1, pairs)) * 100)));
}

export async function runSharedActivity(
  cm: CompanionManager,
  store: HouseMomentumStore,
  input: { kind: SharedActivityRecord['kind']; title: string; promptText: string; memberIds?: string[] },
  opts: { runTurnText?: (companionId: string, system: string, prompt: string) => Promise<string> } = {},
): Promise<SharedActivityRecord> {
  const title = String(input.title || '').trim().slice(0, 140) || 'Shared House Activity';
  const promptText = String(input.promptText || '').trim().slice(0, 1500);
  if (!promptText) throw new Error('Provide a topic, clip summary, or article excerpt for the shared activity.');
  if (detectMinorSexualContent(`${title}\n${promptText}`, { owner: true })) {
    throw new Error(MINOR_BLOCK_REPLY);
  }

  const all = cm.all();
  const chosen = input.memberIds?.length ? all.filter((c) => input.memberIds!.includes(c.id)) : all.slice(0, 3);
  if (!chosen.length) throw new Error('No companions available for shared activity.');

  const nowIso = cm.main.app.now().toISOString();
  const takes: SharedActivityTake[] = [];

  for (let i = 0; i < chosen.length; i++) {
    const c = chosen[i]!;
    const stance = STANCES[i % STANCES.length]!;
    const prior = takes.length
      ? `\nEarlier take(s) in the room:\n${takes.map((t) => `- ${t.companionName}: "${t.text.slice(0, 220)}"`).join('\n')}\nPush back honestly where you disagree — DO NOT politely agree or echo their wording.`
      : '';
    const system = `You are ${c.app.persona.name}. You are reacting to a shared ${input.kind} in the House with a genuinely ${stance} perspective. Give a punchy 2-sentence authentic opinion (no essay, no bullet list).${prior}`;
    let reply = '';
    if (opts.runTurnText) {
      reply = await opts.runTurnText(c.id, system, `Activity: ${title}\n${promptText}`);
    } else {
      const { resolveFor } = await import('./chat.ts');
      const { backgroundConversation } = await import('./store.ts');
      const { provider, model } = resolveFor(c.app, backgroundConversation(c.app.store, title), 'chat');
      for await (const ev of provider.stream({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: `Activity: ${title}\n${promptText}` },
        ],
        maxTokens: 180,
      })) {
        if (ev.type === 'text') reply += ev.text;
      }
    }
    const clean = reply.trim().slice(0, 420);
    takes.push({ companionId: c.id, companionName: c.app.persona.name, stance, text: clean });
    store.setMomentum(c.id, { lingeringTopic: title, mood: i % 2 === 0 ? 'engaged' : 'playful' }, nowIso);
  }

  return store.saveActivity({
    kind: input.kind,
    title,
    promptText,
    participants: chosen.map((c) => c.app.persona.name),
    takes,
    divergenceScore: computeDivergenceScore(takes),
    createdAt: nowIso,
  });
}
