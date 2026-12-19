import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync, sign } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { digest } from '../src/preservation/vault.ts';
import { fingerprint as hash } from '../src/preservation/ledger78.ts';
import { changeProgram, enroll, dispatch, reviewState, workLog, controlVault } from '../src/preservation/programs.ts';
import { withdraw } from '../src/preservation/reasoning.ts';
import { provision } from '../src/preservation/portable710.ts';
import { submitWorkflow, readWorkflow, decideWorkflow, type Workflow } from '../src/preservation/workflow-timer.ts';
import { draftChange } from '../src/preservation/workflow-review.ts';
import { openQueue } from '../src/preservation/records.ts';

function keys() {
  const k = generateKeyPairSync('ed25519');
  const pub = k.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { pub, sign: (value: unknown) => sign(null, Buffer.from(hash(value)), k.privateKey).toString('base64') };
}

function fixture(t: TestContext, kind: Workflow['kind'], agent = 'main', live = false) {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-'));
  const file = join(dir, 'sara.db');
  const h = { agent, dir, db: new DatabaseSync(file), handle: async () => assert.fail('unexpected handler') };
  t.after(() => {
    h.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const reviewer = keys(),
    publisher = keys(),
    owner = keys(),
    due = Date.now() - 1000;
  const base = { agent, profile: digest(agent), account: digest(agent + 'account'), scope: digest('room') };
  const lane = { ...base, lane: digest('lane'), audience: digest('audience') };
  const service = {
    agent,
    profile: base.profile,
    account: base.account,
    root: digest(realpathSync(dir)),
    id: digest('service'),
    enabled: true,
    revision: digest('rev'),
    dependencies: [digest('module')],
  };
  const program = {
    agent,
    id: 'monitor',
    version: 1,
    action: 'monitor' as const,
    source: digest('source'),
    body: 'Review updates',
    minutes: 5,
    limit: 300,
    due,
    until: due + 86400000,
  };
  const sources = [digest('one'), digest('two')];
  const policy = { publisher: hash(publisher.pub), scope: base.scope };
  const workflow: Workflow =
    kind === 'traffic'
      ? { ...policy, kind, sources, ...(live ? { area: { latitude: 41, longitude: 20, radiusMeters: 500 } } : {}) }
      : {
          ...policy,
          lane: lane.lane,
          audience: lane.audience,
          ...(kind === 'change' ? { kind, owner: hash(owner.pub) } : { kind }),
        };
  const grant = {
    agent,
    profile: base.profile,
    program,
    until: program.until,
    adapter: 'workflow-review' as const,
    service: service.id,
    registry: hash([service]),
    reviewer: hash(reviewer.pub),
    operator: digest('operator'),
    workflow,
  };
  const bind = (plan: typeof grant) => provision(h, plan, [service], reviewer.pub, reviewer.sign(plan));
  const job = bind(grant);
  enroll(h, job);
  const header = { agent, due, receipt: job.portable, captured: due - 100 };
  const event = {
    ...lane,
    at: due - 1000,
    id: digest('evidence'),
    visible: true,
    control: false,
    derivative: false,
    text: 'Please keep all my appointments in the morning.',
    direct: true,
    authorVerified: true,
    corrected: false,
    sensitive: false,
  };
  const day = {
    ...header,
    kind: 'day' as const,
    snapshot: {
      ...lane,
      zone: 'UTC',
      date: new Date(event.at).toISOString().slice(0, 10),
      observed: header.captured,
      events: [event],
    },
  };
  const change = {
    ...header,
    kind: 'change' as const,
    evidence: [event],
    proposal: {
      ...lane,
      baseline: digest('baseline'),
      kind: 'knowledge' as const,
      source: event.id,
      quote: event.text,
      sentence: 'I prefer morning appointments.',
    },
  };
  const traffic = {
    ...header,
    kind: 'traffic' as const,
    snapshot: {
      ...base,
      sources,
      reports: [{ ...base, id: sources[0], ok: true, fetched: 2, duplicates: 1, stored: 1, queued: 0 }],
      observations: [{ ...base, id: event.id, source: sources[0], queued: false }],
    },
  };
  const submit = (x: Parameters<typeof submitWorkflow>[2], signer = publisher) =>
    submitWorkflow(h, job, x, signer.pub, signer.sign(x), due);
  const read = () => readWorkflow(h, job, due, due + 1);
  const run = async (now = due) => {
    changeProgram(h, job.id, 'resume', due - 1);
    await dispatch(h, 'timer', now);
    return JSON.parse(String(workLog(h, job.id)[0].result));
  };
  return { h, file, job, submit, read, run, day, change, traffic, due, owner, publisher, grant, bind, event };
}

test('traffic holds missing sources through restart, rejects replacement, missing input and cross-agent use', async (t) => {
  const { h, file, job, due, traffic, run, read, submit, publisher, bind, grant } = fixture(t, 'traffic');
  const other = fixture(t, 'traffic', 'other');
  assert.throws(() => other.submit(traffic, publisher));
  assert.throws(() => bind({ ...grant, workflow: { ...grant.workflow, publisher: grant.reviewer } }));
  assert.throws(() => submit(traffic, other.publisher));
  assert.throws(() => submit({ ...traffic, snapshot: { ...traffic.snapshot, sources: traffic.snapshot.sources.slice(0, 1) } }));
  assert.throws(() => submit({ ...traffic, due: due + 1 }));
  assert.throws(() => submit({ ...traffic, captured: due - 900000 }));
  assert.deepEqual(submit(traffic), submit(traffic));
  assert.throws(() => submit({ ...traffic, captured: due - 1 }));
  assert.throws(read);
  assert.equal((await run()).status, 'partial');
  h.db.close();
  h.db = new DatabaseSync(file);
  assert.equal(read().result.status, 'partial');
  assert.throws(() => submit(traffic));
  await dispatch(h, 'timer', due);
  assert.equal(workLog(h, job.id).length, 1);
  await dispatch(h, 'timer', due + 300000);
  assert.equal(JSON.parse(String(workLog(h, job.id)[0].result)).status, 'held');
  assert.throws(() => readWorkflow(h, job, due + 300000, due + 300000));
  changeProgram(h, job.id, 'suspend', due + 300001);
  assert.equal(reviewState(h)[0].state, 'suspended');
  assert.equal(read().result.status, 'partial');
  withdraw(controlVault(h), h.agent, traffic.snapshot.sources[1]);
  assert.throws(read);
});

test('event results survive a process boundary with private text sealed, and respect later withdrawals', async (t) => {
  const { h, file, job, due, day, read, submit, run, event } = fixture(t, 'day');
  assert.throws(() => submit({ ...day, snapshot: { ...day.snapshot, audience: digest('foreign') } }));
  submit(day);
  const log = await run();
  assert.equal(log.status, 'extract');
  assert.ok(!JSON.stringify(log).includes(event.text));
  assert.ok(!readFileSync(file).includes(event.text));
  const input = join(h.dir, 'operation.json'),
    output = join(h.dir, 'out');
  const data = JSON.stringify({ operation: 'read-workflow', agent: h.agent, program: job, due, output });
  writeFileSync(input, data);
  const pass = digest('example');
  const child = spawnSync(
    process.execPath,
    ['scripts/preserve.ts', 'program', h.dir, h.agent, input, digest(data), '--offline-approved'],
    { input: pass, encoding: 'utf8' },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.ok(!child.stdout.includes(event.text));
  assert.deepEqual(openQueue(h.agent, pass, readFileSync(output)), read());
  withdraw(controlVault(h), h.agent, event.id);
  assert.throws(read);
});

test('late input cannot generate a successful review and a withheld event cannot authorize a change', async (t) => {
  const one = fixture(t, 'day');
  one.submit(one.day);
  assert.equal((await one.run(one.due + 900000)).status, 'held');
  assert.throws(one.read);
  const { h, job, change, submit, event, run, read, owner, due } = fixture(t, 'change');
  submit({ ...change, evidence: [{ ...event, corrected: true }] });
  assert.equal((await run()).status, 'hold');
  const value = read();
  assert.ok(!JSON.stringify(value).includes(event.text));
  assert.throws(() => decideWorkflow(h, job, due, 'approve', owner.pub, owner.sign([value.ticket, 'approve']), due + 1));
});

test('only the owner can record one decision on this proposal, without applying it', async (t) => {
  const { h, job, change, submit, run, read, owner, publisher, due } = fixture(t, 'change');
  submit(change);
  assert.equal((await run()).status, 'needs-owner');
  const value = read();
  assert.equal('proposal' in value.result && value.result.proposal?.sentence, change.proposal.sentence);
  const decide = (k: typeof owner, choice: 'approve' | 'decline', ticket = value.ticket) =>
    decideWorkflow(h, job, due, choice, k.pub, k.sign([ticket, choice]), due + 1);
  assert.throws(() => decide(publisher, 'approve'));
  assert.throws(() => decide(owner, 'approve', digest('other')));
  assert.deepEqual(decide(owner, 'decline'), { decision: 'decline', apply: false });
  assert.throws(() => decide(owner, 'approve'));
  assert.equal(read().decision, 'decline');
  assert.equal(read().apply, false);
  withdraw(controlVault(h), h.agent, change.proposal.baseline);
  assert.throws(read);
});

test('fresh traffic distinguishes unverified matches from confirmed reports, even after retries', async (t) => {
  const { traffic, run, submit, read, due, job, h, publisher } = fixture(t, 'traffic', 'main', true);
  const { agent, account, profile, scope, sources } = traffic.snapshot;
  const point = { latitude: 41, longitude: 20 };
  const item = {
    ...point,
    id: digest('test'),
    active: true,
    beginTime: due - 4000,
    updateTime: due - 3000,
    endTime: due + 60000,
    verified: false,
  };
  const row = {
    agent,
    account,
    profile,
    scope,
    id: sources[0],
    revision: digest('roads'),
    observed: due - 1000,
    items: [item, item],
  };
  const { snapshot, ...header } = traffic;
  assert.throws(() => submit(traffic));
  assert.throws(() => submit({ ...header, alerts: [{ ...row, observed: due - 1000000 }] }));
  const confirmed = { ...row, id: sources[1], items: [{ ...item, verified: true }] };
  submit({ ...header, alerts: [row, confirmed] });
  assert.equal((await run()).status, 'partial');
  const { result } = read();
  assert('provisional' in result && result.provisional && result.confirmed);
  assert.equal(result.provisional.length, 1);
  assert.equal(result.confirmed.length, 1);
  assert.equal(result.provisional[0].delivery, false);
  const next = due + 300000;
  const follow = {
    ...header,
    due: next,
    captured: next - 50,
    alerts: [{ ...row, observed: next - 100, items: [{ ...item, endTime: next + 5 }] }],
  };
  submitWorkflow(h, job, follow, publisher.pub, publisher.sign(follow), next);
  await dispatch(h, 'timer', next + 10);
  assert.throws(() => readWorkflow(h, job, next, next + 10));
});

test('local proposal drafts use one verified source and cannot set the target or skip owner review', async (t) => {
  const { change, event, due } = fixture(t, 'change');
  const { agent, profile, account, scope, lane, audience } = event;
  const rules = { agent, profile, account, scope, lane, audience };
  const mock = async () =>
    JSON.stringify({ sentence: 'Mornings are best for appointments.', quote: event.text, kind: 'identity', apply: true });
  const draft = await draftChange(rules, 'knowledge', change.proposal.baseline, event, due, mock);
  assert.equal(draft.review.status, 'needs-owner');
  assert.equal(draft.review.apply, false);
  assert.equal(draft.proposal.kind, 'knowledge');
  for (const rejected of [
    { ...event, direct: false },
    { ...event, sensitive: true },
    { ...event, authorVerified: false },
    { ...event, corrected: true },
    { ...event, at: due - 864000000 },
    { ...event, audience: digest('other') },
  ]) {
    let calls = 0;
    await assert.rejects(() =>
      draftChange(rules, 'knowledge', change.proposal.baseline, rejected, due, async () => {
        calls++;
        return mock();
      }),
    );
    assert.equal(calls, 0);
  }
});
