import { createPublicKey, verify } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fingerprint as hash, valid } from './ledger78.ts';
import { atomic, pin, type Review, verifyPlan } from './review710.ts';
import { type Host, type Program, validateProgram, readField } from './programs.ts';
import { runAdapter, verifyService } from './adapters79.ts';
import { digest } from './vault.ts';
import { withdrawn } from './reasoning.ts';
import { validatePolicy, stageFeed, decideFeed, inspectExtracts, type Policy, type Batch } from './review-feed.ts';
import { signalRefs } from './workflow-signals.ts';
import { workflowRefs, runWorkflow, type Workflow } from './workflow-timer.ts';
type Request = Parameters<typeof runAdapter>[1];
type Service = Parameters<typeof runAdapter>[2][number] & { dependencies: string[] };
interface Grant extends Review {
  program: Program;
  until: number;
  service: string;
  registry: string;
  adapter: Request['adapter'] | 'telegram-owner' | 'planner-task' | 'repair-index' | 'local-summary' | 'review-feed' | 'workflow-review';
  workflow?: Workflow;
  policy?: Policy;
  retirement?: { entries: { source: string; revision: string }[]; key: string; signature: string };
  field?: string;
  input?: string;
  previous?: number;
}
interface Contract {
  grant: Grant;
  service: Service;
  key: string;
  signature: string;
}
const binding = (agent: string, receipt: string) => hash(['portable710', agent, receipt]);
// Keep the complete original inventory in the signed grant. Never fabricate a receipt for an excluded position.
function retiredSources(g: Grant) {
  const { retirement, ...original } = g;
  if (retirement === undefined) return [];
  const sources = g.policy?.sources;
  if (
    g.adapter !== 'review-feed' ||
    !g.policy?.independent ||
    g.policy.alternative !== undefined ||
    !sources ||
    !retirement ||
    !Array.isArray(retirement.entries) ||
    !retirement.entries.length ||
    retirement.entries.length >= sources.length ||
    new Set(retirement.entries.map((e) => e.source)).size !== retirement.entries.length ||
    retirement.entries.some(
      (e) =>
        !sources.includes(e.source) ||
        (g.policy?.pages && !g.policy.pages.some((page) => page.id === e.source && page.revision === e.revision)) ||
        !valid(e.revision) ||
        Object.keys(e).some((k) => k !== 'source' && k !== 'revision'),
    ) ||
    typeof retirement.key !== 'string' ||
    retirement.key.length > 1024 ||
    !retirement.key.startsWith('-----BEGIN PUBLIC KEY-----') ||
    typeof retirement.signature !== 'string' ||
    retirement.signature.length > 128
  )
    throw Error('Invalid retired positions');
  const key = createPublicKey(retirement.key);
  const receipt = hash(['retire-sources-v1', original, retirement.entries]);
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    hash(key.export({ type: 'spki', format: 'pem' })) !== g.operator ||
    !verify(null, Buffer.from(receipt), key, Buffer.from(retirement.signature, 'base64'))
  )
    throw Error('Missing operator approval for retired positions');
  return retirement.entries;
}
function prepare(h: Host, g: Grant, s: Service, now: number, due: number) {
  const p = g.program;
  validateProgram(h.agent, p);
  const local =
    g.adapter === 'telegram-owner'
      ? 'notify'
      : g.adapter === 'planner-task'
        ? 'task'
        : g.adapter === 'repair-index'
          ? 'repair-index'
          : g.adapter === 'local-summary'
            ? 'summarize'
            : undefined;
  if (
    p.action !== (local ?? 'monitor') ||
    p.portable !== undefined ||
    p.steps ||
    p.pipeline ||
    p.model ||
    (p.route && local !== 'notify') ||
    p.plugin ||
    p.input ||
    p.work ||
    !valid(g.registry) ||
    !Number.isSafeInteger(g.until) ||
    g.until < p.until ||
    now >= g.until ||
    !Number.isSafeInteger(now) ||
    due > now ||
    due < p.due ||
    now >= p.until ||
    s.root !== digest(realpathSync(h.dir)) ||
    !Array.isArray(s.dependencies) ||
    !s.dependencies.length ||
    s.dependencies.length > 4096 ||
    !s.dependencies.every(valid) ||
    new Set(s.dependencies).size !== s.dependencies.length
  )
    throw Error('Invalid portable contract');
  const r: Request = {
    agent: h.agent,
    profile: g.profile,
    service: g.service,
    root: s.root,
    account: s.account,
    revision: s.revision,
    job: p.source,
    at: due,
    expires: Math.min(p.until, due + 86400000),
    adapter: local ? 'check-store' : (g.adapter as Request['adapter']),
  };
  verifyService(h.agent, r, [s]);
  if (g.adapter !== 'workflow-review' && g.workflow !== undefined) throw Error('Unexpected workflow');
  if (g.adapter === 'review-feed' || g.adapter === 'workflow-review') {
    if (g.adapter === 'review-feed') validatePolicy(g.policy, g.reviewer, g.operator);
    else if (!g.workflow || g.policy !== undefined) throw Error('Invalid workflow contract');
    else workflowRefs(g.workflow, g.reviewer, g.operator);
    if (
      (p.trigger ?? 'timer') !== 'timer' ||
      p.contract ||
      g.field !== undefined ||
      g.input !== undefined ||
      g.previous !== undefined ||
      now >= r.expires
    )
      throw Error('Feed requires a timer without other actions');
    return undefined;
  }
  if (g.policy !== undefined) throw Error('Unexpected feed policy');
  if (local) {
    if (now >= r.expires || g.input !== undefined || g.field !== undefined || g.previous !== undefined)
      throw Error('Unexpected replacement');
    if (
      local === 'notify' &&
      (!p.route?.account ||
        p.route.channel !== 'telegram' ||
        hash(['telegram', p.route.account]) !== s.account ||
        !Number.isSafeInteger(Number(p.route.recipient)))
    )
      throw Error('Unverified owner delivery');
    return undefined;
  }
  if (now >= r.expires || !['check-store', 'inspect-field', 'advance-cursor'].includes(g.adapter)) throw Error('Unsupported operation');
  const bind = hash([h.agent, g.profile]);
  if (g.adapter === 'check-store') {
    if (g.input !== undefined || g.field !== undefined || g.previous !== undefined) throw Error('Unexpected field');
    r.expected = [{ kind: 'read', value: hash([bind, 'quick_check', 'ok']) }];
  } else {
    if (!valid(g.input) || !g.field) throw Error('Missing field');
    const f = readField(h, g.field, now);
    if (hash(f) !== g.input || f.provenance?.profile !== g.profile) throw Error('Unapproved field');
    r.field = g.field;
    r.input = g.input;
    r.expected = [{ kind: 'read', value: g.input }];
    if (g.adapter === 'advance-cursor') {
      if (
        p.minutes ||
        p.calendar ||
        (p.trigger && p.trigger !== 'timer') ||
        !Number.isSafeInteger(g.previous) ||
        g.previous! < 0 ||
        g.previous! >= f.revision
      )
        throw Error('One reviewed advance per field');
      const stream = hash([bind, p.source, g.field]);
      r.previous = g.previous;
      r.expected.push({ kind: 'cursor', value: hash([stream, g.previous, f.revision, g.input]) });
    } else if (g.previous !== undefined) throw Error('Unexpected cursor');
  }
  return r;
}
export function provision(h: Host, g: Grant, registry: Service[], key: string, signature: string) {
  const receipt = verifyPlan(h, g, key, signature);
  if (!Array.isArray(registry) || hash(registry) !== g.registry) throw Error('Unapproved inventory');
  const matches = registry.filter((x) => x.id === g.service);
  if (matches.length !== 1) throw Error('Ambiguous service');
  const service = matches[0];
  if (registry.some((x) => x.agent !== h.agent && (x.account === service.account || x.root === service.root)))
    throw Error('Shared service binding');
  const now = Date.now();
  prepare(h, g, service, Math.max(g.program.due, now), g.program.due);
  const retired = retiredSources(g);
  return atomic(h, () => {
    const v = pin(h, g.profile, true);
    if (
      withdrawn(v, h.agent, [
        receipt,
        ...retired.flatMap((e) => [e.source, e.revision]),
        ...(g.workflow ? [g.operator, ...workflowRefs(g.workflow, g.reviewer, g.operator)] : []),
        ...(g.policy ? [g.policy.publisher, g.policy.scope] : []),
        ...(g.policy?.signal ? signalRefs(g.policy.signal) : []),
        ...(g.policy?.alternative ? [g.policy.alternative.original, g.policy.alternative.filter] : []),
        g.reviewer,
        g.registry,
        g.service,
        service.account,
        service.revision,
        g.program.source,
        ...service.dependencies,
      ])
    )
      throw Error('Inactive grant');
    h.db.exec('create table if not exists portability_services(receipt text primary key,profile text,contract text)');
    h.db
      .prepare('insert into portability_services values(?,?,?)')
      .run(receipt, g.profile, v.seal(JSON.stringify({ grant: g, service, key, signature }), binding(h.agent, receipt)));
    return { ...g.program, portable: receipt };
  });
}
export function lease(h: Host, p: Program, now: number, due = p.due) {
  if (!valid(p.portable) || h.agent !== p.agent) throw Error('Wrong service');
  const row = h.db.prepare('select profile,contract from portability_services where receipt=?').get(p.portable);
  if (!row || !valid(row.profile)) throw Error('Unknown grant');
  const v = pin(h, row.profile);
  const { grant: g, service: s, key, signature } = JSON.parse(v.unseal(String(row.contract), binding(h.agent, p.portable))) as Contract;
  const retired = retiredSources(g);
  if (
    g.profile !== row.profile ||
    verifyPlan(h, g, key, signature) !== p.portable ||
    hash({ ...g.program, portable: p.portable }) !== hash(p) ||
    withdrawn(v, h.agent, [
      p.portable,
      ...(g.workflow ? [g.operator, ...workflowRefs(g.workflow, g.reviewer, g.operator)] : []),
      ...retired.flatMap((e) => [e.source, e.revision]),
      ...(g.policy ? [g.policy.publisher, g.policy.scope] : []),
      ...(g.policy?.signal ? signalRefs(g.policy.signal) : []),
      ...(g.policy?.alternative ? [g.policy.alternative.original, g.policy.alternative.filter] : []),
      g.reviewer,
      g.registry,
      g.service,
      s.revision,
      s.account,
      p.source,
      ...s.dependencies,
    ])
  )
    throw Error('Changed grant');
  const excluded = new Set(retired.map((e) => e.source));
  const policy =
    retired.length && g.policy
      ? {
          ...g.policy,
          sources: g.policy.sources!.filter((id) => !excluded.has(id)),
          ...(g.policy.pages ? { pages: g.policy.pages.filter((page) => !excluded.has(page.id)) } : {}),
        }
      : g.policy;
  return {
    request: prepare(h, g, s, now, due),
    service: s,
    workflow: g.workflow ? { policy: g.workflow, account: s.account, profile: g.profile } : undefined,
    feed: policy
      ? {
          policy,
          retired: retired.length,
          account: s.account,
          revision: s.revision,
          profile: g.profile,
          reviewer: g.reviewer,
          operator: g.operator,
        }
      : undefined,
  };
}
interface SourceDocument {
  agent: string;
  profile: string;
  account: string;
  scope: string;
  source: string;
  text: string;
}

// The reviewer signs the SHA-256 of the complete UTF-8 snapshot, not an isolated quote.
function confirmDocuments(plan: Parameters<typeof inspectExtracts>[1], sources: string[], documents?: SourceDocument[]) {
  if (!Array.isArray(documents) || documents.length !== plan.claims.length || documents.length > 40)
    throw Error('Missing source documents');
  let remaining = 8 * 1024 * 1024;
  for (const claim of plan.claims) {
    const doc = documents.find((row) => row.source === claim.source);
    if (
      !doc ||
      !sources.includes(doc.source) ||
      doc.agent !== plan.agent ||
      doc.profile !== plan.profile ||
      doc.account !== plan.account ||
      doc.scope !== plan.scope ||
      typeof doc.text !== 'string' ||
      (remaining -= Buffer.byteLength(doc.text)) < 0 ||
      digest(doc.text) !== claim.revision ||
      !('\n' + doc.text.replace(/\r\n/g, '\n') + '\n').includes('\n' + claim.text + '\n') ||
      /[\r\n]/.test(claim.text)
    )
      throw Error('Unconfirmed source document');
  }
}

// Only a separate reviewer can pin source evidence. Publishers submit the returned opaque IDs.
export async function registerExtracts(
  h: Host,
  p: Program,
  plan: Parameters<typeof inspectExtracts>[1],
  key: string,
  signature: string,
  now = Date.now(),
  documents?: SourceDocument[],
) {
  const checked = await inspectExtracts(h, plan, key, signature, now);
  return atomic(h, () => {
    const { feed } = lease(h, p, Math.max(now, p.due), p.due);
    if (
      !feed?.policy.extracts ||
      plan.profile !== feed.profile ||
      plan.account !== feed.account ||
      plan.scope !== feed.policy.scope ||
      plan.operator !== feed.operator ||
      plan.reviewer !== feed.reviewer ||
      hash(plan) !== checked.receipt
    )
      throw Error('Unbound extract review');
    if (feed.policy.documents) confirmDocuments(plan, feed.policy.sources!, documents);
    else if (documents !== undefined) throw Error('Document review requires a signed document policy');
    const v = pin(h, feed.profile);
    h.db.exec('create table if not exists review_extracts(id text primary key,body text not null)');
    const add = h.db.prepare('insert into review_extracts values(?,?) on conflict(id) do update set body=excluded.body');
    const ids = plan.claims.map((c) => {
      const { source, revision, text } = c;
      const id = hash([h.agent, p.portable, feed.account, feed.policy.scope, source, revision, text]);
      if (withdrawn(v, h.agent, [id, source, revision, checked.receipt, plan.reviewer])) throw Error('Withdrawn extract');
      const evidence = plan.evidence.find((e) => e.source === source)!;
      const body = {
        source,
        revision,
        receipt: checked.receipt,
        reviewer: plan.reviewer,
        observed: evidence.observed,
        expires: Math.min(evidence.expires, evidence.observed + 86400000),
      };
      add.run(id, v.seal(JSON.stringify(body), hash([h.agent, p.portable, 'extract', id])));
      return id;
    });
    return { ...checked, ids };
  });
}
export function submitFeed(h: Host, p: Program, input: Batch, key: string, signature: string, now = Date.now()) {
  const { feed } = lease(h, p, Math.max(now, input.due), input.due);
  if (!feed) throw Error('Not a reviewed feed');
  return stageFeed(h, p, feed, input, key, signature, now);
}
export async function execute(h: Host, p: Program, now: number, due: number) {
  const { request, service, feed, workflow } = lease(h, p, now, due);
  if (workflow) return runWorkflow(h, p, workflow, now, due);
  if (feed) return decideFeed(h, p, feed, now, due);
  if (!request) throw Error('Requires native runtime');
  const result = await runAdapter(h, request, [service], now);
  if (!result.compared) throw Error('Missing effects');
  return JSON.stringify({ receipt: p.portable, effects: result.proof, occurrence: result.occurrence });
}
