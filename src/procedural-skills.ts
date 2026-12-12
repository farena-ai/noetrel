// 6.0.0 Phase E: Procedural Skill Compiler ("Watch Once → Deterministic Macro Forever")
// + Overnight Self-Eval & Automatic Model Scorecard Tuning.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './chat.ts';
import { buildModelScorecard, type ModelScoreRow } from './model-scorecard.ts';
import { ensureSelfImproveTables, getSelfImproveOverview } from './self-improve.ts';
import { scanContentForRisks } from './skill-scanner.ts';
import { ToolError, type Tool } from './tools/types.ts';

export interface MacroStep {
  tool: string;
  summary: string;
  argsTemplate?: Record<string, unknown>;
}

export interface CompiledMacro {
  id: number;
  slug: string;
  name: string;
  description: string;
  parameters: string[];
  steps: MacroStep[];
  skillPath: string;
  runCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface OvernightEvalReport {
  id: number;
  promotedCount: number;
  retiredCount: number;
  recommendedModel: string | null;
  scorecard: ModelScoreRow[];
  summary: string;
  createdAt: string;
}

const initialized = new WeakSet<DatabaseSync>();

export function ensureProceduralTables(db: DatabaseSync): void {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS compiled_macros (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      params_json TEXT NOT NULL DEFAULT '[]',
      steps_json TEXT NOT NULL DEFAULT '[]',
      skill_path TEXT NOT NULL DEFAULT '',
      run_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS overnight_evals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      promoted_count INTEGER NOT NULL DEFAULT 0,
      retired_count INTEGER NOT NULL DEFAULT 0,
      recommended_model TEXT,
      summary TEXT NOT NULL,
      scorecard_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
  `);
  initialized.add(db);
}

const slugOf = (s: string) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'macro';

function mapMacro(r: Record<string, unknown>): CompiledMacro {
  const safeArr = <T>(s: unknown): T[] => {
    try {
      const p = JSON.parse(String(s ?? '[]'));
      return Array.isArray(p) ? (p as T[]) : [];
    } catch {
      return [];
    }
  };
  return {
    id: Number(r.id),
    slug: String(r.slug),
    name: String(r.name),
    description: String(r.description ?? ''),
    parameters: safeArr<string>(r.params_json),
    steps: safeArr<MacroStep>(r.steps_json),
    skillPath: String(r.skill_path ?? ''),
    runCount: Number(r.run_count ?? 0),
    createdAt: String(r.created_at ?? ''),
    updatedAt: String(r.updated_at ?? ''),
  };
}

/** Extracts `{{param}}` variable names across step summaries & argsTemplates automatically. */
function extractTemplateParams(steps: MacroStep[], explicit?: string[]): string[] {
  const found = new Set<string>((explicit ?? []).map((p) => String(p).trim()).filter(Boolean));
  const raw = JSON.stringify(steps);
  const re = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) found.add(m[1]!);
  return [...found];
}

/**
 * Compiles a successful multi-step tool trajectory into a verified, parameterized deterministic macro
 * AND writes a reusable Agent Skill (`<dataDir>/skills/macro-<slug>/SKILL.md`).
 */
export function compileProceduralSkill(
  app: AppContext,
  spec: { name: string; description?: string; parameters?: string[]; steps: MacroStep[] },
): CompiledMacro {
  const db = app.store.db;
  ensureProceduralTables(db);
  const name = String(spec.name ?? '').trim().slice(0, 80);
  if (!name) throw new ToolError('Macro skill name is required.');
  const steps = (Array.isArray(spec.steps) ? spec.steps : [])
    .slice(0, 25)
    .map((s) => ({
      tool: String(s?.tool ?? '').trim(),
      summary: String(s?.summary ?? '').trim(),
      ...(s?.argsTemplate && typeof s.argsTemplate === 'object' ? { argsTemplate: s.argsTemplate } : {}),
    }))
    .filter((s) => Boolean(s.tool));
  if (!steps.length) throw new ToolError('Provide at least one tool step to compile.');

  // Security audit before saving compiled macro skill
  const scan = scanContentForRisks(JSON.stringify(steps));
  if (scan.risk === 'critical') {
    throw new ToolError(`Compiled macro rejected by security scanner: ${scan.findings.map((f) => f.reason).join('; ')}`);
  }

  const slug = slugOf(name);
  const parameters = extractTemplateParams(steps, spec.parameters);
  const desc = String(spec.description ?? `Compiled deterministic workflow: ${name}`).trim().slice(0, 240);

  const skillDir = join(app.dataDir, 'skills', `macro-${slug}`);
  mkdirSync(skillDir, { recursive: true });
  const skillPath = join(skillDir, 'SKILL.md');
  const md = [
    '---',
    `name: macro-${slug}`,
    `description: ${desc}`,
    '---',
    '',
    `# ${name}`,
    '',
    parameters.length ? `**Inputs:** ${parameters.map((p) => `\`{{${p}}}\``).join(', ')}\n` : '',
    '## Deterministic Execution Steps',
    ...steps.map((s, i) => `${i + 1}. Call \`${s.tool}\` — ${s.summary}${s.argsTemplate ? `\n   \`\`\`json\n   ${JSON.stringify(s.argsTemplate)}\n   \`\`\`` : ''}`),
    '',
  ].join('\n');
  writeFileSync(skillPath, md, 'utf8');

  const now = app.now().toISOString();
  db.prepare(`
    INSERT INTO compiled_macros (slug, name, description, params_json, steps_json, skill_path, run_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      name = excluded.name, description = excluded.description, params_json = excluded.params_json,
      steps_json = excluded.steps_json, skill_path = excluded.skill_path, updated_at = excluded.updated_at
  `).run(slug, name, desc, JSON.stringify(parameters), JSON.stringify(steps), skillPath, now, now);

  const row = db.prepare('SELECT * FROM compiled_macros WHERE slug = ?').get(slug) as Record<string, unknown>;
  return mapMacro(row);
}

export function listCompiledMacros(app: AppContext): CompiledMacro[] {
  const db = app.store.db;
  ensureProceduralTables(db);
  return (db.prepare('SELECT * FROM compiled_macros ORDER BY updated_at DESC, id DESC').all() as Record<string, unknown>[]).map(mapMacro);
}

/** Resolves a compiled macro with concrete parameter values for deterministic 1-shot replay. */
export function instantiateMacro(app: AppContext, slugOrId: string | number, values: Record<string, unknown> = {}): { macro: CompiledMacro; steps: MacroStep[] } {
  const db = app.store.db;
  ensureProceduralTables(db);
  const raw = String(slugOrId ?? '').trim();
  const row = /^\d+$/.test(raw)
    ? (db.prepare('SELECT * FROM compiled_macros WHERE id = ?').get(Number(raw)) as Record<string, unknown> | undefined)
    : (db.prepare('SELECT * FROM compiled_macros WHERE slug = ?').get(slugOf(raw)) as Record<string, unknown> | undefined);
  if (!row) throw new ToolError(`Compiled macro "${raw}" not found.`);
  const macro = mapMacro(row);
  const replacedJson = JSON.stringify(macro.steps).replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, k: string) => {
    const v = values[k];
    return v !== undefined ? String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') : `{{${k}}}`;
  });
  db.prepare('UPDATE compiled_macros SET run_count = run_count + 1, updated_at = ? WHERE id = ?').run(app.now().toISOString(), macro.id);
  return { macro: { ...macro, runCount: macro.runCount + 1 }, steps: JSON.parse(replacedJson) as MacroStep[] };
}

/**
 * Overnight Self-Eval & Automatic Model Scorecard Tuning:
 * - Promotes proven lessons (success >= 2, failure == 0)
 * - Retires chronically failing lessons (failure >= 2 && failure > success)
 * - Evaluates 30-day Model Scorecard reliability & speed to pick the strongest routing recommendation.
 */
export function runOvernightSelfEval(app: AppContext): OvernightEvalReport {
  const db = app.store.db;
  ensureProceduralTables(db);
  ensureSelfImproveTables(db);
  const now = app.now().toISOString();

  const promoteRes = db
    .prepare("UPDATE self_lessons SET status = 'promoted', confidence = MIN(0.98, confidence + 0.08), updated_at = ? WHERE status = 'active' AND success_count >= 2 AND failure_count = 0")
    .run(now);
  const retireRes = db
    .prepare("UPDATE self_lessons SET status = 'retired', updated_at = ? WHERE status = 'active' AND failure_count >= 2 AND failure_count > success_count")
    .run(now);
  const promotedCount = Number(promoteRes.changes ?? 0);
  const retiredCount = Number(retireRes.changes ?? 0);

  const scorecard = buildModelScorecard(db, 30, app.now().getTime());
  const ranked = [...scorecard]
    .filter((m) => m.turns >= 2)
    .sort((a, b) => b.successRate - a.successRate || a.avgMs - b.avgMs);
  const best = ranked[0] ?? scorecard[0] ?? null;
  const recommendedModel = best ? best.model : null;

  const ov = getSelfImproveOverview(app);
  const summary =
    `Overnight Self-Eval complete: promoted ${promotedCount} proven lesson(s), retired ${retiredCount} weak heuristic(s), ` +
    `active library = ${ov.stats.promotedLessons} promoted / ${ov.stats.activeLessons} active.` +
    (best ? ` Top scorecard model: ${best.model} (${best.successRate}% success, avg ${best.avgMs}ms over ${best.turns} turns).` : '');

  const ins = db
    .prepare('INSERT INTO overnight_evals (promoted_count, retired_count, recommended_model, summary, scorecard_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(promotedCount, retiredCount, recommendedModel, summary, JSON.stringify(scorecard.slice(0, 12)), now);

  return {
    id: Number(ins.lastInsertRowid),
    promotedCount,
    retiredCount,
    recommendedModel,
    summary,
    scorecard,
    createdAt: now,
  };
}

export function listOvernightEvals(app: AppContext, limit = 10): OvernightEvalReport[] {
  const db = app.store.db;
  ensureProceduralTables(db);
  const rows = db.prepare('SELECT * FROM overnight_evals ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(50, limit))) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id),
    promotedCount: Number(r.promoted_count ?? 0),
    retiredCount: Number(r.retired_count ?? 0),
    recommendedModel: r.recommended_model ? String(r.recommended_model) : null,
    summary: String(r.summary ?? ''),
    scorecard: (() => {
      try {
        return JSON.parse(String(r.scorecard_json ?? '[]')) as ModelScoreRow[];
      } catch {
        return [];
      }
    })(),
    createdAt: String(r.created_at ?? ''),
  }));
}

/** Agent tool to compile multi-step trajectories into reusable parameterized SKILL.md macros & run Overnight Self-Eval. */
export function createProceduralSkillTool(getApp: () => AppContext): Tool {
  return {
    changes: (args) => ['compile', 'instantiate', 'overnight_eval'].includes(String(args.action)),
    defaultPermission: 'auto',
    spec: {
      name: 'compile_skill',
      description:
        'Compile a proven multi-step workflow into a reusable parameterized SKILL.md macro ("compile"), list compiled macros ("list"), instantiate a macro with concrete variables ("instantiate"), or run the Overnight Self-Eval & Model Scorecard tuning pass ("overnight_eval").',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['compile', 'list', 'instantiate', 'overnight_eval'] },
          name: { type: 'string' },
          slug: { type: 'string' },
          description: { type: 'string' },
          parameters: { type: 'array', items: { type: 'string' } },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                tool: { type: 'string' },
                summary: { type: 'string' },
                argsTemplate: { type: 'object' },
              },
              required: ['tool', 'summary'],
              additionalProperties: false,
            },
          },
          values: { type: 'object', description: 'Parameter values when action="instantiate".' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `compile_skill ${String(a.action ?? '')}${a.name || a.slug ? ` (${String(a.name ?? a.slug)})` : ''}`,
    run: async (args) => {
      const app = getApp();
      const action = String(args.action ?? '');
      if (action === 'list') {
        const list = listCompiledMacros(app);
        if (!list.length) return 'No compiled procedural macro skills yet.';
        return list.map((m) => `- [${m.slug}] ${m.name} (${m.steps.length} steps, ${m.runCount} runs, inputs: ${m.parameters.join(', ') || 'none'})`).join('\n');
      }
      if (action === 'compile') {
        const m = compileProceduralSkill(app, {
          name: String(args.name ?? ''),
          description: args.description ? String(args.description) : undefined,
          parameters: Array.isArray(args.parameters) ? args.parameters.map(String) : undefined,
          steps: Array.isArray(args.steps) ? (args.steps as MacroStep[]) : [],
        });
        return `Compiled macro skill "${m.name}" (${m.slug}) with ${m.steps.length} step(s) and inputs [${m.parameters.join(', ')}]. Saved SKILL.md to ${m.skillPath}.`;
      }
      if (action === 'instantiate') {
        const inst = instantiateMacro(app, String(args.slug ?? args.name ?? ''), (args.values as Record<string, unknown>) ?? {});
        return `Instantiated macro "${inst.macro.name}" (run #${inst.macro.runCount}):\n${JSON.stringify(inst.steps, null, 2)}`;
      }
      if (action === 'overnight_eval') {
        const rep = runOvernightSelfEval(app);
        return rep.summary;
      }
      throw new ToolError(`Unknown compile_skill action: ${action}`);
    },
  };
}
