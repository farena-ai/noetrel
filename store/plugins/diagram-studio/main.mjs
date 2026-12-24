import { plugin } from './sara-plugin.mjs';

const KEY = 'diagrams-v1';
const VALID_HEADERS = /^(flowchart|graph|sequenceDiagram|stateDiagram|stateDiagram-v2|classDiagram|erDiagram|xychart-beta)\b/;
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

const TEMPLATES = {
  flowchart: 'flowchart TD\n  A["User Request"] --> B["API Gateway"]\n  B --> C["Service Core"]\n  C --> D[("SQLite Store")]',
  sequence: 'sequenceDiagram\n  participant U as User\n  participant A as App\n  participant S as Server\n  U->>A: Submit action\n  A->>S: POST /api/action\n  S-->>A: 200 OK\n  A-->>U: Show result',
  erd: 'erDiagram\n  USER ||--o{ PROJECT : owns\n  PROJECT ||--o{ TASK : contains\n  USER {\n    string id PK\n    string name\n  }',
  state: 'stateDiagram-v2\n  [*] --> Draft\n  Draft --> Review\n  Review --> Approved\n  Approved --> [*]',
  c4: 'flowchart LR\n  subgraph Browser["Client Browser"]\n    UI["Web UI"]\n  end\n  subgraph Server["Noetrel Server"]\n    API["HTTP API"]\n    DB[("Local SQLite")]\n  end\n  UI -->|HTTPS JSON| API\n  API --> DB',
};

function validateMermaid(source) {
  const code = String(source ?? '').trim();
  const issues = [];
  if (!code) return { valid: false, issues: ['Diagram source is empty.'], stats: { lines: 0, edges: 0 } };
  if (code.length > 25000) issues.push('Diagram exceeds 25,000 characters.');
  const lines = code.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('%%'));
  if (!lines.length || !VALID_HEADERS.test(lines[0])) {
    issues.push('First non-comment line must start with a supported Mermaid header (flowchart, graph, sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, xychart-beta).');
  }
  if (/<script\b|javascript:/i.test(code)) issues.push('Embedded HTML script or javascript: URI is not allowed.');
  let edges = 0;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i];
    if (/(-->|-.->|==>|->>|-->>|\|\|--|--o\{|\}o--)/.test(l)) edges++;
    if (/\[(?![("[\]])[^\]]*\([^\]]*\)/.test(l)) issues.push(`Line ${i + 1}: quote node labels containing parentheses, e.g. id["Label (Info)"].`);
  }
  return { valid: issues.length === 0, header: lines[0] ?? '', issues, stats: { lines: lines.length, edges } };
}

async function load(sara) {
  const raw = await sara.kv.get(KEY);
  return raw && raw.items && typeof raw.items === 'object' ? raw : { version: 1, items: {} };
}
async function save(sara, state) {
  if (Object.keys(state.items).length > 30) throw new Error('Max 30 saved diagrams reached.');
  const r = await sara.kv.set(KEY, state);
  if (r?.ok !== true) throw new Error('Could not save diagram.');
}

async function run(args, sara) {
  const op = String(args?.operation ?? '');
  if (op === 'template') {
    const kind = String(args.kind ?? 'flowchart');
    if (!Object.hasOwn(TEMPLATES, kind)) throw new Error('kind must be flowchart, sequence, erd, state or c4.');
    return { content: JSON.stringify({ kind, source: TEMPLATES[kind] }), card: { title: 'Diagram Template', lines: [`Prepared ${kind} Mermaid template`] } };
  }
  if (op === 'validate') {
    const res = validateMermaid(args.source);
    return { content: JSON.stringify(res), card: { title: 'Diagram Validation', lines: [res.valid ? `Valid ${res.header} (${res.stats.lines} lines, ${res.stats.edges} edges)` : `Invalid: ${res.issues[0]}`] } };
  }
  const state = await load(sara);
  if (op === 'save') {
    const id = String(args.id ?? '').trim();
    if (!ID_RE.test(id)) throw new Error('id must be 1-48 letters, digits, ., _ or -.');
    const check = validateMermaid(args.source);
    if (!check.valid) throw new Error(`Refusing to save invalid diagram: ${check.issues.join(' ')}`);
    const prev = state.items[id];
    const history = prev ? [...(prev.history ?? []).slice(-4), { version: prev.version, source: prev.source, at: prev.updatedAt }] : [];
    const next = { id, title: String(args.title ?? id).slice(0, 120), version: (prev?.version ?? 0) + 1, source: String(args.source).trim(), updatedAt: new Date().toISOString(), history };
    state.items[id] = next;
    await save(sara, state);
    return { content: JSON.stringify({ status: 'saved', id, version: next.version, stats: check.stats }), card: { title: 'Diagram Studio', lines: [`Saved ${id} v${next.version} (${check.stats.edges} edges)`] } };
  }
  if (op === 'get') {
    const item = state.items[String(args.id ?? '')];
    if (!item) throw new Error('Unknown diagram id.');
    return { content: JSON.stringify(item) };
  }
  if (op === 'diff') {
    const item = state.items[String(args.id ?? '')];
    if (!item) throw new Error('Unknown diagram id.');
    const prev = item.history?.at(-1);
    if (!prev) return { content: JSON.stringify({ id: item.id, version: item.version, added: item.source.split('\n'), removed: [], note: 'Initial version; no prior snapshot.' }) };
    const a = new Set(prev.source.split('\n'));
    const b = new Set(item.source.split('\n'));
    const added = [...b].filter((l) => !a.has(l));
    const removed = [...a].filter((l) => !b.has(l));
    return { content: JSON.stringify({ id: item.id, fromVersion: prev.version, toVersion: item.version, added, removed }), card: { title: 'Diagram Diff', lines: [`${item.id} v${prev.version} → v${item.version}: +${added.length} / -${removed.length} lines`] } };
  }
  if (op === 'list') {
    return { content: JSON.stringify({ diagrams: Object.values(state.items).map(({ id, title, version, updatedAt }) => ({ id, title, version, updatedAt })) }) };
  }
  if (op === 'delete') {
    const id = String(args.id ?? '');
    if (!state.items[id]) throw new Error('Unknown diagram id.');
    delete state.items[id];
    await save(sara, state);
    return { content: JSON.stringify({ status: 'deleted', id }) };
  }
  throw new Error('operation must be template, validate, save, get, diff, list or delete.');
}

plugin({
  tools: [{
    name: 'diagram',
    description: 'Mermaid architecture diagram workbench: template, validate, save, get, diff, list, delete.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['template', 'validate', 'save', 'get', 'diff', 'list', 'delete'] },
        id: { type: 'string' },
        title: { type: 'string' },
        kind: { type: 'string', enum: ['flowchart', 'sequence', 'erd', 'state', 'c4'] },
        source: { type: 'string' },
      },
    },
    run,
  }],
});
