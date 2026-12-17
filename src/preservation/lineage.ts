import type { DatabaseSync } from 'node:sqlite';

import { historyAudit, disposition } from './history.ts';

type Row = Record<string, unknown>;
const objectKey: Record<string, string> = {
  person_snapshots: 'person_snapshot',
  lived_day_summaries: 'day_summary',
  working_memory_slots: 'workspace_slot',
  memories: 'memory',
  person_facts: 'person_fact',
  raw_events: 'raw_event',
  lived_events: 'lived_event',
  autobiographical_episodes: 'episode',
  messages: 'message',
  facts: 'fact',
  beliefs: 'belief',
  persons: 'person',
  pinned_owner_truths: 'truth',
};
const keys: Record<string, string[]> = {
  person_snapshot: ['snapshot_id', 'id'],
  day_summary: ['summary_id', 'id', 'local_day'],
  workspace_slot: ['slot_id', 'slot_key', 'id'],
  memory: ['memory_id', 'id'],
  person_fact: ['fact_id', 'id'],
  raw_event: ['event_id', 'id'],
  lived_event: ['event_id', 'id'],
  episode: ['episode_id', 'id'],
  message: ['message_id', 'id'],
  fact: ['fact_id', 'id'],
  belief: ['belief_id', 'id'],
  person: ['person_id', 'id'],
  truth: ['truth_id', 'id'],
};
const id = (s: unknown) => (typeof s === 'bigint' || typeof s === 'number' || typeof s === 'string' ? String(s).trim() : '');
function ids(r: Row, columns: string[]) {
  return columns.flatMap((c) => (id(r[c]) ? [id(r[c])] : []));
}
function origins(r: Row) {
  const sources = ids(r, ['source_memory_id', 'original_memory_id']).map((v) => 'memory:' + v);
  for (const k of ['source_event_id']) if (id(r[k])) sources.push('raw_event:' + id(r[k]), 'lived_event:' + id(r[k]));
  for (const k of ['evidence_event_ids_json', 'source_event_ids_json']) {
    if (!r[k]) continue;
    try {
      const list = JSON.parse(String(r[k]));
      if (!Array.isArray(list) || list.some((v) => !id(v))) return null;
      for (const v of list) sources.push('raw_event:' + id(v), 'lived_event:' + id(v));
    } catch {
      return null;
    }
  }
  return sources;
}
export function disputedRow(r: Row) {
  return (
    /quarantin|reject|withdraw|retract|revok|tombstone|invalid|supersed|deleted|disput|forgotten|misattribut/i.test(
      [r.attribution_status, r.disposition, r.status, r.stage, r.state].join(' '),
    ) ||
    [
      'quarantined',
      'is_quarantined',
      'retracted_at',
      'deleted_at',
      'withdrawn_at',
      'revoked_at',
      'forgotten_at',
      'superseded_by',
      'replaced_by',
      'is_deleted',
      'deleted',
      'revoked',
      'superseded',
      'forgotten',
      'withdrawn',
      'contradicted',
      'corrected_by',
      'compacted',
    ].some((k) => !['', '0', 'false', 'no'].includes(id(r[k]).toLowerCase())) ||
    ['false', '0'].includes(id(r.owner_visible).toLowerCase()) ||
    ['true', '1'].includes(id(r.is_control).toLowerCase()) ||
    /medical|health|confidential|restricted|secret/i.test([r.category, r.sensitivity].join(' ')) ||
    ['false', '0'].includes(id(r.active).toLowerCase()) ||
    !['', 'none', 'clear'].includes(id(r.contradiction_state).toLowerCase())
  );
}
export function lineage(db: DatabaseSync, now = Date.now()) {
  const revoked = new Set<string>(),
    edges = new Map<string, string[]>(),
    successors = new Map<string, string>();
  const names = new Set(
    db
      .prepare('pragma table_list')
      .all()
      .filter((r) => r.type === 'table' && r.schema === 'main')
      .map((r) => String(r.name)),
  );
  const read = (table: string, cols: string[]) => {
    const available = new Set(
      db
        .prepare('pragma table_info("' + table + '")')
        .all()
        .map((c) => String(c.name)),
    );
    const selected = cols.filter((c) => available.has(c));
    if (!selected.length) {
      if (!Object.hasOwn(objectKey, table) && db.prepare('select 1 from "' + table + '" limit 1').get()) unresolved++;
      return [];
    }
    const stmt = db.prepare('select ' + selected.map((c) => '"' + c + '"').join(',') + ' from "' + table + '"');
    stmt.setReadBigInts(true);
    return stmt.iterate();
  };
  const history = historyAudit(db, now);
  let unresolved = history.report.ownership.invalid + history.report.unresolved;
  for (const k of history.blocked) revoked.add(k);
  for (const [child, parents] of history.parents)
    for (const k of parents) {
      if (!edges.has(k)) edges.set(k, []);
      edges.get(k)!.push(child);
    }
  if (names.has('roadmap_invalidation_jobs')) {
    for (const row of read('roadmap_invalidation_jobs', ['state'])) if (id(row.state).toLowerCase() !== 'complete') unresolved++;
  }
  for (const table of [
    'attribution_quarantine',
    'attribution_corrections',
    'memory_corrections',
    'relationship_corrections',
    'episode_revisions',
    'belief_audit',
  ]) {
    if (!names.has(table)) continue;
    for (const row of read(table, [
      'object_type',
      'object_id',
      'target_id',
      'memory_id',
      'target_memory_id',
      'original_memory_id',
      'replacement_memory_id',
      'fact_id',
      'episode_id',
      'belief_id',
      'person_id',
      'action',
      'disposition',
      'status',
    ])) {
      if (table === 'relationship_corrections' && id(row.person_id)) {
        revoked.add('relation:' + id(row.person_id));
        continue;
      }
      const type = id(row.object_type).toLowerCase();
      const kind = table.startsWith('attribution_')
        ? Object.hasOwn(objectKey, type)
          ? objectKey[type]
          : type
        : table === 'memory_corrections'
          ? 'memory'
          : table === 'relationship_corrections'
            ? 'person_fact'
            : table === 'episode_revisions'
              ? 'episode'
              : 'belief';
      const targets = ids(row, [
        'object_id',
        'target_id',
        'target_memory_id',
        'original_memory_id',
        ...(Object.hasOwn(keys, kind) ? keys[kind].slice(0, 1) : []),
      ]);
      if (!Object.hasOwn(keys, kind) || !targets.length) {
        unresolved++;
        continue;
      }
      for (const v of targets) {
        revoked.add(kind + ':' + v);
        if (id(row.replacement_memory_id)) successors.set(kind + ':' + v, 'memory:' + id(row.replacement_memory_id));
      }
    }
  }
  for (const [table, kind] of Object.entries(objectKey)) {
    if (!names.has(table)) continue;
    for (const r of read(
      table,
      Array.from(
        new Set([
          ...keys[kind],
          'person_id',
          'source_memory_id',
          'original_memory_id',
          'expires_at',
          'retention_until',
          'canonical_person_id',
          'subject_person_id',
          'source_event_id',
          'evidence_event_ids_json',
          'source_event_ids_json',
          'category',
          'sensitivity',
          'owner_visible',
          'is_control',
          'attribution_status',
          'status',
          'stage',
          'state',
          'disposition',
          'compacted',
          'active',
          'contradiction_state',
          'is_deleted',
          'deleted',
          'deleted_at',
          'superseded',
          'superseded_by',
          'replaced_by',
          'revoked',
          'revoked_at',
          'withdrawn_at',
          'forgotten_at',
          'quarantined',
          'is_quarantined',
          'corrected_by',
          'retracted_at',
        ]),
      ),
    )) {
      const v = ids(r, keys[kind])[0];
      if (!v) continue;
      const key = kind + ':' + v;
      if (!history.consistent(r) || history.expired(r) || disputedRow(r) || revoked.has('relation:' + id(r.person_id))) revoked.add(key);
      const parents = origins(r);
      if (!parents) revoked.add(key);
      for (const k of parents ?? []) {
        if (!edges.has(k)) edges.set(k, []);
        edges.get(k)!.push(key);
      }
    }
  }
  for (const key of revoked) for (const child of edges.get(key) ?? []) revoked.add(child);
  // Separate an absent source from a withdrawal. A review can never override a withdrawal.
  const denied = new Set(revoked);
  for (const key of history.gaps) revoked.add(key);
  for (const key of revoked) for (const child of edges.get(key) ?? []) revoked.add(child);
  history.report.reconciled = [...history.recovered].filter((k) => history.active.has(k) && !revoked.has(k)).length;
  history.report.facts.recovered = [...history.recovered].filter((k) => !revoked.has(k)).length;
  return {
    history,
    denied,
    unresolved,
    successors,
    revoked,
    check(table: string, r: Row) {
      const kind = Object.hasOwn(objectKey, table) ? objectKey[table] : undefined;
      const value = kind ? ids(r, keys[kind])[0] : '';
      const token = disposition(table) === 'review' ? history.enrich(table, r).token : '';
      const key = value ? kind + ':' + value : token;
      const original = origins(r);
      const links =
        original === null
          ? null
          : [
              ...new Set([
                ...original.filter((x) => !(history.recovered.has(key) && x.startsWith('memory:'))),
                ...(history.parents.get(key) ?? []),
              ]),
            ];
      return {
        key,
        links: links ?? [],
        blocked:
          disputedRow(r) ||
          !history.consistent(r) ||
          history.expired(r) ||
          (key !== '' && revoked.has(key)) ||
          (table === 'person_facts' && !history.valid(history.actor(r))) ||
          (table === 'external_identities' &&
            (!history.valid(history.actor(r)) ||
              history.ambiguous.has(JSON.stringify([id(r.platform).toLowerCase(), id(r.external_id)])))) ||
          revoked.has('relation:' + id(r.person_id)) ||
          links === null ||
          !!links?.some((k) => revoked.has(k)) ||
          (!!value && revoked.has(kind + ':' + value)),
      };
    },
  };
}
