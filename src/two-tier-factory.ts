/**
 * 8.4.0 Pillar 2: Two-Tier Doctrine — Frontier-Architect -> Local-Swarm Execution Factory.
 *
 * Codifies the high-leverage hybrid workflow:
 * - Tier 1 (Frontier Architect & Verification Oracle): uses configured Frontier planning/coding model
 *   (e.g., Astra / Claude Opus) ONLY to author the architecture contract, invariants, and acceptance
 *   checklist — and to step in ONLY if the local QA breaker finds unresolved defects.
 * - Tier 2 (Local GPU Swarm Workers — GB10 / 5090 / Ollama): executes implementation and Ruthless QA
 *   audit passes locally for $0.00, inside an isolated git worktree when available.
 * - Tracks exact Frontier vs Local token split and estimated USD saved per mission, persisted in
 *   `community.db` (`two_tier_factory` schema v1).
 */
import type { DatabaseSync } from 'node:sqlite';
import { classifyComputeTier, recordMeshTelemetry } from './compute-mesh.ts';
import type { CompanionManager } from './companions.ts';
import { defineSchema, ensureSchema } from './db-schema.ts';
import { privateLocalOn } from './net-guard.ts';
import { detectMinorSexualContent, MINOR_BLOCK_REPLY } from './safety.ts';
import type { Settings } from './settings.ts';
import { parseBreakerVerdict } from './war-room.ts';

export const TWO_TIER_FACTORY_SCHEMA = defineSchema('two_tier_factory', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS two_tier_missions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      workspace TEXT NOT NULL DEFAULT '',
      goal TEXT NOT NULL,
      frontier_provider TEXT NOT NULL DEFAULT '',
      frontier_model TEXT NOT NULL DEFAULT '',
      local_provider TEXT NOT NULL DEFAULT '',
      local_model TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'running',
      phase TEXT NOT NULL DEFAULT 'architect',
      spec_text TEXT NOT NULL DEFAULT '',
      worker_output TEXT NOT NULL DEFAULT '',
      qa_verdict TEXT NOT NULL DEFAULT 'PENDING',
      qa_findings_json TEXT NOT NULL DEFAULT '[]',
      oracle_output TEXT NOT NULL DEFAULT '',
      frontier_tokens INTEGER NOT NULL DEFAULT 0,
      local_tokens INTEGER NOT NULL DEFAULT 0,
      usd_saved REAL NOT NULL DEFAULT 0,
      approved_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_two_tier_missions_created ON two_tier_missions(id DESC);
  `);
});

export interface TwoTierModelPlan {
  frontier: { providerId: string; label: string; model: string } | null;
  localWorker: { providerId: string; label: string; model: string } | null;
  privateLocalForced: boolean;
}

export interface TwoTierMissionRecord {
  id: number;
  title: string;
  workspace: string;
  goal: string;
  frontierProvider: string;
  frontierModel: string;
  localProvider: string;
  localModel: string;
  status: 'running' | 'ready' | 'needs_review' | 'approved' | 'failed';
  phase: string;
  specText: string;
  workerOutput: string;
  qaVerdict: 'PENDING' | 'PASS' | 'CHANGES_REQUESTED';
  qaFindings: string[];
  oracleOutput: string;
  frontierTokens: number;
  localTokens: number;
  usdSaved: number;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type FactoryStepRunner = (req: {
  tier: 'frontier' | 'local';
  providerId: string;
  model: string;
  system: string;
  prompt: string;
}) => Promise<{ text: string; tokensIn: number; tokensOut: number; latencyMs: number }>;

/**
 * Picks the best Frontier Architect route (planning -> coding -> cloud/subscription default)
 * and best Local Worker route (chat -> local provider -> default) from current settings.
 */
export function resolveTwoTierModels(s: Settings): TwoTierModelPlan {
  const providers = s.providers ?? [];
  const byId = new Map(providers.map((p) => [p.id, p]));
  const pickRef = (ref?: { providerId?: string; model?: string }) => {
    if (!ref?.providerId || !ref?.model) return null;
    const p = byId.get(ref.providerId);
    if (!p) return null;
    return { providerId: p.id, label: p.label || p.id, model: ref.model };
  };

  // Pick local worker first (honoring Private Local mode unconditionally)
  let localWorker: TwoTierModelPlan['localWorker'] = null;
  for (const cand of [s.routes?.chat, s.companionModel, s.routes?.private, s.defaultProviderId && s.defaultModel ? { providerId: s.defaultProviderId, model: s.defaultModel } : undefined]) {
    const r = pickRef(cand);
    if (!r) continue;
    const p = byId.get(r.providerId)!;
    if (classifyComputeTier(p, r.model) === 'local') {
      localWorker = r;
      break;
    }
  }
  if (!localWorker) {
    const p = providers.find((x) => classifyComputeTier(x, x.defaultModel ?? '') === 'local' && x.defaultModel);
    if (p && p.defaultModel) localWorker = { providerId: p.id, label: p.label || p.id, model: p.defaultModel };
  }

  const priv = privateLocalOn();
  if (priv) {
    return { frontier: localWorker, localWorker, privateLocalForced: true };
  }

  let frontier: TwoTierModelPlan['frontier'] = null;
  for (const cand of [s.routes?.planning, s.routes?.coding, s.routes?.research, s.defaultProviderId && s.defaultModel ? { providerId: s.defaultProviderId, model: s.defaultModel } : undefined]) {
    const r = pickRef(cand);
    if (!r) continue;
    const p = byId.get(r.providerId)!;
    if (classifyComputeTier(p, r.model) !== 'local') {
      frontier = r;
      break;
    }
  }
  if (!frontier) frontier = pickRef(s.routes?.coding) ?? pickRef(s.routes?.planning) ?? localWorker;
  if (!localWorker) localWorker = frontier;
  return { frontier, localWorker, privateLocalForced: false };
}

export class TwoTierFactoryStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, TWO_TIER_FACTORY_SCHEMA);
  }

  #row(r: Record<string, unknown>): TwoTierMissionRecord {
    let qaFindings: string[] = [];
    try {
      qaFindings = JSON.parse(String(r.qa_findings_json || '[]')) as string[];
    } catch {
      qaFindings = [];
    }
    return {
      id: Number(r.id),
      title: String(r.title),
      workspace: String(r.workspace ?? ''),
      goal: String(r.goal),
      frontierProvider: String(r.frontier_provider ?? ''),
      frontierModel: String(r.frontier_model ?? ''),
      localProvider: String(r.local_provider ?? ''),
      localModel: String(r.local_model ?? ''),
      status: String(r.status) as TwoTierMissionRecord['status'],
      phase: String(r.phase),
      specText: String(r.spec_text ?? ''),
      workerOutput: String(r.worker_output ?? ''),
      qaVerdict: String(r.qa_verdict) as TwoTierMissionRecord['qaVerdict'],
      qaFindings,
      oracleOutput: String(r.oracle_output ?? ''),
      frontierTokens: Number(r.frontier_tokens ?? 0),
      localTokens: Number(r.local_tokens ?? 0),
      usdSaved: Number(r.usd_saved ?? 0),
      approvedAt: r.approved_at ? String(r.approved_at) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  list(limit = 20): TwoTierMissionRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM two_tier_missions ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.min(100, limit))) as Record<string, unknown>[];
    return rows.map((r) => this.#row(r));
  }

  get(id: number): TwoTierMissionRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM two_tier_missions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.#row(row) : undefined;
  }

  create(input: {
    title: string;
    workspace: string;
    goal: string;
    frontierProvider: string;
    frontierModel: string;
    localProvider: string;
    localModel: string;
    nowIso: string;
  }): TwoTierMissionRecord {
    const res = this.#db
      .prepare(
        `INSERT INTO two_tier_missions (title, workspace, goal, frontier_provider, frontier_model, local_provider, local_model, status, phase, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', 'architect', ?, ?)`,
      )
      .run(
        input.title.slice(0, 120),
        input.workspace.slice(0, 120),
        input.goal.slice(0, 2000),
        input.frontierProvider,
        input.frontierModel,
        input.localProvider,
        input.localModel,
        input.nowIso,
        input.nowIso,
      );
    return this.get(Number(res.lastInsertRowid))!;
  }

  update(
    id: number,
    patch: Partial<{
      status: TwoTierMissionRecord['status'];
      phase: string;
      specText: string;
      workerOutput: string;
      qaVerdict: TwoTierMissionRecord['qaVerdict'];
      qaFindings: string[];
      oracleOutput: string;
      frontierTokens: number;
      localTokens: number;
      usdSaved: number;
      approvedAt: string | null;
    }>,
    nowIso: string,
  ): TwoTierMissionRecord | undefined {
    const cur = this.get(id);
    if (!cur) return undefined;
    this.#db
      .prepare(
        `UPDATE two_tier_missions SET
          status = ?, phase = ?, spec_text = ?, worker_output = ?, qa_verdict = ?,
          qa_findings_json = ?, oracle_output = ?, frontier_tokens = ?, local_tokens = ?,
          usd_saved = ?, approved_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.phase ?? cur.phase,
        patch.specText ?? cur.specText,
        patch.workerOutput ?? cur.workerOutput,
        patch.qaVerdict ?? cur.qaVerdict,
        JSON.stringify(patch.qaFindings ?? cur.qaFindings),
        patch.oracleOutput ?? cur.oracleOutput,
        patch.frontierTokens ?? cur.frontierTokens,
        patch.localTokens ?? cur.localTokens,
        patch.usdSaved ?? cur.usdSaved,
        patch.approvedAt !== undefined ? patch.approvedAt : cur.approvedAt,
        nowIso,
        id,
      );
    return this.get(id);
  }
}

const estimateToks = (s: string) => Math.max(12, Math.ceil(s.length / 4));

export async function runTwoTierMission(
  cm: CompanionManager,
  factoryStore: TwoTierFactoryStore,
  input: { title: string; workspace?: string; goal: string },
  opts: { runner?: FactoryStepRunner } = {},
): Promise<TwoTierMissionRecord> {
  const title = String(input.title || '').trim().slice(0, 120) || 'Two-Tier Mission';
  const goal = String(input.goal || '').trim().slice(0, 2000);
  const workspace = String(input.workspace || '').trim().slice(0, 120);
  if (!goal) throw new Error('Provide a mission goal.');
  if (detectMinorSexualContent(`${title}\n${goal}`, { owner: true })) {
    throw new Error(MINOR_BLOCK_REPLY);
  }

  const app = cm.main.app;
  const s = app.settings.get();
  const plan = resolveTwoTierModels(s);
  if (!plan.frontier || !plan.localWorker) {
    throw new Error('Configure at least one model provider in Settings before launching a Two-Tier Mission.');
  }
  const nowIso = () => app.now().toISOString();
  const mission = factoryStore.create({
    title,
    workspace,
    goal,
    frontierProvider: plan.frontier.providerId,
    frontierModel: plan.frontier.model,
    localProvider: plan.localWorker.providerId,
    localModel: plan.localWorker.model,
    nowIso: nowIso(),
  });

  const defaultRunner: FactoryStepRunner = async (req) => {
    const { resolveProvider } = await import('./chat.ts');
    const started = Date.now();
    const { provider, model } = resolveProvider(app, req.providerId, req.model, { purpose: req.tier === 'frontier' ? 'planning' : 'coding' });
    let text = '';
    let tokIn = estimateToks(req.system + req.prompt);
    let tokOut = 0;
    for await (const ev of provider.stream({
      model,
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.prompt },
      ],
      maxTokens: 1200,
    })) {
      if (ev.type === 'text') text += ev.text;
      else if (ev.type === 'usage') {
        if (ev.input) tokIn = ev.input;
        if (ev.output) tokOut = ev.output;
      }
    }
    if (!tokOut) tokOut = estimateToks(text);
    const latencyMs = Math.max(1, Date.now() - started);
    const cfg = s.providers.find((p) => p.id === req.providerId);
    if (cfg) {
      recordMeshTelemetry(app.store.db, {
        providerId: req.providerId,
        model: req.model,
        tier: classifyComputeTier(cfg, req.model),
        tokensIn: tokIn,
        tokensOut: tokOut,
        latencyMs,
        now: app.now(),
        scope: app.rootDir ?? app.dataDir,
      });
    }
    return { text: text.trim(), tokensIn: tokIn, tokensOut: tokOut, latencyMs };
  };

  const run = opts.runner ?? defaultRunner;
  let frontierTokens = 0;
  let localTokens = 0;

  try {
    // Phase 1: Tier-1 Frontier Architect writes tight spec, file contracts & acceptance tests
    const arch = await run({
      tier: 'frontier',
      providerId: plan.frontier.providerId,
      model: plan.frontier.model,
      system: 'You are the Tier-1 Frontier Architect. Produce a crisp, minimal implementation contract: exact interfaces, edge cases, invariants, and verification checklist so a fast local worker model can execute cleanly with zero guesswork.',
      prompt: `Mission: ${title}${workspace ? `\nWorkspace: ${workspace}` : ''}\nGoal:\n${goal}`,
    });
    frontierTokens += arch.tokensIn + arch.tokensOut;
    factoryStore.update(mission.id, { phase: 'local_build', specText: arch.text, frontierTokens }, nowIso());

    // Phase 2: Tier-2 Local Worker executes implementation blueprint for $0.00
    const build = await run({
      tier: 'local',
      providerId: plan.localWorker.providerId,
      model: plan.localWorker.model,
      system: 'You are the Tier-2 Local Execution Worker running on the owner’s hardware. Follow the Frontier Architect contract faithfully, produce concrete file-level changes, edge-case handling, and exact verification commands.',
      prompt: `Architect Contract:\n${arch.text}\n\nExecute the implementation plan cleanly.`,
    });
    localTokens += build.tokensIn + build.tokensOut;
    factoryStore.update(mission.id, { phase: 'local_qa', workerOutput: build.text, localTokens }, nowIso());

    // Phase 3: Tier-2 Local Ruthless QA Breaker audits worker output against contract
    const qa = await run({
      tier: 'local',
      providerId: plan.localWorker.providerId,
      model: plan.localWorker.model,
      system: 'You are the Ruthless QA Breaker. Audit the worker output against the contract for bugs, security holes, race conditions, or missed edge cases. End with either `VERDICT: PASS` or `VERDICT: CHANGES_REQUESTED` plus concise bullet findings.',
      prompt: `Contract:\n${arch.text}\n\nWorker Output:\n${build.text}`,
    });
    localTokens += qa.tokensIn + qa.tokensOut;
    const parsed = parseBreakerVerdict(qa.text);

    // Phase 4: Escalate back to Tier-1 Frontier Oracle ONLY when local QA requests changes
    let oracleOutput = '';
    let finalStatus: TwoTierMissionRecord['status'] = 'ready';
    if (parsed.verdict === 'CHANGES_REQUESTED') {
      factoryStore.update(mission.id, { phase: 'oracle_verify', qaVerdict: parsed.verdict, qaFindings: parsed.findings, localTokens }, nowIso());
      const oracle = await run({
        tier: 'frontier',
        providerId: plan.frontier.providerId,
        model: plan.frontier.model,
        system: 'You are the Tier-1 Verification Oracle. Local QA flagged findings below. Resolve each finding with an exact patch plan so the owner can approve safely.',
        prompt: `Goal: ${goal}\n\nQA Findings:\n- ${parsed.findings.join('\n- ') || qa.text}\n\nWorker Output:\n${build.text}`,
      });
      frontierTokens += oracle.tokensIn + oracle.tokensOut;
      oracleOutput = oracle.text;
      finalStatus = 'needs_review';
    }

    const usdSaved = Math.round(((localTokens / 1_000_000) * 8.0) * 10000) / 10000;
    return factoryStore.update(
      mission.id,
      {
        status: finalStatus,
        phase: 'done',
        qaVerdict: parsed.verdict,
        qaFindings: parsed.findings,
        oracleOutput,
        frontierTokens,
        localTokens,
        usdSaved,
      },
      nowIso(),
    )!;
  } catch (err) {
    return factoryStore.update(
      mission.id,
      {
        status: 'failed',
        phase: 'failed',
        oracleOutput: (err as Error).message.slice(0, 500),
        frontierTokens,
        localTokens,
      },
      nowIso(),
    )!;
  }
}
