// 4.6.0: Scorecard-powered automatic model ranking & failover cascade.
// Uses real 30-day ModelScoreRow metrics (successRate, avgMs, turns) to rank candidate models
// by role ('quick' favors low latency; 'coding' favors high reliability) and pick the next
// healthy failover model when a provider hits 429/503 or timeouts.
import type { ModelScoreRow } from './model-scorecard.ts';

export type AutoRouteRole = 'quick' | 'coding' | 'general';

export interface RankedModel {
  model: string;
  score: number;
  successRate: number | null;
  avgMs: number | null;
  turns: number;
}

/**
 * Ranks `candidates` using recorded `scorecard` telemetry.
 * Unseen models start at a neutral baseline (75) so new models are still tried fairly.
 */
export function rankModelsForRole(scorecard: ModelScoreRow[], candidates: string[], role: AutoRouteRole = 'general'): RankedModel[] {
  const byModel = new Map(scorecard.map((r) => [r.model, r]));
  const seen = new Set<string>();
  const out: RankedModel[] = [];
  for (const raw of candidates) {
    const model = String(raw ?? '').trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    const row = byModel.get(model);
    if (!row || row.turns === 0) {
      out.push({ model, score: 75, successRate: null, avgMs: null, turns: 0 });
      continue;
    }
    const relWeight = role === 'coding' ? 0.85 : role === 'quick' ? 0.55 : 0.7;
    const speedWeight = 1 - relWeight;
    // Speed score: 100 at <=1s, tapering linearly to 20 at >=20s.
    const speedScore = row.avgMs > 0 ? Math.max(20, Math.min(100, Math.round(100 - ((row.avgMs - 1000) / 19_000) * 80))) : 75;
    // Smooth small samples with four prior observations at the ordinary turn reliability.
    const c = role === 'coding' ? row.checks : undefined;
    const reliability = c && c.total > 0 && c.passed >= 0 && c.passed <= c.total
      ? (4 * row.successRate + 100 * c.passed) / (4 + c.total) : row.successRate;
    const score = Math.round(reliability * relWeight + speedScore * speedWeight);
    out.push({ model, score, successRate: row.successRate, avgMs: row.avgMs, turns: row.turns });
  }
  return out.sort((a, b) => b.score - a.score || b.turns - a.turns);
}

/** Returns the highest-ranked healthy failover model excluding `failedModels`, or null if none remain. */
export function nextFailoverModel(ranked: RankedModel[], failedModels: Iterable<string>): string | null {
  const failed = new Set([...failedModels].map((m) => String(m).trim()));
  for (const r of ranked) {
    if (!failed.has(r.model)) return r.model;
  }
  return null;
}
