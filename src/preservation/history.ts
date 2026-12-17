import type { DatabaseSync } from 'node:sqlite';

type Data = Record<string, unknown>;
const modes = {
  provenance:
    'migration_imports b3_memory_evidence b3_memory_candidates b3_memory_decisions roadmap_dependencies roadmap_objects roadmap_invalidation_jobs roadmap_provenance_operations roadmap_provenance_generation subject_ownership_assertions roadmap_developmental_sources roadmap_epistemic_sources roadmap_temporal_sources roadmap_experience_sources roadmap_experience_members',
  review:
    'roadmap_experience_bundles roadmap_temporal_transitions roadmap_epistemic_revisions person_hypotheses b4_appraisals b4_motivations roadmap_mood_contributions roadmap_world_observations roadmap_expectations roadmap_novelty b5_intentions b5_open_loops roadmap_curiosity_plans',
  suspend:
    'roadmap_communication_intents roadmap_runtime_pending roadmap_proactive_triggers autonomy_approvals society_agent_endpoints society_agents b5_plans roadmap_curiosity_admissions',
  capability: 'roadmap_capability_revisions roadmap_native_tool_receipts',
  audit:
    'roadmap_world_sources context_compositions knowledge_answer_audits social_recall_audits b4_decision_traces b5_decisions choice_audit denied_access_attempts longitudinal_evaluations action_scores audit_log autonomy_log b3_lifecycle_audit b3_session_semantics b4_telemetry b5_outcomes b5_reviews b5_telemetry causal_observations causal_predictions cognition_evaluations curations executive_candidates interest_affinity_history lived_recall_audits migration_v2_log model_benchmarks roadmap_cognition_attempts roadmap_cognition_receipts roadmap_information_decisions roadmap_mood_cursor roadmap_proactive_cursors roadmap_project_cursors roadmap_projection_revisions roadmap_temporal_cursors schema_meta',
};
const policies = new Map(Object.entries(modes).flatMap(([mode, names]) => names.split(' ').map((n) => [n, mode] as const)));
export const disposition = (table: string) => policies.get(table) ?? (/^[a-z0-9]+_roadmap_schema$/.test(table) ? 'audit' : 'unknown');
const val = (v: unknown) => (['bigint', 'number', 'string'].includes(typeof v) ? String(v).trim() : '');
const fold = (v: unknown) =>
  val(v)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const actor = (r: Data) => val(r.person_id) || val(r.canonical_person_id) || val(r.subject_person_id);
export function instant(v: unknown): number | undefined {
  const s = val(v);
  if (!s) return;
  const n = /^\d+(\.\d+)?$/.test(s)
    ? Number(s) * (Number(s) < 1e11 ? 1000 : 1)
    : /^\d{4}-\d\d-\d\d(?:T.*(?:Z|[+-]\d\d:?\d\d))?$/.test(s)
      ? Date.parse(s)
      : NaN;
  return Number.isFinite(n) && n <= 8640000000000000 ? n : NaN;
}
export function historyDecision(t: string, r: Data, now: number): { reason: string; kind?: string; until?: number } {
  const expires = instant(r.expires_at),
    retention = instant(r.retention_until);
  if (retention !== undefined && !(retention > now)) return { reason: 'retention' };
  if (expires !== undefined && !(expires > now)) return { reason: 'stale' };
  const state = val(r.status || r.state).toLowerCase();
  if (/^(?:superseded|retired|withdrawn|rejected|invalidated|expired|suppressed|resolved|cancelled|delivered|failed|blocked)$/.test(state))
    return { reason: 'retired' };
  if (t === 'roadmap_native_tool_receipts' && state === 'unknown') return { reason: 'uncertain' };
  if (t === 'knowledge_answer_audits' && (Number(r.needs_review) || Number(r.high_stakes))) return { reason: 'verify' };
  if (disposition(t) !== 'review') return { reason: disposition(t) === 'suspend' ? 'suspended' : disposition(t) };
  const mode = val(r.mode || r.kind).toLowerCase();
  const kind = (
    {
      person_hypotheses: 'hypothesis',
      roadmap_epistemic_revisions: mode === 'belief' ? 'belief' : /hypothetical|counterfactual/.test(mode) ? 'hypothetical' : 'hypothesis',
      roadmap_experience_bundles: 'observed',
      roadmap_temporal_transitions: 'transition',
      b4_appraisals: 'appraisal',
      b4_motivations: 'motivation',
      roadmap_mood_contributions: 'mood',
      roadmap_world_observations: 'observation',
      roadmap_expectations: 'prediction',
      roadmap_novelty: 'novelty',
      b5_intentions: 'intention',
      b5_open_loops: 'open-loop',
      roadmap_curiosity_plans: 'curiosity',
    } as Record<string, string>
  )[t];
  if (
    (['hypothesis', 'hypothetical', 'belief', 'motivation', 'intention', 'open-loop', 'curiosity'].includes(kind) &&
      !['active', 'waiting', 'admitted', 'open'].includes(state)) ||
    (kind === 'observation' && (expires === undefined || retention === undefined || r.object_kind === 'native_tool'))
  )
    return { reason: 'audit' };
  const until = Math.min(expires ?? Infinity, retention ?? Infinity);
  return { reason: 'review', kind, ...(Number.isFinite(until) ? { until } : {}) };
}

// Never turn serialized tool payloads, proposed sends, arbitrary JSON or media paths into instructions.
export function narrative(t: string, r: Data): string {
  const data: Data = {};
  for (const k of [
    'summary',
    'hypothesis',
    'field_name',
    'entity_kind',
    'before_value',
    'after_value',
    'object_kind',
    'property_name',
    'kind',
    'mode',
    'reason',
    'priority_class',
    'status',
    'media_kind',
  ]) {
    const s = val(r[k]);
    if (s && s.length <= 480) data[k] = s;
  }
  for (const key of [
    'result_json',
    'motivation_json',
    'dimensions_json',
    'details_json',
    'intention_json',
    'loop_json',
    'value_json',
    'factors_json',
    'evidence_json',
  ]) {
    if (!val(r[key])) continue;
    try {
      const parsed = JSON.parse(val(r[key]));
      for (const k of [
        'summary',
        'description',
        'statement',
        'emotion',
        'valence',
        'arousal',
        'energy',
        'confidence',
        'outcome',
        'goal',
        'reason',
        'title',
        'value',
        'direction',
        'interest',
        'question',
        'change',
        'impact',
        'label',
      ]) {
        const v = val(parsed?.[k]);
        if (v && v.length <= 480) data[k] = v;
      }
    } catch {
      return '';
    }
  }
  return Object.keys(data).length ? JSON.stringify(data) : '';
}

export function historyAudit(db: DatabaseSync, now = Date.now()) {
  const names = new Set(
    db
      .prepare("select name from pragma_table_list where schema='main' and type='table'")
      .all()
      .map((x) => String(x.name)),
  );
  const columns = (t: string) =>
    new Set(
      db
        .prepare('select name from pragma_table_info(?)')
        .all(t)
        .map((x) => String(x.name)),
    );
  function* read(t: string, fields: string): Generator<Data> {
    if (!names.has(t)) return;
    const available = columns(t),
      selected = fields.split(' ').filter((k) => available.has(k));
    if (!selected.length) return;
    const stmt = db.prepare('select ' + selected.map((k) => '"' + k + '"').join(',') + ' from "' + t + '"');
    stmt.setReadBigInts(true);
    yield* stmt.iterate();
  }
  const report = {
    capabilities: { current: 0, withdrawn: 0, positive: 0, unverified: 0, conflicts: 0 },
    activeGaps: 0,
    reconciled: 0,
    facts: { legacy: 0, consolidated: 0, missing: 0, recovered: 0, unbound: 0, excluded: 0 },
    ownership: { rules: 0, unbound: 0, invalid: 0 },
    dependencies: 0,
    conflicts: 0,
    unresolved: 0,
    aliases: 0,
    ambiguous: 0,
    disposition: Object.create(null) as Record<string, { policy: string; rows: number; reasons: Record<string, number> }>,
  };
  const people = new Set<string>(),
    ambiguous = new Set<string>(),
    aliases = new Map<string, string>();
  for (const t of ['persons', 'people'])
    for (const r of read(t, 'person_id id canonical_person_id')) {
      const id = actor(r) || val(r.id);
      if (id) people.add(id);
    }
  const consistent = (r: Data) => new Set([r.person_id, r.canonical_person_id, r.subject_person_id].map(val).filter(Boolean)).size <= 1;
  const valid = (id: string) => !!id && (!(names.has('persons') || names.has('people')) || people.has(id));
  for (const r of read('external_identities', 'person_id platform external_id status revoked_at active')) {
    if (
      val(r.status) !== 'approved' ||
      !valid(actor(r)) ||
      val(r.revoked_at) ||
      ['0', 'false'].includes(val(r.active)) ||
      !val(r.platform) ||
      !val(r.external_id)
    )
      continue;
    const key = JSON.stringify([val(r.platform).toLowerCase(), val(r.external_id)]);
    if (aliases.has(key) && aliases.get(key) !== actor(r)) ambiguous.add(key);
    aliases.set(key, actor(r));
  }
  report.aliases = aliases.size - ambiguous.size;
  report.ambiguous = ambiguous.size;
  const rules = new Map<string, { owner: string; exclude: Set<string> }>();
  for (const r of read('subject_ownership_assertions', 'normalized_topic topic owner_person_id excluded_person_ids_json')) {
    const topic = fold(r.normalized_topic || r.topic),
      owner = val(r.owner_person_id);
    try {
      const ids = JSON.parse(val(r.excluded_person_ids_json) || '[]');
      if (!topic || !owner || !Array.isArray(ids) || ids.some((v) => !val(v) || val(v) === owner)) throw Error();
      if (!valid(owner) || ids.some((v) => !valid(val(v)))) report.ownership.unbound++;
      const prior = rules.get(topic);
      if (prior && prior.owner !== owner) throw Error();
      rules.set(topic, { owner, exclude: new Set([...(prior?.exclude ?? []), ...ids.map(val)]) });
    } catch {
      report.ownership.invalid++;
    }
  }
  report.ownership.rules = rules.size;
  if (
    names.has('subject_ownership_assertions') &&
    Number(db.prepare('select count(*) n from subject_ownership_assertions').get()?.n) &&
    !rules.size
  )
    report.ownership.invalid++;
  const matches = (s: string, id: string) => {
    const text = ' ' + fold(s) + ' ';
    for (const [topic, rule] of rules) if (text.includes(' ' + topic + ' ') && (rule.owner !== id || rule.exclude.has(id))) return false;
    return true;
  };
  const gaps = new Set<string>();
  const active = new Set<string>();
  const parents = new Map<string, Set<string>>(),
    blocked = new Set<string>(),
    recovered = new Set<string>();
  function edge(parent: string, child: string) {
    if (!parents.has(child)) parents.set(child, new Set());
    parents.get(child)!.add(parent);
  }
  const kind = (k: unknown) => {
    const s = val(k).toLowerCase();
    return s === 'pinned_truth' ? 'truth' : s;
  };
  const events = new Map<string, string>();
  const binding = (r: Data) => JSON.stringify([actor(r), val(r.privacy_scope)]);
  for (const r of read('raw_events', 'event_id person_id canonical_person_id privacy_scope')) {
    const id = val(r.event_id);
    if (id) {
      if (events.has(id) || !consistent(r)) blocked.add('raw_event:' + id);
      events.set(id, events.has(id) || !consistent(r) ? '' : binding(r));
    }
  }
  const memories = new Set<string>(),
    old = new Set<string>();
  const memoryBindings = new Map<string, Data>();
  for (const r of read('memories', 'memory_id id person_id canonical_person_id privacy_scope')) {
    const id = val(r.memory_id ?? r.id);
    if (!id) continue;
    if (memories.has(id)) blocked.add('memory:' + id);
    memories.add(id);
    if (actor(r) || val(r.privacy_scope)) memoryBindings.set(id, r);
  }
  for (const r of read('migration_imports', 'memory_id')) old.add(val(r.memory_id));
  for (const r of read('roadmap_objects', 'object_id kind state canonical_person_id')) {
    if (val(r.state).toLowerCase() !== 'valid') blocked.add(kind(r.kind) + ':' + val(r.object_id));
  }
  const links = new Map<string, Set<string>>();
  for (const r of read('roadmap_dependencies', 'source_kind source_id derived_kind derived_id canonical_person_id privacy_scope')) {
    const source = kind(r.source_kind),
      child = kind(r.derived_kind);
    if (!source || !child || !val(r.source_id) || !val(r.derived_id)) {
      report.unresolved++;
      continue;
    }
    const key = child + ':' + val(r.derived_id);
    edge(source + ':' + val(r.source_id), key);
    report.dependencies++;
    if (child === 'person_fact' && source === 'raw_event') {
      if (!links.has(key)) links.set(key, new Set());
      const verified = events.get(val(r.source_id)) === binding(r) && actor(r) && val(r.privacy_scope);
      links.get(key)!.add(verified ? binding(r) : '');
    }
  }
  for (const r of read(
    'person_facts',
    'fact_id id person_id canonical_person_id subject_person_id source_memory_id privacy_scope content fact topic attribution_status',
  )) {
    const k = 'person_fact:' + val(r.fact_id ?? r.id),
      subject = actor(r),
      ref = val(r.source_memory_id);
    const direct = memoryBindings.get(ref),
      related = links.get(k);
    if (
      (direct &&
        ((actor(direct) && actor(direct) !== subject) ||
          (val(direct.privacy_scope) && val(direct.privacy_scope) !== val(r.privacy_scope)))) ||
      (related && (related.size !== 1 || !related.has(binding(r))))
    ) {
      blocked.add(k);
      report.conflicts++;
    }
    if (!valid(subject) || !consistent(r)) {
      blocked.add(k);
      report.facts.unbound++;
    }
    if (!matches([r.topic, r.content, r.fact].map(val).join(' '), subject)) {
      blocked.add(k);
      report.facts.excluded++;
    }
    if (ref && !memories.has(ref)) {
      if (val(r.attribution_status).toLowerCase() === 'active') {
        active.add(k);
        report.activeGaps++;
      }
      if (/consolidat/i.test(ref)) report.facts.consolidated++;
      else if (old.has(ref)) report.facts.legacy++;
      else report.facts.missing++;
      const candidates = links.get(k);
      if (!blocked.has(k) && candidates?.size === 1 && candidates.has(binding(r))) recovered.add(k);
      else gaps.add(k);
    }
  }

  const receipts = new Map<string, Data | null>(),
    capabilities = new Map<string, Data>();
  for (const r of read('roadmap_native_tool_receipts', 'call_id person_id privacy_scope tool_name fingerprint state recorded_at')) {
    const id = val(r.call_id);
    if (id) receipts.set(id, receipts.has(id) ? null : r);
  }
  const latest = new Map<string, number>();
  for (const r of read(
    'roadmap_capability_revisions',
    'capability_id revision person_id privacy_scope tool_name fingerprint state test_receipt_id recorded_at',
  )) {
    const id = val(r.capability_id),
      revision = Number(r.revision);
    if (!id || !Number.isSafeInteger(revision) || !valid(actor(r)) || !val(r.privacy_scope)) {
      report.capabilities.conflicts++;
      continue;
    }
    const previous = capabilities.get(id);
    if (previous && (binding(previous) !== binding(r) || revision === Number(previous.revision))) {
      blocked.add('capability:' + id);
      report.capabilities.conflicts++;
    }
    if (!previous || Number(previous.revision) < revision) capabilities.set(id, r);
  }
  for (const [id, r] of capabilities) {
    if (blocked.has('capability:' + id)) continue;
    if (/^(?:withdrawn|disabled|revoked|retired)$/i.test(val(r.state))) {
      report.capabilities.withdrawn++;
      continue;
    }
    report.capabilities.current++;
    const proof = receipts.get(val(r.test_receipt_id));
    if (
      proof &&
      binding(proof) === binding(r) &&
      val(r.fingerprint) &&
      val(proof.fingerprint) === val(r.fingerprint) &&
      val(r.tool_name) &&
      val(r.tool_name) === val(proof.tool_name) &&
      /^(ok|success|succeeded)$/i.test(val(proof.state))
    )
      report.capabilities.positive++;
    else report.capabilities.unverified++;
  }
  for (const r of read('roadmap_epistemic_revisions', 'record_id revision')) {
    const key = val(r.record_id);
    latest.set(key, Math.max(latest.get(key) ?? 0, Number(r.revision)));
  }
  const contrary = new Set<string>(),
    media = new Map<string, Set<string>>();
  const predictions = new Map<string, string>();
  for (const r of read('roadmap_expectations', 'prediction_id person_id privacy_scope')) predictions.set(val(r.prediction_id), binding(r));
  const sources = new Map<string, Data>(),
    bundle = new Map<string, string[]>(),
    appraisals = new Map<string, string>(),
    intentions = new Map<string, string>();
  for (const r of read('roadmap_world_sources', 'source_id person_id privacy_scope expires_at retention_until observed_at')) {
    const k = val(r.source_id);
    if (sources.has(k)) blocked.add('world:' + k);
    sources.set(k, r);
    if (historyDecision('roadmap_world_sources', r, now).reason !== 'audit') blocked.add('world:' + k);
  }
  for (const r of read('roadmap_experience_members', 'bundle_id source_id media_kind')) {
    const k = val(r.bundle_id);
    if (!bundle.has(k)) bundle.set(k, []);
    bundle.get(k)!.push(val(r.source_id));
    if (!media.has(k)) media.set(k, new Set());
    if (/^(text|audio|video|image|document|gif)$/.test(val(r.media_kind))) media.get(k)!.add(val(r.media_kind));
    edge('world:' + val(r.source_id), 'experience:' + k);
  }
  for (const r of read('b4_appraisals', 'appraisal_id person_id privacy_scope')) appraisals.set(val(r.appraisal_id), actor(r));
  for (const r of read('b5_intentions', 'intention_id person_id')) intentions.set(val(r.intention_id), actor(r));
  for (const r of read('b3_memory_evidence', 'memory_id candidate_id'))
    edge('b3_candidate:' + val(r.candidate_id), 'memory:' + val(r.memory_id));
  for (const [table, child, column] of [
    ['roadmap_temporal_sources', 'transition', 'transition_id'],
    ['roadmap_epistemic_sources', 'revision', 'record_id'],
  ]) {
    for (const r of read(table, column + ' source_event_id revision relation')) {
      const key = child + ':' + val(r[column]);
      if (child === 'revision' && latest.has(val(r[column])) && Number(r.revision) !== latest.get(val(r[column]))) continue;
      if (/contradict|refute|against|counter/i.test(val(r.relation))) contrary.add(key);
      if (!events.get(val(r.source_event_id))) blocked.add(key);
      edge('raw_event:' + val(r.source_event_id), key);
    }
  }
  function enrich(
    t: string,
    r: Data,
  ): { reason: string; token: string; description: string; observed?: number; contrary?: boolean; until?: number; kind?: string } {
    const id = actor(r);
    const token = (
      {
        roadmap_curiosity_plans: 'curiosity:' + val(r.curiosity_id),
        roadmap_mood_contributions: 'mood:' + val(r.cause_id),
        roadmap_expectations: 'prediction:' + val(r.prediction_id),
        roadmap_novelty: 'novelty:' + val(r.observation_id),
        person_hypotheses: 'hypothesis:' + val(r.hypothesis_id),
        roadmap_experience_bundles: 'experience:' + val(r.bundle_id),
        roadmap_world_observations: 'world:' + val(r.source_id),
        roadmap_temporal_transitions: 'transition:' + val(r.transition_id),
        roadmap_epistemic_revisions: 'revision:' + val(r.record_id),
        b4_motivations: 'motivation:' + val(r.motivation_id),
        b4_appraisals: 'appraisal:' + val(r.appraisal_id),
        b5_open_loops: 'loop:' + val(r.open_loop_id),
        b5_intentions: 'intention:' + val(r.intention_id),
      } as Record<string, string>
    )[t];
    let observed: number | undefined;
    let description = narrative(t, r);
    let data = r,
      conflict = !!token && token.endsWith(':');
    if (t === 'roadmap_experience_bundles' || t === 'roadmap_world_observations') {
      const ids = t === 'roadmap_experience_bundles' ? (bundle.get(val(r.bundle_id)) ?? []) : [val(r.source_id)];
      const rows = ids.map((k) => sources.get(k));
      if (!ids.length || rows.some((a) => !a || binding(a) !== binding(r))) conflict = true;
      else {
        let expires = Infinity,
          retention = Infinity;
        for (const source of rows) {
          expires = Math.min(expires, instant(source!.expires_at) ?? NaN);
          retention = Math.min(retention, instant(source!.retention_until) ?? NaN);
          const timestamp = instant(source!.observed_at);
          if (timestamp && Number.isFinite(timestamp)) observed = Math.min(timestamp, observed ?? Infinity);
        }
        data = { ...r, expires_at: expires, retention_until: retention };
        if (t === 'roadmap_experience_bundles')
          description = JSON.stringify({ sources: ids.length, media: [...(media.get(val(r.bundle_id)) ?? [])].sort() });
      }
    }
    if (t === 'b4_motivations') {
      if (appraisals.get(val(r.appraisal_id)) !== id) conflict = true;
      edge('appraisal:' + val(r.appraisal_id), token);
    }
    if (t === 'b5_open_loops') {
      if (intentions.get(val(r.intention_id)) !== id) conflict = true;
      edge('intention:' + val(r.intention_id), token);
    }
    if (t === 'roadmap_mood_contributions') {
      if (events.get(val(r.source_event_id)) !== binding(r)) conflict = true;
      edge('raw_event:' + val(r.source_event_id), token);
    }
    if (t === 'roadmap_epistemic_revisions' && latest.get(val(r.record_id)) !== Number(r.revision))
      return { reason: 'retired', token: '', description };
    if (t === 'roadmap_novelty') {
      if (predictions.get(val(r.prediction_id)) !== binding(r)) conflict = true;
      edge('prediction:' + val(r.prediction_id), token);
    }
    if (t === 'roadmap_temporal_transitions' || t === 'roadmap_epistemic_revisions') {
      const refs = parents.get(token);
      if (!refs?.size || [...refs].some((key) => events.get(key.slice('raw_event:'.length)) !== binding(r))) conflict = true;
    }
    const d = historyDecision(t, data, now);
    if (d.reason === 'review' && (!valid(id) || !consistent(r))) conflict = true;
    return { ...d, description, observed, contrary: contrary.has(token), reason: conflict ? 'conflict' : d.reason, token };
  }
  for (const t of names) {
    const policy = disposition(t);
    if (policy === 'unknown' || !/^\w+$/.test(t)) continue;
    const rows = Number(db.prepare('SELECT count(*) AS n FROM "' + t + '"').get()?.n);
    if (!rows) continue;
    const reasons: Record<string, number> = Object.create(null);
    report.disposition[t] = { policy, rows, reasons };
    if (['review', 'suspend', 'capability'].includes(policy) || ['knowledge_answer_audits', 'roadmap_world_sources'].includes(t)) {
      const stmt = db.prepare('select * from "' + t + '"');
      stmt.setReadBigInts(true);
      for (const r of stmt.iterate()) {
        const d = enrich(t, r);
        reasons[d.reason] = (reasons[d.reason] ?? 0) + 1;
        if (d.reason === 'conflict') report.conflicts++;
        if (d.token && d.reason !== 'review') blocked.add(d.token);
      }
    } else reasons[policy] = rows;
  }
  report.facts.recovered = recovered.size;
  return {
    report,
    consistent,
    expired: (r: Data) => [r.expires_at, r.retention_until].some((v) => !!val(v) && !(Number(instant(v)) > now)),
    active,
    gaps,
    parents,
    blocked,
    recovered,
    enrich,
    valid,
    matches,
    actor,
    ambiguous,
  };
}
