import { plugin } from './sara-plugin.mjs';

const KEY = 'deep-research-v1';
const TIERS = ['primary', 'secondary', 'tertiary'];
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

function cleanId(v, label = 'id') {
  const s = String(v ?? '').trim();
  if (!ID_RE.test(s)) throw new Error(`${label} must be 1-48 letters, digits, ., _ or -.`);
  return s;
}
function cleanText(v, label, max = 1200) {
  const s = String(v ?? '').trim();
  if (!s || s.length > max) throw new Error(`${label} must be 1-${max} characters.`);
  return s;
}
function cleanUrl(v) {
  if (!v) return undefined;
  const u = new URL(String(v).trim());
  if (u.protocol !== 'https:' || u.username || u.password) throw new Error('Source URL must be https:// without credentials.');
  return u.href;
}
function confidenceOf(claim, sourceMap) {
  const sup = (claim.supportingIds ?? []).map((id) => sourceMap.get(id)).filter(Boolean);
  const con = (claim.contradictingIds ?? []).map((id) => sourceMap.get(id)).filter(Boolean);
  if (con.length > 0) return { level: 'contested', reason: `${con.length} contradicting vs ${sup.length} supporting source(s)` };
  const primary = sup.filter((s) => s.tier === 'primary').length;
  if (primary >= 2 || (primary >= 1 && sup.length >= 3)) return { level: 'high', reason: `${sup.length} agreeing sources (${primary} primary)` };
  if (primary >= 1 || sup.length >= 2) return { level: 'medium', reason: `${sup.length} supporting source(s)` };
  return { level: 'low', reason: sup.length ? 'Single non-primary source' : 'No linked sources yet' };
}

async function load(sara) {
  const raw = await sara.kv.get(KEY);
  return raw && typeof raw === 'object' && Array.isArray(raw.sources) && Array.isArray(raw.claims)
    ? raw
    : { version: 1, topic: '', sources: [], claims: [] };
}
async function save(sara, state) {
  if (state.sources.length > 40 || state.claims.length > 60) throw new Error('Workbench limit reached (max 40 sources, 60 claims).');
  const r = await sara.kv.set(KEY, state);
  if (r?.ok !== true) throw new Error('Could not persist research state.');
}

async function run(args, sara) {
  const op = String(args?.operation ?? '');
  const state = await load(sara);
  const sMap = new Map(state.sources.map((s) => [s.id, s]));

  if (op === 'add_source') {
    const id = cleanId(args.id, 'source id');
    const title = cleanText(args.title, 'title', 160);
    const tier = TIERS.includes(args.tier) ? args.tier : 'secondary';
    const url = cleanUrl(args.url);
    const note = args.note ? cleanText(args.note, 'note', 1200) : '';
    const date = args.date ? cleanText(args.date, 'date', 32) : '';
    const entry = { id, title, tier, ...(url ? { url } : {}), ...(date ? { date } : {}), ...(note ? { note } : {}) };
    state.sources = [...state.sources.filter((s) => s.id !== id), entry];
    if (args.topic) state.topic = cleanText(args.topic, 'topic', 160);
    await save(sara, state);
    return { content: JSON.stringify({ status: 'source-saved', source: entry, counts: { sources: state.sources.length, claims: state.claims.length } }), card: { title: 'Deep Research Workbench', lines: [`Saved source ${id} (${tier}): ${title}`] } };
  }
  if (op === 'add_claim') {
    const id = cleanId(args.id, 'claim id');
    const statement = cleanText(args.statement, 'statement', 600);
    const supportingIds = Array.isArray(args.supportingIds) ? [...new Set(args.supportingIds.map((x) => cleanId(x, 'supportingId')))] : [];
    const contradictingIds = Array.isArray(args.contradictingIds) ? [...new Set(args.contradictingIds.map((x) => cleanId(x, 'contradictingId')))] : [];
    for (const sid of [...supportingIds, ...contradictingIds]) {
      if (!sMap.has(sid)) throw new Error(`Unknown source ID: ${sid}`);
    }
    const entry = { id, statement, supportingIds, contradictingIds };
    state.claims = [...state.claims.filter((c) => c.id !== id), entry];
    await save(sara, state);
    const conf = confidenceOf(entry, sMap);
    return { content: JSON.stringify({ status: 'claim-saved', claim: entry, confidence: conf }), card: { title: 'Deep Research Workbench', lines: [`Claim ${id} [${conf.level}]: ${statement.slice(0, 120)}`] } };
  }
  if (op === 'check_contradictions') {
    const evaluated = state.claims.map((c) => ({ ...c, confidence: confidenceOf(c, sMap) }));
    const contested = evaluated.filter((c) => c.confidence.level === 'contested');
    const low = evaluated.filter((c) => c.confidence.level === 'low');
    return {
      content: JSON.stringify({ topic: state.topic, totalClaims: evaluated.length, contested, lowConfidence: low, summary: { high: evaluated.filter((c) => c.confidence.level === 'high').length, medium: evaluated.filter((c) => c.confidence.level === 'medium').length, low: low.length, contested: contested.length } }),
      card: { title: 'Contradiction & Confidence Audit', lines: [`Claims: ${evaluated.length} · Contested: ${contested.length} · Low confidence: ${low.length}`] },
    };
  }
  if (op === 'brief') {
    const lines = [`# Research Brief${state.topic ? `: ${state.topic}` : ''}`, '', '## Findings & Confidence'];
    for (const c of state.claims) {
      const conf = confidenceOf(c, sMap);
      const cites = c.supportingIds.map((id) => `[${id}]`).join(' ');
      const contra = c.contradictingIds.length ? ` (contradicted by ${c.contradictingIds.map((id) => `[${id}]`).join(', ')})` : '';
      lines.push(`- **[${conf.level.toUpperCase()}]** ${c.statement} ${cites}${contra} — *${conf.reason}*`);
    }
    lines.push('', '## Sources');
    for (const s of state.sources) {
      lines.push(`- **[${s.id}]** (${s.tier}${s.date ? `, ${s.date}` : ''}) ${s.title}${s.url ? ` — ${s.url}` : ''}`);
    }
    const markdown = lines.join('\n');
    return { content: JSON.stringify({ status: 'brief-generated', markdown, sources: state.sources.length, claims: state.claims.length }), card: { title: 'Deep Research Brief', lines: [`${state.claims.length} claim(s) across ${state.sources.length} source(s)`] } };
  }
  if (op === 'list') {
    return { content: JSON.stringify({ topic: state.topic, sources: state.sources, claims: state.claims.map((c) => ({ ...c, confidence: confidenceOf(c, sMap) })) }) };
  }
  if (op === 'delete') {
    const id = cleanId(args.id);
    const kind = args.kind === 'source' ? 'source' : 'claim';
    if (kind === 'source') {
      if (state.claims.some((c) => c.supportingIds.includes(id) || c.contradictingIds.includes(id))) throw new Error('Source is referenced by a claim; remove or update the claim first.');
      state.sources = state.sources.filter((s) => s.id !== id);
    } else {
      state.claims = state.claims.filter((c) => c.id !== id);
    }
    await save(sara, state);
    return { content: JSON.stringify({ status: 'deleted', kind, id }) };
  }
  if (op === 'clear') {
    await save(sara, { version: 1, topic: '', sources: [], claims: [] });
    return { content: JSON.stringify({ status: 'cleared' }) };
  }
  throw new Error('operation must be add_source, add_claim, check_contradictions, brief, list, delete or clear.');
}

plugin({
  tools: [{
    name: 'research',
    description: 'Manage cited multi-source research: add_source, add_claim, check_contradictions, brief (Markdown), list, delete, clear.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['add_source', 'add_claim', 'check_contradictions', 'brief', 'list', 'delete', 'clear'] },
        id: { type: 'string' },
        kind: { type: 'string', enum: ['source', 'claim'] },
        topic: { type: 'string' },
        title: { type: 'string' },
        tier: { type: 'string', enum: ['primary', 'secondary', 'tertiary'] },
        url: { type: 'string' },
        date: { type: 'string' },
        note: { type: 'string' },
        statement: { type: 'string' },
        supportingIds: { type: 'array', items: { type: 'string' } },
        contradictingIds: { type: 'array', items: { type: 'string' } },
      },
    },
    run,
  }],
});
