import { createPublicKey, sign, verify } from 'node:crypto';
import { assess, matrix, replay } from './qualification.ts';
import { digest } from './vault.ts';
import type { Queue } from './recovery.ts';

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
    !record.effects.length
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
function chain(r: Review, origin: Observation['origin'], log: Signed[], pem: string) {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519' || log.length !== r.days.length || log.length < 7) throw Error('Invalid key or length');
  let previous = '0'.repeat(64);
  const inventory = new Map(r.inventory.jobs.map((j) => [j.id, j.revision]));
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
    const rows = new Set<string>();
    for (const e of record.effects) {
      if (inventory.get(e.job) !== e.revision || e.outcome === 'held' || e.outcome === 'failed') throw Error('Unreconciled operation');
      rows.add(e.job);
    }
    if (rows.size !== inventory.size) throw Error('Missing job result');
    return hash([...record.effects].sort((a, b) => a.occurrence.localeCompare(b.occurrence)));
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
  review: Review;
  source: Signed[];
  candidate: Signed[];
  recovery: Handoff;
  outcomes: Parameters<typeof reconcileDecisions>[1];
  cases: { job: string; revision: string; expected: string; run: Run }[];
  attestations: { id: string; revision: string; agent: string; inventory: string; candidate: string; test: string; signature: string }[];
}
export async function certify(packet: Packet, q: Queue, sourceKey: string, candidateKey: string) {
  const r = packet.review,
    base = assess(r),
    blockers = new Set(base.blockers);
  if (q.agent !== r.agent || q.fingerprint !== r.source || r.candidate === r.source) blockers.add('source');
  try {
    const source = chain(r, 'source', packet.source, sourceKey),
      candidate = chain(r, 'candidate', packet.candidate, candidateKey);
    const publicHash = (key: string) => digest(createPublicKey(key).export({ format: 'der', type: 'spki' }));
    if (publicHash(sourceKey) === publicHash(candidateKey) || source.some((x, i) => x !== candidate[i] || x !== r.days[i].expected))
      blockers.add('daily effects');
  } catch {
    blockers.add('observation receipts');
  }
  try {
    handoff(packet.recovery);
    if (packet.recovery.source !== r.source || packet.recovery.backup !== r.rollback.backup) blockers.add('recovery');
  } catch {
    blockers.add('recovery');
  }
  try {
    const facts = reconcileDecisions(q, packet.outcomes);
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
    if (!samples.length) blockers.add('missing rehearsal');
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
      if (report.trace !== sample.expected || report.observations.some((o) => o.unverified) || !report.observations.length)
        blockers.add('effect mismatch');
    }
    if (samples.length && decisions.get(job.id)?.test?.expected !== hash(samples.map((s) => s.expected)))
      blockers.add('unapproved outcome');
  }
  return {
    ...base,
    status: blockers.size ? 'blocked' : 'owner review required',
    blockers: [...blockers],
    cutover: false,
    receipt: hash(packet),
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
