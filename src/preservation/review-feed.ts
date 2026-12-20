import { createPublicKey, verify } from 'node:crypto';
import type { Host, Program } from './programs.ts';
import { fingerprint as hash, valid } from './ledger78.ts';
import { atomic, pin } from './review710.ts';
import { classifySignal, signalRefs, type Observation, type Rule as SignalRule } from './workflow-signals.ts';
import { pageChange } from './collection.ts';
import { withdrawn } from './reasoning.ts';

interface Rule {
  metric: string;
  minimum?: number;
  maximum?: number;
}
export interface Policy {
  signal?: SignalRule;
  alternative?: { original: string; filter: string };
  sources?: string[];
  independent?: true;
  extracts?: true;
  alerts?: true;
  papers?: true;
  pages?: { id: string; revision: string }[];
  documents?: true;
  scope: string;
  publisher: string;
  freshness: number;
  rules: Rule[];
}
export interface Batch {
  filter?: string;
  receipts?: { id: string; revision: string; observed: number }[];
  coverage?: { expected: number; received: number; reason: 'denied' | 'missing' | 'limited' | 'unverified' | 'partial' };
  agent: string;
  receipt: string;
  scope: string;
  revision: string;
  account: string;
  due: number;
  captured: number;
  items: { id: string; signal?: Observation; source?: string; expires?: number; values: Record<string, number> }[];
}
interface Binding {
  retired?: number;
  policy: Policy;
  account: string;
  revision: string;
  profile: string;
  reviewer: string;
  operator: string;
}
const fields = (x: object, keys: string[]) => Object.keys(x).every((k) => keys.includes(k));
export function validatePolicy(p: Policy | undefined, reviewer: string, operator: string) {
  if (
    !p ||
    !fields(p, [
      'scope',
      'signal',
      'publisher',
      'alternative',
      'freshness',
      'rules',
      'sources',
      'independent',
      'extracts',
      'alerts',
      'documents',
      'pages',
      'papers',
    ]) ||
    (p.signal !== undefined && (!p.independent || p.papers || p.alerts || p.pages || p.alternative || p.extracts || p.freshness > 900000)) ||
    (p.papers !== undefined && (p.papers !== true || !p.independent || p.alerts || p.extracts || p.pages)) ||
    (p.alerts !== undefined && (p.alerts !== true || !p.independent || p.extracts)) ||
    (p.documents !== undefined && (p.documents !== true || !p.extracts || !p.independent)) ||
    (p.independent !== undefined && (p.independent !== true || !p.sources)) ||
    (p.extracts !== undefined && p.extracts !== true) ||
    (p.sources !== undefined &&
      (!Array.isArray(p.sources) ||
        !p.sources.length ||
        p.sources.length > 512 ||
        !p.sources.every(valid) ||
        new Set(p.sources).size !== p.sources.length)) ||
    (p.pages !== undefined &&
      (!p.independent ||
        p.alerts ||
        p.extracts ||
        !Array.isArray(p.pages) ||
        p.pages.length !== p.sources!.length ||
        new Set(p.pages.map((row) => row.id)).size !== p.pages.length ||
        p.pages.some((row) => !fields(row, ['id', 'revision']) || !p.sources!.includes(row.id) || !valid(row.revision)))) ||
    (p.alternative !== undefined &&
      (!p.alternative || !fields(p.alternative, ['original', 'filter']) || !p.independent || p.alerts || p.extracts || p.pages ||
        p.papers || !valid(p.alternative.original) || !valid(p.alternative.filter) || p.sources!.includes(p.alternative.original))) ||
    !valid(p.publisher) ||
    !valid(p.scope) ||
    [reviewer, operator].includes(p.publisher) ||
    !Number.isSafeInteger(p.freshness) ||
    p.freshness < 1 ||
    p.freshness > 86400000 ||
    !Array.isArray(p.rules) ||
    !p.rules.length ||
    p.rules.length > 16 ||
    new Set(p.rules.map((r) => r.metric)).size !== p.rules.length
  )
    throw Error('Invalid feed policy');
  if (
    (p.signal || p.pages || p.papers || p.alerts || p.documents || p.alternative) &&
    (p.rules.length !== 1 || p.rules[0].metric !== 'eligible' || p.rules[0].minimum !== 1 || p.rules[0].maximum !== undefined)
  )
    throw Error('Expected eligibility rule');
  if (p.signal !== undefined) signalRefs(p.signal);
  for (const r of p.rules) {
    if (
      !fields(r, ['metric', 'minimum', 'maximum']) ||
      typeof r.metric !== 'string' ||
      !/^[a-z][a-z0-9_]{0,31}$/.test(r.metric) ||
      (r.minimum === undefined && r.maximum === undefined) ||
      (r.minimum !== undefined && !Number.isSafeInteger(r.minimum)) ||
      (r.maximum !== undefined && !Number.isSafeInteger(r.maximum)) ||
      (r.minimum ?? -Infinity) > (r.maximum ?? Infinity)
    )
      throw Error('Invalid feed rule');
  }
}
function check(h: Host, p: Program, b: Binding, input: Batch, key: string, signature: string, now: number, due: number) {
  const { policy } = b;
  if (
    !fields(input, ['agent', 'receipt', 'account', 'scope', 'revision', 'due', 'captured', 'items', 'coverage', 'receipts', 'filter']) ||
    input.filter !== policy.alternative?.filter ||
    input.agent !== h.agent ||
    input.receipt !== p.portable ||
    input.scope !== policy.scope ||
    input.account !== b.account ||
    input.revision !== b.revision ||
    input.due !== due ||
    !Number.isSafeInteger(input.captured) ||
    input.captured <= 0 ||
    input.captured > now ||
    !Array.isArray(input.items) ||
    input.items.length > 40 ||
    new Set(input.items.map((x) => x.id)).size !== input.items.length
  )
    throw Error('Invalid feed scope');
  const c = input.coverage;
  if (
    c !== undefined &&
    (!c ||
      !fields(c, ['expected', 'received', 'reason']) ||
      !Number.isSafeInteger(c.expected) ||
      !Number.isSafeInteger(c.received) ||
      c.expected < 1 ||
      c.received < 0 ||
      c.received >= c.expected ||
      !['denied', 'missing', 'limited', 'unverified', 'partial'].includes(c.reason))
  )
    throw Error('Invalid coverage');
  if (policy.sources) {
    const receipts = input.receipts;
    if (
      !Array.isArray(receipts) ||
      receipts.length > policy.sources.length ||
      new Set(receipts.map((s) => s.id)).size !== receipts.length ||
      (c ? c.expected !== policy.sources.length || receipts.length !== c.received : receipts.length !== policy.sources.length) ||
      receipts.some(
        (s) =>
          !fields(s, ['id', 'revision', 'observed']) ||
          !policy.sources!.includes(s.id) ||
          !valid(s.revision) ||
          !Number.isSafeInteger(s.observed) ||
          s.observed <= 0 ||
          s.observed > input.captured,
      )
    )
      throw Error('Missing or foreign observation');
  } else if (input.receipts !== undefined) throw Error('Unbound sources');
  for (const item of input.items) {
    if (
      !fields(
        item,
        policy.signal ? ['id', 'values', 'source', 'signal'] : policy.alerts || policy.alternative ? ['id', 'values', 'source', 'expires'] : policy.independent ? ['id', 'values', 'source'] : ['id', 'values'],
      ) ||
      ((policy.alerts || policy.alternative) && (!Number.isSafeInteger(item.expires) || item.expires! <= input.captured)) ||
      (policy.independent && !input.receipts?.some((r) => r.id === item.source)) ||
      !valid(item.id) ||
      !item.values ||
      Array.isArray(item.values) ||
      Object.keys(item.values).length !== policy.rules.length ||
      ((policy.signal || policy.alerts || policy.documents || policy.papers || policy.alternative) && item.values.eligible !== 1) ||
      policy.rules.some((r) => !Object.hasOwn(item.values, r.metric) || !Number.isSafeInteger(item.values[r.metric]))
    )
      throw Error('Invalid feed item');
    if (policy.signal) {
      if (!item.signal || item.signal.source !== item.source) throw Error('Missing observation');
      const result = classifySignal({ agent: h.agent, account: b.account, profile: b.profile, scope: policy.scope },
        policy.signal, item.signal, input.receipts!.find(r => r.id === item.source)!.observed, input.captured);
      if (item.id !== result.id || !result.eligible) throw Error('Unverified observation');
    }
  }
  if (
    typeof key !== 'string' ||
    key.length > 1024 ||
    !key.startsWith('-----BEGIN PUBLIC KEY-----') ||
    typeof signature !== 'string' ||
    signature.length > 128
  )
    throw Error('Invalid feed key');
  const pub = createPublicKey(key);
  if (
    pub.asymmetricKeyType !== 'ed25519' ||
    hash(pub.export({ type: 'spki', format: 'pem' })) !== policy.publisher ||
    !verify(null, Buffer.from(hash(input)), pub, Buffer.from(signature, 'base64'))
  )
    throw Error('Unverified feed');
  if (policy.pages) {
    const expected = new Map<string, string>();
    for (const receipt of input.receipts!) {
      const old = policy.pages.find((p) => p.id === receipt.id)!.revision;
      if (old !== receipt.revision)
        expected.set(
          receipt.id,
          pageChange({ agent: h.agent, profile: b.profile, account: b.account, scope: policy.scope }, receipt.id, old, receipt.revision),
        );
    }
    if (
      expected.size !== input.items.length ||
      input.items.some((item) => expected.get(item.source!) !== item.id || item.values.eligible !== 1)
    )
      throw Error('Page changes do not match observations');
  }
  const oldest = Math.min(input.captured, ...(input.receipts ?? []).map((r) => r.observed));
  const evaluated = Math.max(now, due);
  if (evaluated - oldest >= policy.freshness) return false;
  // Supplemental stories expire independently. Alert batches still require every alert to be current.
  if (policy.alternative) return !input.items.length || input.items.some((item) => item.expires! > evaluated);
  return !policy.alerts || input.items.every((item) => item.expires! > evaluated);
}
function init(h: Host) {
  h.db.exec(
    'create table if not exists review_inputs(occurrence text primary key,payload text not null);create table if not exists review_seen(token text primary key);create table if not exists review_extracts(id text primary key,body text not null)',
  );
}
export function stageFeed(h: Host, p: Program, b: Binding, input: Batch, key: string, signature: string, now: number) {
  const at = input.due;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(at) || !check(h, p, b, input, key, signature, now, at)) throw Error('Stale feed');
  return atomic(h, () => {
    const v = pin(h, b.profile);
    if (
      !h.db
        .prepare("select 1 from native_work where id=? and source=? and version=? and due=? and state in ('ready','suspended')")
        .get(p.id, p.source, p.version, at)
    )
      throw Error('Not the current occurrence');
    init(h);
    const occurrence = hash([p.portable, at]);
    h.db.prepare('insert into review_inputs values(?,?)').run(occurrence, v.seal(JSON.stringify({ input, key, signature }), occurrence));
    return { occurrence, items: input.items.length };
  });
}
export function decideFeed(h: Host, p: Program, b: Binding, now: number, due: number) {
  return atomic(h, () => {
    const v = pin(h, b.profile);
    init(h);
    const occurrence = hash([p.portable, due]);
    const row = h.db.prepare('select payload from review_inputs where occurrence=?').get(occurrence);
    const review: string[] = [];
    const { policy } = b;
    const supplement = policy.signal
      ? { operation: policy.signal.kind, reviewOnly: true, delivery: false, apply: false, ...(b.retired ? { retired: b.retired } : {}) }
      : policy.alternative ? { originalCovered: false, reviewOnly: true, delivery: false } : {};
    if (!row) return JSON.stringify({ occurrence, status: 'missing', review, ...supplement });
    const { input, key, signature } = JSON.parse(v.unseal(String(row.payload), occurrence)) as {
      input: Batch;
      key: string;
      signature: string;
    };
    const fresh = check(h, p, b, input, key, signature, now, due);
    h.db.prepare('delete from review_inputs where occurrence=?').run(occurrence);
    if (!fresh) return JSON.stringify({ occurrence, status: 'expired', review, ...supplement });
    if (input.receipts?.some((r) => withdrawn(v, h.agent, [r.id, r.revision])))
      return JSON.stringify({ occurrence, status: 'withdrawn', review, ...supplement });
    const liveSignals = policy.signal && input.items.map(item =>
      classifySignal({ agent: h.agent, account: b.account, profile: b.profile, scope: policy.scope },
        policy.signal!, item.signal!, input.receipts!.find(r => r.id === item.source)!.observed, Math.max(now, due)));
    if (liveSignals?.some(s => withdrawn(v, h.agent, s.refs)))
      return JSON.stringify({ occurrence, status: 'withdrawn', review, ...supplement });
    const current = liveSignals ? input.items.filter((_, i) => liveSignals[i].eligible)
      : policy.alternative ? input.items.filter((item) => item.expires! > Math.max(now, due)) : input.items;
    const exclusions = policy.signal || policy.alternative
      ? { ...supplement, expiredItems: input.items.length - current.length }
      : b.retired ? { retired: b.retired } : {};
    if (policy.extracts) {
      const find = h.db.prepare('select body from review_extracts where id=?');
      const verified =
        input.items.length > 0 &&
        input.items.every((item) => {
          const row = find.get(item.id);
          if (!row) return false;
          const e = JSON.parse(v.unseal(String(row.body), hash([h.agent, p.portable, 'extract', item.id])));
          const observation = input.receipts?.find((r) => r.id === e.source);
          return (
            e.reviewer === b.reviewer &&
            e.observed <= input.captured &&
            now < e.expires &&
            (!policy.sources || (observation?.revision === e.revision && (!policy.independent || item.source === e.source))) &&
            !withdrawn(v, h.agent, [item.id, e.source, e.revision, e.receipt, e.reviewer])
          );
        });
      if (!verified) return JSON.stringify({ occurrence, status: 'unverified', review });
    }
    const matches = current.filter(
      (item) =>
        !withdrawn(v, h.agent, [item.id]) &&
        policy.rules.every((r) => item.values[r.metric] >= (r.minimum ?? -Infinity) && item.values[r.metric] <= (r.maximum ?? Infinity)),
    );
    if (input.coverage) {
      // Partial observations are diagnostics only. Recovery must still surface every eligible item.
      const partial = policy.independent
        ? {
            missing: policy.sources!.filter((id) => !input.receipts!.some((r) => r.id === id)),
            provisional: matches.map((item) => item.id),
          }
        : {};
      return JSON.stringify({ occurrence, status: 'incomplete', coverage: input.coverage, review, ...partial, ...exclusions });
    }
    if (liveSignals?.length && !current.length)
      return JSON.stringify({ occurrence, status: 'expired', review, ...exclusions });
    // Deduplicate only matching items. A later update may meet a previously unmet rule.
    const record = h.db.prepare('insert or ignore into review_seen values(?)');
    for (const item of matches) {
      const token = hash([
        h.agent,
        b.profile,
        p.source,
        b.account,
        policy.scope,
        ...(policy.signal ? ['signal', policy.signal.kind, item.source] : policy.alternative ? ['alternative', policy.alternative.original] : policy.independent && !policy.papers ? [item.source] : []),
        item.id,
      ]);
      if (record.run(token).changes) review.push(item.id);
    }
    return JSON.stringify({ occurrence, status: policy.alternative ? 'alternative' : review.length ? 'review' : 'clear', review, ...exclusions });
  });
}

interface Boundary {
  agent: string;
  profile: string;
  account: string;
  scope: string;
}
interface Quote {
  source: string;
  revision: string;
  text: string;
}
interface Evidence extends Boundary, Quote {
  approved: boolean;
  direct: boolean;
  authorVerified: boolean;
  critical: boolean;
  humanReviewed: boolean;
  observed: number;
  expires: number;
}
// A match says only that an extract has a current, individually reviewed source.
// It cannot validate an inference, grant memory access or authorize an identity change.
export function verifyExtracts(ctx: Boundary, claims: Quote[], evidence: Evidence[], now: number) {
  if (
    !ctx.agent ||
    ![ctx.profile, ctx.account, ctx.scope].every(valid) ||
    !Number.isSafeInteger(now) ||
    now <= 0 ||
    !Array.isArray(claims) ||
    !Array.isArray(evidence) ||
    !claims.length ||
    claims.length > 64 ||
    claims.length !== evidence.length
  )
    return false;
  const refs = new Map(evidence.map((x) => [x.source, x]));
  if (refs.size !== claims.length || new Set(claims.map((x) => x.source)).size !== claims.length) return false;
  return claims.every((x) => {
    const e = refs.get(x.source);
    return (
      !!e &&
      fields(x, ['source', 'revision', 'text']) &&
      valid(x.source) &&
      valid(x.revision) &&
      x.revision === e.revision &&
      typeof x.text === 'string' &&
      x.text.trim().length >= 16 &&
      x.text.length <= 4000 &&
      e.text === x.text &&
      e.agent === ctx.agent &&
      e.profile === ctx.profile &&
      e.scope === ctx.scope &&
      e.account === ctx.account &&
      e.approved === true &&
      e.direct === true &&
      e.authorVerified === true &&
      (e.critical === false || (e.critical === true && e.humanReviewed === true)) &&
      Number.isSafeInteger(e.observed) &&
      e.observed > 0 &&
      e.observed <= now &&
      now - e.observed < 86400000 &&
      Number.isSafeInteger(e.expires) &&
      e.expires > now
    );
  });
}
export async function inspectExtracts(
  h: Host,
  plan: Boundary & { operator: string; reviewer: string; claims: Quote[]; evidence: Evidence[] },
  key: string,
  signature: string,
  now = Date.now(),
) {
  const { verifyPlan } = await import('./review710.ts');
  const receipt = verifyPlan(h, plan, key, signature);
  if (!verifyExtracts(plan, plan.claims, plan.evidence, now)) throw Error('Unverified extracts');
  const vault = pin(h, plan.profile);
  const refs = [receipt, plan.reviewer, plan.account, plan.scope, ...plan.claims.flatMap((c) => [c.revision, c.source])];
  if (withdrawn(vault, h.agent, refs)) throw Error('Withdrawn evidence');
  return { receipt, matched: plan.claims.length, review: 'pending', recall: false, installation: false };
}
