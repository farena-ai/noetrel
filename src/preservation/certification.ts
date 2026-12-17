import { externalRuns, type ExternalCase } from './external.ts';
import type { Expected } from './occurrences.ts';
import { ownershipTrial } from './rehearsal.ts';
import { createPublicKey, sign, verify } from 'node:crypto';
import { expectedRuns, checkRuns, type Signal } from './occurrences.ts';
import { assess, matrix, replay } from './qualification.ts';
import { digest } from './vault.ts';
import { decide, type Decision, type Queue } from './recovery.ts';

const hash = (x: unknown) => digest(JSON.stringify(x));
const valid = (s: string) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
type Review = Parameters<typeof assess>[0];
type Run = Parameters<typeof replay>;
export interface Observation {
  agent: string;
  origin: 'source' | 'candidate';
  revision: string;
  inventory: string;
  day: string;
  started: number;
  finished: number;
  mode: 'observed' | 'synthetic';
  events?: Signal[];
  effects: {
    job: string;
    revision: string;
    at: number;
    occurrence: string;
    state: string;
    audience: string;
    attachments: string;
    output: string;
    cursor: string;
    outcome: 'completed' | 'silent' | 'denied' | 'held' | 'failed';
  }[];
  leaks: number;
  unintended: number;
  sent: number;
  previous: string;
}
type Signed = { record: Observation; signature: string };
const day = 86400000;
function bytes(record: Observation) {
  return Buffer.from(JSON.stringify(['workflow-observation-v1', record]));
}
function check(record: Observation, now: number) {
  const t = Date.parse(record.day);
  if (
    !Number.isSafeInteger(t) ||
    new Date(t).toISOString().slice(0, 10) !== record.day ||
    !Number.isSafeInteger(record.started) ||
    !Number.isSafeInteger(record.finished) ||
    record.started > t ||
    record.finished < t + day ||
    record.finished > now ||
    !['source', 'candidate'].includes(record.origin) ||
    !['observed', 'synthetic'].includes(record.mode) ||
    !/^[a-z0-9-]{4,40}$/.test(record.agent) ||
    ![record.revision, record.inventory, record.previous].every(valid) ||
    ![record.leaks, record.unintended, record.sent].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    !Array.isArray(record.effects)
  )
    throw Error('Invalid observation');
  const ids = new Set<string>();
  for (const e of record.effects) {
    if (
      !Number.isSafeInteger(e.at) ||
      e.at < t ||
      e.at >= t + day ||
      ![e.job, e.revision, e.occurrence, e.state, e.output, e.cursor, e.audience, e.attachments].every(valid) ||
      !['completed', 'silent', 'denied', 'held', 'failed'].includes(e.outcome) ||
      ids.has(e.occurrence)
    )
      throw Error('Invalid occurrence');
    ids.add(e.occurrence);
  }
}
export function attest(record: Observation, key: string): Signed {
  check(record, Date.now());
  if (createPublicKey(key).asymmetricKeyType !== 'ed25519') throw Error('Expected dedicated Ed25519 key');
  return { record, signature: sign(null, bytes(record), key).toString('base64') };
}
function chain(
  r: Review,
  programs: Run[0],
  tolerance: number,
  origin: Observation['origin'],
  log: Signed[],
  pem: string,
  extra: Expected[],
) {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519' || log.length !== r.days.length || log.length < 7) throw Error('Invalid key or length');
  let previous = '0'.repeat(64);
  const inventory = new Map(r.inventory.jobs.map((j) => [j.id, j.revision]));
  const begin = Date.parse(r.days[0].day);
  const calendar = expectedRuns(
    programs,
    begin,
    begin + day * log.length,
    log.flatMap(({ record }) => record.events ?? []),
  );
  calendar.push(...extra);
  return log.map(({ record, signature }, i) => {
    check(record, Date.now());
    if (
      !verify(null, bytes(record), key, Buffer.from(signature, 'base64')) ||
      record.previous !== previous ||
      record.origin !== origin ||
      record.agent !== r.agent ||
      record.revision !== r[origin] ||
      record.inventory !== r.inventory.fingerprint ||
      record.mode !== 'observed' ||
      record.day !== r.days[i].day ||
      record.leaks ||
      record.unintended ||
      (origin === 'candidate' && record.sent)
    )
      throw Error('Unverified observation');
    previous = hash([record, signature]);
    const start = Date.parse(record.day);
    if (record.events?.some((e) => e.agent !== r.agent || e.at < start || e.at >= start + day)) throw Error('Unbound occurrence');
    const due = calendar.filter((x) => x.at >= start && x.at < start + day);
    const rows = record.effects.map((x) => ({ agent: r.agent, job: x.job, occurrence: x.occurrence, at: x.at }));
    if (!checkRuns(due, rows, tolerance).matched) throw Error('Schedule mismatch');
    const times = new Map(due.map((x) => [x.occurrence, x.at]));
    for (const e of record.effects) {
      if (inventory.get(e.job) !== e.revision || e.outcome === 'held' || e.outcome === 'failed') throw Error('Unreconciled operation');
    }

    const effects = record.effects
      .map((x) => ({ ...x, at: times.get(x.occurrence) }))
      .sort((a, b) => a.occurrence.localeCompare(b.occurrence));
    return hash(record.events?.length ? [record.events, effects] : effects);
  });
}
export function outcomesFor(q: Queue, log: Decision[], reviewer: string) {
  if (!valid(reviewer)) throw Error('Reviewer required');
  const decisions = new Map(decide(q, log).decisions as [string, string][]);
  const history = new Map<string, Decision[]>();
  for (const d of log) {
    if (['statement', 'confirm'].includes(d.action) && !d.at) throw Error('Undated testimony');
    const list = history.get(d.ref) ?? [];
    list.push(d);
    history.set(d.ref, list);
  }
  return q.items.map((x) => {
    const action = decisions.get(x.ref);
    const outcome: 'linked' | 'confirmed' | 'held' | 'excluded' =
      (x.reason === 'linked' && !action) || action === 'report' || action === 'admit' || action === 'accept'
        ? 'linked'
        : action === 'confirm'
          ? 'confirmed'
          : action === 'replace-task' ||
              action === 'statement' ||
              action === 'reject' ||
              action === 'retire' ||
              action === 'retain' ||
              x.active === false
            ? 'excluded'
            : 'held';
    return {
      ref: x.ref,
      outcome,
      critical: x.active !== false && !!(x.critical || x.reason === 'identity'),
      receipt: hash(['journal77', reviewer, q.agent, q.profileKey, q.fingerprint, x, history.get(x.ref) ?? [], outcome]),
    };
  });
}
export function reconcileDecisions(
  q: Queue,
  decisions: { ref: string; outcome: 'linked' | 'confirmed' | 'excluded' | 'held'; receipt: string; critical: boolean }[],
) {
  const items = new Map(q.items.map((x) => [x.ref, x]));
  const totals = { total: q.items.length, confirmed: 0, linked: 0, held: 0, excluded: 0, critical: 0 };
  for (const d of decisions) {
    const row = items.get(d.ref);
    if (!row || !valid(d.receipt) || typeof d.critical !== 'boolean' || !['confirmed', 'linked', 'held', 'excluded'].includes(d.outcome))
      throw Error('Unreconciled row');
    if (d.outcome === 'linked' && !['linked', 'anchored', 'explicit'].includes(row.reason)) throw Error('Unsupported assertion');
    if (d.outcome === 'confirmed' && !row.claim) throw Error('Unusable evidence');
    if (d.critical && ['excluded', 'held'].includes(d.outcome)) totals.critical++;
    totals[d.outcome]++;
    items.delete(d.ref);
  }
  if (items.size) throw Error('Incomplete disposition');
  return totals;
}
export interface Handoff {
  source: string;
  verifiedSource: string;
  freshFloor: string;
  restoredFloor: string;
  backup: string;
  restored: string;
  sequence: { op: 'freeze' | 'drain' | 'verify' | 'candidate' | 'release' | 'resume'; pending: number; unresolved: number }[];
}
export function handoff(h: Handoff) {
  if (
    ![h.source, h.freshFloor, h.backup].every(valid) ||
    h.source !== h.verifiedSource ||
    h.freshFloor !== h.restoredFloor ||
    h.backup !== h.restored
  )
    throw Error('Stale recovery');
  const steps = ['freeze', 'drain', 'verify', 'candidate', 'release', 'resume'];
  if (
    h.sequence.length !== steps.length ||
    h.sequence.some(
      (s, i) => s.op !== steps[i] || !Number.isSafeInteger(s.pending) || s.pending < 0 || (i > 0 && s.pending !== 0) || s.unresolved !== 0,
    )
  )
    throw Error('Unfinished work');
  return { simulated: true, activeWriter: 'source', cutover: false, digest: hash(h) };
}
interface Packet {
  external?: ExternalCase[];
  transfer?: import('./materialize.ts').Transfer;
  journalDigest?: string;
  journal: Decision[];
  reviewer: string;
  approval: string;
  tolerance?: number;
  review: Review;
  source: Signed[];
  candidate: Signed[];
  recovery: Handoff;
  outcomes: Parameters<typeof reconcileDecisions>[1];
  cases: { job: string; revision: string; expected: string; run: Run }[];
  attestations: { id: string; revision: string; agent: string; inventory: string; candidate: string; test: string; signature: string }[];
}
function approvalBytes(p: Packet) {
  return Buffer.from(
    JSON.stringify([
      'readiness77',
      p.review,
      p.transfer,
      p.external,
      p.reviewer,
      p.journal ? hash(p.journal) : p.journalDigest,
      p.outcomes,
      p.recovery,
      p.cases,
      p.tolerance ?? 0,
    ]),
  );
}
export function signReview(p: Packet, key: string) {
  if (!valid(p.reviewer) || (!p.journal && !valid(p.journalDigest ?? '')) || createPublicKey(key).asymmetricKeyType !== 'ed25519')
    throw Error('Review identity required');
  return sign(null, approvalBytes(p), key).toString('base64');
}
export async function certify(packet: Packet, q: Queue, sourceKey: string, candidateKey: string) {
  const r = packet.review,
    base = assess(r),
    blockers = new Set(base.blockers);
  if (q.agent !== r.agent || q.fingerprint !== r.source || r.candidate === r.source) blockers.add('source');
  try {
    if (!verify(null, approvalBytes(packet), sourceKey, Buffer.from(packet.approval, 'base64'))) blockers.add('review signature');
    const active = r.inventory.jobs.filter((j) => !['retire', 'external'].includes(r.choices.find((c) => c.id === j.id)?.status ?? ''));
    const extra: Expected[] = [];
    const external = new Map((packet.external ?? []).map((p) => [p.job, p]));
    if (external.size !== (packet.external ?? []).length || packet.cases.some((c) => !active.some((j) => j.id === c.job)))
      throw Error('Unexpected cases');
    const begin = Date.parse(r.days[0].day);
    for (const j of r.inventory.jobs) {
      const choice = r.choices.find((c) => c.id === j.id);
      if (choice?.status !== 'external') continue;
      const contract = external.get(j.id);
      if (!contract || !choice.external || choice.test?.expected !== hash(contract)) throw Error('External approval required');
      extra.push(...externalRuns(contract, j, choice.external, begin, begin + day * r.days.length));
      external.delete(j.id);
    }
    if (external.size) throw Error('Unused external cases');
    const programs = active.map((j) => packet.cases.find((c) => c.job === j.id)!.run[0][0]);
    const source = chain(r, programs, packet.tolerance ?? 0, 'source', packet.source, sourceKey, extra),
      candidate = chain(r, programs, packet.tolerance ?? 0, 'candidate', packet.candidate, candidateKey, extra);
    const publicHash = (key: string) => digest(createPublicKey(key).export({ format: 'der', type: 'spki' }));
    if (publicHash(sourceKey) === publicHash(candidateKey) || source.some((x, i) => x !== candidate[i] || x !== r.days[i].expected))
      blockers.add('daily effects');
  } catch {
    blockers.add('observation receipts');
  }
  try {
    handoff(packet.recovery);
    ownershipTrial({
      agent: r.agent,
      source: r.source,
      candidate: r.candidate,
      baseline: packet.recovery.backup,
      restored: packet.recovery.restored,
      withdrawals: packet.recovery.freshFloor,
      latest: packet.recovery.restoredFloor,
      pending: packet.recovery.sequence.at(-1)!.pending,
      uncertain: packet.recovery.sequence.at(-1)!.unresolved,
    });
    if (packet.recovery.source !== r.source || packet.recovery.backup !== r.rollback.backup) blockers.add('recovery');
  } catch {
    blockers.add('recovery');
  }
  try {
    if (packet.journalDigest && packet.journalDigest !== hash(packet.journal)) throw Error('Journal changed');
    if (hash(outcomesFor(q, packet.journal, packet.reviewer)) !== hash(packet.outcomes)) throw Error('Unbound journal');
    const facts = reconcileDecisions(q, packet.outcomes);
    if (q.profileKey || packet.transfer) {
      if (!packet.transfer) throw Error('Destination evidence required');
      const transfer = (await import('./materialize.ts')).verifyTransfer(
        q,
        packet.journal,
        packet.transfer,
        candidateKey,
        r.candidate,
        packet.reviewer,
      );
      if (!transfer.ready) blockers.add('destination');
      facts.critical = transfer.openCritical;
    }
    if ((Object.keys(facts) as (keyof typeof facts)[]).some((k) => facts[k] !== r.facts[k])) blockers.add('reconciliation');
  } catch {
    blockers.add('reconciliation');
  }
  const coverage = matrix(r.inventory, r.choices);
  const decisions = new Map(r.choices.map((x) => [x.id, x]));
  const attestations = new Map(packet.attestations.map((x) => [x.id, x]));
  if (attestations.size !== packet.attestations.length || attestations.size !== coverage.length) blockers.add('attestations');
  for (const x of coverage) {
    const a = attestations.get(x.id),
      d = decisions.get(x.id);
    if (
      !a ||
      !d ||
      a.agent !== r.agent ||
      a.inventory !== r.inventory.fingerprint ||
      a.revision !== x.revision ||
      a.candidate !== r.candidate ||
      a.test !== hash(d) ||
      !verify(
        null,
        Buffer.from(JSON.stringify(['capability-v1', r.agent, r.source, r.candidate, a.inventory, a.id, a.revision, a.test])),
        sourceKey,
        Buffer.from(a.signature, 'base64'),
      )
    )
      blockers.add('capability receipt');
  }
  for (const job of r.inventory.jobs) {
    const samples = packet.cases.filter((c) => c.job === job.id);
    if (['retire', 'external'].includes(decisions.get(job.id)?.status ?? '')) {
      if (samples.length) blockers.add('retired work');
      continue;
    }
    if (!samples.length) blockers.add('missing rehearsal');
    let exercised = false;
    for (const sample of samples) {
      const [programs] = sample.run;
      if (
        sample.revision !== job.revision ||
        programs.length !== 1 ||
        programs[0].agent !== r.agent ||
        programs[0].source !== job.id ||
        programs[0].contract?.inventory !== r.inventory.fingerprint ||
        programs[0].contract?.revision !== job.revision
      ) {
        blockers.add('binding');
        continue;
      }
      const report = await replay(...sample.run);
      if (report.actions && report.coverage.matched) exercised = true;
      if (report.trace !== sample.expected || report.observations.some((o) => o.unverified) || !report.observations.length)
        blockers.add('effect mismatch');
    }
    if (!exercised) blockers.add('unexercised job');
    if (samples.length && decisions.get(job.id)?.test?.expected !== hash(samples.map((s) => s.expected)))
      blockers.add('unapproved outcome');
  }
  return {
    ...base,
    status: blockers.size ? 'blocked' : 'owner review required',
    blockers: [...blockers],
    cutover: false,
    receipt: hash(packet),
    observationDays: r.days.length,
    retained: packet.journal?.filter((x) => x.action === 'retain').length,
    excluded: r.facts.excluded,
    protected: r.facts.critical,
    rollbackChecked: !blockers.has('recovery') && !blockers.has('restore'),
    migrationAuthorized: false,
  };
}
export function attestCapability(r: Review, id: string, key: string) {
  const d = r.choices.find((x) => x.id === id);
  if (!d || !d.ownerReviewed || createPublicKey(key).asymmetricKeyType !== 'ed25519') throw Error('Unreviewed capability');
  const test = hash(d),
    inventory = r.inventory.fingerprint;
  return {
    agent: r.agent,
    candidate: r.candidate,
    id,
    revision: d.revision,
    inventory,
    test,
    signature: sign(
      null,
      Buffer.from(JSON.stringify(['capability-v1', r.agent, r.source, r.candidate, inventory, id, d.revision, test])),
      key,
    ).toString('base64'),
  };
}
