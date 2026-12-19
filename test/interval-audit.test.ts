import assert from 'node:assert/strict';
import test from 'node:test';
import { auditIntervals, traceIntervals } from '../src/preservation/interval-audit.ts';
import { digest } from '../src/preservation/vault.ts';

const scope = {
  agent: 'orchid',
  account: digest('one'),
  profile: digest('profile'),
  scope: digest('private'),
  job: digest('timer'),
  version: 1,
  minutes: 5,
};
const at = 1_800_000_000_000;
const source = (finished: number, due?: number) => ({
  ...scope,
  side: 'source' as const,
  finished: at + finished,
  due: due === undefined ? undefined : at + due,
});
const preview = (finished: number, due: number) => ({
  ...scope,
  side: 'preview' as const,
  finished: at + finished,
  due: at + due,
  started: at + due + 500,
});
const spec = {
  scope,
  asOf: at + 800000,
  tolerance: 30000,
  settle: 120000,
  source: [source(81000), source(471000, 381000)],
  preview: [preview(1000, 0), preview(302000, 301000), preview(701000, 602000)],
};

test('completion audit keeps both sides of a mismatch and separates pending records', () => {
  const v = auditIntervals(spec);
  assert.deepEqual(v.completions, { pairs: 0, unmatchedSource: 2, unmatchedPreview: 2, pending: 1 });
  assert.equal(v.source.unknownStarts, 2);
  assert.equal(v.source.unknownDeadlines, 1);
  assert.equal(v.preview.maxRuntime, 98500);
  assert.equal(v.preview.maxStartDelay, 500);
  assert.equal(v.source.chainBreaks, 0);
  assert.equal(v.preview.chainBreaks, 0);
  assert.equal(v.confirmedStarts, 0);
});

test('nearby finishes cannot certify distinct deadlines or hide a broken chain', () => {
  const sourceRuns = [source(900, 0), source(302000, 301000)].map((r) => ({ ...r, started: r.due! + 100 }));
  const v = auditIntervals({ ...spec, source: sourceRuns, preview: spec.preview.slice(0, 2) });
  assert.equal(v.completions.pairs, 2);
  assert.equal(v.source.chainBreaks, 1);
  assert.equal(v.confirmedStarts, 1);
  assert.equal(auditIntervals({ ...spec, preview: [], source: [] }).confirmedStarts, 0);
});

test('a report rejects cross-agent, wrong-side, unbound, duplicated and impossible evidence', () => {
  for (const change of [
    { agent: 'violet' },
    { profile: digest('else') },
    { account: digest('else') },
    { scope: digest('else') },
    { job: digest('else') },
    { version: 2 },
    { minutes: 6 },
    { side: 'preview' as const },
    { started: at + 90000 },
    { finished: at + 900000 },
  ]) {
    assert.throws(() => auditIntervals({ ...spec, source: [{ ...source(81000), ...change }] }));
  }
  assert.throws(() => auditIntervals({ ...spec, source: [source(100), source(100)] }));
  assert.throws(() => auditIntervals({ ...spec, tolerance: 60001 }));
  const other = { agent: 'violet' };
  assert.equal(
    auditIntervals({ ...spec, scope: { ...scope, ...other }, source: spec.source.map((r) => ({ ...r, ...other })), preview: [] })
      .source.count,
    2,
  );
});

test('every unmatched timestamp keeps its side, position and explanation without inflating clock pairs', () => {
  const trace = traceIntervals({
    ...spec,
    firstDue: at,
    asOf: at + 900000,
    source: [{ ...source(61000, 0), started: at + 700 }, source(425000, 361000)],
    preview: [preview(1000, 0), preview(302000, 301000), preview(603000, 602000)],
  });
  assert.deepEqual(
    trace.rows.map((x) => x.reason),
    ['runtime', 'runtime', 'shifted-deadline', 'shifted-deadline', 'preview-ahead'],
  );
  assert.equal(trace.rows.length, 5);
  assert.equal(trace.completions.pairs, 0);
  assert.equal(trace.rows[0].side, 'preview');
  assert.equal(trace.rows[0].position, 1);
  assert.equal(trace.rows[0].startDifferenceMs, 200);
  assert.equal(trace.rows[0].finishDifferenceMs, 60000);
  assert.equal(trace.rows[2].startDifferenceMs, null);
});

test('a close finish from a different cycle never establishes same-deadline work', () => {
  const r = traceIntervals({
    ...spec,
    firstDue: at,
    asOf: at + 800000,
    source: [source(303000, 0)],
    preview: [preview(1000, 0), preview(302000, 301000), preview(701000, 602000)],
  });
  assert.equal(r.completions.pairs, 1);
  assert.equal(r.crossCyclePairs, 1);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].reason, 'missing-start');
  assert.equal(r.completions.pending, 1);
  assert.equal(r.confirmedStarts, 0);
});

test('trace distinguishes missing observations and broken chains from drift, using recorded completion when available', () => {
  const x = {
    ...spec,
    firstDue: at,
    asOf: at + 1000000,
    source: [source(81000), source(451000, 381000)],
    preview: [{ ...preview(1002, 0), recorded: at + 1000 }, preview(302000, 301000)],
  };
  const trace = traceIntervals(x);
  assert.equal(trace.rows[0].reason, 'missing-deadline');
  assert.equal(trace.rows[2].reason, 'shifted-deadline');
  assert.equal(trace.preview.chainBreaks, 0);
  assert.throws(() => traceIntervals({ ...x, firstDue: at + 1 }));
  assert.throws(() => traceIntervals({ ...x, source: [{ ...source(81000), agent: 'foreign' }] }));
  assert.throws(() => traceIntervals({ ...x, preview: [{ ...preview(1000, 0), recorded: at + 1001 }] }));
  assert.throws(() => traceIntervals({ ...x, preview: [{ ...preview(1000, 0), recorded: at + 499 }] }));
  assert.equal(traceIntervals({ ...x, preview: [preview(1002, 0), preview(302000, 301000)] }).rows[2].reason, 'chain-break');
  const one = traceIntervals({
    ...x,
    scope: { ...scope, minutes: 0 },
    source: [{ ...source(60000, 0), minutes: 0, started: at + 45000 }],
    preview: [{ ...preview(1000, 0), minutes: 0 }],
  });
  assert.equal(one.rows[0].reason, 'start-offset');
  assert.throws(() =>
    traceIntervals({ ...x, scope: { ...scope, minutes: 0 }, source: x.source.map((y) => ({ ...y, minutes: 0 })), preview: [] }),
  );
});

test('observed timestamps cannot conceal duplicate or reversed recorded finishes', () => {
  const a = { ...source(2000), recorded: at + 1900 };
  for (const b of [source(2000), { ...source(2100), recorded: at + 1800 }]) {
    assert.throws(() => traceIntervals({ ...spec, firstDue: at, source: [a, b] }));
  }
  assert.throws(() => traceIntervals({ ...spec, firstDue: at, source: [{ ...source(2), recorded: at - 1 }] }));
});
