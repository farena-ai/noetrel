import { valid } from './ledger78.ts';

type Scope = { agent: string; account: string; profile: string; scope: string; job: string; version: number; minutes: number };
type Run = Scope & { side: 'source' | 'preview'; due?: number; started?: number; finished: number };
type Input = { scope: Scope; asOf: number; tolerance: number; settle: number; source: Run[]; preview: Run[] };
const stamp = (n: number) => Number.isSafeInteger(n) && n > 0;

// Read-only diagnostics. Nearby finishes are not evidence of the same scheduled occurrence.
export function auditIntervals({ scope, asOf, tolerance, settle, source, preview }: Input) {
  if (typeof scope.agent !== 'string' || !/^[a-z0-9-]{4,40}$/.test(scope.agent) ||
      ![scope.account, scope.profile, scope.scope, scope.job].every(valid) ||
      !stamp(scope.version) || !stamp(scope.minutes) || scope.minutes > 525600 ||
      !stamp(asOf) || !Number.isSafeInteger(tolerance) || tolerance < 0 || tolerance > 60000 ||
      !Number.isSafeInteger(settle) || settle < tolerance || settle > 86400000) throw Error('Invalid interval audit');
  const keys = ['agent', 'account', 'profile', 'scope', 'job', 'version', 'minutes'] as const;
  const starts = new Map<number, number>();
  let confirmedStarts = 0;
  function examine(side: Run['side'], runs: Run[]) {
    if (!Array.isArray(runs) || runs.length > 200000) throw Error('Invalid interval history');
    const stats = { count: runs.length, unknownStarts: 0, unknownDeadlines: 0, chainBreaks: 0, maxRuntime: 0, maxStartDelay: 0 };
    let previous = 0;
    for (const row of runs) {
      const { due, started, finished } = row;
      if (row.side !== side || keys.some(k => row[k] !== scope[k]) || !stamp(finished) ||
          finished > asOf || finished <= previous ||
          (started !== undefined && (!stamp(started) || started < previous || started > finished)) ||
          (due !== undefined && (!stamp(due) || due <= previous || due > (started ?? finished)))) throw Error('Invalid interval evidence');
      if (started === undefined) stats.unknownStarts++;
      else stats.maxRuntime = Math.max(stats.maxRuntime, finished - started);
      if (due === undefined) stats.unknownDeadlines++;
      else {
        const broken = previous > 0 && due - previous !== scope.minutes * 60000;
        if (broken) stats.chainBreaks++;
        if (started !== undefined) {
          stats.maxStartDelay = Math.max(stats.maxStartDelay, started - due);
          if (!broken) {
            if (side === 'source') starts.set(due, started);
            else if (starts.has(due) && Math.abs(starts.get(due)! - started) <= tolerance) confirmedStarts++;
          }
        }
      }
      previous = finished;
    }
    return stats;
  }
  const left = examine('source', source), right = examine('preview', preview);
  const completions = { pairs: 0, unmatchedSource: 0, unmatchedPreview: 0, pending: 0 };
  let i = 0, j = 0;
  while (i < source.length || j < preview.length) {
    const a = source[i]?.finished ?? Infinity, b = preview[j]?.finished ?? Infinity;
    if (Math.abs(a - b) <= tolerance) {
      completions.pairs++;
      i++;
      j++;
    } else {
      if (Math.min(a, b) > asOf - settle) completions.pending++;
      else if (a < b) completions.unmatchedSource++;
      else completions.unmatchedPreview++;
      if (a < b) i++;
      else j++;
    }
  }
  return { source: left, preview: right, completions, confirmedStarts };
}
