import { plugin } from './sara-plugin.mjs';

const KEY = 'subscriptions-v1';
const CADENCE_MONTHS = { weekly: 12 / 52, monthly: 1, quarterly: 3, annual: 12 };

function monthlyEquivalent(amount, cadence) {
  const m = CADENCE_MONTHS[cadence] ?? 1;
  return Number((amount / m).toFixed(2));
}
async function load(sara) {
  const raw = await sara.kv.get(KEY);
  return raw && Array.isArray(raw.items) ? raw : { version: 1, items: [] };
}
async function save(sara, state) {
  if (state.items.length > 100) throw new Error('Max 100 tracked subscriptions reached.');
  const r = await sara.kv.set(KEY, state);
  if (r?.ok !== true) throw new Error('Could not save subscription radar.');
}

async function run(args, sara) {
  const op = String(args?.operation ?? '');
  const state = await load(sara);

  if (op === 'upsert') {
    const vendor = String(args.vendor ?? '').trim().slice(0, 80);
    if (!vendor) throw new Error('vendor is required.');
    const amount = Number(args.amount);
    if (!Number.isFinite(amount) || amount < 0) throw new Error('amount must be a non-negative number.');
    const cadence = Object.hasOwn(CADENCE_MONTHS, args.cadence) ? args.cadence : 'monthly';
    const category = String(args.category ?? 'general').trim().toLowerCase().slice(0, 48) || 'general';
    const id = vendor.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'sub';
    const prev = state.items.find((x) => x.id === id);
    const history = prev ? [...(prev.history ?? []).slice(-11), { amount: prev.amount, at: prev.updatedAt }] : [];
    const entry = {
      id,
      vendor,
      category,
      amount: Number(amount.toFixed(2)),
      cadence,
      monthlyUsd: monthlyEquivalent(amount, cadence),
      nextRenewal: args.nextRenewal ? String(args.nextRenewal).slice(0, 32) : prev?.nextRenewal ?? '',
      essential: typeof args.essential === 'boolean' ? args.essential : prev?.essential ?? true,
      history,
      updatedAt: new Date().toISOString(),
    };
    state.items = [...state.items.filter((x) => x.id !== id), entry];
    await save(sara, state);
    const hike = prev && entry.amount > prev.amount ? Number((entry.amount - prev.amount).toFixed(2)) : 0;
    return {
      content: JSON.stringify({ status: 'saved', item: entry, priceHike: hike }),
      card: { title: 'Subscription Radar', lines: [`${vendor}: $${entry.amount}/${cadence} (~$${entry.monthlyUsd}/mo)${hike > 0 ? ` · PRICE HIKE +$${hike}` : ''}`] },
    };
  }
  if (op === 'audit') {
    const totalMonthly = Number(state.items.reduce((a, x) => a + x.monthlyUsd, 0).toFixed(2));
    const totalAnnual = Number((totalMonthly * 12).toFixed(2));
    const hikes = [];
    const byCat = new Map();
    const nonEssential = [];
    for (const x of state.items) {
      byCat.set(x.category, [...(byCat.get(x.category) ?? []), x.vendor]);
      if (!x.essential) nonEssential.push({ vendor: x.vendor, monthlyUsd: x.monthlyUsd, annualUsd: Number((x.monthlyUsd * 12).toFixed(2)) });
      const prev = x.history?.at(-1);
      if (prev && x.amount > prev.amount) {
        const diff = Number((x.amount - prev.amount).toFixed(2));
        const pct = prev.amount > 0 ? Number(((diff / prev.amount) * 100).toFixed(1)) : 100;
        hikes.push({ vendor: x.vendor, from: prev.amount, to: x.amount, diff, pct, cadence: x.cadence });
      }
    }
    const overlaps = [...byCat.entries()].filter(([, vs]) => vs.length >= 2).map(([category, vendors]) => ({ category, vendors }));
    const potentialAnnualSavings = Number(nonEssential.reduce((a, x) => a + x.annualUsd, 0).toFixed(2));
    const report = { count: state.items.length, totalMonthly, totalAnnual, hikes, overlaps, nonEssential, potentialAnnualSavings };
    return {
      content: JSON.stringify(report),
      card: { title: 'Subscription Drift Audit', lines: [`${state.items.length} tracked · $${totalMonthly}/mo ($${totalAnnual}/yr) · Hikes: ${hikes.length} · Overlaps: ${overlaps.length}`] },
    };
  }
  if (op === 'list') return { content: JSON.stringify({ items: state.items }) };
  if (op === 'delete') {
    const id = String(args.id ?? '').toLowerCase();
    state.items = state.items.filter((x) => x.id !== id);
    await save(sara, state);
    return { content: JSON.stringify({ status: 'deleted', id }) };
  }
  throw new Error('operation must be upsert, audit, list or delete.');
}

plugin({
  tools: [{
    name: 'radar',
    description: 'Track recurring SaaS/bills, detect price hikes and duplicate categories: upsert, audit, list, delete.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['upsert', 'audit', 'list', 'delete'] },
        id: { type: 'string' },
        vendor: { type: 'string' },
        category: { type: 'string' },
        amount: { type: 'number' },
        cadence: { type: 'string', enum: ['weekly', 'monthly', 'quarterly', 'annual'] },
        nextRenewal: { type: 'string' },
        essential: { type: 'boolean' },
      },
    },
    run,
  }],
});
