import type { Queue } from './recovery.ts';
import { digest } from './vault.ts';
type Item = Queue['items'][number];
export function priority(x: Item) {
  return x.critical || x.reason === 'identity' ? 3 : x.opposition || x.reason === 'binding' ? 2 : x.uses > 0 ? 1 : 0;
}
export function inventory(q: Queue) {
  const sources: Record<string, number> = {},
    reasons: Record<string, number> = {},
    cross: Record<string, number> = {};
  const seen = new Set<string>();
  let linked = 0,
    reviewable = 0,
    used = 0,
    inactive = 0;
  for (const row of q.items) {
    if (seen.has(row.ref)) throw Error('Duplicate inventory row');
    seen.add(row.ref);
    if (row.active === false) {
      inactive++;
      continue;
    }
    const name = row.sourceClass ?? 'unknown';
    sources[name] = (sources[name] ?? 0) + 1;
    reasons[row.reason] = (reasons[row.reason] ?? 0) + 1;
    const key = name + '/' + row.reason;
    cross[key] = (cross[key] ?? 0) + 1;
    if (row.reason === 'linked') linked++;
    else if (row.when && ['explicit', 'anchored'].includes(row.reason) && row.evidence.some((e) => e.relation === 'phrase')) reviewable++;
    if (row.uses > 0) used++;
  }
  const total = seen.size - inactive;
  return {
    version: 2,
    profile: q.profileKey,
    fingerprint: q.fingerprint,
    total,
    inactive,
    used,
    linked,
    reviewable,
    blocked: total - linked - reviewable,
    sources,
    reasons,
    cross,
  };
}
export function auditRows(q: Queue) {
  return q.items.map((x) => ({
    ref: x.ref,
    revision: x.revision,
    kind: x.sourceClass,
    reason: x.reason,
    priority: priority(x),
    blockers: [...new Set([...(x.reason === 'linked' ? [] : [x.reason]), ...x.warnings])],
    proof: digest(JSON.stringify([q.agent, q.profileKey, q.fingerprint, x])),
  }));
}
