import { readFileSync, lstatSync, existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { digest, hashFile, readonlyDB } from './vault.ts';
import type { ArchiveMap, Snapshot } from './recovery.ts';
export interface Input {
  name: string;
  hash: string;
  kind: 'sessions' | 'history' | 'messages';
  profileKey?: string;
}
export interface Binding {
  ref: string;
  revision: string;
  session: string;
  events: string[];
  person: string;
  workspace: string;
  source: string;
  ownerReviewed: boolean;
}
export interface Transport {
  source: string;
  event: string;
  message: string;
  person: string;
  author: string;
  room: string;
  platform: string;
  account: string;
  from: number;
  until: number;
  ownerReviewed: boolean;
}
type Row = Record<string, unknown>;
const value = (x: unknown) => (typeof x === 'string' || typeof x === 'bigint' || Number.isSafeInteger(x) ? String(x).trim() : '');
export function selectedSources(root: string, s: Snapshot, database: string) {
  const profileKey = digest(JSON.stringify([s.installation, s.agent, s.profile]));
  const files = new Map<string, string>(),
    sessions = new Map<string, Row>(),
    messages = new Map<string, Row>(),
    seen = new Set<string>();
  type Comparison = { matched: number; differentSource: number; differentEvents: number; scopeMismatch: number; historicalSources: number };
  const reports: { hash: string; kind: string; tables: Record<string, number>; events: boolean; comparison?: Comparison }[] = [];
  const prior = new Map<string, Map<string, Row>>(),
    oldKeys = new Map<string, Set<string>>();
  const inputs = s.sources ?? [];
  if (inputs.length > 128 || ((inputs.length || s.bindings?.length || s.transport?.length) && (!s.installation?.trim() || s.archive)))
    throw Error('Separate archive profiles');
  const joinKey = (a: unknown[]) => digest(JSON.stringify(a.map(value)));
  const add = (rows: Map<string, Row>, id: string, row: Row, source: string) => {
    if (!id || rows.has(id) || rows.size >= 1000000) throw Error('Ambiguous identifier');
    rows.set(id, { ...row, source });
  };
  function ingest(t: string, r: Row, source: string) {
    if (
      !r ||
      typeof r !== 'object' ||
      Array.isArray(r) ||
      (r.profile_name && r.profile_name !== s.profile) ||
      (r.agent_id && r.agent_id !== s.agent) ||
      (r.installation && r.installation !== s.installation)
    )
      throw Error('Foreign metadata');
    if (t === 'sessions') add(sessions, value(r.session_id ?? r.id), r, source);
    if (t === 'messages') add(messages, joinKey([r.platform, r.account, r.room, r.platform_message_id]), r, source);
  }
  function check(file: string, hash: string) {
    if (realpathSync(file) !== resolve(file) || ['-wal', '-shm', '-journal'].some((x) => existsSync(file + x)))
      throw Error('Use frozen source');
    const st = lstatSync(file);
    if (!st.isFile() || st.nlink !== 1 || st.isSymbolicLink() || hashFile(file) !== hash) throw Error('Changed source');
  }
  for (const input of inputs) {
    const { hash, name, kind } = input;
    if (
      !/^[a-zA-Z0-9_-]+\.(?:json|db|sqlite|sqlite3)$/.test(name) ||
      /credential|secret|password|token/i.test(name) ||
      !['sessions', 'history', 'messages'].includes(kind) ||
      seen.has(hash) ||
      name === s.database ||
      hash === database
    )
      throw Error('Invalid companion input');
    seen.add(hash);
    const file = join(root, name);
    check(file, hash);
    files.set(file, hash);
    const tables: Record<string, number> = {};
    let events = false;
    if (name.endsWith('.json')) {
      if (lstatSync(file).size > 32 * 1024 * 1024 || kind === 'history') throw Error('Invalid sidecar');
      const obj = JSON.parse(readFileSync(file, 'utf8'));
      if (obj.agent !== s.agent || obj.profile !== s.profile || obj.installation !== s.installation || !Array.isArray(obj[kind]))
        throw Error('Foreign source');
      for (const row of obj[kind]) ingest(kind, row, hash);
      tables[kind] = obj[kind].length;
    } else {
      if (input.profileKey !== profileKey) throw Error('Unreviewed database ownership');
      const db = readonlyDB(file);
      try {
        db.exec('pragma trusted_schema=off;pragma query_only=on');
        for (const t of kind === 'history' ? ['memories', 'person_facts', 'migration_imports', 'raw_events'] : [kind]) {
          if (!db.prepare("select 1 from pragma_table_list where type='table' and schema='main' and name=?").get(t)) continue;
          tables[t] = Number(db.prepare('select count(*) n from ' + t).get()?.n);
          const names = new Set(
            db
              .prepare('select name from pragma_table_info(?)')
              .all(t)
              .map((c) => String(c.name)),
          );
          if (t === 'person_facts') events = names.has('evidence_event_ids_json');
          if (kind === 'history') {
            if (t === 'memories' && names.has('memory_id')) {
              const keys = new Set<string>();
              oldKeys.set(hash, keys);
              for (const row of db.prepare('select memory_id from memories').iterate()) {
                if (keys.size >= 2000000) throw Error('Split history');
                keys.add(value(row.memory_id));
              }
            }
            if (t === 'person_facts' && names.has('fact_id')) {
              const facts = new Map<string, Row>();
              prior.set(hash, facts);
              const f = ['fact_id', 'source_memory_id', 'person_id', 'privacy_scope', 'evidence_event_ids_json'].filter((k) =>
                names.has(k),
              );
              for (const row of db.prepare('select ' + f.join(',') + ' from person_facts').iterate())
                add(facts, value(row.fact_id), row, hash);
            }
            continue;
          }
          const fields = [
            'id',
            'session_id',
            'parent_session_id',
            'workspace',
            'person_id',
            'profile_name',
            'agent_id',
            'platform',
            'account',
            'room',
            'author',
            'platform_message_id',
            'event_id',
            'direction',
            'role',
            'is_bot',
            'forwarded',
            'quoted',
            'at',
            'privacy_scope',
            'deleted_at',
            'revoked_at',
          ].filter((k) => names.has(k));
          if (!fields.length) throw Error('Unsupported sidecar');
          const st = db.prepare('select ' + fields.join(',') + ' from ' + t);
          st.setReadBigInts(true);
          for (const row of st.iterate()) {
            if ((row.profile_name && row.profile_name !== s.profile) || (row.agent_id && row.agent_id !== s.agent))
              throw Error('Mixed profile');
            ingest(t, row, hash);
          }
        }
        if (!Object.keys(tables).length) throw Error('Missing source table');
      } finally {
        db.close();
      }
    }
    reports.push({ kind, hash, tables, events });
  }
  const map: ArchiveMap = { database, agent: s.agent, sessions: [], links: [] };
  const bound = new Map<string, string>();
  for (const b of s.bindings ?? []) {
    if (
      !b.ownerReviewed ||
      !b.workspace.trim() ||
      b.workspace.length > 500 ||
      !b.person ||
      !b.session ||
      !b.events.length ||
      new Set(b.events).size !== b.events.length
    )
      throw Error('Unapproved context');
    let id = b.session;
    const parents = new Set<string>();
    while (id) {
      const row = sessions.get(id);
      if (
        !row ||
        parents.has(id) ||
        parents.size > 63 ||
        row.deleted_at ||
        row.revoked_at ||
        (row.privacy_scope && row.privacy_scope !== 'task_private') ||
        (row.person_id && row.person_id !== b.person) ||
        (row.workspace && row.workspace !== b.workspace) ||
        (id === b.session && row.source !== b.source)
      )
        throw Error('Invalid session lineage');
      parents.add(id);
      const parent = value(row.parent_session_id);
      const revision = joinKey([profileKey, row.source, id, parent, b.person, b.workspace]);
      if (bound.has(id) && bound.get(id) !== revision) throw Error('Conflicting audience');
      if (!bound.has(id)) map.sessions.push({ id, parent, scope: 'task_private', workspace: b.workspace, person: b.person, revision });
      bound.set(id, revision);
      id = parent;
    }
    map.links.push({ ref: b.ref, revision: b.revision, session: b.session, events: b.events, ownerReviewed: true });
  }
  const verified = new Map<string, Transport>();
  for (const a of s.transport ?? []) {
    const m = messages.get(joinKey([a.platform, a.account, a.room, a.message]));
    if (
      !m ||
      !a.ownerReviewed ||
      ![a.event, a.message, a.person, a.author, a.room, a.platform, a.account].every((v) => typeof v === 'string' && v.trim()) ||
      verified.has(a.event) ||
      m.source !== a.source ||
      value(m.event_id) !== a.event ||
      value(m.author) !== a.author ||
      value(m.person_id) !== a.person ||
      !Number.isSafeInteger(a.from) ||
      !Number.isSafeInteger(a.until) ||
      !(Number(m.at) >= a.from && Number(m.at) < a.until) ||
      m.role !== 'human' ||
      m.direction !== 'inbound' ||
      m.deleted_at ||
      m.revoked_at ||
      ![m.is_bot, m.forwarded, m.quoted].every((x) => x === false || x === 0n)
    )
      throw Error('Missing human witness');
    verified.set(a.event, a);
  }
  function compare(db: ReturnType<typeof readonlyDB>) {
    if (!reports.some((r) => r.kind === 'history')) return;
    const fields = new Set(
      db
        .prepare("select name from pragma_table_info('person_facts')")
        .all()
        .map((r) => String(r.name)),
    );
    if (!fields.has('fact_id')) return;
    const selected = ['fact_id', 'source_memory_id', 'person_id', 'privacy_scope', 'evidence_event_ids_json'].filter((k) => fields.has(k));
    for (const report of reports) {
      if (report.kind !== 'history') continue;
      const comparison: Comparison = { matched: 0, differentSource: 0, differentEvents: 0, scopeMismatch: 0, historicalSources: 0 };
      report.comparison = comparison;
      for (const r of db.prepare('select ' + selected.join(',') + ' from person_facts').iterate()) {
        const key = value(r.source_memory_id);
        if (key && !/consolidat/i.test(key) && oldKeys.get(report.hash)?.has(key)) comparison.historicalSources++;
        const previous = prior.get(report.hash)?.get(value(r.fact_id));
        if (!previous) continue;
        if (!r.person_id || !r.privacy_scope || previous.person_id !== r.person_id || previous.privacy_scope !== r.privacy_scope) {
          comparison.scopeMismatch++;
          continue;
        }
        comparison.matched++;
        if (value(previous.source_memory_id) !== key) comparison.differentSource++;
        if (report.events && value(previous.evidence_event_ids_json) !== value(r.evidence_event_ids_json)) comparison.differentEvents++;
      }
    }
  }
  return {
    profileKey,
    reports,
    verified,
    map,
    compare,
    verify: () => {
      for (const [path, hash] of files) check(path, hash);
    },
  };
}
