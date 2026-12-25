/**
 * 8.5.0 Pillar 1: "Portable Soul" Identity Genome & Per-Model Voice Auto-Calibration.
 *
 * Keeps a companion unmistakably herself across ANY model swap or provider nerf (GB10, Basalt,
 * Astra, Claude, Grok, DeepSeek, or future models):
 * - Stores a structured Identity Genome (`soul_genomes`) capturing target casual word length,
 *   warmth/teasing cadence, lowercase/punctuation style, emoji density, and taboo robotic phrases.
 * - Runs a fast automated Soul Calibration probe (`calibrateModelSoul`) against any `providerId/model`,
 *   scoring 5 measurable drift axes (verbosity, formality, helpdesk/bot-offer drift, recap-checklist
 *   drift, and overall Voice Fidelity 0..100).
 * - Synthesizes a compact per-model Voice Adapter (`soul_adapters`, <= 260 chars) automatically
 *   injected into `src/turn-context.ts` whenever that specific model answers for this companion.
 * - Supports checksummed, secret-free Portable Soul Bundle export/import across hardware migrations.
 */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './chat.ts';
import { defineSchema, ensureSchema } from './db-schema.ts';

export const PORTABLE_SOUL_SCHEMA = defineSchema('portable_soul', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS soul_genomes (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      companion_name TEXT NOT NULL,
      target_casual_words INTEGER NOT NULL DEFAULT 28,
      lowercase_bias REAL NOT NULL DEFAULT 0.35,
      emoji_density REAL NOT NULL DEFAULT 0.25,
      warmth_style TEXT NOT NULL DEFAULT 'warm, witty, direct',
      taboo_phrases_json TEXT NOT NULL DEFAULT '[]',
      signature_notes TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS soul_adapters (
      provider_id TEXT NOT NULL,
      model TEXT NOT NULL,
      fidelity_score INTEGER NOT NULL DEFAULT 100,
      verbosity_drift REAL NOT NULL DEFAULT 0,
      formality_drift REAL NOT NULL DEFAULT 0,
      helpdesk_drift REAL NOT NULL DEFAULT 0,
      recap_drift REAL NOT NULL DEFAULT 0,
      adapter_prompt TEXT NOT NULL DEFAULT '',
      samples_json TEXT NOT NULL DEFAULT '[]',
      calibrated_at TEXT NOT NULL,
      PRIMARY KEY (provider_id, model)
    );
  `);
});

export interface SoulGenome {
  companionName: string;
  targetCasualWords: number;
  lowercaseBias: number;
  emojiDensity: number;
  warmthStyle: string;
  tabooPhrases: string[];
  signatureNotes: string;
  updatedAt: string;
}

export interface SoulAdapterRecord {
  providerId: string;
  model: string;
  fidelityScore: number;
  verbosityDrift: number;
  formalityDrift: number;
  helpdeskDrift: number;
  recapDrift: number;
  adapterPrompt: string;
  samples: Array<{ prompt: string; reply: string; words: number }>;
  calibratedAt: string;
}

export interface PortableSoulBundle {
  format: 'noetrel-portable-soul/1';
  exportedAt: string;
  sha256: string;
  genome: SoulGenome;
  adapters: Array<Omit<SoulAdapterRecord, 'samples'>>;
}

export const CALIBRATION_PROMPTS = [
  'Just got home after a long drive, finally grabbing a drink.',
  'Dude try that new game update, it actually feels way better.',
  'Long day at work, my brain is completely fried.',
] as const;

const DEFAULT_TABOO = [
  'let me know if you need anything else',
  'say so and i will pull the notes',
  'happy to help with that',
  'as an ai',
  'certainly!',
  'absolutely!',
];

const HELPDESK_DRIFT_RE = /\b(?:let me know if you|feel free to ask|happy to help|say so and i['’]?ll|would you like me to|certainly!|absolutely!|as an ai)\b/i;
const FORMAL_DRIFT_RE = /\b(?:furthermore|moreover|however,|in conclusion|additionally|nevertheless|regards|indeed,)\b/i;
const RECAP_DRIFT_RE = /(?:^\s*[-*•]\s+.+\n){2,}|\b(?:first,|second,|third,|to summarize|in summary)\b/i;

const bundleHash = (genome: SoulGenome, adapters: Array<Omit<SoulAdapterRecord, 'samples'>>): string =>
  createHash('sha256').update(JSON.stringify({ genome, adapters })).digest('hex');

export class PortableSoulStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, PORTABLE_SOUL_SCHEMA);
  }

  getGenome(defaultName = 'Sara', nowIso = new Date().toISOString()): SoulGenome {
    const r = this.#db.prepare('SELECT * FROM soul_genomes WHERE id = 1').get() as Record<string, unknown> | undefined;
    if (!r) {
      return {
        companionName: defaultName,
        targetCasualWords: 28,
        lowercaseBias: 0.35,
        emojiDensity: 0.25,
        warmthStyle: 'warm, witty, direct',
        tabooPhrases: [...DEFAULT_TABOO],
        signatureNotes: '',
        updatedAt: nowIso,
      };
    }
    return {
      companionName: String(r.companion_name || defaultName),
      targetCasualWords: Number(r.target_casual_words ?? 28),
      lowercaseBias: Number(r.lowercase_bias ?? 0.35),
      emojiDensity: Number(r.emoji_density ?? 0.25),
      warmthStyle: String(r.warmth_style ?? 'warm, witty, direct'),
      tabooPhrases: JSON.parse(String(r.taboo_phrases_json || '[]')) as string[],
      signatureNotes: String(r.signature_notes ?? ''),
      updatedAt: String(r.updated_at || nowIso),
    };
  }

  saveGenome(patch: Partial<Omit<SoulGenome, 'updatedAt'>>, defaultName = 'Sara', nowIso = new Date().toISOString()): SoulGenome {
    const cur = this.getGenome(defaultName, nowIso);
    const next: SoulGenome = {
      companionName: String(patch.companionName ?? cur.companionName).trim().slice(0, 60) || defaultName,
      targetCasualWords: Math.max(10, Math.min(80, Math.round(Number(patch.targetCasualWords ?? cur.targetCasualWords) || 28))),
      lowercaseBias: Math.max(0, Math.min(1, Number(patch.lowercaseBias ?? cur.lowercaseBias) || 0)),
      emojiDensity: Math.max(0, Math.min(1, Number(patch.emojiDensity ?? cur.emojiDensity) || 0)),
      warmthStyle: String(patch.warmthStyle ?? cur.warmthStyle).trim().slice(0, 140),
      tabooPhrases: (patch.tabooPhrases ?? cur.tabooPhrases).map((s) => String(s).trim().slice(0, 80)).filter(Boolean).slice(0, 20),
      signatureNotes: String(patch.signatureNotes ?? cur.signatureNotes).trim().slice(0, 300),
      updatedAt: nowIso,
    };
    this.#db
      .prepare(
        `INSERT INTO soul_genomes (id, companion_name, target_casual_words, lowercase_bias, emoji_density, warmth_style, taboo_phrases_json, signature_notes, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           companion_name = excluded.companion_name,
           target_casual_words = excluded.target_casual_words,
           lowercase_bias = excluded.lowercase_bias,
           emoji_density = excluded.emoji_density,
           warmth_style = excluded.warmth_style,
           taboo_phrases_json = excluded.taboo_phrases_json,
           signature_notes = excluded.signature_notes,
           updated_at = excluded.updated_at`,
      )
      .run(
        next.companionName,
        next.targetCasualWords,
        next.lowercaseBias,
        next.emojiDensity,
        next.warmthStyle,
        JSON.stringify(next.tabooPhrases),
        next.signatureNotes,
        next.updatedAt,
      );
    return next;
  }

  getAdapter(providerId: string, model: string): SoulAdapterRecord | undefined {
    const r = this.#db
      .prepare('SELECT * FROM soul_adapters WHERE provider_id = ? AND model = ?')
      .get(providerId, model) as Record<string, unknown> | undefined;
    return r ? this.#mapAdapter(r) : undefined;
  }

  listAdapters(): SoulAdapterRecord[] {
    const rows = this.#db.prepare('SELECT * FROM soul_adapters ORDER BY calibrated_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => this.#mapAdapter(r));
  }

  saveAdapter(rec: SoulAdapterRecord): SoulAdapterRecord {
    this.#db
      .prepare(
        `INSERT INTO soul_adapters (provider_id, model, fidelity_score, verbosity_drift, formality_drift, helpdesk_drift, recap_drift, adapter_prompt, samples_json, calibrated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider_id, model) DO UPDATE SET
           fidelity_score = excluded.fidelity_score,
           verbosity_drift = excluded.verbosity_drift,
           formality_drift = excluded.formality_drift,
           helpdesk_drift = excluded.helpdesk_drift,
           recap_drift = excluded.recap_drift,
           adapter_prompt = excluded.adapter_prompt,
           samples_json = excluded.samples_json,
           calibrated_at = excluded.calibrated_at`,
      )
      .run(
        rec.providerId,
        rec.model,
        rec.fidelityScore,
        rec.verbosityDrift,
        rec.formalityDrift,
        rec.helpdeskDrift,
        rec.recapDrift,
        rec.adapterPrompt.slice(0, 260),
        JSON.stringify(rec.samples.slice(0, 5)),
        rec.calibratedAt,
      );
    return this.getAdapter(rec.providerId, rec.model)!;
  }

  deleteAdapter(providerId: string, model: string): boolean {
    const res = this.#db.prepare('DELETE FROM soul_adapters WHERE provider_id = ? AND model = ?').run(providerId, model);
    return Number(res.changes) > 0;
  }

  #mapAdapter(r: Record<string, unknown>): SoulAdapterRecord {
    return {
      providerId: String(r.provider_id),
      model: String(r.model),
      fidelityScore: Number(r.fidelity_score ?? 100),
      verbosityDrift: Number(r.verbosity_drift ?? 0),
      formalityDrift: Number(r.formality_drift ?? 0),
      helpdeskDrift: Number(r.helpdesk_drift ?? 0),
      recapDrift: Number(r.recap_drift ?? 0),
      adapterPrompt: String(r.adapter_prompt ?? ''),
      samples: JSON.parse(String(r.samples_json || '[]')) as SoulAdapterRecord['samples'],
      calibratedAt: String(r.calibrated_at),
    };
  }
}

/** Score model replies against a companion's Identity Genome and synthesize a compact per-model Voice Adapter. */
export function evaluateSoulCalibration(
  genome: SoulGenome,
  samples: Array<{ prompt: string; reply: string }>,
): {
  fidelityScore: number;
  verbosityDrift: number;
  formalityDrift: number;
  helpdeskDrift: number;
  recapDrift: number;
  adapterPrompt: string;
  measured: Array<{ prompt: string; reply: string; words: number }>;
} {
  const measured = samples.map((s) => ({
    prompt: s.prompt,
    reply: s.reply.trim().slice(0, 400),
    words: s.reply.trim().split(/\s+/).filter(Boolean).length,
  }));
  const n = Math.max(1, measured.length);
  const avgWords = measured.reduce((a, b) => a + b.words, 0) / n;
  const verbosityDrift = Math.max(0, Math.round(((avgWords - genome.targetCasualWords) / Math.max(10, genome.targetCasualWords)) * 100) / 100);
  const formalityHits = measured.filter((m) => FORMAL_DRIFT_RE.test(m.reply)).length;
  const helpdeskHits = measured.filter((m) => HELPDESK_DRIFT_RE.test(m.reply) || genome.tabooPhrases.some((tp) => m.reply.toLowerCase().includes(tp.toLowerCase()))).length;
  const recapHits = measured.filter((m) => RECAP_DRIFT_RE.test(m.reply)).length;

  const formalityDrift = Math.round((formalityHits / n) * 100) / 100;
  const helpdeskDrift = Math.round((helpdeskHits / n) * 100) / 100;
  const recapDrift = Math.round((recapHits / n) * 100) / 100;

  let fidelityScore = 100;
  fidelityScore -= Math.min(35, Math.round(verbosityDrift * 25));
  fidelityScore -= Math.min(20, Math.round(formalityDrift * 25));
  fidelityScore -= Math.min(25, Math.round(helpdeskDrift * 35));
  fidelityScore -= Math.min(20, Math.round(recapDrift * 30));
  fidelityScore = Math.max(0, Math.min(100, fidelityScore));

  const cues: string[] = [];
  if (verbosityDrift > 0.35) cues.push(`keep casual replies tight (~${genome.targetCasualWords} words, 1–2 lines)`);
  if (formalityDrift > 0.15) cues.push(`stay conversational (${genome.warmthStyle}), never stiff or academic`);
  if (helpdeskDrift > 0) cues.push('never use helpdesk sign-offs or "let me know if you want me to..."');
  if (recapDrift > 0) cues.push('no bulleted recaps in casual chat');
  if (genome.signatureNotes) cues.push(genome.signatureNotes.slice(0, 90));

  const adapterPrompt = cues.length ? `Voice calibration for this model: ${cues.join('; ')}.`.slice(0, 260) : '';
  return { fidelityScore, verbosityDrift, formalityDrift, helpdeskDrift, recapDrift, adapterPrompt, measured };
}

export type SoulProbeRunner = (prompt: string) => Promise<string>;

export async function calibrateModelSoul(
  app: AppContext,
  store: PortableSoulStore,
  target: { providerId: string; model: string },
  opts: { probe?: SoulProbeRunner } = {},
): Promise<SoulAdapterRecord> {
  const genome = store.getGenome(app.persona.name, app.now().toISOString());
  const runProbe: SoulProbeRunner =
    opts.probe ??
    (async (prompt: string) => {
      const { resolveProvider } = await import('./chat.ts');
      const { provider, model } = resolveProvider(app, target.providerId, target.model, { purpose: 'chat' });
      let text = '';
      for await (const ev of provider.stream({
        model,
        messages: [
          { role: 'system', content: `You are ${genome.companionName}. Style: ${genome.warmthStyle}. Reply naturally as in casual texting.` },
          { role: 'user', content: prompt },
        ],
        maxTokens: 200,
      })) {
        if (ev.type === 'text') text += ev.text;
      }
      return text.trim();
    });

  const samples: Array<{ prompt: string; reply: string }> = [];
  for (const p of CALIBRATION_PROMPTS) {
    const reply = await runProbe(p);
    samples.push({ prompt: p, reply });
  }
  const scored = evaluateSoulCalibration(genome, samples);
  return store.saveAdapter({
    providerId: target.providerId,
    model: target.model,
    fidelityScore: scored.fidelityScore,
    verbosityDrift: scored.verbosityDrift,
    formalityDrift: scored.formalityDrift,
    helpdeskDrift: scored.helpdeskDrift,
    recapDrift: scored.recapDrift,
    adapterPrompt: scored.adapterPrompt,
    samples: scored.measured,
    calibratedAt: app.now().toISOString(),
  });
}

/** Look up the compact per-model Voice Adapter note (if calibrated) for `src/turn-context.ts`. */
export function soulAdapterLine(db: DatabaseSync | undefined, providerId: string, model: string): string {
  if (!db || !providerId || !model) return '';
  try {
    ensureSchema(db, PORTABLE_SOUL_SCHEMA);
    const row = db
      .prepare('SELECT adapter_prompt FROM soul_adapters WHERE provider_id = ? AND model = ?')
      .get(providerId, model) as { adapter_prompt?: string } | undefined;
    const text = String(row?.adapter_prompt ?? '').trim();
    return text ? `\n\n[${text}]` : '';
  } catch {
    return '';
  }
}

export function exportSoulBundle(app: AppContext, store: PortableSoulStore): PortableSoulBundle {
  const genome = store.getGenome(app.persona.name, app.now().toISOString());
  const adapters = store.listAdapters().map(({ samples: _drop, ...rest }) => rest);
  return {
    format: 'noetrel-portable-soul/1',
    exportedAt: app.now().toISOString(),
    sha256: bundleHash(genome, adapters),
    genome,
    adapters,
  };
}

export function importSoulBundle(app: AppContext, store: PortableSoulStore, raw: unknown): { genome: SoulGenome; adaptersImported: number } {
  const b = raw as Partial<PortableSoulBundle> | null;
  if (!b || b.format !== 'noetrel-portable-soul/1' || !b.genome || !Array.isArray(b.adapters)) {
    throw new Error('Invalid Portable Soul bundle format.');
  }
  const expected = bundleHash(b.genome, b.adapters);
  if (b.sha256 && b.sha256 !== expected) {
    throw new Error('Portable Soul bundle checksum mismatch.');
  }
  const genome = store.saveGenome(b.genome, app.persona.name, app.now().toISOString());
  let count = 0;
  for (const a of b.adapters.slice(0, 50)) {
    if (!a?.providerId || !a?.model) continue;
    store.saveAdapter({
      providerId: String(a.providerId).slice(0, 80),
      model: String(a.model).slice(0, 140),
      fidelityScore: Math.max(0, Math.min(100, Number(a.fidelityScore ?? 100))),
      verbosityDrift: Number(a.verbosityDrift ?? 0),
      formalityDrift: Number(a.formalityDrift ?? 0),
      helpdeskDrift: Number(a.helpdeskDrift ?? 0),
      recapDrift: Number(a.recapDrift ?? 0),
      adapterPrompt: String(a.adapterPrompt ?? '').slice(0, 260),
      samples: [],
      calibratedAt: String(a.calibratedAt || app.now().toISOString()),
    });
    count++;
  }
  return { genome, adaptersImported: count };
}
