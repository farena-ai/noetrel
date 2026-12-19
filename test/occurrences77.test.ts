import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../src/preservation/vault.ts';
import { expectedRuns, checkRuns } from '../src/preservation/occurrences.ts';
import { compileWork } from '../src/preservation/qualification.ts';
const start = Date.UTC(2025, 0, 1),
  day = 86400000,
  program = {
    id: 'garden',
    source: digest('timer'),
    agent: 'orchid',
    version: 1,
    body: 'Check garden',
    action: 'monitor' as const,
    due: start + 15 * 3600000,
    until: start + 365 * day,
    limit: 480,
  };
test('full year preserves local clock through both DST changes and source interval anchors', () => {
  const events = expectedRuns([{ ...program, calendar: { expr: '0 9 * * *', zone: 'America/Chicago' } }], start, program.until);
  assert.equal(events.length, 365);
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: '2-digit', hourCycle: 'h23' });
  assert.ok(events.every((x) => formatter.format(new Date(x.at)) === '09'));
  for (const minutes of [3, 5, 10]) {
    const list = expectedRuns([{ ...program, minutes }], start + day + 80000, start + day * 2);
    assert.equal(list[0].at, start + day + minutes * 60000);
    assert.equal(
      checkRuns(
        list,
        list.map((e) => ({ ...e, agent: 'other' })),
        0,
      ).matched,
      false,
    );
  }
});
test('compiled timer rejects silently shifted cadence and action-only substitutions', () => {
  const revision = digest('job'),
    fingerprint = digest('index'),
    job = { id: program.source, revision, flags: [], destination: 'local', schedule: { kind: 'interval', minutes: 5 } };
  const inv = { fingerprint, files: {}, jobs: [job] };
  const plan = {
    agent: program.agent,
    program: { ...program, minutes: 10 },
    inventory: fingerprint,
    revision,
    purpose: 'health',
    reviewedFlags: [],
    permissions: ['monitor'],
    writes: [],
    inputs: [],
    delivery: 'none' as const,
    fallback: 'hold' as const,
  };
  assert.throws(() => compileWork(inv, plan));
  assert.equal(compileWork(inv, { ...plan, program: { ...program, minutes: 5 } }).minutes, 5);
  assert.throws(() =>
    compileWork(
      { ...inv, jobs: [{ ...job, schedule: { expr: '0 9 * * *', tz: 'UTC' } }] },
      { ...plan, program: { ...program, calendar: { expr: '0 9 * * *', zone: 'America/Chicago' } } },
    ),
  );
});

test('event-only jobs have an occurrence when requested, cross-day cooldown and per-agent targeting', async () => {
  const command = { ...program, due: start, trigger: 'command' as const };
  const events = [day - 60000, day + 60000, day + 120000].map((offset) => ({
    agent: program.agent,
    id: program.id,
    at: start + offset,
    trigger: 'command' as const,
  }));
  const list = expectedRuns([command], start, start + day * 2, events);
  assert.deepEqual(
    list.map((x) => x.at),
    [events[0].at, events[2].at],
  );
  const report = await (await import('../src/preservation/qualification.ts')).replay([command], start, 2, events);
  assert.deepEqual(report.coverage, { matched: true, missing: 0, duplicates: 0, unexpected: 0, late: 0, expected: 2, actual: 2 });
  assert.throws(() => expectedRuns([command], start, start + day * 2, [{ ...events[0], agent: 'another' }]));
});

test('observed completion anchors the next interval without moving or excusing the current dispatch', () => {
  const job = { ...program, minutes: 5, due: start, intervalFrom: 'completion' as const };
  const end = start + 11 * 60000;
  const [first] = expectedRuns([job], start, end);
  const finish = { occurrence: first.occurrence, finished: start + 110000 };
  const result = expectedRuns([job], start, end, [], [finish]);
  assert.deepEqual(result.map(v => v.at), [start, start + 410000]);
  assert.equal(checkRuns(result, result.slice(1), 30000).missing, 1);
  for (const bad of [[finish, finish], [{ ...finish, finished: start - 1 }], [{ ...finish, finished: end }], [{ ...finish, occurrence: digest('other') }]])
    assert.throws(() => expectedRuns([job], start, end, [], bad));
  assert.throws(() => expectedRuns([{ ...job, intervalFrom: 'phase' }], start, end, [], [finish]));
});
