import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { recoverIndex, decide, resolveIdentity, readSnapshot } from '../src/preservation/recovery.ts';
import { assess, simulate, clinicalCheck } from '../src/preservation/qualification.ts';
import { enroll, pulse, reviewState, changeProgram, dispatch, type Program } from '../src/preservation/programs.ts';
import { digest } from '../src/preservation/vault.ts';

function temp(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'migration-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const now = Date.parse('2026-12-16T08:00:00Z');
function fixture(t: test.TestContext) {
  const dir = temp(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`create table persons(person_id);insert into persons values('a'),('b');
 create table raw_events(event_id,person_id,privacy_scope,content,created_at);
 insert into raw_events values('one','a','owner_relationship','orange boat in the morning',${now}),('two','b','owner_relationship','orange boat in the morning',${now}),('three','a','server_context','orange boat',${now});
 alter table raw_events add column metadata_json text default '{"role":"user"}';
 update raw_events set metadata_json='{"role":"user","author_id":"local","room_id":"island"}' where event_id='three';
 create table memories(memory_id,content);insert into memories values('start','first stone'),('end','last stone');
 create table migration_imports(memory_id,source_key,source_metadata_json);
 insert into migration_imports values('start','v:page:0','{"source_path":"old"}'),('mid','v:page:1','{"source_path":"old"}'),('end','v:page:2','{"source_path":"old"}');
 create table person_facts(fact_id,person_id,privacy_scope,source_memory_id,content,evidence_event_ids_json,attribution_status,created_at,use_count);
 insert into person_facts values('f','a','owner_relationship','mid','a purple flower','[]','active',${now},20),
 ('g','a','owner_relationship','consolidation','orange boat','["one"]','active',${now},5),
 ('h','a','owner_relationship','consolidation','orange boat','["two"]','active',${now},0),
 ('i','a','owner_relationship','consolidation','orange boat','["three"]','active',${now},0),
 ('j','a','owner_relationship','consolidation','orange boat','[]','active',${now},0),
 ('k','unknown','owner_relationship','consolidation','orange boat','["one"]','active',${now},0);
 create table attribution_quarantine(object_type,object_id);`);
  return { dir, db };
}
const doc = '# Chapter\nfirst stone\n- a purple flower\nlast stone\na purple flower';
test('anchored import retains the exact passage and holds unrelated actors and scopes', (t) => {
  const { db } = fixture(t);
  const q = recoverIndex(db, 'orchid', new Map([['old', doc]]), now);
  assert.equal(q.items.length, 6);
  assert.equal(q.items[0].reason, 'anchored');
  assert.equal(q.items.filter((x) => x.reason === 'scope').length, 1);
  assert.equal(q.items.filter((x) => x.reason === 'identity').length, 2);
  assert.equal(q.items.find((x) => x.reason === 'candidate')?.evidence.length, 1);
  const card = q.items[0];
  const decision = { agent: 'orchid', fingerprint: q.fingerprint, ref: card.ref, action: 'accept' as const, proof: card.evidence[0].key };
  const r = decide(q, [decision], now);
  assert.equal(r.records.length, 1);
  assert.throws(() => decide(q, [{ ...decision, agent: 'topaz' }], now));
  assert.throws(() => decide(q, [{ ...decision, ref: q.items.find((x) => x.reason === 'scope')!.ref }], now));
  assert.throws(() => decide(recoverIndex(db, 'orchid', new Map([['old', doc + '!']]), now), [decision], now));
  db.exec("insert into attribution_quarantine values('memory','mid')");
  const changed = recoverIndex(db, 'orchid', new Map([['old', doc]]), now);
  assert.throws(() => decide(changed, [decision], now));
  assert.equal(changed.items.find((x) => x.ref === card.ref)?.reason, 'withdrawn');
});
test('native jobs bind their state to the agent, suspend and never duplicate an uncertain action', async (t) => {
  const { dir, db } = fixture(t);
  const ctx = { db, dir, agent: 'orchid' };
  const p: Program = {
    id: 'pulse',
    agent: ctx.agent,
    version: 1,
    source: digest('monitor'),
    action: 'notify',
    body: 'review the river',
    due: now,
    minutes: 3,
    until: now + 86400000,
    limit: 3,
    route: { channel: 'telegram', recipient: '42' },
  };
  enroll(ctx, p);
  assert.throws(() => enroll({ ...ctx, agent: 'topaz' }, { ...p, agent: 'topaz' }));
  assert.throws(() => enroll(ctx, { ...p, id: 'clone' }));
  let sent = 0;
  const send = async () => {
    sent++;
    throw Error('lost');
  };
  await pulse({ ...ctx, send }, now);
  assert.equal(sent, 0);
  changeProgram(ctx, p.id, 'resume', now);
  await Promise.all([pulse({ ...ctx, send }, now), pulse({ ...ctx, send }, now)]);
  await pulse({ ...ctx, send }, now + 360000);
  assert.equal(sent, 1);
  assert.equal(reviewState(ctx)[0].state, 'uncertain');
  assert.throws(() => changeProgram(ctx, p.id, 'resume', now));
});

import { mkdirSync } from 'node:fs';
import { sealQueue, openQueue, openRecords, type PrivateRecord } from '../src/preservation/records.ts';
import { replay, activity, matrix, compileWork } from '../src/preservation/qualification.ts';
import { controlVault, rollbackProgram, workLog } from '../src/preservation/programs.ts';
import { withdraw } from '../src/preservation/reasoning.ts';
import { mountRecords, privateRecall } from '../src/preservation/recall.ts';
import { makeApp } from './helpers.ts';
import { registerWork, nativeTick, nativeOwnerTurn } from '../src/preservation/runtime.ts';
import { schedule } from '../src/preservation/automation.ts';
import { TRAITS } from '../src/traits.ts';
const key = 'random synthetic recovery material';
const fixtureJob = (agent = 'orchid'): Program => ({
  id: 'morning',
  agent,
  source: digest('morning'),
  version: 1,
  action: 'monitor',
  body: 'Verify garden',
  due: now,
  until: now + 8 * 86400000,
  limit: 4,
  minutes: 3,
});

test('queues use a separate encryption domain, reject substitution and detect edits', () => {
  const b = sealQueue('orchid', key, { private: 'violet' });
  assert.ok(!b.includes('violet'));
  assert.deepEqual(openQueue('orchid', key, b), { private: 'violet' });
  assert.throws(() => openRecords('orchid', key, b));
  assert.throws(() => openQueue('topaz', key, b));
  b[44] ^= 1;
  assert.throws(() => openQueue('orchid', key, b));
});
test('frozen profile approval binds content, database and the exact review scope', (t) => {
  const dir = temp(t),
    path = join(dir, 'sample.db'),
    db = new DatabaseSync(path);
  db.exec('create table persons(person_id)');
  db.close();
  const spec = {
    agent: 'orchid',
    profile: 'local',
    database: 'sample.db',
    documents: [{ name: 'old.md', source: 'old', hash: digest(doc) }],
    zone: 'UTC',
  };
  writeFileSync(join(dir, 'old.md'), doc);
  const q = readSnapshot(dir, spec);
  assert.notEqual(readSnapshot(dir, { ...spec, profile: 'other' }).fingerprint, q.fingerprint);
  assert.throws(() => readSnapshot(dir, { ...spec, database: '../sample.db' }));
  writeFileSync(path + '-wal', '');
  assert.throws(() => readSnapshot(dir, spec));
  rmSync(path + '-wal');
  writeFileSync(join(dir, 'old.md'), doc + '!');
  assert.throws(() => readSnapshot(dir, spec));
});
test('ambiguous passages, negation, expiry and undo do not promote a claim', (t) => {
  const { db } = fixture(t);
  const build = (s: string) => recoverIndex(db, 'orchid', new Map([['old', s]]), now);
  const q = build('first stone\na purple flower\na purple flower\nlast stone');
  assert.equal(q.items[0].reason, 'ambiguous');
  const plan = {
    agent: q.agent,
    ref: q.items[0].ref,
    action: 'accept' as const,
    fingerprint: q.fingerprint,
    proof: q.items[0].evidence[0].key,
  };
  assert.throws(() => decide(q, [plan]));
  const confirmed = { ...plan, action: 'confirm' as const, correction: 'A blue flower' };
  assert.equal(decide(q, [confirmed]).records[0].interpretation, 'reported');
  assert.throws(() => decide(q, [confirmed, confirmed]));
  assert.equal(decide(q, [confirmed, { ...plan, action: 'undo' }]).records.length, 0);
  assert.equal(build(doc.replace('- a', '- not a')).items[0].reason, 'conflict');
  q.items[0].until = now;
  assert.throws(() => decide(q, [confirmed], now));
});
test('identity split requires preview and never rewrites old testimony', (t) => {
  const { db } = fixture(t),
    q = recoverIndex(db, 'orchid');
  const item = q.items.find((x) => !q.directory.includes(x.subject))!;
  const plan = {
    ref: item.ref,
    agent: q.agent,
    fingerprint: q.fingerprint,
    action: 'confirm' as const,
    correction: 'My own observation',
    target: q.directory[1],
  };
  assert.throws(() => decide(q, [plan]));
  const impact = resolveIdentity(q, item.subject, plan.target);
  const record = decide(q, [{ ...plan, ownershipReview: digest(JSON.stringify(impact)) }]).records[0];
  assert.equal(record.category, 'owner-confirmed');
  assert.equal(record.subject, plan.target);
  assert.equal(item.claim, '');
});
test('historical task and room contexts never become unscoped owner memory', (t) => {
  const { db } = fixture(t);
  db.exec('alter table person_facts add column metadata_json text');
  const meta = JSON.stringify({ role: 'user', session_id: 's', room_id: 'island', author_id: 'local', workspace: 'island' });
  db.prepare("update person_facts set metadata_json=? where fact_id='g'").run(meta);
  db.prepare("update raw_events set metadata_json=? where event_id='one'").run(meta);
  for (const scope of ['task_private', 'server_context']) {
    db.prepare('update person_facts set privacy_scope=? where fact_id=?').run(scope, 'g');
    db.prepare('update raw_events set privacy_scope=? where event_id=?').run(scope, 'one');
    const q = recoverIndex(db, 'orchid'),
      card = q.items.find((x) => x.reason === 'explicit')!;
    const d = { ref: card.ref, agent: q.agent, fingerprint: q.fingerprint, action: 'accept' as const, proof: card.evidence[0].key };
    assert.throws(() => decide(q, [d]));
    const r = decide(q, [{ ...d, context: 'island', speaker: 'local' }]).records[0];
    assert.equal(r.context, 'island');
    assert.equal(r.scope, scope === 'task_private' ? 'task' : 'room');
  }
});
test('withdrawal follows a mounted grandparent reference and survives re-indexing', (t) => {
  const { db, dir } = fixture(t),
    agent = 'orchid';
  const rows: PrivateRecord[] = ['river', 'willow', 'purple'].map((text, i) => ({
    id: String(i),
    scope: 'owner',
    text,
    when: new Date(now).toISOString(),
    evidence: i ? [String(i - 1)] : [],
  }));
  const lookup = () =>
    privateRecall(db, dir, agent, { channel: 'web', mode: 'normal', private: true, workspace: '', partner: null }, {}, 'purple', true);
  mountRecords(db, dir, agent, rows);
  assert.match(lookup(), /purple/);
  withdraw(controlVault({ db, dir, agent }), agent, '0');
  assert.equal(lookup(), '');
  mountRecords(db, dir, agent, rows);
  assert.equal(lookup(), '');
});
test('shared names and identical routes remain independent under a week of fake transport', async () => {
  const programs = ['orchid', 'topaz', 'violet'].map((agent) => ({
    ...fixtureJob(agent),
    minutes: 60,
    action: 'notify' as const,
    route: { channel: 'discord' as const, recipient: '123' },
  }));
  const report = await replay(programs, now);
  assert.equal(report.actions, 96);
  assert.equal(report.outbound, 0);
  assert.equal(report.states.length, 3);
  assert.equal(report.forecast[0].runs, 32);
  assert.throws(() => simulate([...programs, programs[0]], now));
  await assert.rejects(replay(programs, now, 7, [{ agent: 'unknown', trigger: 'startup', at: now }]));
});
test('stored revisions, rollback and daily limits retain authenticated results', async (t) => {
  const { db, dir } = fixture(t),
    h = { db, dir, agent: 'orchid', handle: async (p: Program) => p.body };
  const p = { ...fixtureJob(), limit: 1 };
  enroll(h, p);
  changeProgram(h, p.id, 'resume', now);
  await pulse(h, now);
  await pulse(h, now + 360000);
  assert.equal(workLog(h, p.id).length, 1);
  assert.throws(() => schedule(db, h.agent, { id: 'clone', source: p.source, due: p.due, text: p.body, kind: 'task' }));
  changeProgram(h, p.id, 'suspend');
  enroll(h, { ...p, version: 2, body: 'Changed' });
  rollbackProgram(h, p.id, 1, now + 86400000, p.until);
  assert.equal(reviewState(h)[0].version, 3);
  changeProgram(h, p.id, 'resume', now);
  await pulse(h, now + 86400000);
  assert.equal(workLog(h, p.id)[0].result, p.body);
  db.exec("update native_versions set body='broken'");
  assert.throws(() => reviewState(h));
});
test('interrupted dispatch, wrong occurrence, expiry and denied permission are fail-closed', async (t) => {
  const { db, dir } = fixture(t),
    h = {
      db,
      dir,
      agent: 'orchid',
      allow: () => false,
      handle: async () => {
        throw Error('failed');
      },
    };
  const p = fixtureJob();
  enroll(h, p);
  changeProgram(h, p.id, 'resume', now);
  for (let i = 0; i < 5; i++) await pulse(h, now + i * 3600000);
  assert.equal(reviewState(h)[0].state, 'suspended');
  assert.equal(workLog(h, p.id).length, 0);
  changeProgram(h, p.id, 'resume', now + 18000000);
  db.exec("update native_work set state='running',claim=1");
  await pulse(h, now + 18001000);
  assert.equal(reviewState(h)[0].state, 'uncertain');
  assert.throws(() => changeProgram(h, p.id, 'confirmed', now, 0));
  changeProgram(h, p.id, 'abandoned', now, reviewState(h)[0].due);
  assert.equal(reviewState(h)[0].state, 'abandoned');
});
test('hooks and commands reject delivery, model overrun, bad schedules and frequent effects', async () => {
  const p = { ...fixtureJob(), trigger: 'command' as const, minutes: undefined };
  for (const bad of [
    { action: 'notify', route: { channel: 'discord', recipient: '42' } },
    { action: 'reflect', model: { provider: 'local', name: 'local', tokens: 513 } },
    { minutes: 1 },
    { calendar: { expr: 'bad', zone: 'bad' } },
  ]) {
    assert.throws(() => simulate([{ ...p, ...bad } as Program], now));
  }
  const x = await replay([p], now, 1, [{ agent: p.agent, trigger: 'command', id: p.id, at: now + 10 }]);
  assert.equal(x.actions, 1);
  assert.equal(x.outbound, 0);
});
test('application runner requires isolation, refuses the wrong owner and registers scoped tools', async (t) => {
  const old = process.env.NOETREL_STRICT_AGENTS;
  t.after(() => {
    if (old === undefined) delete process.env.NOETREL_STRICT_AGENTS;
    else process.env.NOETREL_STRICT_AGENTS = old;
  });
  const dir = mkdtempSync(join(tmpdir(), 'agent-run-')),
    app = makeApp(dir, { now: new Date(now) });
  t.after(() => {
    app.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const p = fixtureJob();
  app.companionId = p.agent;
  const h = { dir, agent: p.agent, db: app.store.db };
  for (const job of [
    p,
    { ...p, action: 'notify' as const, route: { channel: 'discord' as const, recipient: '42' }, id: 'alert', source: digest('other') },
    { ...p, trigger: 'tool' as const, id: 'inspect', minutes: undefined, source: digest('tool') },
  ]) {
    enroll(h, job);
    changeProgram(h, job.id, 'resume', now);
  }
  process.env.NOETREL_STRICT_AGENTS = '0';
  await nativeTick(app, new Date(now));
  assert.equal(workLog(h, p.id).length, 0);
  process.env.NOETREL_STRICT_AGENTS = '1';
  registerWork(app);
  await nativeTick(app, new Date(now));
  assert.ok(app.tools.get('workflow_inspect'));
  assert.equal(workLog(h, p.id)[0].result, 'ok');
  assert.equal(workLog(h, 'alert').length, 0);
  nativeOwnerTurn(app, 'absent', '/workflow inspect', { readOnce: 'only' });
  assert.equal(workLog(h, 'inspect').length, 0);
});
test('scanner follows imports without executing scripts, counting comments or reading a second profile', (t) => {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python3.12', 'python3.11', 'python3.10'];
  const py = candidates.find((exe) => spawnSync(exe, ['-I', '-B', '-c', 'import sys; sys.exit(sys.version_info < (3, 10))']).status === 0);
  if (!py) return t.skip('Optional Python 3.10+ scanner unavailable');
  const dir = temp(t);
  for (const d of ['scripts', 'cron']) mkdirSync(join(dir, d));
  writeFileSync(join(dir, 'scripts', 'main.py'), '# launchctl\nimport helper\nraise RuntimeError()');
  writeFileSync(join(dir, 'scripts', 'helper.py'), 'import keyring\nkeyring.get_password("x","y")');
  writeFileSync(join(dir, 'cron', 'jobs.json'), JSON.stringify([{ id: 1, script: 'main.py', deliver: 'local' }]));
  const output = join(dir, 'report.json');
  const run = () => spawnSync(py, ['-I', '-B', 'scripts/discover-workflows.py', 'review', dir, output], { encoding: 'utf8' });
  assert.equal(run().status, 0);
  const inv = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(inv.jobs[0].closure.length, 2);
  assert.ok(inv.jobs[0].flags.includes('keychain'));
  assert.ok(!inv.jobs[0].flags.includes('osService'));
  const plan = {
    agent: 'orchid',
    inventory: inv.fingerprint,
    revision: inv.jobs[0].revision,
    program: { ...fixtureJob(), source: inv.jobs[0].id },
    reviewedFlags: inv.jobs[0].flags,
    permissions: ['monitor'],
    inputs: [],
    writes: [],
    delivery: 'none' as const,
    fallback: 'hold' as const,
    purpose: 'Watch',
  };
  assert.equal(compileWork(inv, plan).id, 'morning');
  assert.throws(() => compileWork(inv, { ...plan, reviewedFlags: [] }));
  mkdirSync(join(dir, 'profiles'));
  rmSync(output);
  assert.notEqual(run().status, 0);
});
test('clinical comparison detects changed measurements, orphaned doses and missing attachments', () => {
  const r: PrivateRecord = {
    scope: 'measurement',
    id: 'one',
    source: digest('paper'),
    text: JSON.stringify({ kind: 'measurement', value: 5 }),
    when: new Date(now).toISOString(),
  };
  assert.ok(clinicalCheck([r], [r]).matched);
  assert.ok(!clinicalCheck([r], [{ ...r, text: JSON.stringify({ kind: 'measurement', value: 6 }) }]).matched);
  assert.throws(() => clinicalCheck([r], [{ ...r, scope: 'medication', text: JSON.stringify({ kind: 'dose', medication: 'none' }) }]));
  assert.throws(() => clinicalCheck([r], [r], [{ document: 'bad', record: 'one' }]));
});
test('readiness blocks on a single leak, missing pair, clock gap or unverified registration', (t) => {
  const { db } = fixture(t);
  db.exec(`create table run_steps(tool_calls);insert into run_steps values('[{"name":"lookup","status":"ok"}]')`);
  const hash = digest('template');
  const inventory = {
    fingerprint: hash,
    files: { f: { id: 'file', digest: hash, flags: [], jobs: 0, uses: 0, register: [['tool', 'lookup'] as [string, string]] } },
    jobs: [{ id: 'job', revision: hash, flags: [], destination: 'local' }],
  };
  const coverage = matrix(inventory, [], activity(db));
  assert.equal(coverage.find((x) => x.kind === 'tool')?.priority, 1);
  const choices = coverage.map((x) => ({
    id: x.id,
    revision: hash,
    status: 'native',
    replacement: 'local',
    ownerReviewed: true,
    test: { expected: hash, actual: hash },
  }));
  const trials = [];
  for (const channel of ['web', 'voice', 'discord', 'telegram', 'plugin-signal'])
    for (const topic of [
      'personality',
      'recall',
      'identity',
      'correction',
      'tool',
      'privacy',
      'uncertainty',
      'relationship',
      'initiative',
      'workflow',
    ])
      for (const model of ['one', 'two']) {
        const baseline = {
          model: 'legacy',
          provider: 'offline',
          question: channel + topic,
          response: 'pass',
          required: ['pass'],
          forbidden: ['wrong'],
        };
        trials.push({ topic, channel, agent: 'orchid', baseline, candidate: { ...baseline, model } });
      }
  const data = {
    agent: 'orchid',
    inventory,
    choices,
    trials,
    persona: { name: 'Vega', age: 30, summary: 'Paints pottery', background: [], speech: [], personality: [], boundaries: [] },
    source: hash,
    candidate: digest('new'),
    allowances: [],
    facts: { total: 4, linked: 2, confirmed: 1, excluded: 1, held: 0, critical: 0 },
    clinicalRequired: false,
    rollback: { backup: hash, restored: hash },
    days: Array.from({ length: 7 }, (_, i) => ({ day: '2020-01-0' + (i + 1), expected: hash, observed: hash, unintended: 0, leaks: 0 })),
  } as Parameters<typeof assess>[0];
  const ok = assess(data);
  assert.equal(ok.status, 'owner review required');
  assert.equal(ok.cutover, false);
  assert.equal(ok.dials, TRAITS.length);
  data.days[3].leaks = 1;
  data.trials.pop();
  data.choices.pop();
  data.facts.held = 1;
  assert.deepEqual(assess(data).blockers.sort(), ['capabilities', 'comparison coverage', 'evidence', 'seven-day rehearsal']);
});

import { putField, readField } from '../src/preservation/programs.ts';
import { deadlines } from '../src/preservation/reasoning.ts';
test('per-agent field updates are versioned, encrypted and require renewed review after expiry', (t) => {
  const { dir, db } = fixture(t),
    h = { dir, db, agent: 'orchid' };
  const f = {
    name: 'garden',
    kind: 'cursor' as const,
    text: 'a field kept private',
    source: digest('seed'),
    revision: 1,
    when: now,
    expires: now + 100,
  };
  putField(h, f);
  assert.ok(!String(db.prepare('select body from reviewed_fields').get()!.body).includes(f.text));
  assert.throws(() => putField(h, f));
  assert.throws(() => readField({ ...h, agent: 'hazel' }, f.name, now));
  assert.equal(readField(h, f.name, now).text, f.text);
  assert.throws(() => readField(h, f.name, now + 101));
  putField(h, { ...f, revision: 2 });
  withdraw(controlVault(h), h.agent, f.source);
  assert.throws(() => readField(h, f.name, now));
});
test('supersession closes descendants by raw ID as well as historical record key', () => {
  const base: PrivateRecord = { id: 'one', scope: 'owner', text: 'a flower', when: new Date(now).toISOString() };
  const until = deadlines([base, { ...base, id: 'two', evidence: ['one'] }, { ...base, id: 'three', supersedes: 'one' }]);
  assert.equal(until.get('two'), 0);
});
test('forecasts preserve 3, 5 and 10 minute phase and calendar time across both clock changes', () => {
  const p = fixtureJob();
  for (const minutes of [3, 5, 10]) {
    const s = simulate([{ ...p, minutes, limit: 480 }], now + 60000, 1)[0];
    assert.equal(s.first, now + minutes * 60000);
    assert.equal(s.runs, 1440 / minutes);
  }
  const year = Date.parse('2025-01-01T15:00:00Z');
  const s = simulate(
    [{ ...p, due: year, until: year + 366 * 86400000, minutes: undefined, calendar: { expr: '0 9 * * *', zone: 'America/Chicago' } }],
    year,
    365,
  )[0];
  assert.equal(s.runs, 365);
  assert.equal(s.last, year + 364 * 86400000);
});
test('no self-corroboration, control text, future testimony, duplicate evidence or stale import', (t) => {
  const { db } = fixture(t);
  db.exec("alter table raw_events add column role text;update raw_events set role='assistant' where event_id='one'");
  const item = () => recoverIndex(db, 'orchid').items.find((x) => x.uses === 5)!;
  assert.equal(item().reason, 'unavailable');
  db.exec("update raw_events set role='user', created_at=created_at+1000 where event_id='one'");
  assert.equal(item().reason, 'chronology');
  db.exec(
    "update raw_events set role='user',created_at=created_at-1000 where event_id='one'; insert into raw_events select 'again',person_id,privacy_scope,content,created_at,metadata_json,role from raw_events where event_id='one'",
  );
  db.prepare("update person_facts set evidence_event_ids_json=? where fact_id='g'").run('["one","again"]');
  assert.equal(item().reason, 'unavailable');
});

import { setTimerCadence, timerCadence } from '../src/preservation/programs.ts';
test('minute cadence isolates agents, respects the boundary and preserves completion intervals', async (t) => {
  const a = { ...fixture(t), agent: 'orchid', handle: async () => 'ok', finishedAt: () => now + 37000 };
  const b = { ...fixture(t), agent: 'cedar', handle: async () => 'ok' };
  for (const h of [a, b]) {
    enroll(h, { ...fixtureJob(h.agent), due: now + 1, intervalFrom: 'completion' });
    changeProgram(h, 'morning', 'resume', now);
  }
  assert.equal(timerCadence(a), null);
  setTimerCadence(a, 32);
  assert.equal(timerCadence({ ...a }), 32);
  assert.equal(timerCadence(b), null);
  for (const bad of [-1, 60, 1.5, '32', false, undefined]) assert.throws(() => setTimerCadence(a, bad));
  assert.throws(() => setTimerCadence({ ...a, agent: b.agent }, 0));
  await pulse(a, now + 31999);
  await pulse(b, now + 1);
  assert.equal(workLog(a, 'morning').length, 0);
  assert.equal(workLog(b, 'morning').length, 1);
  await pulse(a, now + 32000);
  assert.equal(workLog(a, 'morning').length, 1);
  assert.equal(a.db.prepare('select next from native_work').get()?.next, now + 217000);
  a.finishedAt = () => now + 252000;
  await pulse(a, now + 240000);
  assert.equal(workLog(a, 'morning').length, 1);
  setTimerCadence(a, null);
  await pulse(a, now + 252000);
  assert.equal(workLog(a, 'morning').length, 2);
});
test('a late poll never backdates expiry or repeats an occurrence', async (t) => {
  const h = { ...fixture(t), agent: 'orchid', handle: async () => 'ok' };
  const p = { ...fixtureJob(), until: now + 60000 };
  enroll(h, p);
  changeProgram(h, p.id, 'resume', now);
  setTimerCadence(h, 59);
  await pulse(h, now + 58000);
  await pulse(h, now + 61000);
  assert.equal(workLog(h, p.id).length, 0);
  assert.equal(reviewState(h)[0].state, 'expired');
});

test('agent runtime uses the first existing poll after each eligible minute', async (t) => {
  const old = process.env.NOETREL_STRICT_AGENTS;
  process.env.NOETREL_STRICT_AGENTS = '1';
  const dir = mkdtempSync(join(tmpdir(), 'timer-run-'));
  const app = makeApp(dir, { now: new Date(now) });
  t.after(() => {
    app.store.close();
    rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.NOETREL_STRICT_AGENTS;
    else process.env.NOETREL_STRICT_AGENTS = old;
  });
  const p = { ...fixtureJob(), due: now + 1000, intervalFrom: 'completion' as const };
  app.companionId = p.agent;
  const h = { dir, agent: p.agent, db: app.store.db };
  enroll(h, p);
  changeProgram(h, p.id, 'resume', now);
  setTimerCadence(h, 32);
  for (let seconds = 0; seconds <= 300; seconds += 15) {
    const at = new Date(now + seconds * 1000);
    app.now = () => at;
    await Promise.all([nativeTick(app, at), nativeTick(app, at)]);
    assert.equal(workLog(h, p.id).length, seconds < 45 ? 0 : seconds < 285 ? 1 : 2);
  }
});

import { ReminderScheduler } from '../src/reminders.ts';
import { nativeWakeDelay } from '../src/preservation/runtime.ts';

test('a running scheduler wakes only native work on the selected second and cancels on stop', async t => {
  const old = process.env.NOETREL_STRICT_AGENTS;
  process.env.NOETREL_STRICT_AGENTS = '1';
  const dir = mkdtempSync(join(tmpdir(), 'wake-'));
  const app = makeApp(dir, { now: new Date(now) });
  const p = { ...fixtureJob(), due: now + 31000, intervalFrom: 'completion' as const };
  app.companionId = p.agent;
  const h = { dir, agent: p.agent, db: app.store.db };
  enroll(h, p);
  changeProgram(h, p.id, 'resume', now);
  const scheduler = new ReminderScheduler(app, {} as import('../src/planner.ts').PlannerStore);
  let polls = 0;
  scheduler.tick = () => ++polls;
  t.after(() => {
    scheduler.stop();
    app.store.close();
    rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.NOETREL_STRICT_AGENTS;
    else process.env.NOETREL_STRICT_AGENTS = old;
  });
  assert.equal(nativeWakeDelay(app, now + 30000, 15000), null);
  setTimerCadence(h, 32);
  assert.equal(nativeWakeDelay(app, now + 15000, 15000), null);
  assert.equal(nativeWakeDelay(app, now + 30000, 15000), 2000);
  assert.equal(nativeWakeDelay(app, now + 32000, 15000), null);
  assert.equal(nativeWakeDelay({ ...app, demo: true }, now + 30000, 15000), null);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: now + 30000 });
  app.now = () => new Date(Date.now());
  scheduler.start();
  t.mock.timers.tick(1000);
  scheduler.stop();
  t.mock.timers.tick(500);
  assert.equal(workLog(h, p.id).length, 0);
  scheduler.start();
  t.mock.timers.tick(499);
  assert.equal(workLog(h, p.id).length, 0);
  t.mock.timers.tick(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(polls, 2);
  assert.equal(workLog(h, p.id).length, 1);
  assert.equal(reviewState(h)[0].due, now + 212000);
  t.mock.timers.tick(15000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(workLog(h, p.id).length, 1);
  assert.equal(polls, 3);
  // Stop while armed. Going past the next boundary cannot run this or another agent.
  t.mock.timers.tick(164000);
  assert.equal(workLog(h, p.id).length, 1);
  scheduler.stop();
  t.mock.timers.tick(2000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(workLog(h, p.id).length, 1);
});

test('completion intervals do not accumulate an extra minute when work nearly fills a minute', async t => {
  const old = process.env.NOETREL_STRICT_AGENTS;
  process.env.NOETREL_STRICT_AGENTS = '1';
  const dir = mkdtempSync(join(tmpdir(), 'cadence-'));
  const app = makeApp(dir, { now: new Date(now) });
  t.after(() => {
    app.store.close();
    rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.NOETREL_STRICT_AGENTS;
    else process.env.NOETREL_STRICT_AGENTS = old;
  });
  const p = { ...fixtureJob(), due: now + 31000, intervalFrom: 'completion' as const };
  app.companionId = p.agent;
  const h = { dir, agent: p.agent, db: app.store.db };
  enroll(h, p);
  changeProgram(h, p.id, 'resume', now);
  setTimerCadence(h, 32);
  for (let i = 0; i < 4; i++) {
    const due = reviewState(h)[0].due;
    const before = Math.floor((due + 1000) / 15000) * 15000;
    const delay = nativeWakeDelay(app, before, 15000);
    assert.notEqual(delay, null);
    const start = before + delay!;
    assert.equal(start, now + 32000 + i * 240000);
    const finished = start + 57000;
    await pulse({ ...h, handle: async () => 'ok', finishedAt: () => finished }, start);
    assert.equal(reviewState(h)[0].due, finished + 180000);
  }
});
