// 4.5.0: Real per-model performance scorecard aggregated from recorded runs (latency, success rate, errors).
import type { DatabaseSync } from 'node:sqlite';

export interface ModelScoreRow {
  model: string;
  turns: number;
  ok: number;
  errors: number;
  successRate: number;
  avgMs: number;
  checks?: { passed: number; total: number };
  cache?: { input: number; cached: number; calls: number };
}

/** Computes per-model reliability and latency over the last `days` days from the `runs` table. */
export function buildModelScorecard(db: DatabaseSync, days = 30, nowMs = Date.now()): ModelScoreRow[] {
  try {
    const since = new Date(nowMs - Math.max(1, days) * 86_400_000).toISOString();
    const rows = db
      .prepare(
        `SELECT policy, status, started_at, ended_at FROM runs
         WHERE started_at >= ? AND policy IS NOT NULL
         ORDER BY id DESC LIMIT 2000`,
      )
      .all(since) as { policy: string; status: string; started_at: string; ended_at: string | null }[];
    const checks = new Map<string, NonNullable<ModelScoreRow['checks']>>();
    const cache = new Map<string, NonNullable<ModelScoreRow['cache']>>();
    try {
      const steps = db.prepare("SELECT s.calls FROM run_steps s JOIN runs r ON r.id=s.run_id WHERE r.started_at >= ? ORDER BY s.id DESC LIMIT 2000").all(since);
      for (const step of steps) {
        let calls;
        try { calls = JSON.parse(String(step.calls)); } catch { continue; }
        if (!Array.isArray(calls)) continue;
        for (const c of calls) {
          if (!c?.cacheReported || !c.reported || c.purpose || !Number.isSafeInteger(c.in) ||
              !Number.isSafeInteger(c.cached) || c.cached < 0 || c.cached > c.in) continue;
          const key = c.providerId + '/' + c.model;
          const data = cache.get(key) ?? { input: 0, cached: 0, calls: 0 };
          data.calls++;
          data.input += c.in;
          data.cached += c.cached;
          cache.set(key, data);
        }
      }
    } catch { /* Older databases have no recorded steps. */ }
    const agg = new Map<string, { turns: number; ok: number; errors: number; msSum: number; msCount: number }>();
    for (const r of rows) {
      let model = '';
      try {
        const policy = JSON.parse(r.policy);
        model = String(policy?.model ?? '').trim();
        const check = policy?.codingCheck;
        if (check?.model && ['passed', 'failed'].includes(check.outcome)) {
          const data = checks.get(check.model) ?? { passed: 0, total: 0 };
          data.total++;
          if (check.outcome === 'passed') data.passed++;
          checks.set(check.model, data);
        }
      } catch {
        continue;
      }
      if (!model) continue;
      const cur = agg.get(model) ?? { turns: 0, ok: 0, errors: 0, msSum: 0, msCount: 0 };
      cur.turns++;
      if (r.status === 'ok' || r.status === 'done') cur.ok++;
      else if (r.status === 'error' || r.status === 'failed') cur.errors++;
      if (r.ended_at && r.started_at) {
        const dt = Date.parse(r.ended_at) - Date.parse(r.started_at);
        if (Number.isFinite(dt) && dt >= 0 && dt < 3_600_000) {
          cur.msSum += dt;
          cur.msCount++;
        }
      }
      agg.set(model, cur);
    }
    return [...agg.entries()]
      .map(([model, v]) => ({
        model,
        ...(checks.has(model) ? { checks: checks.get(model)! } : {}),
        ...(cache.has(model) ? { cache: cache.get(model)! } : {}),
        turns: v.turns,
        ok: v.ok,
        errors: v.errors,
        successRate: v.turns ? Math.round((v.ok / v.turns) * 100) : 0,
        avgMs: v.msCount ? Math.round(v.msSum / v.msCount) : 0,
      }))
      .sort((a, b) => b.turns - a.turns);
  } catch {
    return [];
  }
}
