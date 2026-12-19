import { prepareAlerts, provisionalAlerts } from './collection.ts';
import { createPublicKey, verify } from 'node:crypto';
import { fingerprint as hash, valid } from './ledger78.ts';
import { lease } from './portable710.ts';
import { type Host, type Program, reviewState, workLog } from './programs.ts';
import { withdrawn } from './reasoning.ts';
import { atomic, pin } from './review710.ts';
import { changeReview, laneReview, trafficReview } from './workflow-review.ts';
import { openResult, sealResult } from './work-result.ts';

export type Workflow = { publisher: string; scope: string } & (
  | { kind: 'traffic'; sources: string[]; area?: { latitude: number; longitude: number; radiusMeters: number } }
  | { kind: 'day'; lane: string; audience: string }
  | { kind: 'change'; lane: string; audience: string; owner: string }
);
type Input = { agent: string; receipt: string; due: number; captured: number } & (
  | { kind: 'traffic'; alerts: Parameters<typeof prepareAlerts>[2] }
  | { kind: 'traffic'; snapshot: Parameters<typeof trafficReview>[1] }
  | { kind: 'day'; snapshot: Parameters<typeof laneReview>[1] }
  | { kind: 'change'; proposal: Parameters<typeof changeReview>[1]; evidence: Parameters<typeof changeReview>[2] }
);
type Choice = 'approve' | 'decline';
type Context = NonNullable<ReturnType<typeof lease>['workflow']>;
const freshness = 900000;

export function workflowRefs(w: Workflow, reviewer: string, operator: string) {
  if (!w || !valid(w.publisher) || !valid(w.scope) || [reviewer, operator].includes(w.publisher))
    throw Error('Invalid workflow publisher');
  const refs = [w.publisher, w.scope];
  if (w.kind === 'traffic') {
    if (
      !Array.isArray(w.sources) ||
      !w.sources.length ||
      w.sources.length > 512 ||
      !w.sources.every(valid) ||
      new Set(w.sources).size !== w.sources.length
    )
      throw Error('Invalid traffic inventory');
    if (
      w.area !== undefined &&
      (!w.area ||
        !Number.isFinite(w.area.latitude) ||
        Math.abs(w.area.latitude) > 90 ||
        !Number.isFinite(w.area.longitude) ||
        Math.abs(w.area.longitude) > 180 ||
        !Number.isSafeInteger(w.area.radiusMeters) ||
        w.area.radiusMeters < 1 ||
        w.area.radiusMeters > 500000)
    )
      throw Error('Invalid review area');
    return [...refs, ...w.sources];
  }
  if (!['day', 'change'].includes(w.kind) || !valid(w.lane) || !valid(w.audience)) throw Error('Invalid workflow audience');
  if (w.kind === 'change') {
    if (!valid(w.owner) || [reviewer, w.publisher].includes(w.owner)) throw Error('Missing owner key');
    refs.push(w.owner);
  }
  return [...refs, w.lane, w.audience];
}

function signed(expected: string, data: unknown, pem: string, signature: string) {
  if (
    typeof pem !== 'string' ||
    pem.length > 1024 ||
    !pem.startsWith('-----BEGIN PUBLIC KEY-----') ||
    typeof signature !== 'string' ||
    signature.length > 128
  )
    throw Error('Invalid workflow signature');
  const key = createPublicKey(pem);
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    hash(key.export({ type: 'spki', format: 'pem' })) !== expected ||
    !verify(null, Buffer.from(hash(data)), key, Buffer.from(signature, 'base64'))
  )
    throw Error('Unapproved workflow');
}

function prepare(h: Host, c: Context, input: Input) {
  const { policy: w, account, profile } = c;
  const base = { agent: h.agent, account, profile, scope: w.scope };
  if (w.kind === 'traffic') {
    if (input.kind !== 'traffic') throw Error('Wrong workflow input');
    if (w.area !== undefined) {
      if (!('alerts' in input) || 'snapshot' in input || !Array.isArray(input.alerts)) throw Error('Missing alert collection');
      const rules = { ...base, latitude: w.area.latitude, longitude: w.area.longitude, radiusMeters: w.area.radiusMeters };
      const alerts = input.alerts;
      const batch = prepareAlerts(rules, w.sources, alerts, input.captured);
      if (
        alerts.some(
          (row) =>
            input.captured - row.observed >= freshness || row.observed > input.captured || !Number.isSafeInteger(row.observed),
        )
      )
        throw Error('Stale alert source');
      const provisional = provisionalAlerts(rules, w.sources, alerts, input.captured);
      const confirmed = batch.items.map(({ id, source, expires }) => ({ id, source, expires, delivery: false }));
      const expires = Math.min(
        input.captured + freshness,
        ...alerts.map((a) => a.observed + freshness),
        ...provisional.map((a) => a.expires),
        ...confirmed.map((a) => a.expires ?? input.captured),
      );
      const refs = alerts.flatMap((row) => [row.revision, ...row.items.map((x) => x?.id).filter(valid)]);
      return {
        refs,
        result: { status: batch.coverage ? 'partial' : 'complete', coverage: batch.coverage, confirmed, provisional, expires },
      };
    }
    if (!('snapshot' in input) || 'alerts' in input || hash(input.snapshot.sources) !== hash(w.sources))
      throw Error('Changed inventory');
    const result = trafficReview(base, input.snapshot);
    return { refs: input.snapshot.observations.map((o) => o.id), result };
  }
  const lane = { ...base, lane: w.lane, audience: w.audience };
  if (w.kind === 'day' && input.kind === 'day' && input.snapshot.observed === input.captured) {
    const day = laneReview(lane, input.snapshot, input.captured);
    const status = day.overflow ? 'partial' : day.ids.length ? day.origin : 'empty';
    return { refs: [day.revision, ...day.ids], result: { ...day, status } };
  }
  if (w.kind === 'change' && input.kind === 'change') {
    const { kind, baseline, source, sentence, quote } = input.proposal;
    const change = changeReview(lane, input.proposal, input.evidence, input.captured);
    // Do not copy rejected evidence or arbitrary publisher fields into owner exports.
    const proposal = change.status === 'needs-owner' ? { kind, baseline, source, sentence, quote } : undefined;
    return { refs: [baseline, source, change.key, ...input.evidence.map((e) => e.id)], result: { ...change, proposal } };
  }
  throw Error('Wrong workflow input');
}

type Prepared = ReturnType<typeof prepare> & { ticket: string; captured: number };
const slot = (h: Host, p: Program, due: number) => hash(['workflow-v1', h.agent, p.portable, due]);

export function submitWorkflow(h: Host, p: Program, input: Input, key: string, signature: string, now = Date.now()) {
  const { due, captured } = input;
  if (
    input.agent !== h.agent ||
    input.receipt !== p.portable ||
    !Number.isSafeInteger(due) ||
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(captured) ||
    captured > now ||
    Math.max(due, now) - captured >= freshness
  )
    throw Error('Stale or foreign workflow');
  const { workflow: c } = lease(h, p, Math.max(now, due), due);
  if (!c || Buffer.byteLength(JSON.stringify(input)) > 32 * 1024 * 1024) throw Error('Invalid workflow input');
  signed(c.policy.publisher, input, key, signature);
  const value = prepare(h, c, input);
  const id = slot(h, p, due);
  const ticket = hash([id, hash(input), value.result]);
  return atomic(h, () => {
    const v = pin(h, c.profile);
    const active = reviewState(h).find((r) => r.id === p.id && r.version === p.version);
    if (
      !active ||
      !['suspended', 'ready'].includes(active.state) ||
      active.due !== due ||
      withdrawn(v, h.agent, [ticket, ...value.refs])
    )
      throw Error('Inactive workflow');
    h.db.exec('create table if not exists workflow_reviews(id text primary key,body text not null,decision text)');
    const existing = h.db.prepare('select body from workflow_reviews where id=?').get(id);
    if (existing) {
      if (JSON.parse(openResult(v, id, String(existing.body))).ticket !== ticket) throw Error('Conflicting review');
    } else {
      const sealed = sealResult(v, id, JSON.stringify({ ...value, captured, ticket }));
      h.db.prepare('insert into workflow_reviews(id,body) values(?,?)').run(id, sealed);
    }
    return { ticket, reviewOnly: true };
  });
}

function stored(h: Host, p: Program, c: Context, due: number) {
  const id = slot(h, p, due);
  if (!h.db.prepare("select 1 from sqlite_master where type='table' and name='workflow_reviews'").get()) return;
  const row = h.db.prepare('select body,decision from workflow_reviews where id=?').get(id);
  if (!row) return;
  const v = pin(h, c.profile);
  const item = JSON.parse(openResult(v, id, String(row.body))) as Prepared;
  if (withdrawn(v, h.agent, [item.ticket, ...item.refs])) return;
  const decision: Choice | null = row.decision === null ? null : JSON.parse(v.unseal(String(row.decision), item.ticket)).decision;
  return { item, decision };
}

export function runWorkflow(h: Host, p: Program, c: Context, now: number, due: number) {
  const record = stored(h, p, c, due);
  const flags = { reviewOnly: true, delivery: false, apply: false };
  if (
    !record ||
    record.item.captured > now ||
    now - record.item.captured >= freshness ||
    ('expires' in record.item.result && now >= (record.item.result.expires ?? 0))
  )
    return JSON.stringify({ ...flags, status: 'held' });
  return JSON.stringify({ ...flags, status: record.item.result.status, ticket: record.item.ticket });
}

export function readWorkflow(h: Host, p: Program, due: number, now = Date.now()) {
  if (!Number.isSafeInteger(due)) throw Error('Invalid occurrence');
  const { workflow: c } = lease(h, p, now, due);
  if (!c) throw Error('Not a workflow');
  const record = stored(h, p, c, due);
  const run = workLog(h, p.id, due).find(
    (r) => 'version' in r && r.version === p.version && 'status' in r && r.status === 'completed',
  );
  if (!record || !run?.result || JSON.parse(run.result).ticket !== record.item.ticket) throw Error('No completed review');
  const { ticket, captured, result } = record.item;
  return {
    agent: h.agent,
    receipt: p.portable,
    due,
    ticket,
    captured,
    result,
    decision: record.decision,
    reviewOnly: true,
    apply: false,
    delivery: false,
  };
}

// This is an immutable review annotation. There is deliberately no identity writer or delivery capability.
export function decideWorkflow(
  h: Host,
  p: Program,
  due: number,
  decision: Choice,
  key: string,
  signature: string,
  now = Date.now(),
) {
  return atomic(h, () => {
    const review = readWorkflow(h, p, due, now);
    const { workflow: c } = lease(h, p, now, due);
    if (!c || c.policy.kind !== 'change' || review.result.status !== 'needs-owner' || !['approve', 'decline'].includes(decision))
      throw Error('No pending change');
    signed(c.policy.owner, [review.ticket, decision], key, signature);
    const sealed = pin(h, c.profile).seal(JSON.stringify({ decision, key, signature, now }), review.ticket);
    if (
      !h.db.prepare('update workflow_reviews set decision=? where id=? and decision is null').run(sealed, slot(h, p, due)).changes
    )
      throw Error('Decision already recorded');
    return { decision, apply: false };
  });
}
