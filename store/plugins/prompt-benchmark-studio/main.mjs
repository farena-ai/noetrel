import { plugin } from './sara-plugin.mjs';

const KEY = 'prompt-bench-v1';
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

async function load(sara) {
  const raw = await sara.kv.get(KEY);
  return raw && typeof raw === 'object' && Array.isArray(raw.runs) ? raw : { version: 1, runs: [] };
}
async function save(sara, state) {
  if (state.runs.length > 300) state.runs = state.runs.slice(-300);
  const r = await sara.kv.set(KEY, state);
  if (r?.ok !== true) throw new Error('Could not persist benchmark runs.');
}
function summarize(runs) {
  const byModel = new Map();
  for (const r of runs) {
    const arr = byModel.get(r.model) ?? [];
    arr.push(r);
    byModel.set(r.model, arr);
  }
  const board = [...byModel.entries()].map(([model, list]) => {
    const avg = (fn) => Number((list.reduce((s, x) => s + fn(x), 0) / list.length).toFixed(2));
    const avgScore = avg((x) => x.score);
    const avgLatencyMs = avg((x) => x.latencyMs);
    const avgTokPerSec = avg((x) => x.tokPerSec);
    const avgCostUsd = Number((list.reduce((s, x) => s + x.costUsd, 0) / list.length).toFixed(5));
    return { model, trials: list.length, avgScore, avgLatencyMs, avgTokPerSec, avgCostUsd };
  }).sort((a, b) => (b.avgScore - a.avgScore) || (a.avgLatencyMs - b.avgLatencyMs));
  return board;
}

async function run(args, sara) {
  const op = String(args?.operation ?? '');
  const state = await load(sara);

  if (op === 'record') {
    const suite = String(args.suite ?? 'default').trim();
    if (!ID_RE.test(suite)) throw new Error('suite must be 1-48 id characters.');
    const model = String(args.model ?? '').trim().slice(0, 120);
    if (!model) throw new Error('model is required.');
    const latencyMs = Math.max(0, Number(args.latencyMs ?? 0));
    const tokens = Math.max(0, Number(args.tokens ?? 0));
    const tokPerSec = Number.isFinite(Number(args.tokPerSec)) && Number(args.tokPerSec) > 0
      ? Number(Number(args.tokPerSec).toFixed(2))
      : latencyMs > 0 && tokens > 0 ? Number(((tokens / latencyMs) * 1000).toFixed(2)) : 0;
    const score = Math.min(100, Math.max(0, Number(args.score ?? 0)));
    const costUsd = Math.max(0, Number(args.costUsd ?? 0));
    const entry = { suite, model, promptId: String(args.promptId ?? 'p1').slice(0, 48), latencyMs, tokens, tokPerSec, score, costUsd, note: String(args.note ?? '').slice(0, 200), at: new Date().toISOString() };
    state.runs.push(entry);
    await save(sara, state);
    return { content: JSON.stringify({ status: 'recorded', entry, totalRuns: state.runs.length }), card: { title: 'Prompt Benchmark Studio', lines: [`${model} on ${suite}: score ${score}/100 · ${latencyMs}ms · ${tokPerSec} tok/s`] } };
  }
  if (op === 'compare') {
    const suite = args.suite ? String(args.suite).trim() : '';
    const filtered = suite ? state.runs.filter((r) => r.suite === suite) : state.runs;
    const board = summarize(filtered);
    const md = [
      `# Benchmark Leaderboard${suite ? ` (${suite})` : ''}`,
      '',
      '| Model | Trials | Avg Score | Avg Latency (ms) | Avg tok/s | Avg Cost ($) |',
      '|---|---:|---:|---:|---:|---:|',
      ...board.map((b) => `| ${b.model} | ${b.trials} | ${b.avgScore} | ${b.avgLatencyMs} | ${b.avgTokPerSec} | ${b.avgCostUsd} |`),
    ].join('\n');
    return { content: JSON.stringify({ suite: suite || 'all', leaderboard: board, markdown: md }), card: { title: 'Benchmark Leaderboard', lines: board.length ? [`Winner: ${board[0].model} (${board[0].avgScore}/100, ${board[0].avgTokPerSec} tok/s)`, `${board.length} model(s) across ${filtered.length} run(s)`] : ['No benchmark runs recorded yet.'] } };
  }
  if (op === 'clear') {
    const suite = args.suite ? String(args.suite).trim() : '';
    state.runs = suite ? state.runs.filter((r) => r.suite !== suite) : [];
    await save(sara, state);
    return { content: JSON.stringify({ status: 'cleared', remaining: state.runs.length }) };
  }
  throw new Error('operation must be record, compare or clear.');
}

plugin({
  tools: [{
    name: 'bench',
    description: 'Record and compare model/prompt benchmark trials (latency, tok/s, cost, rubric score): record, compare, clear.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['record', 'compare', 'clear'] },
        suite: { type: 'string' },
        model: { type: 'string' },
        promptId: { type: 'string' },
        latencyMs: { type: 'number' },
        tokens: { type: 'number' },
        tokPerSec: { type: 'number' },
        score: { type: 'number' },
        costUsd: { type: 'number' },
        note: { type: 'string' },
      },
    },
    run,
  }],
});
