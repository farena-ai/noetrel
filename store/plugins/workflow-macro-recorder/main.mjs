import { plugin } from './sara-plugin.mjs';

const KEY = 'workflow-macros-v1';
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const SECRET_RE = /\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|eyJ[\w-]{8,}\.[\w-]{8,})\b/;
const RISKY_RE = /\b(password|passcode|2fa|wire transfer|delete account|rm -rf|format disk|checkout|credit card)\b/i;

function cleanId(v) {
  const s = String(v ?? '').trim();
  if (!ID_RE.test(s)) throw new Error('id must be 1-48 letters, digits, ., _ or -.');
  return s;
}
async function load(sara) {
  const raw = await sara.kv.get(KEY);
  return raw && typeof raw === 'object' && Array.isArray(raw.macros) ? raw : { version: 1, macros: [] };
}
async function save(sara, state) {
  if (state.macros.length > 50) throw new Error('Macro library limit reached (max 50 macros).');
  const r = await sara.kv.set(KEY, state);
  if (r?.ok !== true) throw new Error('Could not persist macros.');
}
function extractVars(steps) {
  const vars = new Set();
  for (const st of steps) {
    const hay = JSON.stringify(st);
    for (const m of hay.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)) vars.add(m[1]);
  }
  return [...vars];
}
function checkSafety(steps) {
  const warnings = [];
  steps.forEach((st, i) => {
    const raw = JSON.stringify(st);
    if (SECRET_RE.test(raw)) warnings.push(`Step ${i + 1}: looks like an embedded secret or token; replace with a {{variable}}.`);
    if (RISKY_RE.test(raw)) warnings.push(`Step ${i + 1}: touches sensitive/destructive phrasing — keep explicit confirmation on.`);
  });
  return warnings;
}
function substitute(value, vars) {
  if (typeof value === 'string') return value.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, k) => (k in vars ? String(vars[k]) : `{{${k}}}`));
  if (Array.isArray(value)) return value.map((v) => substitute(v, vars));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, vars)]));
  return value;
}

async function run(args, sara) {
  const op = String(args?.operation ?? '');
  const state = await load(sara);

  if (op === 'save') {
    const id = cleanId(args.id);
    const title = String(args.title ?? id).trim().slice(0, 120);
    const mode = ['guide', 'execute', 'tool'].includes(args.mode) ? args.mode : 'execute';
    const steps = Array.isArray(args.steps) ? args.steps.slice(0, 30) : [];
    if (!steps.length) throw new Error('steps must contain 1-30 step objects.');
    const warnings = checkSafety(steps);
    if (warnings.some((w) => w.includes('embedded secret'))) throw new Error(warnings[0]);
    const variables = extractVars(steps);
    const entry = { id, title, mode, variables, steps, warnings, updatedAt: new Date().toISOString() };
    state.macros = [...state.macros.filter((m) => m.id !== id), entry];
    await save(sara, state);
    return { content: JSON.stringify({ status: 'saved', macro: entry }), card: { title: 'Workflow Macro Recorder', lines: [`Saved "${title}" (${steps.length} steps, ${variables.length} vars)`, ...(warnings.length ? [`${warnings.length} safety note(s)`] : [])] } };
  }
  if (op === 'list') {
    return { content: JSON.stringify({ count: state.macros.length, macros: state.macros.map((m) => ({ id: m.id, title: m.title, mode: m.mode, steps: m.steps.length, variables: m.variables, warnings: m.warnings.length })) }) };
  }
  if (op === 'render') {
    const id = cleanId(args.id);
    const macro = state.macros.find((m) => m.id === id);
    if (!macro) throw new Error(`Unknown macro: ${id}`);
    const vars = args.variables && typeof args.variables === 'object' ? args.variables : {};
    const missing = macro.variables.filter((v) => !(v in vars));
    const resolvedSteps = substitute(macro.steps, vars);
    const warnings = checkSafety(resolvedSteps);
    return { content: JSON.stringify({ status: missing.length ? 'missing-variables' : 'ready', id, title: macro.title, mode: macro.mode, missingVariables: missing, steps: resolvedSteps, warnings }), card: { title: `Macro Plan: ${macro.title}`, lines: [`${resolvedSteps.length} steps (${macro.mode})`, missing.length ? `Missing vars: ${missing.join(', ')}` : 'All variables resolved (dry-run ready)'] } };
  }
  if (op === 'delete') {
    const id = cleanId(args.id);
    state.macros = state.macros.filter((m) => m.id !== id);
    await save(sara, state);
    return { content: JSON.stringify({ status: 'deleted', id }) };
  }
  throw new Error('operation must be save, list, render or delete.');
}

plugin({
  tools: [{
    name: 'macro',
    description: 'Save, list, validate and render parameterized Live Pilot or workflow macros: save, list, render, delete.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['save', 'list', 'render', 'delete'] },
        id: { type: 'string' },
        title: { type: 'string' },
        mode: { type: 'string', enum: ['guide', 'execute', 'tool'] },
        steps: { type: 'array', items: { type: 'object' } },
        variables: { type: 'object' },
      },
    },
    run,
  }],
});
