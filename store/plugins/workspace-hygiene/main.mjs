import { plugin } from './sara-plugin.mjs';

const KEY = 'hygiene-v1';
const BLOAT_RE = /(?:^|\/)(?:node_modules|\.cache|\.next|\.nuxt|dist|build|tmp|temp|__pycache__|\.pytest_cache|coverage|outputs\/tmp)(?:\/|$)/i;

function tokens(text) {
  return new Set(String(text ?? '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 3));
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

async function run(args, sara) {
  const op = String(args?.operation ?? '');
  if (op === 'audit_files') {
    const entries = Array.isArray(args.entries) ? args.entries.slice(0, 500) : [];
    const staleDays = Math.max(1, Number(args.staleDays ?? 30) || 30);
    const minBytes = Math.max(0, Number(args.minBytes ?? 5 * 1024 * 1024) || 0);
    const candidates = [];
    let reclaimableBytes = 0;
    for (const e of entries) {
      const path = String(e?.path ?? '').trim();
      const bytes = Math.max(0, Number(e?.bytes ?? 0) || 0);
      const ageDays = Math.max(0, Number(e?.ageDays ?? 0) || 0);
      if (!path) continue;
      const reasons = [];
      if (BLOAT_RE.test(path)) reasons.push('cache/build artifact');
      if (ageDays >= staleDays) reasons.push(`stale (${ageDays}d >= ${staleDays}d)`);
      if (bytes >= minBytes) reasons.push(`large (${(bytes / 1048576).toFixed(1)} MB)`);
      if (reasons.length) {
        candidates.push({ path, bytes, ageDays, reasons, safeToRegenerate: BLOAT_RE.test(path) });
        reclaimableBytes += bytes;
      }
    }
    candidates.sort((a, b) => b.bytes - a.bytes);
    const prev = (await sara.kv.get(KEY)) ?? { runs: [] };
    prev.runs = [...(prev.runs ?? []).slice(-9), { at: new Date().toISOString(), kind: 'files', candidates: candidates.length, reclaimableBytes }];
    await sara.kv.set(KEY, prev);
    return {
      content: JSON.stringify({ dryRun: true, inspected: entries.length, candidateCount: candidates.length, reclaimableBytes, reclaimableMb: Number((reclaimableBytes / 1048576).toFixed(2)), candidates: candidates.slice(0, 50) }),
      card: { title: 'Workspace Hygiene Audit (Dry Run)', lines: [`${candidates.length} cleanup candidate(s) · ~${(reclaimableBytes / 1048576).toFixed(1)} MB reclaimable · Nothing deleted`] },
    };
  }
  if (op === 'audit_duplicates') {
    const items = Array.isArray(args.items) ? args.items.slice(0, 200) : [];
    const threshold = Math.min(0.99, Math.max(0.2, Number(args.threshold ?? 0.55) || 0.55));
    const prepared = items.map((x) => ({ id: String(x?.id ?? '').trim(), text: String(x?.text ?? ''), tok: tokens(x?.text ?? '') })).filter((x) => x.id);
    const pairs = [];
    for (let i = 0; i < prepared.length; i++) {
      for (let j = i + 1; j < prepared.length; j++) {
        const sim = jaccard(prepared[i].tok, prepared[j].tok);
        if (sim >= threshold) pairs.push({ a: prepared[i].id, b: prepared[j].id, similarity: Number(sim.toFixed(3)) });
      }
    }
    pairs.sort((x, y) => y.similarity - x.similarity);
    return {
      content: JSON.stringify({ dryRun: true, inspected: prepared.length, threshold, duplicatePairs: pairs.slice(0, 50) }),
      card: { title: 'Duplicate Skill / Note Audit', lines: [`Inspected ${prepared.length} items · Found ${pairs.length} near-duplicate pair(s)`] },
    };
  }
  if (op === 'history') {
    const prev = (await sara.kv.get(KEY)) ?? { runs: [] };
    return { content: JSON.stringify({ runs: prev.runs ?? [] }) };
  }
  throw new Error('operation must be audit_files, audit_duplicates or history.');
}

plugin({
  tools: [{
    name: 'hygiene',
    description: 'Dry-run workspace maintenance: audit_files (cache/bloat/stale items), audit_duplicates (near-duplicate skills/notes), history. Never deletes files.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['audit_files', 'audit_duplicates', 'history'] },
        staleDays: { type: 'number' },
        minBytes: { type: 'number' },
        threshold: { type: 'number' },
        entries: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, bytes: { type: 'number' }, ageDays: { type: 'number' } } } },
        items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } } } },
      },
    },
    run,
  }],
});
