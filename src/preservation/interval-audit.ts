import { valid } from './ledger78.ts';

type Scope = { agent: string; account: string; profile: string; scope: string; job: string; version: number; minutes: number };
type Run = Scope & { side: 'source' | 'preview'; due?: number; started?: number; recorded?: number; finished: number };
type Input = { scope: Scope; asOf: number; tolerance: number; settle: number; source: Run[]; preview: Run[] };
const stamp = (n: number) => Number.isSafeInteger(n) && n > 0;

// Read-only diagnostics. Nearby finishes are not evidence of the same scheduled occurrence.
export function auditIntervals(input: Input) {
  return examineIntervals(input, false);
}
function examineIntervals(input: Input, single: boolean) {
  const { scope, asOf, tolerance, settle, source, preview } = input;
  if (
    typeof scope.agent !== 'string' ||
    !/^[a-z0-9-]{4,40}$/.test(scope.agent) ||
    ![scope.account, scope.profile, scope.scope, scope.job].every(valid) ||
    !stamp(scope.version) ||
    (!stamp(scope.minutes) && !(single && scope.minutes === 0)) ||
    scope.minutes > 525600 ||
    !stamp(asOf) ||
    !Number.isSafeInteger(tolerance) ||
    tolerance < 0 ||
    tolerance > 60000 ||
    !Number.isSafeInteger(settle) ||
    settle < tolerance ||
    settle > 86400000
  )
    throw Error('Invalid interval audit');
  const keys = ['agent', 'account', 'profile', 'scope', 'job', 'version', 'minutes'] as const;
  const starts = new Map<number, number>();
  let confirmedStarts = 0;
  function examine(side: Run['side'], runs: Run[]) {
    if (!Array.isArray(runs) || runs.length > 200000) throw Error('Invalid interval history');
    const stats = { count: runs.length, unknownStarts: 0, unknownDeadlines: 0, chainBreaks: 0, maxRuntime: 0, maxStartDelay: 0 };
    let previous = 0,
      observed = 0;
    for (const row of runs) {
      const { due, started, recorded, finished } = row;
      if (
        row.side !== side ||
        keys.some((k) => row[k] !== scope[k]) ||
        !stamp(finished) ||
        finished > asOf ||
        finished <= observed ||
        (recorded ?? finished) <= previous ||
        (recorded !== undefined &&
          (!stamp(recorded) || recorded > finished || recorded < (started ?? due ?? 1) || finished - recorded > 1000)) ||
        (started !== undefined && (!stamp(started) || started < previous || started > finished)) ||
        (due !== undefined && (!stamp(due) || due <= previous || due > (started ?? finished)))
      )
        throw Error('Invalid interval evidence');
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
      observed = finished;
      previous = recorded ?? finished;
    }
    return stats;
  }
  const left = examine('source', source),
    right = examine('preview', preview);
  const completions = { pairs: 0, unmatchedSource: 0, unmatchedPreview: 0, pending: 0 };
  matchFinishes(
    input,
    () => {
      completions.pairs++;
    },
    (side, k) => {
      if ((side === 'source' ? source : preview)[k].finished > asOf - settle) completions.pending++;
      else if (side === 'source') completions.unmatchedSource++;
      else completions.unmatchedPreview++;
    },
  );
  return { source: left, preview: right, completions, confirmedStarts };
}

function matchFinishes(
  { source, preview, tolerance }: Input,
  pair: (i: number, j: number) => void,
  unmatched: (side: Run['side'], k: number) => void,
) {
  let i = 0,
    j = 0;
  while (i < source.length || j < preview.length) {
    const a = source[i]?.finished ?? Infinity,
      b = preview[j]?.finished ?? Infinity;
    if (Math.abs(a - b) <= tolerance) {
      pair(i, j);
      i++;
      j++;
    } else {
      if (a < b) unmatched('source', i++);
      else unmatched('preview', j++);
    }
  }
}

// Follow the original matching order. A cycle index explains drift but never proves that work ran.
export function traceIntervals(input: Input & { firstDue: number }) {
  const { firstDue, source, preview, scope, tolerance, asOf, settle } = input;
  if (
    !stamp(firstDue) ||
    firstDue > asOf ||
    !source.length ||
    !preview.length ||
    (scope.minutes === 0 && (source.length > 1 || preview.length > 1)) ||
    [source[0], preview[0]].some(
      (r) =>
        (r.recorded ?? r.finished) < firstDue ||
        (r.due !== undefined && r.due !== firstDue) ||
        (r.started !== undefined && r.started < firstDue),
    ) ||
    (source[0].due === undefined && preview[0].due === undefined)
  )
    throw Error('Missing shared schedule anchor');
  const base = examineIntervals(input, true);
  const firstBreak = (list: Run[]) =>
    list.findIndex((row, k) => {
      if (!k) return false;
      const expected = (list[k - 1].recorded ?? list[k - 1].finished) + scope.minutes * 60000;
      return (row.due !== undefined && row.due !== expected) || (row.started ?? row.recorded ?? row.finished) < expected;
    });
  const breaks = [firstBreak(source), firstBreak(preview)].filter((v) => v >= 0);
  const boundary = breaks.length ? Math.min(...breaks) : Infinity;
  function explain(k: number) {
    const a = source[k],
      b = preview[k];
    if (k >= boundary) return 'chain-break';
    if (!a) return 'preview-ahead';
    if (!b) return 'source-ahead';
    if (a.due === undefined || b.due === undefined) return 'missing-deadline';
    if (a.due !== b.due) return 'shifted-deadline';
    if (a.started === undefined || b.started === undefined) return 'missing-start';
    if (Math.abs(a.started - b.started) > tolerance) return 'start-offset';
    if (Math.abs(a.finished - b.finished) <= tolerance) return 'clock-pair-displaced';
    return 'runtime';
  }
  function entry(side: Run['side'], k: number) {
    const a = source[k],
      b = preview[k];
    return {
      side,
      position: k + 1,
      reason: explain(k),
      deadlineDifferenceMs: a?.due !== undefined && b?.due !== undefined ? a.due - b.due : null,
      startDifferenceMs: a?.started !== undefined && b?.started !== undefined ? a.started - b.started : null,
      finishDifferenceMs: a && b ? a.finished - b.finished : null,
    };
  }
  const rows: ReturnType<typeof entry>[] = [];
  let crossCyclePairs = 0;
  matchFinishes(
    input,
    (i, j) => {
      if (i !== j) crossCyclePairs++;
    },
    (side, k) => {
      const row = (side === 'source' ? source : preview)[k];
      if (row.finished <= asOf - settle) rows.push(entry(side, k));
    },
  );
  return { ...base, crossCyclePairs, rows, reviewOnly: true };
}
