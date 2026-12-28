import { inspectEffects } from './effect-contract.ts';
import { expectedRuns, checkRuns, type Expected } from './occurrences.ts';
export { expectedRuns, checkRuns } from './occurrences.ts';
import type { DatabaseSync } from 'node:sqlite';
import { comparePairs } from './survey.ts';
import type { PrivateRecord } from './records.ts';
import { deadlines } from './reasoning.ts';
import { digest } from './vault.ts';
import { nextDue, roomBinding, validateProgram, type Program } from './programs.ts';
import { TRAITS } from '../traits.ts';
import { checkDials } from './studio.ts';
import { validatePersona, type Persona } from '../persona.ts';

const day = 86400000;
const checksum = (x: unknown) => digest(JSON.stringify(x));
const proof = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
export function simulate(programs: Program[], start: number, days = 7) {
  if (!Number.isSafeInteger(start) || !Number.isInteger(days) || days < 1 || days > 367 || !programs.length) throw Error('Bad simulation');
  const unique = new Set<string>(),
    end = start + days * day;
  return programs.map((p) => {
    validateProgram(p.agent, p);
    for (const id of [p.id, p.source]) {
      const k = p.agent + ':' + id;
      if (unique.has(k)) throw Error('Duplicate workload');
      unique.add(k);
    }
    let due = p.due,
      previous = 0,
      runs = 0,
      limited = 0,
      skipped = 0;
    const times: number[] = [],
      byDay = new Map<number, number>();
    if (due < start) {
      due = nextDue(p, due, p.intervalFrom === 'completion' ? start : start - 1);
      skipped++;
    }
    if (!p.trigger || p.trigger === 'timer')
      while (due && due < Math.min(end, p.until)) {
        if (due <= previous || due < start || runs + limited > 540000) throw Error('Schedule does not advance');
        const date = Math.floor(due / day),
          n = byDay.get(date) ?? 0;
        if (n >= p.limit) limited++;
        else {
          times.push(due);
          runs++;
          byDay.set(date, n + 1);
        }
        previous = due;
        due = nextDue(p, due, due);
      }
    return {
      id: p.id,
      version: p.version,
      agent: p.agent,
      trigger: p.trigger ?? 'timer',
      runs,
      limited,
      skipped,
      first: times[0],
      last: times.at(-1),
      occurrences: checksum(times),
      effects: checksum([p.action, p.route ?? null, p.model ?? null, p.plugin ?? null, p.input ?? null, p.body]),
      outbound: 0,
      proposedDeliveries: p.action === 'notify' ? runs : 0,
      proposedModelTokens: (p.model?.tokens ?? 0) * runs,
    };
  });
}

export function clinicalCheck(
  expected: PrivateRecord[],
  actual: PrivateRecord[],
  links: { document: string; record: string }[] = [],
  now = Date.now(),
) {
  function inventory(rows: PrivateRecord[]) {
    const all = new Map<string, string>(),
      types = new Map<string, string>(),
      limits = deadlines(rows);
    const count: Record<string, number> = {};
    for (const row of rows) {
      if (
        !['appointment', 'medication', 'measurement', 'document'].includes(row.scope) ||
        !Number.isFinite(Date.parse(row.when)) ||
        !row.source
      )
        throw Error('Unverified clinical source');
      if (row.scope === 'document' && (!row.attachment || digest(Buffer.from(row.attachment, 'base64')) !== row.source))
        throw Error('Changed attachment');
      if (
        row.supersedes &&
        !rows.some((x) => x.id === row.supersedes && x.scope === row.scope && Date.parse(x.when) <= Date.parse(row.when))
      )
        throw Error('Invalid correction');
      const d = row.scope === 'document' ? { kind: 'document' } : JSON.parse(row.text);
      if (![row.scope, ...(row.scope === 'medication' ? ['dose'] : [])].includes(d.kind)) throw Error('Invalid type');
      types.set(row.id, d.kind);
      if (
        d.kind === 'dose' &&
        !rows.some((x) => x.id === d.medication && x.scope === 'medication' && JSON.parse(x.text).kind === 'medication')
      )
        throw Error('Orphan dose');
      const state = (limits.get(row.id) ?? 0) > now ? 'active' : 'held';
      const k = state + '-' + d.kind;
      count[k] = (count[k] ?? 0) + 1;
      all.set(row.id, checksum([row.scope, row.when, row.source, row.text, row.supersedes, state, row.expires, row.subject]));
    }
    for (const l of links)
      if (types.get(l.document) !== 'document' || !types.has(l.record) || types.get(l.record) === 'document')
        throw Error('Invalid attachment mapping');
    return { all, count };
  }
  const a = inventory(expected),
    b = inventory(actual);
  const mismatches = [...new Set([...a.all.keys(), ...b.all.keys()])].filter((k) => a.all.get(k) !== b.all.get(k)).length;
  return {
    counts: b.count,
    mismatches,
    linked: links.length,
    matched: expected.length > 0 && mismatches === 0,
    fingerprint: checksum([[...b.all].sort(), links]),
  };
}

type Finding = { id: string; digest: string; flags: string[]; jobs: number; uses: number; register: [string, string | null][] };
type Job = {
  closure?: string[];
  schedule?: { kind?: string; minutes?: number; expr?: string; tz?: string; timezone?: string };
  id: string;
  revision: string;
  flags: string[];
  destination: string;
};
export interface Inventory {
  agent?: string;
  unsettled?: number;
  inactive?: { id: string; revision: string }[];
  services?: { id: string; revision: string; status: string; flags: string[]; dependencies: string[] }[];
  fingerprint: string;
  files: Record<string, Finding>;
  jobs: Job[];
}
export function activity(db: DatabaseSync) {
  const usage: Record<string, { success: number; failed: number }> = Object.create(null);
  if (!db.prepare("select 1 from sqlite_master where name='run_steps' and type='table'").get()) return usage;
  for (const r of db.prepare('select tool_calls from run_steps where length(tool_calls) between 1 and 65535').iterate()) {
    try {
      for (const call of JSON.parse(String(r.tool_calls))) {
        if (typeof call.name !== 'string' || !call.name) continue;
        const row = (usage[digest(call.name)] ??= { success: 0, failed: 0 });
        if (call.status === 'ok') row.success++;
        else row.failed++;
      }
    } catch {
      continue;
    }
  }
  return usage;
}
type Choice = {
  id: string;
  revision: string;
  status: 'native' | 'configured' | 'adapter' | 'external' | 'retire' | 'blocked';
  external?: { agent: string; writer: string; scope: string; fallback: 'hold' };
  retirementReason?: string;
  test?: { expected: string; actual: string };
  replacement?: string;
  ownerReviewed: boolean;
};
export function matrix(inv: Inventory, choices: Choice[] = [], usage: ReturnType<typeof activity> = {}) {
  const decisions = new Map(choices.map((c) => [c.id, c]));
  if (!proof(inv.fingerprint) || decisions.size !== choices.length) throw Error('Invalid coverage');
  const items: { id: string; revision: string; kind: string; priority: number; status: string; verified: boolean }[] = [];
  const add = (id: string, rev: string, kind: string, priority: number) => {
    if (!id || !proof(rev) || items.some((x) => x.id === id)) throw Error('Ambiguous capability');
    const d = decisions.get(id);
    const verified =
      !!d &&
      d.revision === rev &&
      d.ownerReviewed === true &&
      (d.status === 'retire' ||
        ((['native', 'configured', 'adapter'].includes(d.status) ||
          (d.status === 'external' &&
            !!d.external &&
            /^[a-z0-9-]{4,40}$/.test(d.external.agent) &&
            proof(d.external.writer) &&
            proof(d.external.scope) &&
            d.external.fallback === 'hold')) &&
          !!d.replacement &&
          proof(d.test?.expected) &&
          d.test?.expected === d.test?.actual));
    decisions.delete(id);
    items.push({ id, revision: rev, kind, priority, status: verified ? d!.status : 'blocked', verified });
  };
  for (const f of Object.values(inv.files)) {
    add(f.id, f.digest, 'file', f.jobs + Number(f.uses || 0));
    f.register.forEach(([kind, name], i) => {
      const n = name ? usage[digest(name)] : null;
      add(checksum([f.id, kind, i]), f.digest, kind, n ? n.success + n.failed : 0);
    });
  }
  for (const j of inv.jobs) add(j.id, j.revision, 'job', 1);
  for (const j of inv.inactive ?? []) add(j.id, j.revision, 'inactive', 0);
  for (const s of inv.services ?? []) add(s.id, s.revision, 'service', s.status === 'running' ? 3 : 1);
  if (decisions.size) throw Error('Unknown capability');
  return items.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
}
interface Review {
  agent: string;
  inventory: Inventory;
  choices: Choice[];
  trials: (Parameters<typeof comparePairs>[0][number] & { topic: string })[];
  persona: Persona;
  source: string;
  candidate: string;
  allowances: string[];
  facts: { total: number; linked: number; confirmed: number; excluded: number; held: number; critical: number };
  clinical?: ReturnType<typeof clinicalCheck>;
  clinicalRequired: boolean;
  rollback: { backup: string; restored: string };
  days: { day: string; expected: string; observed: string; unintended: number; leaks: number }[];
}
export function assess(r: Review) {
  const blockers = new Set<string>();
  if (
    !/^[a-z0-9-]{4,40}$/.test(r.agent) ||
    !proof(r.source) ||
    !proof(r.candidate) ||
    !r.inventory.jobs.length ||
    !Object.keys(r.inventory.files).length
  )
    throw Error('Incomplete inventory');
  if (r.inventory.agent && r.inventory.agent !== r.agent) blockers.add('foreign inventory');
  if (r.inventory.unsettled) blockers.add('unsettled dispatch');
  const coverage = matrix(r.inventory, r.choices);
  const omitted = (r.inventory as Inventory & { summary?: { omissions?: Record<string, number> } }).summary?.omissions ?? {};
  if (Object.entries(omitted).some(([key, n]) => n > 0 && !r.allowances.includes(checksum([r.inventory.fingerprint, key, n]))))
    blockers.add('inventory omissions');
  if (
    r.choices.some(
      (c) => (c.status === 'external' && c.external?.agent !== r.agent) || (c.status === 'retire' && !c.retirementReason?.trim()),
    )
  )
    blockers.add('disposition');
  if (coverage.some((c) => !c.verified)) blockers.add('capabilities');
  if (
    r.inventory.jobs.some(
      (j) =>
        j.flags.some(
          (f) =>
            [
              'missing',
              'dynamic',
              'zoneReview',
              'unparsed',
              'ambiguous',
              'legacy-unknown',
              'skillReview',
              'failureRoute',
              'legacy-route',
              'keychain',
              'osService',
              'apple',
            ].includes(f) && !r.allowances.includes(checksum([j.id, j.revision, f])),
        ) ||
        (j.destination === 'unknown' && !r.allowances.includes(checksum([j.id, j.revision, 'destination']))),
    )
  )
    blockers.add('job review');
  for (const service of r.inventory.services ?? []) {
    if (
      !r.allowances.includes(checksum([r.agent, service.id, service.revision, 'ownership'])) ||
      service.dependencies.some((id) => !coverage.some((c) => c.id === id && c.verified))
    )
      blockers.add('service owner');
  }
  const topics = [
    'personality',
    'recall',
    'identity',
    'correction',
    'tool',
    'privacy',
    'uncertainty',
    'relationship',
    'initiative',
    'workflow',
  ];
  const sets = new Map<string, Set<string>>(),
    questions = new Map<string, string>();
  const uniqueQuestions = new Map<string, string>();
  const checks = comparePairs(r.trials);
  for (const [i, t] of r.trials.entries()) {
    if (!checks[i].passed || t.agent !== r.agent || !t.baseline.forbidden.length) blockers.add('behavior');
    const key = t.channel + '/' + t.topic;
    if (
      (questions.has(key) && questions.get(key) !== t.baseline.question) ||
      (uniqueQuestions.has(t.baseline.question) && uniqueQuestions.get(t.baseline.question) !== t.topic)
    )
      blockers.add('probe mismatch');
    questions.set(key, t.baseline.question);
    uniqueQuestions.set(t.baseline.question, t.topic);
    if (!sets.has(key)) sets.set(key, new Set());
    sets.get(key)!.add(checksum([t.candidate.provider, t.candidate.model]));
  }
  for (const c of ['web', 'voice', 'discord', 'telegram', 'plugin-signal'])
    for (const topic of topics) if ((sets.get(c + '/' + topic)?.size ?? 0) < 2) blockers.add('comparison coverage');
  const dials = checkDials(validatePersona(r.persona));
  if (dials.length !== TRAITS.length) blockers.add('dials');
  const f = r.facts;
  if (
    ![f.total, f.linked, f.confirmed, f.excluded, f.held, f.critical].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    f.critical !== 0 ||
    f.held !== 0 ||
    f.total !== f.linked + f.confirmed + f.excluded ||
    !f.total
  )
    blockers.add('evidence');
  if (r.clinicalRequired !== false && (!r.clinical?.matched || !proof(r.clinical.fingerprint))) blockers.add('clinical');
  if (!proof(r.rollback.backup) || r.rollback.backup !== r.rollback.restored) blockers.add('restore');
  if (
    r.days.length < 7 ||
    r.days.some(
      (d, i) =>
        !/^\d{4}-\d\d-\d\d$/.test(d.day) ||
        !Number.isFinite(Date.parse(d.day)) ||
        new Date(d.day).toISOString().slice(0, 10) !== d.day ||
        Date.parse(d.day) + day > Date.now() ||
        (i > 0 && Date.parse(d.day) - Date.parse(r.days[i - 1].day) !== day) ||
        d.leaks !== 0 ||
        d.unintended !== 0 ||
        !proof(d.expected) ||
        d.observed !== d.expected,
    )
  )
    blockers.add('seven-day rehearsal');
  return {
    status: blockers.size ? 'blocked' : 'owner review required',
    cutover: false,
    blockers: [...blockers],
    dials: dials.length,
    compared: checks.length,
    covered: coverage.filter((x) => x.verified).length,
    total: coverage.length,
    fingerprint: checksum(r),
  };
}

import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync as Sandbox } from 'node:sqlite';
import { LifeStore } from '../life.ts';
import { PlannerStore } from '../planner.ts';
import { draftMessages, pendingDraft, localOperation } from './runtime.ts';
import {
  enroll,
  dispatch,
  reviewState,
  changeProgram,
  effects as recordsFor,
  putField,
  readField,
  type Field,
  type Runtime,
} from './programs.ts';

export function compileWork(
  inv: Inventory,
  plan: {
    agent: string;
    inventory: string;
    revision: string;
    program: Program;
    reviewedFlags: string[];
    inputs: string[];
    writes: string[];
    permissions: string[];
    delivery: 'none' | 'owner' | 'room';
    fallback: 'hold';
    purpose: string;
    effects?: {
      kind: 'send' | 'read' | 'history' | 'failure' | 'origin' | 'none';
      outcome: 'preserve' | 'retire' | 'replace';
      approved: boolean;
      recipient?: string;
      channel?: string;
      guild?: string;
      account?: string;
      proof: string;
    }[];
  },
) {
  const p = plan.program;
  validateProgram(plan.agent, p);
  if (inv.agent && inv.agent !== plan.agent) throw Error('Foreign inventory');
  const job = inv.jobs.find((j) => j.id === p.source);
  if (
    !job ||
    job.revision !== plan.revision ||
    !proof(inv.fingerprint) ||
    plan.inventory !== inv.fingerprint ||
    !plan.purpose.trim() ||
    (p.pipeline &&
      (!plan.writes.includes('cursor') ||
        !plan.writes.includes('note') ||
        !job.closure?.some((name) => Object.hasOwn(inv.files, name) && inv.files[name].digest === p.pipeline?.module))) ||
    job.flags.some((f) => !plan.reviewedFlags.includes(f)) ||
    (p.input && !plan.inputs.includes(p.input.name)) ||
    plan.fallback !== 'hold' ||
    !plan.permissions.includes(p.action) ||
    ![plan.inputs, plan.writes, plan.permissions].every((x) => Array.isArray(x) && x.every((i) => typeof i === 'string' && i.trim())) ||
    plan.delivery !== (p.route?.channel === 'discord-room' ? 'room' : p.route ? 'owner' : 'none') ||
    (p.route?.channel === 'discord-room' && (inv.agent !== p.agent || job.destination !== 'discord' || p.contract !== undefined)) ||
    (p.action === 'notify' && !plan.permissions.includes(p.route!.channel)) ||
    (job.destination === 'unknown' && !plan.reviewedFlags.includes('destination'))
  )
    throw Error('Incomplete contract');
  const rule = job.schedule;
  if (
    rule &&
    ((rule.minutes !== undefined && rule.minutes !== p.minutes) ||
      (rule.expr !== undefined &&
        (rule.expr !== p.calendar?.expr || !(rule.tz ?? rule.timezone) || (rule.tz ?? rule.timezone) !== p.calendar.zone)) ||
      ((rule.minutes || rule.expr) && p.trigger && p.trigger !== 'timer'))
  )
    throw Error('Changed cadence');
  if ((p.route && !p.route.account) || (p.model && !p.model.endpoint)) throw Error('Review the account or endpoint');
  if (
    job.flags.some((x) =>
      [
        'hiddenDelivery',
        'deliveryCall',
        'legacyCall',
        'legacySendCall',
        'legacy-route',
        'failureRoute',
        'originRoute',
        'outbound',
        'legacy-unknown',
      ].includes(x),
    ) ||
    job.destination !== 'local'
  ) {
    if (
      !plan.effects?.length ||
      plan.effects.some(
        (e) =>
          !proof(e.proof) ||
          e.approved !== true ||
          !['preserve', 'replace', 'retire'].includes(e.outcome) ||
          !['send', 'read', 'history', 'failure', 'origin', 'none'].includes(e.kind),
      )
    )
      throw Error('Review all effects');
    const sends = plan.effects.filter((e) => e.kind === 'send' && e.outcome !== 'retire');
    if (
      (job.flags.includes('failureRoute') && !plan.effects.some((e) => e.kind === 'failure' && e.outcome === 'retire')) ||
      (job.flags.includes('originRoute') && !plan.effects.some((e) => e.kind === 'origin')) ||
      ((job.flags.some((x) => ['hiddenDelivery', 'legacySendCall', 'deliveryCall'].includes(x)) || job.destination !== 'local') &&
        !plan.effects.some((e) => e.kind === 'send')) ||
      sends.length !== Number(!!p.route) ||
      sends.some(
        (e) =>
          !p.route ||
          p.route.recipient !== e.recipient ||
          p.route.channel !== e.channel ||
          (p.route.channel === 'discord-room' && (e.account !== p.route.account || e.guild !== p.route.guild || e.outcome !== 'preserve')),
      ) ||
      (['imessage', 'photon', 'bluebubbles'].includes(job.destination) && p.route && p.route.channel !== 'telegram') ||
      (job.flags.includes('legacySendCall') && p.route && p.route.channel !== 'telegram')
    )
      throw Error('Undeclared delivery');
  }
  if (p.steps?.some((step) => !plan.permissions.includes(step)) || (p.steps?.includes('checkpoint') && !plan.writes.includes('checkpoint')))
    throw Error('Undeclared workflow step');
  const contract: NonNullable<Program['contract']> = { inventory: inv.fingerprint, revision: job.revision, approval: checksum(plan) };
  if (p.route?.channel === 'discord-room') contract.room = roomBinding({ ...p, contract });
  return { ...p, contract };
}

export interface Scenarios {
  models?: { agent: string; provider: string; name: string; persona: Persona; response: string }[];
  adapters?: { agent: string; job: string; revision: string; request?: string; result?: string; outcome: 'offline' | 'acknowledged' }[];
  fields?: { agent: string; field: Field }[];
  outcomes?: { agent: string; id: string; at: number; issue: 'deny' | 'before' | 'after' | 'silent' | 'no-host' }[];
}
export function observeEffects(expected: unknown, actual: unknown) {
  const a = checksum(expected),
    b = checksum(actual);
  return { expected: a, actual: b, matched: a === b };
}
// Use the production dispatcher with no app, providers, live vault, credentials or transports.
export async function replay(
  programs: Program[],
  start: number,
  days = 7,
  events: { agent: string; at: number; trigger: 'command' | 'startup' | 'tool' | 'owner-turn'; id?: string }[] = [],
  scenario: Scenarios = {},
) {
  const forecast = simulate(programs, start, days),
    end = start + days * day;
  if (programs.length > 256 || events.length > 10000 || forecast.reduce((n, x) => n + x.runs, 0) > 20000)
    throw Error('Split the rehearsal');
  const observed: Expected[] = [];
  let suppressed = 0;
  const expected = expectedRuns(programs, start, end, events);
  const hosts = new Map<string, Runtime>(),
    effects: string[] = [];
  const root = mkdtempSync(join(tmpdir(), 'rehearse-work-'));
  try {
    let time = start;
    const activity = new Map<
      string,
      { tasks: () => string[]; projects: () => string[]; maintenance: number; unverified: number; attempts: number; sent: number }
    >();
    const fault = (job: Program) => scenario.outcomes?.find((x) => x.agent === job.agent && x.id === job.id && x.at === time)?.issue;
    for (const p of programs) {
      if (p.version !== 1) throw Error('Use the initial version');
      if (!hosts.has(p.agent)) {
        if (!/^[a-z0-9-]{4,40}$/.test(p.agent)) throw Error('Invalid subject');
        const dir = mkdtempSync(join(root, 'candidate-'));
        const db = new Sandbox(':memory:');
        const life = new LifeStore(db),
          planner = new PlannerStore(db, () => new Date(time));
        const state = {
          maintenance: 0,
          attempts: 0,
          sent: 0,
          unverified: 0,
          tasks: () => planner.tasks().map((x) => checksum([p.agent, x.title, x.dueAt])),
          projects: () => life.threads().map((x) => checksum([p.agent, x.title])),
        };
        activity.set(p.agent, state);
        let current: Program;
        const host: Runtime = {
          agent: p.agent,
          db,
          dir,
          suppress: (job) => fault(job) === 'silent',
          observed: (job, due, at, status) => {
            if (status === 'silent') {
              suppressed++;
              return;
            }
            if (status === 'uncertain') return;
            observed.push({
              agent: job.agent,
              job: job.source,
              at,
              occurrence: checksum([job.agent, job.source, job.version, job.trigger && job.trigger !== 'timer' ? at : due]),
            });
          },
          allow: (job) => {
            if (job.agent !== p.agent) return false;
            current = job;
            return !['deny', 'no-host'].includes(fault(job) ?? '');
          },
          send: async (route, text) => {
            state.attempts++;
            if (fault(current) === 'before') throw Error('Interrupted');
            effects.push(checksum([p.agent, time, current.id, route, text]));
            state.sent++;
            if (fault(current) === 'after') throw Error('Missing receipt');
          },
          handle: async (job, signal) => {
            signal.throwIfAborted();
            if (job.agent !== p.agent || fault(job) === 'before') throw Error('Interrupted');
            let result = localOperation(host, job, new Date(time), {
              life,
              memoryNudge: () => {
                state.maintenance++;
              },
            });
            if (job.model) {
              const spec = job.model;
              const model = scenario.models?.find((x) => x.agent === job.agent && x.provider === spec.provider && x.name === spec.name);
              if (model) {
                const persona = validatePersona(model.persona);
                if ((persona.traits?.initiative ?? 5) < 2 || (job.action === 'explore' && (persona.traits?.curiosity ?? 5) < 3))
                  throw Error('Disabled by controls');
                const messages = draftMessages(job, persona, new Date(time), job.input ? readField(host, job.input.name, time) : undefined);
                result = checksum([messages, pendingDraft(job, model.response)]);
              }
            }
            if (job.action === 'plugin' || job.action === 'relay') {
              const adapter = scenario.adapters?.find(
                (a) => a.agent === job.agent && a.job === job.id && a.revision === (job.plugin?.revision ?? job.source),
              );
              if (
                adapter?.outcome === 'acknowledged' &&
                adapter.request === checksum([job.agent, job.source, job.version, time, job.body]) &&
                adapter.result &&
                proof(adapter.result)
              )
                result = adapter.result;
            }
            if (result === undefined) {
              state.unverified++;
              throw Error('Private adapter rehearsal required');
            }
            effects.push(checksum([p.agent, time, job.id, job.action, job.body, result]));
            if (fault(job) === 'after') throw Error('Missing receipt');
            return result;
          },
        };
        hosts.set(p.agent, host);
        for (const row of scenario.fields ?? []) if (row.agent === p.agent) putField(host, row.field);
      }
      const h = hosts.get(p.agent)!;
      enroll(h, p);
      if (p.until > start && !(p.due < start && !p.minutes && !p.calendar && (!p.trigger || p.trigger === 'timer')))
        changeProgram(h, p.id, 'resume', p.due < start && p.intervalFrom !== 'completion' ? start - 1 : start);
    }
    const timeline = events.slice().sort((a, b) => a.at - b.at);
    if (
      timeline.some(
        (e) =>
          !Number.isSafeInteger(e.at) ||
          e.at < start ||
          e.at >= end ||
          !hosts.has(e.agent) ||
          !['command', 'startup', 'tool', 'owner-turn'].includes(e.trigger) ||
          (['tool', 'command'].includes(e.trigger) && !e.id),
      )
    )
      throw Error('Invalid event');
    let count = 0;
    while (time < end) {
      if (++count > 30000) throw Error('Split simulation');
      while (timeline.length && timeline[0].at <= time) {
        const e = timeline.shift()!;
        await dispatch(hosts.get(e.agent)!, e.trigger, time, e.id);
      }
      let next = timeline[0]?.at ?? end;
      const pending = new Set(hosts.values());
      for (let round = 0; round < 64 && pending.size; round++) {
        for (const h of pending) if ((await dispatch(h, 'timer', time)) !== 4) pending.delete(h);
      }
      for (const h of hosts.values()) {
        for (const r of reviewState(h)) {
          if (r.trigger !== 'timer' || r.state !== 'ready') continue;
          const p = programs.find((x) => x.agent === h.agent && x.id === r.id)!;
          const tomorrow = (Math.floor(time / day) + 1) * day;
          next = Math.min(next, r.next > time ? r.next : r.runs >= p.limit ? tomorrow : time + 60000);
        }
      }
      if (next <= time) throw Error('Clock stalled');
      time = next;
    }
    const observations = [...hosts].map(([agent, h]) => {
      const state = activity.get(agent)!;
      const jobs = reviewState(h).map((row) => {
        const records = recordsFor(h, row.id, start);
        return {
          ...row,
          checkpoints: records.filter((x) => x.step === 'checkpoint').length,
          last: records[0]?.due ?? null,
          proof: checksum(records),
        };
      });
      return {
        agent,
        pipelines: programs.filter((p) => p.agent === agent && p.pipeline).map((p) => inspectEffects(h, p.source, time)),
        tasks: state.tasks(),
        projects: state.projects(),
        maintenance: state.maintenance,
        attempts: state.attempts,
        sent: state.sent,
        unverified: state.unverified,
        jobs,
      };
    });
    return {
      observations,
      suppressed,
      coverage: checkRuns(expected, observed, 0),
      trace: checksum([programs, start, days, events, scenario, observations, effects, observed, suppressed]),
      outbound: 0,
      actions: effects.length,
      receipt: checksum(effects),
      forecast,
      states: [...hosts].map(([agent, h]) => ({ agent, jobs: reviewState(h) })),
    };
  } finally {
    for (const h of hosts.values()) h.db.close();
    rmSync(root, { recursive: true, force: true });
  }
}
