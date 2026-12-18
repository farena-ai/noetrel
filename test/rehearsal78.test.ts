import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../src/preservation/vault.ts';
import { fingerprint as hash } from '../src/preservation/ledger78.ts';
const agent = 'orchid',
  job = digest('orchard'),
  revision = digest('review'),
  start = Date.UTC(2025, 0, 1),
  writer = digest('writer'),
  scope = digest('scope'),
  day = 86400000;
test('external effect evidence has its own schedule, owner, observed outcome and negative controls', async () => {
  const { externalRuns } = await import('../src/preservation/external.ts');
  const subject = { id: job, revision, destination: 'local', flags: [], schedule: { minutes: 720 } };
  const expected = [{ kind: 'cursor' as const, value: digest('advanced') }];
  const plan = {
    agent,
    job,
    revision,
    writer,
    scope,
    due: start,
    until: start + day * 7,
    minutes: 720,
    version: 1,
    expected,
    captured: expected,
    sent: 0,
  };
  const spec = { agent, writer, scope, fallback: 'hold' as const };
  const result = externalRuns(plan, subject, spec, start, start + 7 * day);
  assert.equal(result.length, 14);
  assert.equal(result[0].occurrence, hash([agent, job, 1, start]));
  for (const change of [
    { agent: 'other' },
    { scope: writer },
    { minutes: 480 },
    { captured: [] },
    { sent: 1 },
    { writer: scope },
    { revision: job },
  ])
    assert.throws(() => externalRuns({ ...plan, ...change }, subject, spec, start, start + 7 * day));
});
test('disposable single-writer trial rejects stale epochs, foreign ids, duplicates and an incomplete drain', async () => {
  const { ownershipTrial } = await import('../src/preservation/rehearsal.ts');
  const spec = {
    agent,
    source: writer,
    candidate: scope,
    baseline: job,
    restored: job,
    withdrawals: revision,
    latest: revision,
    pending: 0,
    uncertain: 0,
  };
  const result = ownershipTrial(spec);
  assert.equal(result.cutover, false);
  assert.equal(result.finalWriter, 'source');
  assert.equal(result.rejected, 5);
  assert.equal(result.restarts, 2);
  assert.equal(result.recovered, 1);
  assert.equal(ownershipTrial(spec).receipt, result.receipt);
  assert.notEqual(ownershipTrial({ ...spec, agent: 'second' }).receipt, result.receipt);
  for (const bad of [{ pending: 1 }, { uncertain: 1 }, { source: scope }, { restored: revision }, { latest: job }])
    assert.throws(() => ownershipTrial({ ...spec, ...bad }));
});
test('isolated replay compares effects and a changed workload cannot inherit an old receipt', async () => {
  const { rehearse } = await import('../src/preservation/rehearsal.ts');
  const program = {
    id: 'garden',
    agent,
    source: job,
    version: 1,
    due: start,
    until: start + day,
    limit: 1,
    action: 'task' as const,
    body: 'Review garden',
  };
  const plan = { agent, programs: [program], start, days: 1, events: [] };
  const result = await rehearse(plan);
  assert.equal(result.sent, 0);
  assert.equal(result.mode, 'synthetic');
  assert.equal(result.verified, false);
  assert.equal((await rehearse({ ...plan, expected: result.trace })).verified, true);
  await assert.rejects(rehearse({ ...plan, programs: [{ ...program, body: 'Changed' }], expected: result.trace }));
  await assert.rejects(rehearse({ ...plan, agent: 'another' }));
});
