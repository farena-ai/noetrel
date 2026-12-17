import { digest } from './vault.ts';
export const fingerprint = (v: unknown) => digest(JSON.stringify(v));
export const valid = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
export interface Source {
  agent: string;
  profile: string;
  id: string;
  revision: string;
  critical: boolean;
}
export interface Disposition extends Source {
  disposition: 'installed' | 'sealed' | 'retired' | 'pending' | 'invalid-aggregate';
  destination?: string;
  review?: string;
}
export interface Receipt {
  ref: string;
  destination: string;
  checks: string[];
}
export function evaluateTransfer(original: Source[], items: Disposition[], receipts: Receipt[]) {
  const seen = new Map(original.map((r) => [r.id, r])),
    checks = new Map(receipts.map((r) => [r.ref, r]));
  if (!original.length || seen.size !== original.length || checks.size !== receipts.length) throw Error('Ambiguous records');
  let recallable = 0,
    openCritical = 0,
    pending = 0;
  for (const row of items) {
    const src = seen.get(row.id);
    if (
      !src ||
      row.agent !== src.agent ||
      row.profile !== src.profile ||
      row.revision !== src.revision ||
      row.critical !== src.critical ||
      row.agent !== original[0].agent ||
      row.profile !== original[0].profile ||
      ![row.profile, row.id, row.revision].every(valid)
    )
      throw Error('Wrong profile or record revision');
    seen.delete(row.id);
    if (!['installed', 'sealed', 'retired', 'pending', 'invalid-aggregate'].includes(row.disposition)) throw Error('Invalid disposition');
    if (row.disposition === 'installed') {
      const check = checks.get(row.id);
      if (
        !check ||
        check.destination !== row.destination ||
        !valid(check.destination) ||
        !check.checks.length ||
        !check.checks.every(valid) ||
        new Set(check.checks).size !== check.checks.length
      )
        throw Error('Missing destination receipt');
      checks.delete(row.id);
      recallable++;
    } else if (row.disposition === 'pending') pending++;
    if (row.critical && (!['installed', 'invalid-aggregate'].includes(row.disposition) || !valid(row.review))) openCritical++;
  }
  if (seen.size || checks.size) throw Error('Incomplete accounting');
  return {
    total: original.length,
    recallable,
    preserved: items.length - pending,
    openCritical,
    pending,
    ready: !openCritical && !pending,
    cutover: false,
  };
}
