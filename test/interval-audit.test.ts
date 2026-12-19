import assert from 'node:assert/strict';
import test from 'node:test';
import { auditIntervals } from '../src/preservation/interval-audit.ts';
import { digest } from '../src/preservation/vault.ts';

const scope = { agent: 'orchid', account: digest('one'), profile: digest('profile'), scope: digest('private'), job: digest('timer'), version: 1, minutes: 5 };
const at = 1_800_000_000_000;
const source = (finished: number, due?: number) => ({ ...scope, side: 'source' as const, finished: at + finished, due: due === undefined ? undefined : at + due });
const preview = (finished: number, due: number) => ({ ...scope, side: 'preview' as const, finished: at + finished, due: at + due, started: at + due + 500 });
const spec = { scope, asOf: at + 800000, tolerance: 30000, settle: 120000,
  source: [source(81000), source(471000, 381000)], preview: [preview(1000, 0), preview(302000, 301000), preview(701000, 602000)] };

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
  const sourceRuns = [source(900, 0), source(302000, 301000)].map(r => ({ ...r, started: r.due! + 100 }));
  const v = auditIntervals({ ...spec, source: sourceRuns, preview: spec.preview.slice(0, 2) });
  assert.equal(v.completions.pairs, 2);
  assert.equal(v.source.chainBreaks, 1);
  assert.equal(v.confirmedStarts, 1);
  assert.equal(auditIntervals({ ...spec, preview: [], source: [] }).confirmedStarts, 0);
});

test('a report rejects cross-agent, wrong-side, unbound, duplicated and impossible evidence', () => {
  for (const change of [{agent:'violet'}, {profile:digest('else')}, {account:digest('else')}, {scope:digest('else')},
    {job:digest('else')}, {version:2}, {minutes:6}, {side:'preview' as const}, {started:at+90000}, {finished:at+900000}]) {
    assert.throws(() => auditIntervals({...spec, source:[{...source(81000), ...change}]}));
  }
  assert.throws(() => auditIntervals({...spec, source:[source(100),source(100)]}));
  assert.throws(() => auditIntervals({...spec, tolerance:60001}));
  const other = {agent:'violet'};
  assert.equal(auditIntervals({...spec,scope:{...scope,...other},source:spec.source.map(r=>({...r,...other})),preview:[]}).source.count,2);
});
