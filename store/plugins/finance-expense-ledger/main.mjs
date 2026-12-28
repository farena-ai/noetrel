import { plugin } from './sara-plugin.mjs';

const KEY = 'finance-ledger-v1';
const RULES = [
  ['cloud_software', /aws|gcp|azure|vercel|cloudflare|github|openai|anthropic|figma|notion|linear|adobe|microsoft|google\s*workspace|netflix|spotify/i],
  ['groceries', /grocery|market|whole\s*foods|trader\s*joe|kroger|costco|aldi|safeway|walmart/i],
  ['dining', /cafe|coffee|starbucks|restaurant|pizza|grill|bar|doordash|ubereats|grubhub/i],
  ['travel', /airline|delta|united|american\s*air|hotel|marriott|hilton|airbnb|uber|lyft|shell|chevron|exxon/i],
  ['utilities', /electric|water|gas|internet|comcast|xfinity|att|verizon|t-mobile|fiber/i],
  ['hardware', /micro\s*center|newegg|best\s*buy|apple\s*store|nvidia|bh\s*photo|amazon/i],
];

function categorize(merchant, explicit) {
  if (explicit && String(explicit).trim()) return String(explicit).trim().toLowerCase();
  for (const [cat, re] of RULES) if (re.test(merchant)) return cat;
  return 'uncategorized';
}
async function load(sara) {
  const raw = await sara.kv.get(KEY);
  return raw && typeof raw === 'object' && Array.isArray(raw.entries) ? raw : { version: 1, budgets: {}, entries: [] };
}
async function save(sara, state) {
  if (state.entries.length > 500) state.entries = state.entries.slice(-500);
  const r = await sara.kv.set(KEY, state);
  if (r?.ok !== true) throw new Error('Could not persist ledger.');
}

async function run(args, sara) {
  const op = String(args?.operation ?? '');
  const state = await load(sara);

  if (op === 'import') {
    const items = Array.isArray(args.transactions) ? args.transactions.slice(0, 200) : [];
    if (!items.length) throw new Error('transactions must be a non-empty array of {date, merchant, amount, category?}.');
    let added = 0;
    for (const tx of items) {
      const merchant = String(tx.merchant ?? '').trim().slice(0, 120);
      const amount = Number(tx.amount);
      if (!merchant || !Number.isFinite(amount)) continue;
      state.entries.push({ date: String(tx.date ?? '').slice(0, 16), merchant, amount: Number(amount.toFixed(2)), category: categorize(merchant, tx.category), deductible: Boolean(tx.deductible) });
      added++;
    }
    await save(sara, state);
    return { content: JSON.stringify({ status: 'imported', added, totalEntries: state.entries.length }), card: { title: 'Finance & Expense Ledger', lines: [`Imported ${added} transaction(s) (${state.entries.length} total)`] } };
  }
  if (op === 'set_budget') {
    const cat = String(args.category ?? '').trim().toLowerCase();
    const limit = Number(args.limit);
    if (!cat || !Number.isFinite(limit) || limit < 0) throw new Error('category and non-negative limit are required.');
    state.budgets[cat] = Number(limit.toFixed(2));
    await save(sara, state);
    return { content: JSON.stringify({ status: 'budget-saved', budgets: state.budgets }) };
  }
  if (op === 'summary') {
    const byCat = {};
    const byMerchant = {};
    let total = 0;
    let deductible = 0;
    for (const e of state.entries) {
      total += e.amount;
      if (e.deductible) deductible += e.amount;
      byCat[e.category] = Number(((byCat[e.category] ?? 0) + e.amount).toFixed(2));
      const key = e.merchant.toLowerCase();
      byMerchant[key] = (byMerchant[key] ?? 0) + 1;
    }
    const recurring = Object.entries(byMerchant).filter(([, c]) => c >= 2).map(([merchant, count]) => ({ merchant, count }));
    const budgetAlerts = Object.entries(state.budgets).map(([cat, limit]) => ({ category: cat, spent: byCat[cat] ?? 0, limit, overBy: Number(Math.max(0, (byCat[cat] ?? 0) - limit).toFixed(2)) })).filter((b) => b.overBy > 0);
    return {
      content: JSON.stringify({ entries: state.entries.length, total: Number(total.toFixed(2)), deductibleTotal: Number(deductible.toFixed(2)), byCategory: byCat, recurring, budgetAlerts }),
      card: { title: 'Expense Summary', lines: [`Total: $${total.toFixed(2)} across ${state.entries.length} entries · Deductible: $${deductible.toFixed(2)}`, `Recurring merchants: ${recurring.length} · Over-budget alerts: ${budgetAlerts.length}`] },
    };
  }
  if (op === 'clear') {
    await save(sara, { version: 1, budgets: {}, entries: [] });
    return { content: JSON.stringify({ status: 'cleared' }) };
  }
  throw new Error('operation must be import, set_budget, summary or clear.');
}

plugin({
  tools: [{
    name: 'ledger',
    description: 'Local expense ledger: import transactions, set_budget, compute category/recurring/deductible summary, or clear.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['import', 'set_budget', 'summary', 'clear'] },
        transactions: { type: 'array', items: { type: 'object' } },
        category: { type: 'string' },
        limit: { type: 'number' },
      },
    },
    run,
  }],
});
