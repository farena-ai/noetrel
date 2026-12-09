// 4.9.0: Live 1-Click "Benchmark My Models" Runner.
// Evaluates configured models against CODING_EVAL_TASKS, measures latency, and returns
// ranked pass-rate / speed results for the Model Scorecard.
import { type AppContext, resolveProvider } from './chat.ts';
import { CODING_EVAL_TASKS } from './coding-eval.ts';

export interface BenchmarkTarget {
  providerId: string;
  model: string;
}

export interface BenchmarkRow {
  providerId: string;
  model: string;
  passed: number;
  total: number;
  passRate: number;
  avgLatencyMs: number;
  error?: string;
}

export async function runModelBenchmark(
  app: AppContext,
  targets?: BenchmarkTarget[],
  maxTasks = 3,
): Promise<BenchmarkRow[]> {
  const s = app.settings.get();
  const list: BenchmarkTarget[] = targets?.length
    ? targets.slice(0, 6)
    : (s.providers ?? [])
        .map((p) => ({
          providerId: p.id,
          model: (p.id === s.defaultProviderId ? s.defaultModel : undefined) || p.defaultModel || '',
        }))
        .filter((x) => x.providerId && x.model)
        .slice(0, 4);

  const tasks = CODING_EVAL_TASKS.slice(0, Math.max(1, Math.min(maxTasks, CODING_EVAL_TASKS.length)));
  const out: BenchmarkRow[] = [];

  for (const t of list) {
    let passed = 0;
    let totalMs = 0;
    let lastError: string | undefined;
    try {
      const { provider, model } = resolveProvider(app, t.providerId, t.model, { purpose: 'coding' });
      for (const task of tasks) {
        const t0 = Date.now();
        try {
          let reply = '';
          for await (const ev of provider.stream({
            model,
            messages: [
              { role: 'system', content: 'You are a concise, accurate software engineer. Output only what is asked.' },
              { role: 'user', content: task.prompt },
            ],
            signal: AbortSignal.timeout(25_000),
          })) {
            if (ev.type === 'text') reply += ev.text;
          }
          if (task.verify(reply)) passed++;
        } catch (err) {
          lastError = (err as Error).message.slice(0, 120);
        }
        totalMs += Date.now() - t0;
      }
    } catch (err) {
      lastError = (err as Error).message.slice(0, 120);
    }
    const avgLatencyMs = Math.round(totalMs / Math.max(1, tasks.length));
    const passRate = Math.round((passed / Math.max(1, tasks.length)) * 100);
    out.push({
      providerId: t.providerId,
      model: t.model,
      passed,
      total: tasks.length,
      passRate,
      avgLatencyMs,
      ...(lastError ? { error: lastError } : {}),
    });
  }

  return out.sort((a, b) => b.passRate - a.passRate || a.avgLatencyMs - b.avgLatencyMs);
}
