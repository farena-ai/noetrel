import { fingerprint as hash, valid } from './ledger78.ts';

type Boundary = { agent: string; profile: string; account: string; scope: string };
export type Rule =
  | { kind: 'mirror' | 'reminder' | 'mention' | 'channel' }
  | { kind: 'owner-alert'; owner: string }
  | { kind: 'warning'; region: string }
  | { kind: 'retention'; retentionMs: number };

type Facts = { id: string; at: number; seen: boolean } & (
  | { kind: 'mirror'; pending: boolean; quiet: boolean }
  | { kind: 'reminder'; replied: boolean; due: number }
  | { kind: 'mention'; direct: boolean; addressed: boolean; lastNotice: number | null }
  | { kind: 'channel'; room: string; author: string; verified: boolean; bot: boolean; control: boolean }
  | { kind: 'owner-alert'; owner: string; alert: boolean; quiet: boolean }
  | { kind: 'warning'; region: string; severity: number; expires: number }
  | { kind: 'retention'; image: boolean; link: boolean; pinned: boolean; lastUse: number }
);
export type Observation = Boundary & { source: string; facts: Facts };
type Snapshot = Boundary & { id: string; revision: string; observed: number; items: Facts[] };
const day = 86400000;
const time = (v: number) => Number.isSafeInteger(v) && v >= 1e12 && v < 8640000000000000;
const exact = (v: object, keys: string[]) => Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const same = (a: Boundary, b: Boundary) =>
  a.agent === b.agent && a.profile === b.profile && a.account === b.account && a.scope === b.scope;

export function signalRefs(rule: Rule) {
  if (rule?.kind === 'warning' && exact(rule, ['kind', 'region']) && valid(rule.region)) return [rule.region];
  if (rule?.kind === 'owner-alert' && exact(rule, ['kind', 'owner']) && valid(rule.owner)) return [rule.owner];
  if (
    rule?.kind === 'retention' &&
    exact(rule, ['kind', 'retentionMs']) &&
    Number.isSafeInteger(rule.retentionMs) &&
    rule.retentionMs >= day
  )
    return [];
  if (['mirror', 'reminder', 'mention', 'channel'].includes(rule?.kind) && exact(rule, ['kind'])) return [];
  throw Error('Invalid observation rule');
}

// Recheck the signed facts at consumption. A caller-provided eligibility bit alone is never sufficient.
export function classifySignal(base: Boundary, rule: Rule, row: Observation, observed: number, now: number) {
  if (
    !row ||
    !same(base, row) ||
    !exact(row, ['agent', 'profile', 'account', 'scope', 'source', 'facts']) ||
    !valid(row.source) ||
    !time(observed) ||
    !time(now) ||
    observed > now
  )
    throw Error('Invalid observation boundary');
  const f = row.facts;
  if (!f || f.kind !== rule.kind || !valid(f.id) || !time(f.at) || f.at > observed || typeof f.seen !== 'boolean')
    throw Error('Invalid observation');
  const check = (flags: string[], other: string[] = []) => {
    if (
      !exact(f, ['kind', 'id', 'at', 'seen', ...flags, ...other]) ||
      flags.some((k) => typeof (f as Record<string, unknown>)[k] !== 'boolean')
    )
      throw Error('Invalid observation fields');
  };
  const id = hash([base.agent, base.profile, base.account, base.scope, rule.kind, row.source, f.id]);
  const refs = [id, f.id];
  let match = false;
  let expires = f.at + day;
  switch (f.kind) {
    case 'mirror':
      check(['pending', 'quiet']);
      match = f.pending && !f.quiet;
      break;
    case 'reminder':
      check(['replied'], ['due']);
      if (!time(f.due)) throw Error('Missing reminder deadline');
      match = !f.replied && f.due <= observed;
      break;
    case 'mention':
      check(['direct', 'addressed'], ['lastNotice']);
      if (f.lastNotice !== null && (!time(f.lastNotice) || f.lastNotice > observed)) throw Error('Unknown notice time');
      match = f.direct && f.addressed && (f.lastNotice === null || f.lastNotice <= observed - 900000);
      break;
    case 'channel':
      check(['verified', 'bot', 'control'], ['room', 'author']);
      if (!valid(f.author) || f.room !== row.source) throw Error('Unbound room or speaker');
      refs.push(f.author);
      match = f.verified && !f.bot && !f.control;
      break;
    case 'owner-alert':
      check(['alert', 'quiet'], ['owner']);
      if (rule.kind !== 'owner-alert' || f.owner !== rule.owner) throw Error('Wrong owner');
      match = f.alert && !f.quiet;
      break;
    case 'warning':
      check([], ['region', 'severity', 'expires']);
      if (!valid(f.region) || !Number.isSafeInteger(f.severity) || !time(f.expires)) throw Error('Invalid warning');
      expires = Math.min(expires, f.expires);
      match = rule.kind === 'warning' && rule.region === f.region && f.severity >= 3;
      break;
    case 'retention':
      check(['image', 'link', 'pinned'], ['lastUse']);
      if (!time(f.lastUse) || f.lastUse > observed) throw Error('Invalid last use');
      match = rule.kind === 'retention' && f.image && !f.link && !f.pinned && observed - f.lastUse > rule.retentionMs;
      break;
    default:
      throw Error('Unknown observation kind');
  }
  return { id, refs, eligible: match && !f.seen && expires > now };
}

export function prepareSignals(base: Boundary, rule: Rule, sources: string[], snapshots: Snapshot[], now: number) {
  signalRefs(rule);
  if (
    !/^[a-z0-9-]{4,40}$/.test(base.agent) ||
    ![base.profile, base.account, base.scope].every(valid) ||
    !time(now) ||
    !Array.isArray(sources) ||
    !sources.length ||
    sources.length > 512 ||
    !sources.every(valid) ||
    new Set(sources).size !== sources.length ||
    !Array.isArray(snapshots) ||
    snapshots.length > sources.length ||
    new Set(snapshots.map((s) => s.id)).size !== snapshots.length
  )
    throw Error('Invalid observation inventory');
  const receipts: { id: string; revision: string; observed: number }[] = [];
  const items: { id: string; source: string; values: { eligible: number }; signal: Observation }[] = [];
  let remaining = 10000;
  for (const snapshot of snapshots) {
    const { agent, profile, account, scope, id: source, observed, revision } = snapshot;
    if (
      !same(base, snapshot) ||
      !sources.includes(source) ||
      !valid(revision) ||
      !time(observed) ||
      observed > now ||
      !Array.isArray(snapshot.items) ||
      (remaining -= snapshot.items.length) < 0 ||
      !exact(snapshot, ['agent', 'profile', 'account', 'scope', 'id', 'revision', 'observed', 'items'])
    )
      throw Error('Unbound observation source');
    const seen = new Map<string, string>();
    for (const facts of snapshot.items) {
      const signal = { agent, profile, account, scope, source, facts };
      const result = classifySignal(base, rule, signal, observed, now);
      const itemRevision = hash(facts);
      if (seen.has(result.id)) {
        if (seen.get(result.id) !== itemRevision) throw Error('Conflicting observation');
        continue;
      }
      seen.set(result.id, itemRevision);
      if (!result.eligible) continue;
      if (items.length >= 40) throw Error('Split observation scope before review');
      items.push({ id: result.id, source, values: { eligible: 1 }, signal });
    }
    receipts.push({ id: source, revision, observed });
  }
  const coverage =
    receipts.length === sources.length
      ? undefined
      : { expected: sources.length, received: receipts.length, reason: 'missing' as const };
  return { items, receipts, ...(coverage ? { coverage } : {}) };
}
