import { calibrated, reportDecision } from './history79.ts';
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { readFileSync, lstatSync, existsSync } from 'node:fs';
import { lineage, disputedRow } from './lineage.ts';
import { instant } from './history.ts';
import { digest, readonlyDB, hashFile } from './vault.ts';
import { permitted } from './catalog.ts';
import type { PrivateRecord } from './records.ts';

import { selectedSources, type Input, type Binding, type Transport } from './context-map.ts';
export { inventory, auditRows } from './inventory.ts';
type DataRow = Record<string, unknown>;
const str = (v: unknown) => (v == null ? '' : String(v).trim());
const normalized = (v: unknown) =>
  str(v)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const hash = (...parts: unknown[]) => digest(JSON.stringify(parts));
const within = (s: string, v: string) => !!v && (' ' + s + ' ').includes(' ' + v + ' ');
const time = (r: DataRow) => instant(r.created_at) ?? 0;
const expiryOf = (r: DataRow) => Math.min(instant(r.expires_at) ?? Infinity, instant(r.retention_until) ?? Infinity);
type Proof = {
  relation?: string;
  witness?: string;
  session?: string;
  recipient?: string;
  actor?: string;
  origin?: string;
  observed?: number;
  key: string;
  quote: string;
  kind: string;
  position?: number;
  range?: number[];
  until?: number;
};
type Item = {
  aggregate?: boolean;
  reconstruction?: string;
  assertion?: {
    text: string;
    source: string;
    eventKeys: string[];
    confidence?: number;
    reinforcement?: number;
    updated: number;
    lastUsed: number;
    kind: string;
  };

  sourceClass?: 'direct' | 'missing' | 'alternate' | 'absent';
  active?: boolean;
  critical?: boolean;
  revision?: string;
  context?: string;
  speaker?: string;
  risk?: number;
  group?: string;
  warnings: string[];
  ref: string;
  subject: string;
  scope: string;
  reason: string;
  category: string;
  claim: string;
  batch: string;
  uses: number;
  when: number;
  evidence: Proof[];
  until?: number;
  opposition: boolean;
};
export interface Queue {
  profileKey?: string;
  references: Record<string, Record<string, number>>;
  agent: string;
  fingerprint: string;
  items: Item[];
  counts: Record<string, number>;
  directory: string[];
  rules: { owner: string; excluded: string[] }[];
}
function dictionaryRows(db: DatabaseSync, t: string) {
  if (!db.prepare("select 1 from pragma_table_list where schema='main' and type='table' and name=?").get(t)) return [];
  const st = db.prepare('select * from "' + t + '"');
  st.setReadBigInts(true);
  return st.iterate();
}
function documentsIndex(docs: Map<string, string>) {
  const idx = new Map<string, { ranges: number[][]; lines: string[]; words: Map<string, number[]>; digest: string }>();
  for (const [path, raw] of docs) {
    const lines: string[] = [],
      ranges: number[][] = [];
    let continuation = false;
    raw.split(/\r?\n/).forEach((l, i) => {
      if (!l.trim() || l.trimStart().startsWith('#')) {
        continuation = false;
        return;
      }
      if (continuation && /^\s{2,}\S/.test(l) && !/^\s*(?:[-+*]|\d+\.)\s/.test(l)) {
        lines[lines.length - 1] += '\n' + l;
        ranges[ranges.length - 1][1] = i + 1;
      } else {
        lines.push(l);
        ranges.push([i + 1, i + 1]);
        continuation = /^\s*(?:[-+*]|\d+\.)\s/.test(l);
      }
    });
    const words = new Map<string, number[]>();
    lines.forEach((l, i) => {
      for (const w of new Set(normalized(l).split(' '))) {
        const list = words.get(w) ?? [];
        list.push(i);
        words.set(w, list);
      }
    });
    idx.set(path, { lines, words, ranges, digest: digest(raw) });
  }
  return idx;
}
function span(doc: ReturnType<typeof documentsIndex> extends Map<string, infer D> ? D : never, value: string) {
  const key = normalized(value);
  if (key.length < 8) return [];
  const smallest = key
    .split(' ')
    .map((w) => doc.words.get(w) ?? [])
    .sort((a, b) => a.length - b.length)[0];
  return smallest.filter((i) => within(normalized(doc.lines[i]), key));
}
type Origin = {
  role: string;
  author: string;
  session: string;
  thread: string;
  room: string;
  workspace: string;
  platform: string;
  message: string;
  person: string;
  scope: string;
  subject: string;
  recipient: string;
  run: string;
};
function originOf(row: DataRow, agent: string, event = false): Origin | undefined {
  const person = str(row.person_id ?? row.canonical_person_id),
    scope = str(row.privacy_scope);
  let nested: DataRow = {};
  try {
    const raw = str(row.metadata_json);
    if (raw.length > 65536) return;
    if (raw) nested = JSON.parse(raw);
    if (!nested || Array.isArray(nested) || typeof nested !== 'object') return;
    const get = (...keys: string[]) => {
      const seen = new Set<string>();
      for (const obj of [row, nested])
        for (const key of keys) {
          const v = obj[key];
          if (v == null || v === '') continue;
          if (
            !['string', 'number', 'bigint'].includes(typeof v) ||
            !str(v) ||
            str(v).length > 500 ||
            (typeof v === 'number' && !Number.isSafeInteger(v))
          )
            throw Error();
          seen.add(str(v));
        }
      if (seen.size > 1) throw Error();
      return [...seen][0] ?? '';
    };
    if (
      (get('person_id') !== person && get('person_id')) ||
      (get('privacy_scope') !== scope && get('privacy_scope')) ||
      (get('agent_id') && get('agent_id') !== agent)
    )
      return;
    if (
      [row, nested].some((o) =>
        [
          'is_bot',
          'bot',
          'is_control',
          'is_derivative',
          'forwarded',
          'is_forwarded',
          'is_quote',
          'quoted',
          'deleted',
          'is_deleted',
          'revoked',
          'redacted',
          'is_summary',
        ].some((k) => o[k] != null && !['0', 'false', ''].includes(str(o[k]).toLowerCase())),
      )
    )
      return;
    if (
      [row, nested].some((o) =>
        ['forward_from', 'forwarded_from', 'quoted_message', 'quoted_message_id', 'deleted_at', 'withdrawn_at'].some((k) => !!str(o[k])),
      )
    )
      return;
    const role = get('role', 'author_role').toLowerCase();
    if (
      event &&
      (!['user', 'owner', 'human'].includes(role) ||
        !['', 'in', 'inbound', 'incoming', 'received'].includes(get('direction').toLowerCase()) ||
        /assistant|system|developer|bot|reflection|summary|control|derivative|outbound|tool|forward|quote/i.test(
          [nested.event_type, nested.kind, nested.source_type, nested.speaker].map(str).join(' '),
        ))
    )
      return;
    if (nested.sensitivity && !['normal', 'low', 'public'].includes(str(nested.sensitivity))) return;
    if (['expires_at', 'retention_until'].some((k) => str(nested[k]) && str(row[k]) !== str(nested[k]))) return;
    const info = {
      person,
      scope,
      role,
      author: get('author_id', 'sender_id', 'speaker_id'),
      session: get('session_id', 'source_session_id'),
      thread: get('thread_id'),
      room: get('room_id', 'channel_id'),
      workspace: get('workspace', 'workspace_id'),
      platform: get('source_platform', 'platform').toLowerCase(),
      message: get('source_event_id', 'message_id'),
      subject: get('subject_person_id') || person,
      recipient: get('recipient_id', 'addressee_id'),
      run: get('consolidation_run_id', 'batch_id'),
    };
    if (info.subject !== person) return;
    return info;
  } catch {
    return;
  }
}
function sessionsOf(rows: Iterable<DataRow>) {
  const all = new Map<string, { parent: string; workspace: string; person: string; scope: string; held: boolean }>();
  for (const row of rows) {
    const id = str(row.session_id ?? row.id);
    if (!id) continue;
    all.set(id, {
      parent: str(row.parent_session_id),
      workspace: str(row.workspace ?? row.workspace_id),
      person: str(row.person_id),
      scope: str(row.privacy_scope),
      held: all.has(id) || disputedRow(row) || !!str(row.deleted_at),
    });
  }
  return (v: Origin) => {
    const lineage = new Set<string>();
    let id = v.session;
    while (id) {
      if (lineage.has(id) || lineage.size >= 64) return;
      const s = all.get(id);
      if (!s) {
        if (lineage.size || all.size) return;
        lineage.add(id);
        break;
      }
      if (s.held || (s.workspace && s.workspace !== v.workspace) || (s.scope && s.scope !== v.scope) || (s.person && s.person !== v.person))
        return;
      lineage.add(id);
      id = s.parent;
    }
    return lineage;
  };
}
function compatible(a: Origin, b: Origin, parents: Set<string>) {
  if (a.person !== b.person || a.scope !== b.scope || a.subject !== b.subject) return false;
  if (a.session !== b.session && !parents.has(b.session)) return false;
  return (['workspace', 'thread', 'room', 'platform', 'author'] as const).every((k) => a[k] === b[k]);
}
const assertionWords = (s: string) =>
  normalized(s)
    .split(' ')
    .filter(
      (w) =>
        w.length > 1 &&
        !/^(a|an|the|is|was|are|were|do|does|did|to|and|but|not|no|never|don|doesn|on|in|for|has|had|at|of|his|her|she|he|they|that|this|with|my|its)$/.test(
          w,
        ),
    )
    .map((w) => (w.length > 4 ? w.replace(/s$/, '') : w));
export function relationTo(claim: string, passage: string) {
  const neg = (s: string) =>
    /\b(no|never|not|cannot|isn't|doesn't|didn't|don't|stopped|formerly|without|dislike[sd]?)\b/i.test(s.replace(/[’]/g, "'"));
  if (/[“”"«»]|\b(?:said|says|claimed|reported|according to)\b/i.test(passage) || passage.includes('?') || /^\s*(?:>|[“”"])/.test(passage))
    return 'weak';
  const chunks = passage.split(/(?:[!?\n;]|\.\s+|,\s+|\b(?:but|however|whereas|although)\b)/i).filter((x) => x.trim());
  const tokens = (s: string) => assertionWords(s.replace(/\bdislike/gi, 'like')).filter((w) => !/\d/.test(w));
  const wanted = new Set(tokens(claim));
  if (wanted.size < 2) return 'weak';
  const nums = (v: string): string[] => v.match(/\b\d+(?:[.:/-]\d+)*\b/g) ?? [];
  const numbers = nums(claim);
  let status = 'weak';
  for (const part of chunks) {
    const terms = new Set(tokens(part));
    const aligned = [...wanted].every((w) => terms.has(w));
    if (!aligned) continue;
    if (/\b(maybe|might|perhaps|possibly|unclear|allegedly|rumor|rumour)\b/i.test(part) || part.includes('?')) continue;
    if (/\b(used to|previously|formerly|until|no longer|instead|changed from)\b/i.test(part)) return 'change';
    if (neg(part) !== neg(claim)) return 'opposes';
    if (numbers.length && nums(part).length && JSON.stringify(nums(part)) !== JSON.stringify(numbers)) return 'different value';
    if (within(normalized(part), normalized(claim)) && numbers.every((n) => nums(part).includes(n))) status = 'phrase';
    else if (status === 'weak') status = 'related';
  }
  return status;
}
export function reconcileQueues(old: Queue, current: Queue) {
  if (old.agent !== current.agent || old.profileKey !== current.profileKey) throw Error('Different companion');
  const a = new Map(old.items.map((x) => [x.ref, x])),
    seen = new Set<string>();
  const changes = current.items.map((x) => {
    if (seen.has(x.ref)) throw Error('Duplicate row');
    seen.add(x.ref);
    const before = a.get(x.ref);
    a.delete(x.ref);
    return { ref: x.ref, state: !before ? 'added' : hash(before) === hash(x) ? 'unchanged' : 'changed', reason: x.reason };
  });
  for (const x of a.values()) changes.push({ ref: x.ref, state: 'removed', reason: 'withdrawn' });
  return { agent: current.agent, previous: old.fingerprint, current: current.fingerprint, changes };
}
export interface ArchiveMap {
  database: string;
  agent: string;
  sessions: { id: string; parent?: string; workspace: string; person: string; scope: 'task_private'; revision: string }[];
  links: { ref: string; session: string; revision: string; events: string[]; ownerReviewed: boolean }[];
}
export function archivedContext(agent: string, source: string, plan?: ArchiveMap) {
  const sessions = new Map<string, DataRow>(),
    links = new Map<string, ArchiveMap['links'][number]>(),
    verified = new Set<string>();
  if (plan) {
    if (!source || source !== plan.database || agent !== plan.agent) throw Error('Foreign archive');
    for (const row of plan.sessions) {
      if (
        !row.id ||
        !row.workspace?.trim() ||
        !row.person ||
        row.scope !== 'task_private' ||
        sessions.has(row.id) ||
        !/^[a-f0-9]{64}$/.test(row.revision)
      )
        throw Error('Archive binding');
      sessions.set(row.id, {
        session_id: row.id,
        parent_session_id: row.parent,
        person_id: row.person,
        workspace: row.workspace,
        privacy_scope: row.scope,
      });
    }
    for (const row of plan.links) {
      if (
        !row.ref ||
        !sessions.has(row.session) ||
        row.ownerReviewed !== true ||
        links.has(row.ref) ||
        !row.events.length ||
        !row.events.every((x) => typeof x === 'string' && !!x) ||
        !/^[a-f0-9]{64}$/.test(row.revision)
      )
        throw Error('Missing archive review');
      links.set(row.ref, row);
    }
  }
  return { sessions, links, verified };
}
export function recoverIndex(
  db: DatabaseSync,
  agent: string,
  documents = new Map<string, string>(),
  now = Date.now(),
  manifest = '',
  archive = archivedContext(agent, ''),
  transport = new Map<string, Transport>(),
) {
  if (!/^[a-z0-9-]{4,40}$/.test(agent)) throw Error('Invalid agent');
  const graph = lineage(db, now),
    docs = documentsIndex(documents);
  const rows = (t: string) => dictionaryRows(db, t);
  const idFor = (p: unknown) => hash(agent, 'person', str(p));
  const directory = [...new Set([...rows('persons'), ...rows('people')].map((r) => idFor(graph.history.actor(r) || r.id)))];
  const references = new Map<string, Record<string, number>>();
  for (const [name, column] of [
    ['external_identities', 'accounts'],
    ['trust_ledger', 'trust'],
    ['subject_ownership_assertions', 'ownership'],
    ['relationship_corrections', 'corrections'],
  ]) {
    for (const row of rows(name)) {
      const pid = graph.history.actor(row) || row.owner_person_id;
      if (!pid) continue;
      const k = idFor(pid),
        counts = references.get(k) ?? {};
      counts[column] = (counts[column] ?? 0) + 1;
      references.set(k, counts);
    }
  }
  const rules = [...rows('subject_ownership_assertions')].map((r) => {
    let excluded: string[] = [];
    try {
      excluded = JSON.parse(str(r.excluded_person_ids_json) || '[]').map(idFor);
    } catch {
      throw Error('Malformed exclusions');
    }
    return { owner: idFor(r.owner_person_id), excluded };
  });
  const live = new Map<string, string>();
  for (const r of rows('memories')) if (!graph.check('memories', r).blocked) live.set(str(r.memory_id), str(r.content));
  const imports = new Map<string, { doc: string; index: number }>(),
    anchors = new Map<string, { ordinal: number; line: number }[]>(),
    dupes = new Set<string>();
  for (const r of rows('migration_imports')) {
    const id = str(r.memory_id);
    let path = '';
    try {
      path = str(JSON.parse(str(r.source_metadata_json)).source_path);
    } catch {
      continue;
    }
    const i = Number(str(r.source_key).match(/:(\d+)$/)?.[1]);
    if (!Number.isSafeInteger(i) || !path) continue;
    if (imports.has(id)) dupes.add(id);
    imports.set(id, { doc: path, index: i });
    const doc = docs.get(path),
      content = live.get(id);
    if (doc && content) {
      const match = span(doc, content);
      if (match.length === 1) {
        const list = anchors.get(path) ?? [];
        list.push({ ordinal: i, line: match[0] });
        anchors.set(path, list);
      }
    }
  }
  for (const list of anchors.values()) list.sort((a, b) => a.ordinal - b.ordinal);
  const registered = [...rows('sessions')],
    sessionIds = new Set(registered.map((r) => str(r.session_id ?? r.id)));
  const chain = sessionsOf([...registered, ...[...archive.sessions].filter(([key]) => !sessionIds.has(key)).map(([, s]) => s)]),
    duplicates = new Set<string>(),
    eventKeys = new Set<string>();
  const accounts = new Map<string, Set<string>>();
  for (const r of rows('external_identities')) {
    const platform = str(r.platform).toLowerCase(),
      external = str(r.external_id),
      pid = graph.history.actor(r);
    if (!platform || !external) continue;
    const k = hash(platform, external),
      set = accounts.get(k) ?? new Set<string>();
    set.add(str(r.status) === 'approved' && pid && graph.history.valid(pid) && !graph.check('external_identities', r).blocked ? pid : '');
    accounts.set(k, set);
  }
  const accountValid = (v: Origin) => {
    if (!v.author) return v.scope !== 'server_context';
    const ids = accounts.get(hash(v.platform, v.author));
    return ids ? ids.size === 1 && ids.has(v.person) : !v.platform && accounts.size === 0;
  };
  const events = new Map<
      string,
      { origin: Origin; person: string; scope: string; quote: string; at: number; until: number; key: string }
    >(),
    bySubject = new Map<string, string[]>();
  const roomSubjects = new Set<string>();
  for (const r of rows('raw_events')) {
    const who = graph.history.actor(r);
    if (who && !directory.includes(idFor(who))) {
      try {
        const m = JSON.parse(str(r.metadata_json) || '{}');
        if ((m.channel_id || m.room_id || r.room_id || r.channel_id) && !(m.author_id || r.author_id)) roomSubjects.add(who);
      } catch {
        roomSubjects.add(who);
      }
    }
    const key = str(r.event_id),
      person = graph.history.actor(r),
      scope = str(r.privacy_scope);
    if (!key || !person || !scope || graph.check('raw_events', r).blocked || str(r.is_derivative) === '1' || str(r.is_control) === '1')
      continue;
    if (
      /assistant|system|developer|bot|reflection|summary|control|derivative|outbound|tool|agent[_-]?(reply|message)/i.test(
        [r.event_type, r.kind, r.role, r.author_role, r.direction, r.source_type].map(str).join(' '),
      ) ||
      !['', 'normal', 'low', 'public', 'private', 'owner_private'].includes(str(r.sensitivity)) ||
      (scope === 'server_context' && ['private', 'owner_private'].includes(str(r.sensitivity)))
    )
      continue;
    if (eventKeys.has(key)) {
      duplicates.add(key);
      events.delete(key);
      continue;
    }
    eventKeys.add(key);
    let origin = originOf(r, agent, true);
    const receipt = transport.get(key);
    if (receipt) {
      const m = JSON.parse(str(r.metadata_json) || '{}');
      if (
        !m ||
        person !== receipt.person ||
        scope !== 'server_context' ||
        time(r) < receipt.from ||
        time(r) >= receipt.until ||
        str(m.platform_message_id) !== receipt.message ||
        str(m.account_id) !== receipt.account ||
        [m.role, m.author_role, r.role, r.author_role].some((x) => str(x) && !['user', 'human', 'owner'].includes(str(x).toLowerCase()))
      )
        throw Error('Changed event');
      origin = originOf({ ...r, role: str(r.role) || str(m.role) || str(m.author_role) || 'human' }, agent, true);
      if (!origin || origin.platform !== receipt.platform || origin.author !== receipt.author || origin.room !== receipt.room)
        throw Error('Conflicting speaker');
    }
    if (origin && origin.scope === 'task_private' && origin.session && !origin.workspace && archive.sessions.has(origin.session)) {
      origin = { ...origin, workspace: str(archive.sessions.get(origin.session)!.workspace) };
    }
    if (!origin || !chain(origin) || !accountValid(origin) || !time(r) || !graph.history.valid(person)) continue;
    if (
      (scope === 'task_private' && (!origin.workspace || !origin.session)) ||
      (scope === 'server_context' && (!origin.room || !origin.author))
    )
      continue;
    const quote = str(r.content);
    if (!quote || quote.length > 12000) continue;
    events.set(key, {
      origin,
      person,
      scope,
      quote,
      at: time(r),
      until: expiryOf(r),
      key: hash(agent, 'raw_event', key, person, scope, quote, origin),
    });
    const k = hash(person, scope),
      ids = bySubject.get(k) ?? [];
    ids.push(key);
    bySubject.set(k, ids);
  }
  for (const [k, list] of bySubject) {
    const ids = list.filter((i) => !duplicates.has(i));
    bySubject.set(k, ids);
    ids.sort((a, b) => events.get(a)!.at - events.get(b)!.at);
  }
  const items: Item[] = [],
    refs = new Set<string>();
  for (const r of rows('person_facts')) {
    const id = str(r.fact_id),
      source = str(r.source_memory_id),
      ref = hash(agent, 'person_fact', id);
    if (!id || refs.has(ref)) throw Error('Ambiguous fact');
    refs.add(ref);
    const person = graph.history.actor(r),
      subject = idFor(person),
      scope = str(r.privacy_scope),
      when = time(r),
      claim = str(r.content);
    const k = 'person_fact:' + id,
      trace = graph.check('person_facts', r);
    const category = !source
      ? 'blank'
      : live.has(source)
        ? 'direct'
        : imports.has(source)
          ? 'legacy'
          : /consolidat/i.test(source)
            ? 'consolidation'
            : 'marker';
    const item: Item = {
      sourceClass: !source ? 'absent' : live.has(source) ? 'direct' : graph.history.recovered.has(k) ? 'alternate' : 'missing',
      active: str(r.attribution_status) === 'active',
      critical: !!r.pinned || /commitment|safety|identity|deadline|obligation/i.test(str(r.category)),
      warnings: [],
      group: hash(agent, source || id, imports.get(source)?.doc),
      ref,
      subject,
      scope,
      category,
      claim: '',
      when,
      batch: hash(agent, person, scope, source, when || id),
      uses: Number(r.use_count) || 0,
      evidence: [],
      opposition: false,
      reason: 'unresolved',
    };
    items.push(item);
    const until = expiryOf(r);
    if (Number.isFinite(until)) item.until = until;
    if (
      graph.unresolved ||
      disputedRow(r) ||
      graph.history.expired(r) ||
      str(r.attribution_status) !== 'active' ||
      trace.links.some((p) => graph.revoked.has(p)) ||
      graph.revoked.has('memory:' + source)
    ) {
      item.reason = 'withdrawn';
      continue;
    }
    if (graph.revoked.has('relation:' + person)) {
      item.reason = 'withdrawn';
      continue;
    }
    if (!person || !directory.includes(subject) || !graph.history.consistent(r)) {
      item.aggregate = roomSubjects.has(person);
      item.reason = 'identity';
      continue;
    }
    if (
      !['owner_relationship', 'owner_private', 'owner', 'task_private', 'server_context'].includes(scope) ||
      !['', 'private', 'normal', 'low', 'public', 'owner_private'].includes(str(r.sensitivity)) ||
      (scope === 'server_context' && ['private', 'owner_private'].includes(str(r.sensitivity)))
    ) {
      item.reason = 'scope';
      continue;
    }
    if (graph.denied.has(k) || !graph.history.matches(claim, person) || !permitted(claim) || claim.length > 2000) {
      item.reason = 'excluded';
      continue;
    }
    let ids: string[] = [];
    try {
      const list = JSON.parse(str(r.evidence_event_ids_json) || '[]');
      if (!Array.isArray(list) || list.some((v) => !['string', 'number'].includes(typeof v) || !str(v))) throw Error();
      ids = [...new Set<string>(list.map(str))];
    } catch {
      item.reason = 'invalid';
      continue;
    }
    item.revision = hash(agent, id, claim, person, scope, when, source);
    // Archive-only assertions never substitute for an event or proof of authorship.
    item.assertion = {
      text: claim,
      source: hash(agent, source),
      kind: source === 'consolidation' ? 'consolidated assertion' : category,
      eventKeys: ids.map((i) => hash(agent, 'event', i)),
      updated: instant(r.updated_at) ?? 0,
      lastUsed: instant(r.last_used_at) ?? 0,
      ...(typeof r.confidence === 'number' ? { confidence: r.confidence } : {}),
      ...(r.reinforcement != null && Number.isFinite(Number(r.reinforcement)) ? { reinforcement: Number(r.reinforcement) } : {}),
    };
    const mapped = archive.links.get(ref);
    let origin = originOf(r, agent);
    if (mapped) {
      const entry = archive.sessions.get(mapped.session)!;
      if (
        !origin ||
        scope !== 'task_private' ||
        person !== entry.person_id ||
        (origin.session && origin.session !== mapped.session) ||
        (origin.workspace && origin.workspace !== entry.workspace) ||
        mapped.revision !== hash(agent, id, claim, person, scope, when, source) ||
        (ids.length && hash(ids) !== hash(mapped.events))
      )
        throw Error('Stale archive link');
      origin = { ...origin, workspace: str(entry.workspace), session: mapped.session };
      ids = mapped.events;
      archive.verified.add(ref);
      item.warnings.push('reviewed archival map');
    }
    const parents = origin && chain(origin);
    if (!origin || !parents || !accountValid(origin)) {
      if (!origin) item.warnings.push('conflicting metadata');
      else {
        if (!parents) item.warnings.push('session lineage');
        if (!accountValid(origin)) item.warnings.push('unverified author');
      }
      item.reason = 'binding';
      continue;
    }
    item.risk = Number(!!origin.author) + Number(scope === 'owner_relationship') + Number(!!r.pinned) * 3;
    if (scope === 'task_private' || scope === 'server_context') {
      const context = scope === 'task_private' ? origin.workspace : origin.room;
      if (!context || (scope === 'task_private' && !origin.session) || (scope === 'server_context' && !origin.author)) {
        item.reason = 'context';
        if (!context) item.warnings.push(scope === 'task_private' ? 'missing workspace' : 'missing room');
        if (scope === 'task_private' && !origin.session) item.warnings.push('missing session');
        continue;
      }
      item.context = context;
      if (scope === 'server_context') item.speaker = origin.author;
    }
    item.batch = hash(agent, person, scope, origin.session, origin.thread, origin.workspace, origin.room, origin.run || when || id);
    if (category === 'consolidation') item.group = hash(item.batch, ids.length ? ids : id);
    if (ids.some((i) => !events.has(i))) {
      item.reason = 'unavailable';
      continue;
    }
    if (ids.some((i) => events.get(i)!.scope !== scope)) {
      item.reason = 'scope';
      continue;
    }
    if (ids.some((i) => events.get(i)!.person !== person)) {
      item.reason = 'identity';
      continue;
    }
    if (ids.some((i) => !compatible(origin, events.get(i)!.origin, parents))) {
      item.reason = 'context';
      continue;
    }
    if (!trace.blocked && source && (live.has(source) || graph.history.recovered.has(k))) {
      item.claim = claim;
      item.reason = 'linked';
      continue;
    }
    if (trace.blocked && !graph.history.gaps.has(k)) {
      item.reason = 'withdrawn';
      continue;
    }
    if (ids.some((i) => when && events.get(i)!.at > when)) {
      item.reason = 'chronology';
      continue;
    }
    item.claim = claim;
    if (category === 'blank' || category === 'marker') item.warnings.push('no citation');
    if (!when) item.warnings.push('no timestamp');
    if (category === 'consolidation' && !ids.length) item.warnings.push('no events');
    const add = (
      quote: string,
      kind: string,
      key: string,
      limit = Infinity,
      position?: number,
      observed?: number,
      origin?: string,
      witness?: Origin,
      range?: number[],
    ) => {
      if (!permitted(quote) || !graph.history.matches(quote, person) || quote.length > 2000 || item.evidence.length >= 12) return;
      if (item.evidence.some((e) => normalized(e.quote) === normalized(quote))) {
        item.warnings.push('duplicate');
        return;
      }
      const relation = relationTo(claim, range ? quote.replace(/\n[ \t]+/g, ' ') : quote);
      if (['opposes', 'change', 'different value'].includes(relation)) {
        item.opposition = true;
        item.warnings.push(relation);
      }
      if (relation === 'weak') item.warnings.push('weak overlap');
      item.evidence.push({
        relation,
        range,
        ...(witness
          ? {
              witness: hash(agent, witness.author || witness.person),
              session: hash(agent, witness.session),
              recipient: witness.recipient ? hash(agent, witness.recipient) : undefined,
            }
          : {}),
        quote,
        kind,
        key,
        position,
        actor: subject,
        observed,
        origin,
        ...(Number.isFinite(limit) ? { until: limit } : {}),
      });
    };
    if (category === 'legacy') {
      const entry = imports.get(source)!;
      const doc = docs.get(entry.doc);
      if (!doc || dupes.has(source)) {
        item.reason = 'unavailable';
        continue;
      }
      const list = anchors.get(entry.doc) ?? [];
      const left = list.findLast((a) => a.ordinal < entry.index),
        right = list.find((a) => a.ordinal > entry.index);
      const hits = span(doc, claim),
        bounded = left && right ? hits.filter((i) => i > left.line && i < right.line) : [];
      if (!left || !right) item.warnings.push('missing neighbor');
      else if (left.line >= right.line) item.warnings.push('reversed anchors');
      else if (right.line - left.line !== right.ordinal - left.ordinal) item.warnings.push('shifted');
      const good =
        bounded.length === 1 &&
        list.filter((a) => a.ordinal === left?.ordinal).length === 1 &&
        list.filter((a) => a.ordinal === right?.ordinal).length === 1;
      for (const n of good ? bounded : hits.slice(0, 12))
        add(
          doc.lines[n],
          good ? 'bracketed' : 'text',
          hash(agent, doc.digest, n, doc.lines[n]),
          Infinity,
          n,
          undefined,
          doc.digest,
          undefined,
          doc.ranges[n],
        );
      item.reason =
        good && item.evidence.length === 1 && item.evidence[0].relation === 'phrase'
          ? 'anchored'
          : hits.length
            ? 'ambiguous'
            : 'unresolved';
    } else if (ids.length) {
      for (const i of ids) {
        const e = events.get(i)!;
        add(e.quote, 'explicit', e.key, e.until, undefined, e.at, undefined, e.origin);
      }
      item.reason =
        item.evidence.length !== ids.length
          ? 'unavailable'
          : item.evidence.every((e) => e.relation === 'phrase')
            ? 'explicit'
            : 'candidate';
    } else if (when && category === 'consolidation') {
      const all = bySubject.get(hash(person, scope)) ?? [];
      let lo = 0,
        hi = all.length;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (events.get(all[m])!.at <= when) lo = m + 1;
        else hi = m;
      }
      const words = new Set(
        normalized(claim)
          .split(' ')
          .filter((w) => w.length >= 4),
      );
      const ranked = [];
      for (let ix = lo - 1; ix >= Math.max(0, lo - (origin.session ? 2000 : 200)); ix--) {
        const e = events.get(all[ix])!;
        if (e.at < when - (origin.session ? 30 : 1) * 86400000) break;
        if (!compatible(origin, e.origin, parents)) continue;
        const score = [...new Set(normalized(e.quote).split(' '))].filter((w) => words.has(w)).length;
        if (score >= 2 || within(normalized(e.quote), normalized(claim))) ranked.push({ score, e });
      }
      for (const { e } of ranked.sort((a, b) => b.score - a.score).slice(0, 4))
        add(e.quote, 'nearby', e.key, e.until, undefined, e.at, undefined, e.origin);
      if (item.evidence.length) item.reason = 'candidate';
    }
    if (item.opposition) item.reason = 'conflict';
  }
  if (archive.verified.size !== archive.links.size) throw Error('Unmatched archive links');
  items.sort(
    (a, b) =>
      (b.risk ?? 0) - (a.risk ?? 0) ||
      b.uses - a.uses ||
      Number(b.opposition) - Number(a.opposition) ||
      b.warnings.length - a.warnings.length ||
      b.when - a.when ||
      a.ref.localeCompare(b.ref),
  );
  const counts: Record<string, number> = {};
  for (const x of items) counts[x.reason] = (counts[x.reason] ?? 0) + 1;
  const fingerprint = hash(
    'review77',
    agent,
    manifest,
    [...docs.values()].map((d) => d.digest),
    directory,
    rules,
    items,
  );
  return { agent, fingerprint, items, counts, directory, rules, references: Object.fromEntries(references) };
}
export interface Decision {
  agent: string;
  fingerprint: string;
  ref: string;
  at?: number;
  scale?: 'fraction' | 'percent' | 'unknown';
  action: 'report' | 'admit' | 'replace-task' | 'statement' | 'retain' | 'retire' | 'accept' | 'confirm' | 'defer' | 'reject' | 'undo';
  proof?: string;
  correction?: string;
  target?: string;
  ownershipReview?: string;
  context?: string;
  speaker?: string;
}
export function decide(q: Queue, decisions: Decision[], now = Date.now()) {
  const accepted = new Map<string, PrivateRecord>(),
    state = new Map<string, string>(),
    index = new Map(q.items.map((x) => [x.ref, x]));
  for (const d of decisions) {
    if (d.at !== undefined && (!Number.isSafeInteger(d.at) || d.at > now || d.at <= 0)) throw Error('Invalid decision time');
    const x = index.get(d.ref);
    if (!x || d.agent !== q.agent || d.fingerprint !== q.fingerprint) throw Error('Invalid review binding');
    if (d.action === 'undo') {
      state.delete(d.ref);
      accepted.delete(d.ref);
      continue;
    }
    if (state.has(d.ref)) throw Error('Undo earlier decision first');
    if (d.action === 'report') {
      if (
        !d.scale ||
        !d.at ||
        d.proof !== reportDecision(q, d.ref, d.at, d.scale).proof ||
        d.context ||
        d.speaker ||
        d.target ||
        d.correction ||
        now >= (x.until ?? Infinity)
      )
        throw Error('Invalid report decision');
      const score = calibrated(x, d.scale);
      accepted.set(x.ref, {
        id: hash(q.agent, q.fingerprint, x.ref, d.proof),
        recordKey: x.ref,
        source: q.fingerprint,
        subject: x.subject,
        scope: x.scope === 'owner_relationship' ? 'relationship' : 'owner',
        when: new Date(x.when).toISOString(),
        text: x.assertion!.text,
        category: 'historical-report',
        interpretation: 'reported',
        ...(score !== undefined ? { confidence: score } : {}),
        ...(x.until ? { expires: new Date(x.until).toISOString() } : {}),
        evidence: [x.ref, x.assertion!.source, ...x.assertion!.eventKeys, ...(x.reconstruction ? [x.reconstruction] : [])],
      });
      state.set(d.ref, d.action);
      continue;
    }
    if (d.action === 'replace-task' || d.action === 'admit') {
      const task = x.scope === 'task_private',
        room = x.scope === 'server_context',
        replacement = d.action === 'replace-task';
      const text = replacement ? str(d.correction) : x.claim;
      if (
        x.active === false ||
        !q.directory.includes(x.subject) ||
        !text.trim() ||
        !permitted(text) ||
        text.length > 2000 ||
        !d.at ||
        d.target ||
        d.proof ||
        x.aggregate ||
        now >= (x.until ?? Infinity) ||
        !['owner', 'owner_private', 'owner_relationship', 'server_context', 'task_private'].includes(x.scope) ||
        (replacement
          ? !task || x.reason !== 'context' || !!x.context || !!d.speaker
          : x.reason !== 'linked' || !x.when || !!d.correction || x.context !== d.context || x.speaker !== d.speaker) ||
        ((task || room) && (!d.context?.trim() || d.context.length > 500 || /[\x00-\x1f]/.test(d.context))) ||
        (room && !d.speaker?.trim())
      )
        throw Error('Unverified record admission');
      const id = hash(q.agent, q.fingerprint, x.ref, d.action, text, d.context, d.at);
      accepted.set(d.ref, {
        id,
        recordKey: x.ref,
        source: q.fingerprint,
        text,
        subject: x.subject,
        when: new Date(replacement ? d.at : x.when).toISOString(),
        category: replacement ? 'owner-confirmed' : 'reviewed',
        interpretation: 'reported',
        scope: task ? 'task' : room ? 'room' : x.scope === 'owner_relationship' ? 'relationship' : 'owner',
        ...(d.context ? { context: d.context } : {}),
        ...(room ? { speaker: d.speaker } : {}),
        ...(x.until ? { expires: new Date(x.until).toISOString() } : {}),
        ...(!replacement && x.assertion?.confidence !== undefined ? { confidence: x.assertion.confidence } : {}),
        evidence: replacement
          ? [hash(q.agent, 'owner', d.at, id)]
          : [x.ref, ...(x.assertion?.eventKeys ?? []), ...(x.reconstruction ? [x.reconstruction] : [])],
      });
      state.set(d.ref, d.action);
      continue;
    }
    if (d.action === 'statement') {
      const text = str(d.correction),
        at = d.at ?? now;
      if (
        !['context', 'binding', 'unavailable'].includes(x.reason) ||
        x.active === false ||
        !q.directory.includes(x.subject) ||
        !text ||
        text.length > 2000 ||
        !permitted(text) ||
        d.context ||
        d.speaker ||
        d.target ||
        d.proof ||
        !(now < (x.until ?? Infinity)) ||
        !Number.isSafeInteger(at) ||
        at <= 0 ||
        at > now
      )
        throw Error('Separate owner statement required');
      const id = hash(q.agent, q.fingerprint, d.ref, text, at, 'statement');
      accepted.set(d.ref, {
        id,
        text,
        when: new Date(at).toISOString(),
        scope: 'owner',
        category: 'owner-confirmed',
        interpretation: 'reported',
        subject: x.subject,
        recordKey: id,
        source: hash(q.agent, id, 'testimony'),
        evidence: [hash(q.agent, id, at)],
        ...(x.until ? { expires: new Date(x.until).toISOString() } : {}),
      });
      state.set(d.ref, d.action);
      continue;
    }
    if (d.action === 'defer' || d.action === 'retain' || d.action === 'retire' || d.action === 'reject') {
      state.set(d.ref, d.action);
      continue;
    }
    if (!['accept', 'confirm'].includes(d.action)) throw Error('Unknown decision');
    const testimony = d.action === 'confirm';
    const mapping = d.target && testimony && x.reason === 'identity' ? resolveIdentity(q, x.subject, d.target) : undefined;
    if (d.target && !mapping) throw Error('Cannot reassign a source');
    if (
      mapping &&
      (x.aggregate ||
        mapping.conflict ||
        digest(JSON.stringify(mapping)) !== d.ownershipReview ||
        !['owner_relationship', 'owner_private', 'owner'].includes(x.scope))
    )
      throw Error('Review identity impact');
    if (
      !mapping &&
      (!x.claim ||
        (x.opposition && !testimony) ||
        !['accept', 'confirm'].includes(d.action) ||
        !['anchored', 'explicit', 'candidate', 'unresolved', 'ambiguous', 'conflict'].includes(x.reason))
    )
      throw Error('Held evidence');
    const scoped = x.scope === 'server_context' || x.scope === 'task_private';
    if (
      scoped &&
      (x.context !== d.context ||
        (x.scope === 'server_context' && x.speaker !== d.speaker) ||
        !d.context?.trim() ||
        d.context.length > 500 ||
        (x.scope === 'server_context' && (!d.speaker?.trim() || d.speaker.length > 120)))
    )
      throw Error('Explicit context binding required');
    const text = testimony ? str(d.correction) : x.claim;
    if (!text || !permitted(text) || text.length > 2000) throw Error('Unsafe claim');
    if (
      !testimony &&
      (!x.when || !['anchored', 'explicit'].includes(x.reason) || !x.evidence.some((p) => p.key === d.proof && p.relation === 'phrase'))
    )
      throw Error('Require independent evidence');
    const limit = Math.min(x.until ?? Infinity, ...x.evidence.map((e) => e.until ?? Infinity));
    if (!(now < limit)) throw Error('Expired');
    const id = hash(q.agent, x.ref, d.action, text, d.target, d.context, d.speaker, q.fingerprint);
    const proof = testimony ? [hash(q.agent, 'owner', d.at ?? now, id)] : x.evidence.map((e) => e.key);
    accepted.set(d.ref, {
      id,
      text,
      subject: d.target ?? x.subject,
      category: testimony ? 'owner-confirmed' : 'reviewed',
      interpretation: 'reported',
      recordKey: x.ref,
      source: q.fingerprint,
      scope:
        x.scope === 'owner_relationship'
          ? 'relationship'
          : x.scope === 'server_context'
            ? 'room'
            : x.scope === 'task_private'
              ? 'task'
              : 'owner',
      ...(scoped ? { context: d.context } : {}),
      ...(x.scope === 'server_context' ? { speaker: d.speaker } : {}),
      evidence: proof,
      when: testimony ? new Date(d.at ?? now).toISOString() : x.when ? new Date(x.when).toISOString() : '',
      ...(Number.isFinite(limit) ? { expires: new Date(limit).toISOString() } : {}),
    });
    state.set(d.ref, d.action);
  }
  return {
    records: [...accepted.values()],
    pending: q.items.filter((x) => x.reason !== 'linked' && ['defer', undefined].includes(state.get(x.ref))).length,
    decisions: [...state],
  };
}
export function resolveIdentity(q: Queue, from: string, to: string) {
  if (!q.directory.includes(to) || !from || from === to) throw Error('Unknown target');
  const impacted = q.items.filter((x) => x.subject === from),
    affected = q.rules.filter((r) => r.owner === from || r.excluded.includes(from));
  const conflict = affected.some((r) => r.owner === to || r.excluded.includes(to));
  if (!impacted.length && !affected.length) throw Error('Unknown subject');
  return {
    fingerprint: q.fingerprint,
    from,
    to,
    bindings: q.references[from] ?? {},
    facts: impacted.map((x) => x.ref),
    ownership: affected.length,
    conflict,
    requiresIndependentReview: true,
  };
}
export interface Snapshot {
  installation?: string;
  sources?: Input[];
  bindings?: Binding[];
  transport?: Transport[];
  archive?: ArchiveMap;
  agent: string;
  database: string;
  documents: { name: string; source: string; hash: string }[];
  zone: string;
  profile: string;
}
export function readSnapshot(root: string, s: Snapshot) {
  if (!s.profile || !lstatSync(root).isDirectory() || existsSync(join(root, 'profiles')) || existsSync(join(root, '.profiles')))
    throw Error('Select one profile');
  new Intl.DateTimeFormat('en', { timeZone: s.zone }).format(0);
  const file = (name: string, pattern: RegExp) => {
    if (!pattern.test(name) || /backup|secret|token|credential|password/i.test(name)) throw Error('Unapproved source');
    const path = join(root, name),
      st = lstatSync(path);
    if (!st.isFile() || st.nlink !== 1) throw Error('Unsafe source');
    return path;
  };
  if (!s.zone || !s.profile.trim() || s.documents.length > 1000) throw Error('Invalid manifest');
  const path = file(s.database, /^[\w-]+\.(?:db|sqlite|sqlite3)$/);
  const stable = () => {
    if (['-wal', '-shm', '-journal'].some((e) => existsSync(path + e))) throw Error('Use frozen source');
    return hashFile(path);
  };
  const before = stable(),
    docs = new Map<string, string>();
  for (const d of s.documents) {
    const md = file(d.name, /^[\w-]+\.md$/i);
    if (docs.has(d.source) || lstatSync(md).size > 33554432 || hashFile(md) !== d.hash) throw Error('Changed document');
    const body = readFileSync(md);
    if (digest(body) !== d.hash) throw Error('Changed document');
    docs.set(d.source, body.toString('utf8'));
  }
  const selected = selectedSources(root, s, before);
  const db = readonlyDB(path);
  try {
    selected.compare(db);
    const schema = digest(JSON.stringify(db.prepare('select name,sql from sqlite_schema order by name').all()));
    const version = db.prepare('pragma user_version').get()?.user_version;
    const clock = Date.now();
    const q = {
      ...recoverIndex(
        db,
        s.agent,
        docs,
        clock,
        hash(before, s),
        archivedContext(s.agent, before, s.archive ?? selected.map),
        selected.verified,
      ),
      profileKey: selected.profileKey,
      inputs: selected.reports,
      manifest: { clock, schema, version, zone: s.zone, database: before, profile: digest(s.profile) },
    };
    for (const d of s.documents) if (hashFile(file(d.name, /^[\w-]+\.md$/i)) !== d.hash) throw Error('Changed document');
    selected.verify();
    if (stable() !== before) throw Error('Changed snapshot');
    return q;
  } finally {
    db.close();
  }
}
