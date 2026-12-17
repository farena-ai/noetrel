import { digest } from './vault.ts';
import { withdrawn } from './reasoning.ts';
import { permitted } from './catalog.ts';
import { controlVault, type Host } from './programs.ts';
interface Scope {
  agent: string;
  subject: string;
  profile: string;
  audience: string;
}
interface Entry extends Scope {
  id: string;
  when: number;
  source: string;
  speaker: string;
  expires?: number;
  parents: string[];
  supersedes?: string;
  text: string;
  kind: 'report' | 'witness' | 'statement' | 'receipt' | 'proposal' | 'correction';
  proof?: string;
  observer?: string;
  addressee?: string;
  performer?: string;
}
export interface Batch {
  agent: string;
  run: string;
  cursor: number;
  records: Entry[];
}
const hash = (x: unknown) => digest(JSON.stringify(x));
const valid = (v: string) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const group = (r: Scope) => hash([r.agent, r.subject, r.profile, r.audience]);
const label = (agent: string, id: string, run: string) => JSON.stringify(['evidence77', agent, id, run]);
function atomic<T>(h: Host, fn: () => T) {
  h.db.exec('begin immediate');
  try {
    h.db.exec(`create table if not exists evidence_batches(cursor integer primary key,run text unique,revision text,n integer);
 create table if not exists evidence_entries(id text primary key,run text,body text);
 create table if not exists evidence_index(id text primary key,audience text);
 create index if not exists evidence_group on evidence_index(audience)`);
    const result = fn();
    h.db.exec('commit');
    return result;
  } catch (e) {
    h.db.exec('rollback');
    throw e;
  }
}
function load(h: Host) {
  const v = controlVault(h),
    entries = new Map<string, Entry>(),
    runs = new Map<string, Entry[]>();
  for (const row of h.db.prepare('select id,run,body from evidence_entries order by rowid').iterate()) {
    const id = String(row.id),
      run = String(row.run),
      r: Entry = JSON.parse(v.unseal(String(row.body), label(h.agent, id, run)));
    if (r.id !== id || r.agent !== h.agent) throw Error('Foreign record');
    entries.set(id, r);
    const list = runs.get(run) ?? [];
    list.push(r);
    runs.set(run, list);
  }
  let cursor = 0;
  for (const row of h.db.prepare('select * from evidence_batches order by cursor').iterate()) {
    const run = String(row.run),
      records = runs.get(run);
    if (!records || row.cursor !== cursor + 1 || row.n !== records.length || hash([h.agent, run, cursor, records]) !== row.revision)
      throw Error('Incomplete evidence chain');
    runs.delete(run);
    cursor++;
  }
  if (runs.size) throw Error('Orphan evidence');
  return { v, entries, cursor };
}
function rebuild(h: Host, now: number) {
  const { entries, v, cursor } = load(h),
    retired = new Set<string>(),
    visible = new Set<string>();
  for (const r of entries.values()) if (r.supersedes) retired.add(r.supersedes);
  h.db.exec('delete from evidence_index');
  const add = h.db.prepare('insert into evidence_index values(?,?)');
  for (const r of entries.values()) {
    if (
      retired.has(r.id) ||
      r.when > now ||
      now >= (r.expires ?? Infinity) ||
      withdrawn(v, h.agent, [r.id, r.source, ...r.parents]) ||
      r.parents.some((k) => !visible.has(k))
    )
      continue;
    visible.add(r.id);
    add.run(r.id, group(r));
  }
  return { cursor, total: entries.size, visible: visible.size };
}
export function repairEvidence(h: Host, now = Date.now()) {
  return atomic(h, () => rebuild(h, now));
}
export function ingest(h: Host, b: Batch, now = Date.now()) {
  if (
    h.agent !== b.agent ||
    !valid(b.run) ||
    !Number.isSafeInteger(b.cursor) ||
    b.cursor < 0 ||
    !Array.isArray(b.records) ||
    b.records.length < 1 ||
    b.records.length > 1000
  )
    throw Error('Invalid batch');
  return atomic(h, () => {
    const { v, entries, cursor } = load(h),
      revision = hash([h.agent, b.run, b.cursor, b.records]);
    const old = h.db.prepare('select * from evidence_batches where run=?').get(b.run);
    const receipt = { cursor: b.cursor + 1, revision, count: b.records.length };
    if (old) {
      if (old.revision !== revision) throw Error('Changed batch');
      return receipt;
    }
    if (cursor !== b.cursor) throw Error('Stale cursor');
    const save = h.db.prepare('insert into evidence_entries values(?,?,?)');
    const retired = new Set([...entries.values()].map((x) => x.supersedes).filter(Boolean));
    for (const r of b.records) {
      if (
        Object.keys(r).some(
          (k) =>
            ![
              'agent',
              'profile',
              'audience',
              'subject',
              'id',
              'when',
              'source',
              'speaker',
              'expires',
              'parents',
              'supersedes',
              'text',
              'kind',
              'proof',
              'observer',
              'addressee',
              'performer',
            ].includes(k),
        ) ||
        [r.observer, r.addressee, r.supersedes, r.proof].some((x) => x !== undefined && !valid(x)) ||
        (r.kind === 'witness' && !r.observer) ||
        (r.kind === 'receipt' && r.performer !== h.agent) ||
        (r.performer !== undefined && r.performer !== h.agent) ||
        (r.kind === 'correction' && !r.supersedes) ||
        r.agent !== h.agent ||
        ![r.id, r.source, r.profile, r.subject, r.audience, r.speaker].every(valid) ||
        entries.has(r.id) ||
        typeof r.text !== 'string' ||
        !r.text.trim() ||
        r.text.length > 4000 ||
        !permitted(r.text) ||
        !Number.isSafeInteger(r.when) ||
        r.when <= 0 ||
        r.when > now ||
        (r.expires !== undefined && (!Number.isSafeInteger(r.expires) || r.expires <= now)) ||
        !['report', 'witness', 'statement', 'receipt', 'proposal', 'correction'].includes(r.kind) ||
        (r.kind === 'receipt' && !valid(r.proof ?? '')) ||
        !Array.isArray(r.parents) ||
        r.parents.length > 64 ||
        new Set(r.parents).size !== r.parents.length ||
        (r.kind === 'proposal' && !r.parents.length) ||
        (r.parents.length && r.kind !== 'proposal') ||
        withdrawn(v, h.agent, [r.source, r.id, ...r.parents])
      )
        throw Error('Invalid evidence');
      for (const id of [...r.parents, ...(r.supersedes ? [r.supersedes] : [])]) {
        const other = entries.get(id);
        if (
          !other ||
          group(r) !== group(other) ||
          other.when > r.when ||
          retired.has(id) ||
          (r.supersedes &&
            (r.kind === 'proposal' ||
              other.kind === 'proposal' ||
              r.when === other.when ||
              (r.kind !== other.kind && r.kind !== 'correction')))
        )
          throw Error('Crossed boundary');
      }
      if (r.supersedes) retired.add(r.supersedes);
      entries.set(r.id, r);
      save.run(r.id, b.run, v.seal(JSON.stringify(r), label(h.agent, r.id, b.run)));
    }
    h.db.prepare('insert into evidence_batches values(?,?,?,?)').run(cursor + 1, b.run, revision, b.records.length);
    rebuild(h, now);
    return receipt;
  });
}
// Operator projection only. Proposals have no path to automatic recall or identity updates.
export function projection(h: Host, scope: Scope, now = Date.now()) {
  if (scope.agent !== h.agent || ![scope.profile, scope.subject, scope.audience].every(valid)) throw Error('Wrong audience');
  return atomic(h, () => {
    rebuild(h, now);
    const { entries } = load(h),
      key = group(scope);
    const lineage = new Map<string, string[]>();
    return h.db
      .prepare('select i.id,e.run from evidence_index i join evidence_entries e using(id) where i.audience=? order by i.rowid')
      .all(key)
      .map((x) => {
        const row = entries.get(String(x.id))!;
        if (group(row) !== key) throw Error('Wrong record');
        const roots = row.parents.length ? [...new Set(row.parents.flatMap((id) => lineage.get(id)!))] : [row.id];
        if (!roots.length || roots.length > 1000 || roots.some((id) => !id)) throw Error('Incomplete lineage');
        lineage.set(row.id, roots);
        return { ...row, run: String(x.run), roots };
      });
  });
}
