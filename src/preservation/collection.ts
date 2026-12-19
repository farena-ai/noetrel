import { fingerprint as hash, valid } from './ledger78.ts';
import { digest } from './vault.ts';
import type { Batch } from './review-feed.ts';

interface Boundary {
  agent: string;
  profile: string;
  account: string;
  scope: string;
}
interface Rules extends Boundary {
  includeSummaries?: boolean;
  locations: string[];
  signals: string[];
  ageHours: number;
}
interface Snapshot<T> extends Boundary {
  id: string;
  revision: string;
  observed: number;
  items: T[];
}
const words = (s: string) =>
  ' ' +
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim() +
  ' ';
function terms(values: string[]) {
  if (
    !Array.isArray(values) ||
    values.length < 1 ||
    values.length > 64 ||
    values.some((v) => typeof v !== 'string' || v.length > 96 || !words(v).trim())
  )
    throw Error('Invalid filter');
  return values.map(words);
}
type Output = Pick<Batch, 'receipts' | 'items' | 'coverage'>;
type Headline = { id: string; published: number; title: string; summary?: string };
type Point = { latitude: number; longitude: number };
type Alert = Point & {
  id: string;
  active: boolean;
  verified: boolean;
  inScope?: boolean;
  beginTime: unknown;
  endTime: unknown;
  updateTime: unknown;
};

export function prepareHeadlines(
  rules: Rules,
  sources: string[],
  snapshots: Snapshot<Headline>[],
  now: number,
  independent = false,
): Output {
  const local = terms(rules.locations),
    signals = terms(rules.signals);
  if (
    !Number.isSafeInteger(rules.ageHours) ||
    rules.ageHours < 1 ||
    rules.ageHours > 168 ||
    (rules.includeSummaries !== undefined && typeof rules.includeSummaries !== 'boolean')
  )
    throw Error('Invalid collection');
  return collect(rules, sources, snapshots, now, independent, (item, observed) => {
    if (
      typeof item.title !== 'string' ||
      !item.title.trim() ||
      item.title.length > 2048 ||
      !Number.isSafeInteger(item.published) ||
      item.published <= 0 ||
      item.published > observed
    )
      return 'hold';
    const summary = rules.includeSummaries ? item.summary : undefined;
    // Only visible plain text from the article is eligible. Never scan query strings or markup.
    if (
      summary !== undefined &&
      (typeof summary !== 'string' || summary.length > 4096 || /[<>]|https?:|www\.|[\u0000-\u0008\u000b\u000c\u000e-\u001f]/i.test(summary))
    )
      return 'hold';
    if (now - item.published > rules.ageHours * 3600000) return 'skip';
    const parts = summary ? [words(item.title), words(summary)] : [words(item.title)];
    const found = (term: string) => parts.some((part) => part.includes(term));
    return local.some(found) && signals.some(found) ? 'match' : 'skip';
  });
}

// Times are epoch milliseconds. Missing values, seconds and malformed objects must never become "now".
function millis(value: unknown): number | undefined {
  const n =
    value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, 'time') ? (value as { time: unknown }).time : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 1e12 && n <= 8640000000000000 ? n : undefined;
}
function point(p: Point) {
  return Number.isFinite(p.latitude) && Math.abs(p.latitude) <= 90 && Number.isFinite(p.longitude) && Math.abs(p.longitude) <= 180;
}
function distance(a: Point, b: Point) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((a.latitude - b.latitude) * rad) / 2) ** 2 +
    Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(((a.longitude - b.longitude) * rad) / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function prepareAlerts(
  rules: Boundary & Point & { radiusMeters: number },
  sources: string[],
  snapshots: Snapshot<Alert>[],
  now: number,
): Output {
  return alertBatch(rules, sources, snapshots, now);
}

type Area = Boundary & Point & { radiusMeters: number };
type Pending = { source: string; id: string; expires: number; automation: false; delivery: false };

// This separate list never supplies an eligible item or a checkpoint receipt.
export function provisionalAlerts(rules: Area, sources: string[], snapshots: Snapshot<Alert>[], now: number): Pending[] {
  if (!Array.isArray(snapshots) || snapshots.length > 512 || new Set(snapshots.map(row => row.id)).size !== snapshots.length ||
      snapshots.reduce((n, row) => n + row.items.length, 0) > 10000) throw Error('Invalid collection');
  const pending: Pending[] = [];
  if (!snapshots.length) alertBatch(rules, sources, [], now);
  for (const row of snapshots) {
    const candidates: Pending[] = [];
    const batch = alertBatch(rules, sources, [row], now, candidates);
    if (batch.receipts?.length) pending.push(...candidates);
  }
  return [...new Map(pending.map(p => [p.source + p.id, p])).values()];
}

function alertBatch(rules: Area, sources: string[], snapshots: Snapshot<Alert>[], now: number, pending?: Pending[]): Output {
  if (!point(rules) || !Number.isSafeInteger(rules.radiusMeters) || rules.radiusMeters < 1 || rules.radiusMeters > 500000)
    throw Error('Invalid alert area');
  return collect(rules, sources, snapshots, now, true, (item, observed) => {
    // A local source filter may narrow the geographic rule, never expand it.
    if (item.inScope !== undefined && typeof item.inScope !== 'boolean') return 'hold';
    if (item.inScope === false) return 'skip';
    if (typeof item.active !== 'boolean') return 'hold';
    if (!item.active) return 'skip';
    if (!point(item)) return 'hold';
    if (distance(rules, item) > rules.radiusMeters) return 'skip';
    const begin = millis(item.beginTime),
      end = millis(item.endTime),
      updated = millis(item.updateTime);
    if (!begin || !end || !updated || begin >= end || updated > observed) return 'hold';
    if (end <= now || begin > observed) return 'skip';
    if (pending && item.verified === false) {
      pending.push({ source: snapshots[0].id, id: item.id, expires: end, automation: false, delivery: false });
      return 'skip';
    }
    if (item.verified !== true) return 'hold';
    return pending ? 'skip' : end;
  });
}

type ScopedEvent = { id: string; subject: string; audience: string; at: number; revision: string };

// Input must already be visibility-filtered. Only opaque, scope-bound revisions leave the cache.
export function eventCache(rules: Boundary, snapshot: Boundary & { observed: number; items: ScopedEvent[] }, now: number) {
  const { agent, profile, account, scope } = rules;
  const { observed, items } = snapshot;
  if (!agent || ![profile, account, scope].every(valid) || snapshot.agent !== agent || snapshot.profile !== profile ||
      snapshot.account !== account || snapshot.scope !== scope || !millis(now) || !millis(observed) || observed > now ||
      now >= observed + 900000 || !Array.isArray(items) || items.length > 100000) throw Error('Invalid event snapshot');
  const groups = new Map<string, Map<string, { at: number; revision: string }>>();
  for (const { id, subject, audience, at, revision } of items) {
    if (![id, subject, audience, revision].every(valid) || !millis(at) || at > observed) throw Error('Invalid scoped event');
    const key = hash([agent, profile, account, scope, subject, audience]);
    let group = groups.get(key);
    if (!group) {
      group = new Map();
      groups.set(key, group);
    }
    const previous = group.get(id);
    if (previous && (previous.at !== at || previous.revision !== revision)) throw Error('Conflicting event');
    group.set(id, { at, revision });
  }
  return [...groups.keys()].sort().map(key => {
    const recent = [...groups.get(key)!].sort(([a, x], [b, y]) => y.at - x.at || a.localeCompare(b)).slice(0, 20);
    return { key, revision: hash([key, recent]), expires: observed + 900000 };
  });
}

function collect<T extends { id: string }>(
  rules: Boundary,
  sources: string[],
  snapshots: Snapshot<T>[],
  now: number,
  independent: boolean,
  classify: (item: T, observed: number) => 'hold' | 'skip' | 'match' | number,
  sharedIds?: 'paper' | 'alternative',
): Output {
  if (
    !rules.agent ||
    ![rules.profile, rules.account, rules.scope].every(valid) ||
    !Number.isSafeInteger(now) ||
    now < 1 ||
    !sources.length ||
    sources.length > 512 ||
    !sources.every(valid) ||
    new Set(sources).size !== sources.length ||
    new Set(snapshots.map((s) => s.id)).size !== snapshots.length
  )
    throw Error('Invalid collection');
  const items = new Map<string, Batch['items'][number]>(),
    receipts: NonNullable<Batch['receipts']> = [];
  let reason: NonNullable<Batch['coverage']>['reason'] = 'missing';
  let budget = 10000;
  for (const row of snapshots) {
    if (
      row.agent !== rules.agent ||
      row.profile !== rules.profile ||
      row.account !== rules.account ||
      row.scope !== rules.scope ||
      !sources.includes(row.id) ||
      !valid(row.revision)
    )
      throw Error('Unexpected source');
    if (!Array.isArray(row.items) || (budget -= row.items.length) < 0) throw Error('Collection too large');
    if (!Number.isSafeInteger(row.observed) || row.observed <= 0 || row.observed > now) {
      reason = 'unverified';
      continue;
    }
    const candidates = new Map<string, Batch['items'][number]>();
    const seen = new Map<string, string>();
    let malformed = false;
    for (const item of row.items) {
      if (!item || !valid(item.id)) {
        malformed = true;
        break;
      }
      const verdict = classify(item, row.observed);
      const fingerprint = hash(item);
      if (verdict === 'hold' || (seen.has(item.id) && seen.get(item.id) !== fingerprint)) {
        malformed = true;
        break;
      }
      seen.set(item.id, fingerprint);
      if (verdict === 'skip') continue;
      const id = hash([rules.agent, rules.profile, rules.account, rules.scope, sharedIds ?? row.id, item.id]);
      if (items.has(id)) continue;
      candidates.set(id, {
        id,
        ...(independent ? { source: row.id } : {}),
        values: { eligible: 1 },
        ...(typeof verdict === 'number' ? { expires: verdict } : {}),
      });
    }
    if (malformed) {
      reason = 'unverified';
      continue;
    }
    if (candidates.size + items.size > 40) {
      reason = 'partial';
      continue;
    }
    for (const [key, value] of candidates) items.set(key, value);
    receipts.push({ id: row.id, revision: row.revision, observed: row.observed });
  }
  const selected = [...items.values()];
  if (receipts.length < sources.length)
    return { receipts, items: independent ? selected : [], coverage: { expected: sources.length, received: receipts.length, reason } };
  return { receipts, items: selected };
}

// Emit only registered opaque IDs. A partial set remains a diagnostic, never a complete observation.
export function reviewedItems(
  sources: string[],
  evidence: { source: string; revision: string; observed: number }[],
  ids: string[],
): Output {
  if (
    !ids.length ||
    ids.length > 40 ||
    ids.length !== evidence.length ||
    !ids.every(valid) ||
    new Set(ids).size !== ids.length ||
    new Set(evidence.map((e) => e.source)).size !== ids.length ||
    evidence.some((e) => !sources.includes(e.source) || !valid(e.revision))
  )
    throw Error('Unbound reviewed items');
  const receipts = evidence.map(({ source, revision, observed }) => ({ id: source, revision, observed }));
  const items = ids.map((id, i) => ({ id, source: evidence[i].source, values: { eligible: 1 } }));
  if (receipts.length === sources.length) return { items, receipts };
  return { items, receipts, coverage: { expected: sources.length, received: receipts.length, reason: 'missing' } };
}

interface Page extends Boundary {
  id: string;
  observed: number;
  status: number;
  verified?: boolean;
  text?: string;
}

// A fetch error never becomes a new baseline. Source text and fetch details stay with the collector.
export function preparePages(rules: Boundary, baseline: { id: string; revision: string }[], snapshots: Page[], now: number): Output {
  const originals = new Map(baseline.map((p) => [p.id, p.revision]));
  if (
    !rules.agent ||
    ![rules.profile, rules.account, rules.scope].every(valid) ||
    !Number.isSafeInteger(now) ||
    now < 1 ||
    !baseline.length ||
    baseline.length > 512 ||
    originals.size !== baseline.length ||
    baseline.some((p) => !valid(p.id) || !valid(p.revision)) ||
    new Set(snapshots.map((s) => s.id)).size !== snapshots.length
  )
    throw Error('Invalid comparison');
  const receipts: NonNullable<Batch['receipts']> = [],
    items: Batch['items'] = [];
  let reason: NonNullable<Batch['coverage']>['reason'] = 'missing';
  let remaining = 8 * 1024 * 1024;
  for (const page of snapshots) {
    const previous = originals.get(page.id);
    if (
      !previous ||
      page.agent !== rules.agent ||
      page.profile !== rules.profile ||
      page.account !== rules.account ||
      page.scope !== rules.scope
    )
      throw Error('Unexpected page');
    if (
      page.status !== 200 ||
      page.verified !== true ||
      typeof page.text !== 'string' ||
      !page.text.trim() ||
      !Number.isSafeInteger(page.observed) ||
      page.observed <= 0 ||
      page.observed > now
    ) {
      reason = page.status === 429 ? 'limited' : [401, 403].includes(page.status) ? 'denied' : 'unverified';
      continue;
    }
    if ((remaining -= Buffer.byteLength(page.text)) < 0) throw Error('Page collection too large');
    const revision = digest(page.text);
    if (revision !== previous) {
      if (items.length >= 40) {
        reason = 'partial';
        continue;
      }
      items.push({ id: pageChange(rules, page.id, previous, revision), source: page.id, values: { eligible: 1 } });
    }
    receipts.push({ id: page.id, revision, observed: page.observed });
  }
  if (receipts.length < baseline.length)
    return { items, receipts, coverage: { expected: baseline.length, received: receipts.length, reason } };
  return { items, receipts };
}

export function pageChange(rules: Boundary, source: string, previous: string, revision: string) {
  return hash(['page-change', rules.agent, rules.profile, rules.account, rules.scope, source, previous, revision]);
}

interface Paper {
  id: string;
  title: string;
  abstract: string;
  published: number;
  categories: string[];
}
interface Topic {
  category: string;
  all: { field: 'title' | 'abstract'; any: string[] }[];
}
const category = (s: string) => typeof s === 'string' && /^[a-z0-9][a-z0-9.-]{0,63}$/i.test(s);

// Apply private terms locally. A paper appearing in overlapping categories keeps one review identity.
export function preparePapers(
  rules: Boundary & { topics: Topic[]; ageHours: number },
  sources: string[],
  snapshots: Snapshot<Paper>[],
  now: number,
): Output {
  if (
    !Number.isSafeInteger(rules.ageHours) ||
    rules.ageHours < 1 ||
    rules.ageHours > 168 ||
    !Array.isArray(rules.topics) ||
    !rules.topics.length ||
    rules.topics.length > 16
  )
    throw Error('Invalid research filter');
  let budget = 128;
  const topics = rules.topics.map((topic) => {
    if (!category(topic.category) || !Array.isArray(topic.all) || !topic.all.length || topic.all.length > 8) throw Error('Invalid topic');
    const all = topic.all.map((group) => {
      if (!['title', 'abstract'].includes(group.field) || (budget -= group.any.length) < 0) throw Error('Invalid research terms');
      return { field: group.field, terms: terms(group.any) };
    });
    return { category: topic.category, all };
  });
  const revisions = new Map<string, string>();
  return collect(
    rules,
    sources,
    snapshots,
    now,
    true,
    (paper, observed) => {
      if (
        typeof paper.title !== 'string' ||
        !paper.title.trim() ||
        paper.title.length > 2048 ||
        typeof paper.abstract !== 'string' ||
        paper.abstract.length > 16384 ||
        !Number.isSafeInteger(paper.published) ||
        paper.published <= 0 ||
        paper.published > observed ||
        !Array.isArray(paper.categories) ||
        !paper.categories.length ||
        paper.categories.length > 64 ||
        !paper.categories.every(category)
      )
        return 'hold';
      const revision = hash([paper.title, paper.abstract, paper.published]);
      if (revisions.has(paper.id) && revisions.get(paper.id) !== revision) return 'hold';
      revisions.set(paper.id, revision);
      if (now - paper.published > rules.ageHours * 3600000) return 'skip';
      const text = { title: words(paper.title), abstract: words(paper.abstract) };
      return topics.some(
        (topic) =>
          paper.categories.includes(topic.category) &&
          topic.all.every((group) => group.terms.some((term) => text[group.field].includes(term))),
      )
        ? 'match'
        : 'skip';
    },
    'paper',
  );
}

type PublicItem = { id: string; published: number; text: string; visibility: string; original: boolean; sensitive: boolean };
type Alternative = { original: string; filter: string };

export function alternativeFilter(r: Rules) {
  return hash(['public-review-v1', r.agent, r.profile, r.account, r.scope, r.locations, r.signals, r.ageHours]);
}

// The operator strips markup and links locally. Never issue public searches with these private terms.
export function prepareAlternatives(
  r: Rules,
  policy: Alternative,
  sources: string[],
  snapshots: Snapshot<PublicItem>[],
  now: number,
) {
  const locations = terms(r.locations),
    signals = terms(r.signals);
  if (
    !policy ||
    !valid(policy.original) ||
    sources.includes(policy.original) ||
    policy.filter !== alternativeFilter(r) ||
    !Number.isSafeInteger(r.ageHours) ||
    r.ageHours < 1 ||
    r.ageHours > 168 ||
    !Array.isArray(snapshots) ||
    snapshots.length > sources.length
  )
    throw Error('Invalid alternative source');
  const revisions = new Map<string, string>();
  const batch = collect(
    r,
    sources,
    snapshots,
    now,
    true,
    (item, observed) => {
      if (
        item.visibility !== 'public' ||
        item.original !== true ||
        item.sensitive !== false ||
        !Number.isSafeInteger(item.published) ||
        item.published < 1 ||
        item.published > observed ||
        typeof item.text !== 'string' ||
        item.text.length > 4096 ||
        !item.text.trim() ||
        /[<>]|https?:|www\.|[\u0000-\u0008\u000b\u000c\u000e-\u001f]/i.test(item.text)
      )
        return 'hold';
      const fingerprint = hash([item.published, item.text]);
      if (revisions.has(item.id) && revisions.get(item.id) !== fingerprint) throw Error('Conflicting story revisions');
      revisions.set(item.id, fingerprint);
      const expires = item.published + r.ageHours * 3600000;
      if (!Number.isSafeInteger(expires) || expires <= now) return 'skip';
      const text = words(item.text);
      return locations.some((term) => text.includes(term)) && signals.some((term) => text.includes(term)) ? expires : 'skip';
    },
    'alternative',
  );
  return { ...batch, filter: policy.filter };
}
