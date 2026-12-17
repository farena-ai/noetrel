import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { readFileSync, lstatSync, existsSync } from 'node:fs';
import { lineage, disputedRow } from './lineage.ts';
import { instant } from './history.ts';
import { digest, readonlyDB, hashFile } from './vault.ts';
import { permitted } from './catalog.ts';
import type { PrivateRecord } from './records.ts';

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
  actor?: string;
  origin?: string;
  observed?: number;
  key: string;
  quote: string;
  kind: string;
  position?: number;
  until?: number;
};
type Item = {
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
interface Queue {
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
  const idx = new Map<string, { lines: string[]; words: Map<string, number[]>; digest: string }>();
  for (const [path, raw] of docs) {
    const lines = raw.split(/\r?\n/).filter((l) => l.trim() && !l.trimStart().startsWith('#'));
    const words = new Map<string, number[]>();
    lines.forEach((l, i) => {
      for (const w of new Set(normalized(l).split(' '))) {
        const list = words.get(w) ?? [];
        list.push(i);
        words.set(w, list);
      }
    });
    idx.set(path, { lines, words, digest: digest(raw) });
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
function opposite(a: string, b: string) {
  const neg = /\b(no|never|not|cannot|isn't|don't|stopped|formerly|without|dislike)\b/i;
  return neg.test(a) !== neg.test(b);
}
export function recoverIndex(db: DatabaseSync, agent: string, documents = new Map<string, string>(), now = Date.now(), manifest = '') {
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
  const events = new Map<string, { person: string; scope: string; quote: string; at: number; until: number; key: string }>(),
    bySubject = new Map<string, string[]>();
  for (const r of rows('raw_events')) {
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
    const quote = str(r.content);
    if (!quote || quote.length > 12000) continue;
    events.set(key, { person, scope, quote, at: time(r), until: expiryOf(r), key: hash(agent, 'raw_event', key, person, scope, quote) });
    const k = hash(person, scope),
      ids = bySubject.get(k) ?? [];
    ids.push(key);
    bySubject.set(k, ids);
  }
  for (const ids of bySubject.values()) ids.sort((a, b) => events.get(a)!.at - events.get(b)!.at);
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
      warnings: [],
      group: hash(agent, source || id, imports.get(source)?.doc),
      ref,
      subject,
      scope,
      category,
      claim: '',
      when,
      batch: hash(agent, person, scope, when || id),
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
    if (!trace.blocked && source && (live.has(source) || graph.history.recovered.has(k))) {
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
    const add = (quote: string, kind: string, key: string, limit = Infinity, position?: number, observed?: number, origin?: string) => {
      if (!permitted(quote) || !graph.history.matches(quote, person) || quote.length > 2000 || item.evidence.length >= 12) return;
      if (item.evidence.some((e) => normalized(e.quote) === normalized(quote))) {
        item.warnings.push('duplicate');
        return;
      }
      const dates = (v: string): string[] => v.match(/\b(?:19|20)\d\d(?:-\d\d-\d\d)?\b/g) ?? [];
      const a = dates(claim),
        b = dates(quote);
      if (opposite(claim, quote) || (a.length && b.length && a.some((date) => !b.includes(date)))) {
        item.opposition = true;
        item.warnings.push('possible contradiction');
      }
      item.evidence.push({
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
      const good = bounded.length === 1;
      for (const n of good ? bounded : hits.slice(0, 12))
        add(doc.lines[n], good ? 'bracketed' : 'text', hash(agent, doc.digest, n, doc.lines[n]), Infinity, n, undefined, doc.digest);
      item.reason = good && item.evidence.length === 1 ? 'anchored' : hits.length ? 'ambiguous' : 'unresolved';
    } else if (ids.length) {
      for (const i of ids) {
        const e = events.get(i)!;
        add(e.quote, 'explicit', e.key, e.until, undefined, e.at);
      }
      item.reason = item.evidence.length === ids.length ? 'explicit' : 'unavailable';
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
      for (let ix = lo - 1; ix >= Math.max(0, lo - 200); ix--) {
        const e = events.get(all[ix])!;
        if (e.at < when - 86400000) break;
        const score = [...new Set(normalized(e.quote).split(' '))].filter((w) => words.has(w)).length;
        if (score >= 2 || within(normalized(e.quote), normalized(claim))) ranked.push({ score, e });
      }
      for (const { e } of ranked.sort((a, b) => b.score - a.score).slice(0, 4)) add(e.quote, 'nearby', e.key, e.until, undefined, e.at);
      if (item.evidence.length) item.reason = 'candidate';
    }
    if (item.opposition) item.reason = 'conflict';
  }
  items.sort(
    (a, b) =>
      b.uses - a.uses ||
      Number(b.opposition) - Number(a.opposition) ||
      b.warnings.length - a.warnings.length ||
      b.when - a.when ||
      a.ref.localeCompare(b.ref),
  );
  const counts: Record<string, number> = {};
  for (const x of items) counts[x.reason] = (counts[x.reason] ?? 0) + 1;
  const fingerprint = hash(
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
  action: 'accept' | 'confirm' | 'defer' | 'reject' | 'undo';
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
    const x = index.get(d.ref);
    if (!x || d.agent !== q.agent || d.fingerprint !== q.fingerprint) throw Error('Invalid review binding');
    if (d.action === 'undo') {
      state.delete(d.ref);
      accepted.delete(d.ref);
      continue;
    }
    if (state.has(d.ref)) throw Error('Undo earlier decision first');
    if (d.action === 'defer' || d.action === 'reject') {
      state.set(d.ref, d.action);
      continue;
    }
    const testimony = d.action === 'confirm';
    const mapping = d.target && testimony && x.reason === 'identity' ? resolveIdentity(q, x.subject, d.target) : undefined;
    if (d.target && !mapping) throw Error('Cannot reassign a source');
    if (
      mapping &&
      (mapping.conflict ||
        digest(JSON.stringify(mapping)) !== d.ownershipReview ||
        !['owner_relationship', 'owner_private', 'owner'].includes(x.scope))
    )
      throw Error('Review identity impact');
    if (
      !mapping &&
      (!x.claim ||
        x.opposition ||
        !['accept', 'confirm'].includes(d.action) ||
        !['anchored', 'explicit', 'candidate', 'unresolved', 'ambiguous'].includes(x.reason))
    )
      throw Error('Held evidence');
    const scoped = x.scope === 'server_context' || x.scope === 'task_private';
    if (
      scoped &&
      (!d.context?.trim() || d.context.length > 500 || (x.scope === 'server_context' && (!d.speaker?.trim() || d.speaker.length > 120)))
    )
      throw Error('Explicit context binding required');
    const text = testimony ? str(d.correction) : x.claim;
    if (!text || !permitted(text) || text.length > 2000) throw Error('Unsafe claim');
    if (!testimony && (!x.when || !['anchored', 'explicit'].includes(x.reason) || !x.evidence.some((p) => p.key === d.proof)))
      throw Error('Require independent evidence');
    const limit = Math.min(x.until ?? Infinity, ...x.evidence.map((e) => e.until ?? Infinity));
    if (!(now < limit)) throw Error('Expired');
    const id = hash(q.agent, x.ref, d.action, text, d.target, d.context, d.speaker, q.fingerprint);
    const proof = testimony ? [hash(q.agent, 'owner', now, id)] : x.evidence.map((e) => e.key);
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
      when: testimony ? new Date(now).toISOString() : x.when ? new Date(x.when).toISOString() : '',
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
  const db = readonlyDB(path);
  try {
    const schema = digest(JSON.stringify(db.prepare('select name,sql from sqlite_schema order by name').all()));
    const version = db.prepare('pragma user_version').get()?.user_version;
    const clock = Date.now();
    const q = {
      ...recoverIndex(db, s.agent, docs, clock, hash(before, s)),
      manifest: { clock, schema, version, zone: s.zone, database: before, profile: digest(s.profile) },
    };
    for (const d of s.documents) if (hashFile(file(d.name, /^[\w-]+\.md$/i)) !== d.hash) throw Error('Changed document');
    if (stable() !== before) throw Error('Changed snapshot');
    return q;
  } finally {
    db.close();
  }
}
