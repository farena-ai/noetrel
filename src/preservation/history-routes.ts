import { fingerprint as hash, valid } from './ledger78.ts';
import type { Host } from './programs.ts';
import { atomic, pin } from './review710.ts';
import { withdrawn } from './reasoning.ts';
import { openResult, sealResult } from './work-result.ts';

const tasks = { session: 'session-review', document: 'document-review', none: 'private-archive' };
const rooms = { paraphrase: 'evidence-only', account: 'speaker-review', none: 'unattributed' };
interface Row {
  ref: string;
  revision: string;
  scope: 'task' | 'room';
  anchor: keyof typeof tasks | keyof typeof rooms;
  conflict: boolean;
}
interface Plan {
  agent: string;
  profile: string;
  source: string;
  previous?: string;
  rows: Row[];
}
function route(row: Row) {
  const group = row.scope === 'task' ? tasks : row.scope === 'room' ? rooms : undefined;
  if (
    !group ||
    typeof row.anchor !== 'string' ||
    !Object.hasOwn(group, row.anchor) ||
    !valid(row.ref) ||
    !valid(row.revision) ||
    typeof row.conflict !== 'boolean' ||
    Object.keys(row).some((k) => !['ref', 'revision', 'scope', 'anchor', 'conflict'].includes(k))
  )
    throw Error('Invalid history reference');
  const lane = row.conflict ? 'conflict' : (group as Record<string, string>)[row.anchor];
  return { ref: row.ref, revision: row.revision, lane, recall: false as const };
}
const context = (agent: string, profile: string, revision: string) => hash(['review-routes', agent, profile, revision]);

// A separate, metadata-only inbox. A destination suggestion must never grant recall.
export function routeHistory(h: Host, plan: Plan) {
  if (
    h.agent !== plan.agent ||
    !valid(plan.profile) ||
    !valid(plan.source) ||
    !Array.isArray(plan.rows) ||
    !plan.rows.length ||
    plan.rows.length > 30000 ||
    new Set(plan.rows.map((x) => x.ref)).size !== plan.rows.length
  )
    throw Error('Invalid history plan');
  const rows = plan.rows.map(route).sort((a, b) => a.ref.localeCompare(b.ref));
  const content = hash([h.agent, plan.profile, plan.source, rows]);
  return atomic(h, () => {
    const vault = pin(h, plan.profile, true);
    if (withdrawn(vault, h.agent, [plan.source, content])) throw Error('Withdrawn history');
    h.db.exec('create table if not exists history_routes(slot integer primary key check(slot=1),revision text,body text)');
    const entry = h.db.prepare('select revision, body from history_routes where slot=1').get();
    const old = entry && String(entry.revision);
    let revision = content;
    if (old && old !== content) {
      // Repeating the current plan is idempotent. Returning to a previous plan must never revive its grants.
      const last = JSON.parse(openResult(vault, context(h.agent, plan.profile, old), String(entry!.body)));
      revision = last.content === content ? old : hash([old, content]);
    }
    if (old !== revision) {
      if (old !== plan.previous) throw Error('Changed history review');
      const sealed = sealResult(vault, context(h.agent, plan.profile, revision), JSON.stringify({ source: plan.source, rows, content }));
      h.db.prepare('insert or replace into history_routes values(1,?,?)').run(revision, sealed);
    }
    const active = readRoutes(h, plan.profile, revision);
    const counts: Record<string, number> = {};
    for (const row of active) counts[row.lane] = (counts[row.lane] ?? 0) + 1;
    return { revision, counts, removed: rows.length - active.length };
  });
}

export function readRoutes(h: Host, profile: string, revision: string) {
  const vault = pin(h, profile);
  if (!valid(revision)) throw Error('Invalid history revision');
  const record = h.db.prepare('select body from history_routes where slot=1 and revision=?').get(revision);
  if (!record) throw Error('Unknown history revision');
  const { source, rows, content } = JSON.parse(openResult(vault, context(h.agent, profile, revision), String(record.body))) as {
    source: string;
    content?: string;
    rows: ReturnType<typeof route>[];
  };
  if (withdrawn(vault, h.agent, [source, revision, content ?? revision])) throw Error('Withdrawn history');
  return rows.filter((x) => !withdrawn(vault, h.agent, [x.ref, x.revision]));
}
