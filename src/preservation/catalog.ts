import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeJob, mapJob, intervalMinutes } from '../movein/schedules.ts';
import type { Repeat } from '../planner.ts';
import { categoryOf, unsafeLine } from '../movein/text.ts';
import { detectMinorSexualContent } from '../safety.ts';
import { Redactor } from '../redact.ts';
import { database, digest, hashFile, inventory, readonlyDB } from './vault.ts';

import { stepRule } from './cadence.ts';
import { disposition, instant, narrative, type historyAudit } from './history.ts';
import { lineage } from './lineage.ts';
import { projection, profileCoverage } from './projection.ts';
export const groups = {
  identity: 'context_facets self_profile self_state agency_state executive_values working_memory_slots',
  person: 'persons people',
  relation:
    'relationship_states relationship_state_history person_models person_snapshots person_facts trust_ledger person_aliases relationship_repairs social_stance_history roadmap_relationship_claims',
  links: 'external_identities',
  evidence: 'memories facts pinned_owner_truths',
  episode:
    'autobiographical_episodes raw_events lived_events lived_day_summaries experiential_reflections roadmap_developmental_records reflections life_narrative',
  opinion: 'beliefs taste_observations preferences interests curiosities learned_action_policies internal_conflicts knowledge_claims',
  feeling: 'affect_state roadmap_mood_state appraisal_events experience_appraisals roadmap_affect_causes',
  intent: 'intentions open_loops prospective_memories followups executive_commitments daily_plans daily_plan_items autonomous_tasks',
  project: 'independent_projects executive_themes executive_projects project_progress_archive',
  decision:
    'action_deliberations sovereignty_decisions action_outcomes delivery_receipts live_decisions consequential_choices choice_outcomes decision_traces executive_decisions',
  communication: 'conversation_state outreach_feedback social_thread_events social_threads communication_preferences',
  correction: 'attribution_quarantine attribution_corrections memory_corrections relationship_corrections episode_revisions belief_audit',
  room: 'rooms room_controls sessions room_arcs',
  dialogue: 'messages',
};
type Family = keyof typeof groups | 'other' | 'document' | 'job' | 'skill' | 'helper';
const family = (name: string): Family =>
  /^[a-z0-9]+_self_state$/.test(name)
    ? 'identity'
    : ((Object.keys(groups) as (keyof typeof groups)[]).find((k) => groups[k].split(' ').includes(name)) ?? 'other');
const redactor = new Redactor();
export const permitted = (s: string) => !!s && !unsafeLine(s) && !categoryOf(s) && !detectMinorSexualContent(s) && redactor.redact(s) === s;
type Row = Record<string, unknown>;
function field(row: Row, ...keys: string[]) {
  for (const k of keys) {
    const x = row[k];
    if ((typeof x === 'string' && x.trim()) || typeof x === 'number' || typeof x === 'bigint') return String(x).trim();
  }
  return '';
}
const hashRow = (r: Row) =>
  digest(JSON.stringify(r, (_, v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? digest(Buffer.from(v)) : v)));
export interface Entry {
  ref: string;
  source: string;
  family: Family;
  text: string;
  person: string;
  speaker: string;
  room: string;
  when: string;
  hold: string;
  scope?: 'owner' | 'relationship' | 'task' | 'room';
  expires?: string;
  interpretation?: string;
  confidence?: number;
  counterevidence?: boolean;
  subjectKey?: string;
  evidence?: string[];
  recordKey?: string;
  messageKey?: string;
  authorRole?: string;
  pinned: boolean;
  status: string;
}
function record(source: string, kind: Family, r: Row, ordinal: number, description?: string): Entry {
  const status = field(r, 'state', 'status', 'stage').toLowerCase();
  const table = source.slice(source.lastIndexOf(':') + 1);
  const extension = disposition(table) === 'review';
  const structured = extension ? (description ?? narrative(table, r)) : projection(table, r);
  const text =
    structured ||
    field(
      r,
      'content',
      'text',
      'fact',
      'summary',
      'description',
      'statement',
      'belief',
      'value',
      'intention',
      'title',
      'name',
      'display_name',
      'note',
      'outcome',
      'body',
      'message',
      'preference',
      'emotion',
      'project',
      'event',
      'fact_text',
      'claim',
      'goal',
      'description_text',
      'narrative',
      'decision',
      'action',
      'result',
      'reason',
      'message_text',
      'rationale',
      'policy',
      'resolution',
      'stance',
      'plan',
      'slot_value',
    );
  const disputed =
    ['0', 'false'].includes(field(r, 'owner_visible').toLowerCase()) ||
    ['1', 'true'].includes(field(r, 'is_control').toLowerCase()) ||
    (table === 'person_aliases' && !['verified_identity', 'approved'].includes(status)) ||
    ['0', 'false'].includes(field(r, 'active').toLowerCase()) ||
    !!field(r, 'superseded_by', 'replaced_by', 'deleted_at', 'revoked_at', 'withdrawn_at', 'forgotten_at', 'corrected_by') ||
    [
      'hidden',
      'private',
      'deleted',
      'forgotten',
      'superseded',
      'revoked',
      'contradicted',
      'withdrawn',
      'archived',
      'is_deleted',
      'is_private',
    ].some((k) => !['', '0', 'false', 'no'].includes(field(r, k).toLowerCase())) ||
    !['', 'none', 'clear'].includes(field(r, 'contradiction_state').toLowerCase()) ||
    /candidate|retract|reject|disput|contradic|supersed|revok|delete|forget|forgot|invalid|withdraw|expire|archive|cancel|private/i.test(
      [r.state, r.status, r.stage].join(' '),
    );
  const label = field(r, 'privacy_scope').toLowerCase().replaceAll('-', '_');
  const sensitivity = field(r, 'sensitivity').toLowerCase();
  const scope =
    label === 'owner_relationship'
      ? 'relationship'
      : label === 'owner_private' || label === 'owner'
        ? 'owner'
        : label === 'task_private'
          ? 'task'
          : label === 'server_context'
            ? 'room'
            : undefined;
  const historical =
    extension ||
    [
      'lived_day_summaries',
      'experiential_reflections',
      'roadmap_developmental_records',
      'social_thread_events',
      'roadmap_mood_state',
      'roadmap_relationship_claims',
      'roadmap_affect_causes',
      'context_facets',
      'conversation_state',
      'sovereignty_decisions',
      'action_deliberations',
      'executive_themes',
    ].includes(table) ||
    !!structured ||
    field(r, 'attribution_status') !== '' ||
    !!field(r, 'source_memory_id') ||
    !!field(r, 'profile_json') ||
    !!field(r, 'evidence_event_ids_json') ||
    ['lived_events', 'raw_events', 'person_aliases', 'person_snapshots', 'trust_ledger'].includes(table);
  const restricted =
    historical ||
    ['privacy_scope', 'sensitivity', 'visibility', 'scope'].some(
      (k) => !['', 'owner', 'normal', 'public', 'low', 'standard'].includes(field(r, k).toLowerCase()),
    );
  const speaker = field(r, 'speaker_id', 'participant_id', 'sender_id', 'speaker', 'author', 'sender', 'role');
  const subject = field(
    r,
    'person_id',
    'canonical_person_id',
    'subject_person_id',
    'subject_id',
    'target_person_id',
    'other_person_id',
    ...(kind === 'person' ? ['id'] : []),
  );
  const reviewedScope =
    (scope === 'owner' && kind === 'relation' ? 'relationship' : scope) ??
    (!label && historical ? (kind === 'relation' ? 'relationship' : 'owner') : undefined);
  const room = field(r, 'room_id', 'session_id', 'conversation_id');
  const role = field(r, 'role');
  const hold = ['other', 'correction', 'room', 'links', 'skill', 'job', 'helper'].includes(kind)
    ? 'archive'
    : disputed
      ? 'disputed'
      : restricted
        ? 'scope'
        : kind === 'dialogue' && (!speaker || !room || /system|tool|developer|function/i.test(role))
          ? 'unattributed'
          : !text ||
              text.length > (kind === 'relation' ? 2000 : kind === 'person' ? 80 : kind === 'document' ? 1500 : 12000) ||
              !permitted(text) ||
              [speaker, field(r, 'person_id', 'subject_id')].some((x) => x && (!permitted(x) || x.length > 128))
            ? 'review-only'
            : '';
  return {
    ref: digest(source + '\0' + ordinal + '\0' + hashRow(r)),
    source,
    family: kind,
    text,
    person: subject,
    ...(field(r, 'expires_at') ? { expires: field(r, 'expires_at') } : {}),
    ...(subject ? { subjectKey: digest(JSON.stringify([source.split(':')[0], subject])) } : {}),
    speaker,
    ...(kind === 'dialogue'
      ? {
          authorRole: role,
          ...(room && field(r, 'platform_message_id')
            ? { messageKey: digest(JSON.stringify([field(r, 'platform', 'channel'), room, field(r, 'platform_message_id')])) }
            : {}),
        }
      : {}),
    room,
    when: field(r, 'event_time', 'occurred_at', 'timestamp', 'created_at', 'updated_at', 'date'),
    hold,
    ...(hold === 'scope' &&
    !['dialogue', 'links', 'correction', 'other', 'room', 'job', 'helper', 'skill'].includes(kind) &&
    reviewedScope &&
    (kind !== 'relation' || !!subject) &&
    !(kind === 'relation' && table === 'trust_ledger' && field(r, 'revoked_at')) &&
    !field(r, 'audience_json') &&
    !field(r, 'visibility') &&
    !field(r, 'scope') &&
    ['', 'private', 'normal', 'low', 'public', 'owner_private'].includes(sensitivity) &&
    (!['room'].includes(reviewedScope) || !['private', 'owner_private'].includes(sensitivity)) &&
    text.length <= 12000 &&
    permitted(text)
      ? { scope: reviewedScope }
      : {}),
    status,
    pinned: source.endsWith(':pinned_owner_truths') || field(r, 'pinned') === '1',
  };
}
export interface Operation {
  ref: string;
  source: string;
  active: boolean;
  scripted: boolean;
  transport: string;
  dependencies?: string[];
  scriptRef?: string;
  interval?: number;
  nextRun?: number;
  calendar?: { expr: string; zone: string };
  compatibility?: 'manual' | 'calendar' | 'interval' | 'once' | 'missing-script' | 'inactive';

  schedule?: { repeat?: Repeat; dueAt?: string | null };
}
export function inspectHome(home: string, each?: (e: Entry) => void) {
  const { files, omitted } = inventory(home);
  const counts: Record<string, number> = Object.create(null),
    held: Record<string, number> = Object.create(null);
  const unmapped: string[] = [];
  const schemas: Record<string, string[]> = Object.create(null);
  const sources: Record<string, string> = Object.create(null);
  const operations: Operation[] = [];
  const jobsByRef = new Map<string, string>();
  const links = new Map<string, Map<string, Set<string>>>();
  const corrections = new Set<string>();
  const revisions: Record<string, string> = Object.create(null);
  const invalidCorrections: string[] = [];
  const history: Record<string, ReturnType<typeof historyAudit>['report']> = Object.create(null);
  const lineageSummary: Record<string, { withdrawn: number; replacements: number }> = Object.create(null);
  const eligibility: Record<string, Record<string, number>> = Object.create(null);
  const identityFields = { fields: 0, readable: 0, invalid: 0 };
  let total = 0;
  function visit(e: Entry) {
    total++;
    const outcome = e.scope ? 'restricted' : e.hold || 'eligible';
    const tally = (eligibility[e.source] ??= {});
    tally[outcome] = (tally[outcome] ?? 0) + 1;
    counts[e.source] = (counts[e.source] ?? 0) + 1;
    if (e.hold) held[e.hold] = (held[e.hold] ?? 0) + 1;
    each?.(e);
  }
  for (const name of files) {
    const path = join(home, name);
    sources[name] = hashFile(path);
    if (database(name)) {
      if (statSync(path + '-wal', { throwIfNoEntry: false })?.size || statSync(path + '-journal', { throwIfNoEntry: false })?.size)
        throw Error('Use a consistent standalone snapshot');
      if (!statSync(path).size) {
        counts[name + ':empty'] = 0;
        continue;
      }
      const db = readonlyDB(path);
      try {
        if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw Error('Invalid database');
        const graph = lineage(db);
        history[name] = graph.history.report;
        if (graph.unresolved) invalidCorrections.push(name);
        for (const [old, next] of graph.successors) revisions[digest(name + '\0' + old)] = digest(name + '\0' + next);
        lineageSummary[name] = { withdrawn: graph.revoked.size, replacements: graph.successors.size };
        for (const { name: table, type } of db.prepare('PRAGMA table_list').all()) {
          if (typeof table !== 'string' || table.startsWith('sqlite_') || type !== 'table') continue;
          const extension = disposition(table) === 'review';
          const kind: Family = extension ? (table === 'person_hypotheses' ? 'relation' : 'episode') : family(table),
            source = name + ':' + table;
          const quoted = '"' + table.replaceAll('"', '""') + '"';
          schemas[source] = db
            .prepare('PRAGMA table_info(' + quoted + ')')
            .all()
            .map((x) => String(x.name));
          counts[source] = 0;
          if (kind === 'other') {
            const n = Number(db.prepare('SELECT count(*) n FROM ' + quoted).get()!.n);
            counts[source] = n;
            if (n) {
              unmapped.push(source);
              history[name].disposition[table] ??= { policy: 'unknown', rows: n, reasons: { archive: n } };
            }
            total += n;
            held.archive = (held.archive ?? 0) + n;
            continue;
          }
          const stmt = db.prepare('SELECT * FROM ' + quoted);
          stmt.setReadBigInts(true);
          let i = 0;
          for (const row of stmt.iterate()) {
            if (table === 'self_profile') {
              const c = profileCoverage(row);
              identityFields.fields += c.fields;
              identityFields.readable += c.readable;
              identityFields.invalid += c.invalid;
            }
            const extra = extension ? graph.history.enrich(table, row) : undefined;
            const e = record(source, kind, row, i++, extra?.description);
            const trace = graph.check(table, row);
            if (extra?.contrary) e.counterevidence = true;
            const bound = Math.min(extra?.until ?? Infinity, instant(row.expires_at) ?? Infinity, instant(row.retention_until) ?? Infinity);
            const expiry = bound === Infinity ? undefined : bound;
            const timestamp = extra?.observed ?? instant(e.when || row.recorded_at || row.observed_at);
            if (timestamp !== undefined && Number.isFinite(timestamp) && !/^\d{4}-\d\d-\d\d$/.test(e.when))
              e.when = new Date(timestamp).toISOString();
            if (expiry !== undefined && Number.isFinite(expiry)) e.expires = new Date(expiry).toISOString();
            if (extra?.kind) e.interpretation = extra.kind;
            else if (kind === 'opinion')
              e.interpretation = table === 'preferences' ? 'preference' : table === 'beliefs' ? 'belief' : 'opinion';
            else if (table === 'trust_ledger') e.interpretation = 'trust';
            else if (table === 'relationship_repairs') e.interpretation = 'repair';
            else if (table === 'experiential_reflections') e.interpretation = 'lesson';
            const confidence = field(row, 'confidence', 'probability');
            if (confidence && Number(confidence) >= 0 && Number(confidence) <= 1) e.confidence = Number(confidence);
            else if (confidence) {
              e.hold = 'review-only';
              delete e.scope;
            }
            if (field(row, 'evidence_against_json') && !['[]', '{}', 'null'].includes(field(row, 'evidence_against_json')))
              e.counterevidence = true;
            if (
              (extra && (extra.reason !== 'review' || !extra.description)) ||
              (expiry !== undefined && !(expiry > Date.now())) ||
              (e.person && ['relation', 'episode', 'feeling', 'opinion', 'evidence'].includes(kind) && !graph.history.valid(e.person)) ||
              (['relation', 'evidence', 'episode', 'opinion'].includes(kind) && !graph.history.matches(e.text, e.person))
            ) {
              e.hold = 'review-only';
              delete e.scope;
            }
            if (trace.key) e.recordKey = digest(name + '\0' + trace.key);
            if (trace.links.length) e.evidence = trace.links.map((k) => digest(name + '\0' + k));
            if (trace.blocked || (graph.unresolved && kind !== 'correction')) {
              e.hold = 'disputed';
              delete e.scope;
            }
            if (kind === 'correction') {
              const id = field(row, 'memory_id', 'target_memory_id', 'original_memory_id', 'target_id');
              if (id) corrections.add(name + '#' + id);
            }
            if (
              kind === 'links' &&
              !trace.blocked &&
              !graph.unresolved &&
              e.status === 'approved' &&
              e.person &&
              !field(row, 'revoked_at', 'deleted_at', 'withdrawn_at', 'superseded_by') &&
              !['0', 'false'].includes(field(row, 'active').toLowerCase())
            ) {
              const platform = field(row, 'platform').toLowerCase();
              const id = field(row, 'external_id');
              if (id && ['telegram', 'imessage', 'bluebubbles', 'photon'].includes(platform)) {
                const subject = JSON.stringify([name, e.person]);
                const map = links.get(subject) ?? new Map<string, Set<string>>();
                const ids = map.get(platform) ?? new Set<string>();
                ids.add(id);
                map.set(platform, ids);
                links.set(subject, map);
              }
            }
            if (kind === 'evidence' && field(row, 'memory_id', 'id')) e.status += ' #' + field(row, 'memory_id', 'id');
            visit(e);
          }
          if (i) history[name].disposition[table] ??= { policy: kind, rows: i, reasons: eligibility[source] };
        }
      } finally {
        db.close();
      }
      continue;
    }
    if (/^(scripts|plugins|hooks|skills)\//.test(name)) {
      const skill = name.endsWith('/SKILL.md');
      const e = record(name, skill ? 'skill' : 'helper', { hash: sources[name] }, 0);
      if (skill || !name.endsWith('.md')) {
        const text = statSync(path).size <= 2 * 1024 * 1024 ? readFileSync(path, 'utf8') : '';
        const checks: Record<string, RegExp> = {
          macOS: /\/Users\/|osascript|launchctl|\/Applications\/|\/opt\/homebrew\/|Foundation\b|AppleScript/i,
          state: /\.sqlite|\.db\b|sqlite3|working_set/i,
          messaging: /sendMessage|webhook|chat\.postMessage/i,
          loopback: /localhost|127\.0\.0\.1|\[::1\]/i,
          shell: /subprocess|child_process|os\.system|\bexec\(/,
          legacy: /imessage|bluebubbles|photon/i,
          telegram: /telegram/i,
          discord: /discord/i,
          network: /https?:\/\/|\bfetch\(|\brequests\./i,
          credentials: /process\.env|os\.environ|getenv\(/,
        };
        const dependencies = text ? Object.keys(checks).filter((k) => checks[k].test(text)) : ['unread'];
        operations.push({
          ref: e.ref,
          source: name,
          active: false,
          scripted: !skill,
          dependencies,
          transport: dependencies.includes('legacy') ? 'legacy' : dependencies.includes('telegram') ? 'telegram' : 'review',
        });
      }
      visit(e);
      continue;
    }
    if (statSync(path).size > 32 * 1024 * 1024) throw Error('Text source exceeds review limit');
    const s = readFileSync(path, 'utf8');
    if (name === 'cron/jobs.json') {
      const data = JSON.parse(s),
        jobs = Array.isArray(data) ? data : data.jobs;
      if (!Array.isArray(jobs)) throw Error('Unrecognized schedule format');
      jobs.forEach((r, i) => {
        const e = record(name, 'job', r, i);
        const job = normalizeJob(r);
        if (job && !job.everyMs && !job.expr && Number.isSafeInteger(r.schedule?.minutes) && r.schedule.minutes > 0)
          job.everyMs = r.schedule.minutes * 60000;
        const nextRun = typeof r.next_run_at === 'string' && /(Z|[+-]\d\d:\d\d)$/i.test(r.next_run_at) ? Date.parse(r.next_run_at) : NaN;
        const mapped = job && mapJob(job, new Date(), 'UTC', 'Previous companion');
        const schedule =
          mapped && (mapped.target === 'task' || mapped.target === 'reminder') ? { repeat: mapped.repeat, dueAt: mapped.dueAt } : undefined;
        if (r.script) jobsByRef.set(e.ref, String(r.script).replace(/^scripts\//, ''));
        const interval = job && /^(every|interval)$/.test(job.kind) ? intervalMinutes(job.expr, job.everyMs) : undefined;
        const calendar =
          job?.kind === 'cron' && job.expr && (stepRule(job.expr) || (schedule?.repeat && schedule.repeat !== 'none'))
            ? { expr: job.expr, zone: job.tz ?? '' }
            : undefined;
        operations.push({
          ...(interval && interval >= 1 && interval <= 525600 ? { interval } : {}),
          ...(Number.isFinite(nextRun) ? { nextRun } : {}),
          ...(calendar ? { calendar } : {}),
          ref: e.ref,
          source: name + ' #' + (i + 1),
          active: !!job?.enabled && !['paused', 'completed'].includes(e.status),
          scripted: !!r.script,
          schedule,
          transport: /imessage|photon|bluebubbles/i.test(JSON.stringify(r))
            ? 'legacy'
            : /telegram/i.test(JSON.stringify(r))
              ? 'telegram'
              : 'review',
        });
        visit(e);
      });
    } else {
      s.split(/\r?\n|§/).forEach((text, i) => {
        if (text.trim()) visit(record(name, 'document', { text }, i));
      });
    }
  }
  const scripts = new Map(operations.filter((op) => op.source.startsWith('scripts/')).map((op) => [op.source.slice(8), op]));
  for (const op of operations.filter((o) => o.source.startsWith('cron/'))) {
    const script = scripts.get(jobsByRef.get(op.ref) ?? '');
    if (script) {
      op.dependencies = script.dependencies;
      op.scriptRef = script.ref;
      if (script.transport === 'legacy' || op.transport === 'review') op.transport = script.transport;
    }
    op.compatibility = !op.active
      ? 'inactive'
      : op.scripted && !script
        ? 'missing-script'
        : op.calendar
          ? 'calendar'
          : op.interval
            ? 'interval'
            : op.schedule?.dueAt
              ? 'once'
              : 'manual';
  }
  const routes = Array.from(links, ([person, map]) => {
    const origins = ['imessage', 'photon', 'bluebubbles'].flatMap((k) => Array.from(map.get(k) ?? []));
    const targets = Array.from(map.get('telegram') ?? []);
    const target = targets.length === 1 && /^[1-9]\d{0,15}$/.test(targets[0]) && Number.isSafeInteger(+targets[0]) ? targets[0] : '';
    const unique =
      target &&
      !Array.from(links).some(
        ([other, m]) =>
          other !== person &&
          (m.get('telegram')?.has(target) ||
            origins.some((origin) => ['imessage', 'photon', 'bluebubbles'].some((k) => m.get(k)?.has(origin)))),
      );
    return { person, origins, target: unique ? target : '', ref: digest(JSON.stringify([person, origins, targets])) };
  }).filter((x) => x.origins.length);
  for (const file of files) {
    if (hashFile(join(home, file)) !== sources[file]) throw Error('Source changed during inspection');
  }
  return {
    fingerprint: digest(JSON.stringify({ sources, omitted })),
    sources,
    schemas,
    eligibility,
    invalidCorrections,
    history,
    lineageSummary,
    identityFields,
    revisions,
    unmapped: unmapped.sort(),
    duplicates: Object.entries(sources)
      .filter(([name, hash]) => database(name) && statSync(join(home, name)).size > 0 && files.some((f) => f < name && sources[f] === hash))
      .map(([name]) => name),
    omitted,
    counts,
    held,
    total,
    operations,
    routes,
    corrections: [...corrections],
  };
}
