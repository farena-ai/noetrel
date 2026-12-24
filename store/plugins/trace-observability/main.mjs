import { plugin } from './sara-plugin.mjs';

const KEY = 'traces-v1';
const KINDS = ['llm', 'tool', 'workflow', 'retrieval'];

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
async function load(sara) {
  const raw = await sara.kv.get(KEY);
  return raw && Array.isArray(raw.spans) ? raw : { version: 1, spans: [] };
}
async function save(sara, state) {
  if (state.spans.length > 200) state.spans = state.spans.slice(-200);
  const r = await sara.kv.set(KEY, state);
  if (r?.ok !== true) throw new Error('Could not save trace store.');
}

async function run(args, sara) {
  const op = String(args?.operation ?? '');
  const state = await load(sara);

  if (op === 'record') {
    const name = String(args.name ?? '').trim().slice(0, 120);
    if (!name) throw new Error('name is required.');
    const kind = KINDS.includes(args.kind) ? args.kind : 'tool';
    const durationMs = Number(args.durationMs ?? 0);
    if (!Number.isFinite(durationMs) || durationMs < 0) throw new Error('durationMs must be a non-negative number.');
    const span = {
      id: `sp_${Date.now().toString(36)}_${state.spans.length + 1}`,
      traceId: String(args.traceId ?? 'default').trim().slice(0, 64) || 'default',
      name,
      kind,
      durationMs: Math.round(durationMs),
      inputTokens: Math.max(0, Math.round(Number(args.inputTokens ?? 0) || 0)),
      outputTokens: Math.max(0, Math.round(Number(args.outputTokens ?? 0) || 0)),
      costUsd: Math.max(0, Number(args.costUsd ?? 0) || 0),
      status: args.status === 'error' ? 'error' : 'ok',
      ...(args.model ? { model: String(args.model).slice(0, 80) } : {}),
      ...(args.error ? { error: String(args.error).slice(0, 240) } : {}),
      at: new Date().toISOString(),
    };
    state.spans.push(span);
    await save(sara, state);
    return { content: JSON.stringify({ status: 'recorded', span, totalSpans: state.spans.length }), card: { title: 'Trace & Observability', lines: [`Recorded ${kind} span "${name}" (${span.durationMs}ms, ${span.status})`] } };
  }
  if (op === 'list') {
    const traceId = args.traceId ? String(args.traceId).trim() : '';
    const spans = traceId ? state.spans.filter((s) => s.traceId === traceId) : state.spans;
    return { content: JSON.stringify({ total: spans.length, spans: spans.slice(-50) }) };
  }
  if (op === 'summary') {
    const durs = state.spans.map((s) => s.durationMs).sort((a, b) => a - b);
    const errors = state.spans.filter((s) => s.status === 'error').length;
    const inputTokens = state.spans.reduce((a, s) => a + s.inputTokens, 0);
    const outputTokens = state.spans.reduce((a, s) => a + s.outputTokens, 0);
    const costUsd = Number(state.spans.reduce((a, s) => a + s.costUsd, 0).toFixed(6));
    const report = {
      spans: state.spans.length,
      errors,
      errorRate: state.spans.length ? Number((errors / state.spans.length).toFixed(4)) : 0,
      p50Ms: percentile(durs, 50),
      p95Ms: percentile(durs, 95),
      maxMs: durs.at(-1) ?? 0,
      inputTokens,
      outputTokens,
      costUsd,
    };
    return { content: JSON.stringify(report), card: { title: 'Observability Summary', lines: [`Spans: ${report.spans} · Errors: ${errors} · p50: ${report.p50Ms}ms · p95: ${report.p95Ms}ms · Cost: $${costUsd.toFixed(4)}`] } };
  }
  if (op === 'bottlenecks') {
    const thresholdMs = Math.max(1, Number(args.thresholdMs ?? 2000) || 2000);
    const slow = state.spans.filter((s) => s.durationMs >= thresholdMs).sort((a, b) => b.durationMs - a.durationMs).slice(0, 20);
    const failing = state.spans.filter((s) => s.status === 'error').slice(-20);
    return { content: JSON.stringify({ thresholdMs, slowSpans: slow, failingSpans: failing }), card: { title: 'Trace Bottlenecks', lines: [`Slow (>= ${thresholdMs}ms): ${slow.length} · Failing: ${failing.length}`] } };
  }
  if (op === 'export_otlp') {
    const resourceSpans = [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'noetrel-agent' } }] },
      scopeSpans: [{
        scope: { name: 'noetrel.trace-observability', version: '1.0.0' },
        spans: state.spans.map((s) => ({
          traceId: s.traceId,
          spanId: s.id,
          name: s.name,
          kind: s.kind,
          durationMs: s.durationMs,
          status: { code: s.status === 'error' ? 2 : 1, ...(s.error ? { message: s.error } : {}) },
          attributes: [
            { key: 'gen_ai.usage.input_tokens', value: { intValue: s.inputTokens } },
            { key: 'gen_ai.usage.output_tokens', value: { intValue: s.outputTokens } },
            { key: 'gen_ai.usage.cost_usd', value: { doubleValue: s.costUsd } },
            ...(s.model ? [{ key: 'gen_ai.request.model', value: { stringValue: s.model } }] : []),
          ],
        })),
      }],
    }];
    return { content: JSON.stringify({ format: 'otlp-json', spanCount: state.spans.length, resourceSpans }), card: { title: 'OTLP Export Ready', lines: [`Exported ${state.spans.length} span(s) in OpenTelemetry JSON format`] } };
  }
  if (op === 'clear') {
    await save(sara, { version: 1, spans: [] });
    return { content: JSON.stringify({ status: 'cleared' }) };
  }
  throw new Error('operation must be record, list, summary, bottlenecks, export_otlp or clear.');
}

plugin({
  tools: [{
    name: 'trace',
    description: 'Local agent trace inspector: record spans, list, summary (p50/p95/cost), bottlenecks, export_otlp, clear.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['record', 'list', 'summary', 'bottlenecks', 'export_otlp', 'clear'] },
        traceId: { type: 'string' },
        name: { type: 'string' },
        kind: { type: 'string', enum: ['llm', 'tool', 'workflow', 'retrieval'] },
        durationMs: { type: 'number' },
        inputTokens: { type: 'number' },
        outputTokens: { type: 'number' },
        costUsd: { type: 'number' },
        status: { type: 'string', enum: ['ok', 'error'] },
        model: { type: 'string' },
        error: { type: 'string' },
        thresholdMs: { type: 'number' },
      },
    },
    run,
  }],
});
