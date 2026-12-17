import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectHome } from '../src/preservation/catalog.ts';
import { baseline, translate } from '../src/preservation/operator.ts';
import { survey, comparePairs } from '../src/preservation/survey.ts';
import { installContinuity, continuityContext, verifiedEndpoint, type ContinuityPlan } from '../src/preservation/continuity.ts';
import { compileRecipe, runDue, schedule, receipts, calendarNext } from '../src/preservation/automation.ts';
import { clinicalRecords, disclosure, type ClinicalMap } from '../src/preservation/clinical.ts';
import { HealthLog } from '../src/health-log.ts';
import { openRecords, protectRecords, type PrivateRecord } from '../src/preservation/records.ts';
import { hashFile } from '../src/preservation/vault.ts';
import { rejectPrivateStore } from '../scripts/public-export.ts';

function dir(t: test.TestContext) {
  const p = mkdtempSync(join(tmpdir(), 'continuity-'));
  t.after(() => {
    HealthLog.closeFor(p);
    rmSync(p, { recursive: true, force: true });
  });
  return p;
}
function make(t: test.TestContext, sql: string) {
  const p = dir(t);
  const db = new DatabaseSync(join(p, 'fixture.db'));
  db.exec(sql);
  db.close();
  return p;
}
const when = '2026-01-05T11:30:00Z';
test('corrections apply before selection and follow quarantined provenance across multiple edges', (t) => {
  const p = make(
    t,
    `create table memories(memory_id,content,stage,privacy_scope,sensitivity,contradiction_state,source_event_ids_json);
 insert into memories values(1,'violet','durable_memory','owner_private','private','none','[]'),(2,'amber','durable_memory','owner_private','private','none','[42]'),(3,'indigo','durable_memory','owner_relationship','private','none','[]');
 create table person_facts(fact_id,content,source_memory_id,person_id,privacy_scope,attribution_status);
 insert into person_facts values(11,'quartz',2,4,'owner_relationship','active'),(12,'paper',3,4,'owner_relationship','quarantined'),(13,'honey',3,4,'owner_relationship','active');
 create table attribution_corrections(object_type,object_id,disposition);
 insert into attribution_corrections values('memory','1','quarantined'),('raw_event',42,'quarantined');`,
  );
  const rows = [] as any[];
  const r = inspectHome(p, (e) => {
    if (e.family !== 'correction') rows.push(e);
  });
  for (const e of rows.filter((e) => !['indigo', 'honey'].includes(e.text))) {
    assert.equal(e.hold, 'disputed');
    assert.equal(e.scope, undefined);
    assert.throws(() => translate(p, { fingerprint: r.fingerprint, restricted: { [e.ref]: '' } }));
  }
  const ok = translate(p, { fingerprint: r.fingerprint, restricted: Object.fromEntries(rows.filter((e) => e.scope).map((e) => [e.ref, ''])) });
  assert.equal(ok.length, 2);
  assert.ok(ok.find((r) => r.text === 'honey')!.evidence!.includes(ok.find((r) => r.text === 'indigo')!.recordKey!));
});
test('unknown correction targets fail closed and observed aliases have no authority', (t) => {
  const p = make(
    t,
    `create table attribution_corrections(object_type,object_id);insert into attribution_corrections values('unrecognized','1');
 create table memories(memory_id,content);insert into memories values(1,'orchid');`,
  );
  const r = inspectHome(p, (e) => assert.ok(e.hold));
  assert.equal(r.invalidCorrections.length, 1);
  const q = make(
    t,
    `create table person_aliases(person_id,alias,status);insert into person_aliases values(7,'Maple','observed_only'),(8,'Maple','verified_identity');`,
  );
  const seen = [] as any[];
  inspectHome(q, (e) => seen.push(e));
  assert.equal(seen[0].hold, 'disputed');
  assert.equal(seen[1].scope, 'relationship');
  assert.notEqual(seen[0].subjectKey, seen[1].subjectKey);
});
test('identity, mood, trust, relationships and event time are scoped without copying unknown JSON fields', (t) => {
  const p = make(
    t,
    `create table self_profile(profile_json);insert into self_profile values('{"values":["curiosity"],"excluded":"private-canary"}');
 create table affect_state(valence,activation);insert into affect_state values(1,2);
 create table trust_ledger(subject_id,trust_reason,revoked_at);insert into trust_ledger values(1,'kindness',null),(2,'former','2026-01-01');
 create table relationship_state_history(person_id,before_json,after_json);insert into relationship_state_history values(1,'{"trust":1}','{"trust":2}');
 create table lived_events(occurred_at,created_at,content,privacy_scope);insert into lived_events values('2026-01-01','2026-02-02','piano','owner_private');`,
  );
  const a = [] as any[];
  inspectHome(p, (e) => a.push(e));
  assert.ok(a.every((e) => e.hold));
  assert.ok(a.every((e) => !e.text.includes('private-canary')));
  assert.equal(a.filter((e) => e.scope).length, 5);
  assert.equal(a.find((e) => e.text.includes('piano')).when, '2026-01-01');
});
const rows: PrivateRecord[] = [
  { id: 'v', scope: 'owner', when, text: 'Raw source only' },
  { id: 'r', scope: 'room', when, text: 'Room source', context: '99', speaker: '23' },
  { id: 'd', scope: 'document', when, text: 'hidden' },
];
function plan(): ContinuityPlan {
  return {
    agent: 'demo',
    providerApproved: true,
    links: {
      chat: { channel: 'telegram', account: '11' },
      social: { channel: 'discord', account: '22' },
      other: { channel: 'plugin-signal', account: '33' },
      room: { channel: 'discord', account: '23', room: '99' },
    },
    cards: [
      { id: 'v1', source: 'v', kind: 'foundation', summary: 'Old wording', audience: ['web'] },
      { id: 'v2', source: 'v', kind: 'foundation', summary: 'Enjoys sea glass', replaces: 'v1', audience: ['web', 'chat', 'social', 'other'] },
      { id: 'r1', source: 'r', kind: 'experience', summary: 'Green kite festival', audience: ['room'] },
    ],
  };
}
test('only the authorized owner receives reviewed context across web and three bridges, siblings and forged endpoints get nothing', (t) => {
  const root = dir(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  assert.deepEqual(installContinuity(db, root, 'demo', plan(), rows), { active: 2, retired: 1 });
  const read = (channel: string, o: any = {}, agent = 'demo') =>
    continuityContext(
      db,
      root,
      agent,
      { channel, mode: 'chat', partner: null, channelKey: channel === 'telegram' ? '11' : '33' },
      o,
      'glass',
      Date.now(),
    );
  for (const [channel, account] of [
    ['web', ''],
    ['telegram', '11'],
    ['discord', '22'],
    ['plugin-signal', '33'],
  ]) {
    const o = account ? { verifiedAudience: verifiedEndpoint(channel, account) } : {};
    assert.match(read(channel, o), /sea glass/);
    assert.doesNotMatch(read(channel, o), /Old wording|Raw source/);
    assert.equal(read(channel, o, 'blue'), '');
    assert.equal(read(channel, { ...o, externalApp: true }), '');
    if (account) {
      assert.equal(read(channel, { verifiedAudience: { channel, account } }), '');
      assert.equal(read(channel, { verifiedAudience: verifiedEndpoint(channel, 'other') }), '');
    }
  }
  const o = { verifiedAudience: verifiedEndpoint('discord', '23', '99'), partnerAuthor: { id: '23', platform: 'discord' } } as const;
  const readRoom = (id: string) =>
    continuityContext(db, root, 'demo', { channel: 'discord', mode: 'chat', partner: 'room', channelKey: id }, o, 'green kite', Date.now());
  assert.match(readRoom('99'), /festival/);
  assert.doesNotMatch(readRoom('99'), /sea glass/);
  assert.equal(readRoom('98'), '');
  for (const k of ['d', 'r']) {
    const p = plan();
    p.cards[0].source = k;
    assert.throws(() => installContinuity(db, root, 'demo', p, rows));
  }
  assert.match(read('web'), /sea glass/);
  installContinuity(db, root, 'demo', { ...plan(), cards: [] }, rows);
  assert.equal(read('web'), '');
});
test('history restoration retains units and doses, prevents cross-agent decryption and forbids unapproved disclosure', (t) => {
  const root = make(t, `create table meds(id,name,dose,stamp);insert into meds values(1,'fixture A','unit A','${when}');`);
  const target = dir(t);
  writeFileSync(
    join(root, 'events.json'),
    JSON.stringify({
      doses: [{ id: 1, when, medication: 1, status: 'taken', due: when }],
      measure: [{ id: 2, when, name: 'example', value: 1.12345, unit: 'unit' }],
      appts: [{ id: 3, when, title: 'fixture' }],
    }),
  );
  writeFileSync(join(root, 'note.pdf'), 'synthetic attachment');
  const maps: ClinicalMap[] = [
    {
      kind: 'medication',
      path: 'fixture.db',
      hash: hashFile(join(root, 'fixture.db')),
      namespace: 'north',
      expected: 1,
      table: 'meds',
      columns: { id: 'id', when: 'stamp', name: 'name', dose: 'dose' },
    },
    { kind: 'document', path: 'note.pdf', date: when, hash: hashFile(join(root, 'note.pdf')), namespace: 'north', expected: 1 },
  ];
  for (const [kind, list, fields] of [
    ['dose', 'doses', 'medication status due'],
    ['measurement', 'measure', 'name value unit'],
    ['appointment', 'appts', 'title'],
  ] as const) {
    maps.push({
      kind,
      list,
      namespace: 'north',
      path: 'events.json',
      hash: hashFile(join(root, 'events.json')),
      expected: 1,
      columns: Object.fromEntries(('id when ' + fields).split(' ').map((k) => [k, k])),
    });
  }
  const records = clinicalRecords(root, maps);
  assert.equal(records.length, 5);
  assert.throws(() => clinicalRecords(root, [...maps, maps[0]]));
  const key = 'q'.repeat(40);
  const sealed = protectRecords('blue', key, records);
  assert.throws(() => openRecords('pink', key, sealed));
  assert.throws(() => rejectPrivateStore('note', sealed));
  const grant = { recipient: 'guest', ids: [records[0].id], expires: '2090-01-01T00:00:00Z' };
  assert.equal(disclosure(records, grant, 'guest').length, 1);
  assert.throws(() => disclosure(records, grant, 'someone'));
  assert.throws(() => disclosure(records, { ...grant, ids: [records[1].id] }, 'guest'));
  const log = HealthLog.open(target);
  assert.deepEqual(log.restoreHistory(openRecords('blue', key, sealed)), {
    medications: 1,
    doses: 1,
    appointments: 1,
    measurements: 1,
    documents: 1,
  });
  assert.equal(log.settings().reminders, false);
  assert.equal(log.meds().length, 0);
  assert.equal(log.doses({})[0].medId, log.meds(true)[0].id);
  assert.equal(log.entries({})[0].value, 1.12345);
  assert.equal(log.entries({})[0].unit, 'unit');
  assert.throws(() => log.restoreHistory(records));
  assert.equal(HealthLog.open(dir(t)).appts().length, 0);
  assert.equal(readFileSync(join(target, 'health-log', 'health.db')).includes('fixture A'), false);
});
test('script dependency review ties a replacement to a schedule and executes only approved actions', async (t) => {
  const root = dir(t);
  for (const d of ['scripts', 'cron']) mkdirSync(join(root, d));
  writeFileSync(join(root, 'scripts', 'daily.py'), '# osascript chat.db imessage\nraise Exception()');
  writeFileSync(
    join(root, 'cron', 'jobs.json'),
    JSON.stringify([{ name: 'Daily check', enabled: true, script: 'daily.py', schedule: { kind: 'cron', expr: '30 9 * * *', tz: 'UTC' } }]),
  );
  const r = inspectHome(root);
  const op = r.operations.find((o) => o.active)!;
  assert.ok(op.scriptRef);
  assert.equal(op.transport, 'legacy');
  assert.ok(op.dependencies?.includes('macOS'));
  const request = {
    agent: 'demo',
    source: op.ref,
    fingerprint: r.fingerprint,
    action: 'check' as const,
    scriptRef: op.scriptRef,
    dependencies: op.dependencies!,
    route: '',
    origin: '',
    owner: 0,
    text: 'Review the data',
    due: 0,
  };
  const job = compileRecipe(root, request, Date.parse(when));
  assert.equal(job.due, Date.parse('2026-01-06T09:30:00Z'));
  assert.throws(() => compileRecipe(root, { ...request, dependencies: [] }, 0));
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  schedule(db, 'demo', job);
  await runDue({ db, agent: 'pink' }, job.due);
  assert.equal(receipts(db, 'demo')[0].due, job.due);
  await runDue({ db, agent: 'demo' }, job.due);
  assert.equal(receipts(db, 'demo')[0].due, job.due + 86400000);
  assert.equal(db.prepare('select status from portable_receipts').get()?.status, 'completed');
  assert.throws(() => calendarNext({ zone: 'unknown', expr: '0 0 * * *' }, 0));
});
test('profile survey reports overlapping identities without disclosing names and repair retains slider choices', (t) => {
  const root = dir(t);
  const profile = join(root, 'profiles', 'secondary');
  mkdirSync(profile, { recursive: true });
  for (const d of [root, profile]) writeFileSync(join(d, 'SOUL.md'), 'Synthetic violet');
  const report = survey(root);
  assert.deepEqual(report.overlap, [[0, 1]]);
  assert.doesNotMatch(JSON.stringify(report), /secondary|violet/);
  const sheet = { name: 'Vega', age: 35, summary: 'Loves glass', background: [], speech: [], personality: [], boundaries: [], traits: { warmth: 2 } };
  writeFileSync(join(root, 'persona.json'), JSON.stringify(sheet));
  const b = baseline(root, 'create');
  writeFileSync(join(root, 'persona.json'), JSON.stringify({ ...sheet, name: 'Drift', traits: { warmth: 9 } }));
  const check = baseline(root, 'repair', b.hash);
  assert.deepEqual(check.identityDrift, []);
  assert.equal(check.dials.length, 25);
  assert.equal(JSON.parse(readFileSync(join(root, 'persona.json'), 'utf8')).traits.warmth, 9);
  const trial = { model: 'fixture', provider: 'fixture', question: 'Favorite?', required: ['green'], forbidden: ['orange'], response: 'green' };
  assert.equal(comparePairs([{ baseline: trial, candidate: { ...trial, response: 'orange' }, agent: 'demo', channel: 'telegram' }])[0].passed, false);
});
import { makeApp, text } from './helpers.ts';
import { runTurn } from '../src/chat.ts';
test('real turn assembly carries approved summaries on four channels without exposing the underlying source', async (t) => {
  for (const [channel, id] of [
    ['web', ''],
    ['discord', '22'],
    ['telegram', '11'],
    ['plugin-signal', '33'],
  ]) {
    const root = dir(t);
    const app = makeApp(root, { now: new Date(when) });
    app.companionId = 'demo';
    try {
      app.settings.update({
        providers: [{ id: 'p', kind: 'openai-compatible', label: 'test', baseUrl: 'http://127.0.0.1:1', local: true }],
        defaultProviderId: 'p',
        defaultModel: 'test',
        disclosureAcceptedAt: when,
      });
      installContinuity(app.store.db, root, 'demo', plan(), rows);
      const c = app.store.createConversation({ channel, channelKey: id || 'web' });
      app.script.push(text('Synthetic answer'));
      for await (const ev of runTurn(
        app,
        c.id,
        'Tell me about your collections',
        undefined,
        id ? { verifiedAudience: verifiedEndpoint(channel, id) } : {},
      ))
        if (ev.type === 'error') throw Error(ev.message);
      const prompt = JSON.stringify(app.requests.at(-1)!.messages);
      assert.ok(prompt.includes('Enjoys sea glass'), channel);
      assert.doesNotMatch(prompt, /Raw source only|Green kite festival/);
    } finally {
      app.store.close();
    }
  }
});
test('independent quarantine ledger alone blocks a record and unfinished invalidations halt review', (t) => {
  const p = make(
    t,
    "create table memories(memory_id,content);insert into memories values(1,'first'),(2,'second');create table attribution_quarantine(object_type,object_id);insert into attribution_quarantine values('memory',1);",
  );
  const a: string[] = [];
  inspectHome(p, (e) => {
    if (!e.hold) a.push(e.text);
  });
  assert.deepEqual(a, ['second']);
  const db = new DatabaseSync(join(p, 'fixture.db'));
  db.exec("create table roadmap_invalidation_jobs(state);insert into roadmap_invalidation_jobs values('pending')");
  db.close();
  assert.equal(inspectHome(p, (e) => assert.ok(e.hold)).invalidCorrections.length, 1);
});

import { profileCoverage, projection } from '../src/preservation/projection.ts';
test('identity coverage includes expressive traits and reports custom keys without exposing values', () => {
  const p = {
    profile_json: JSON.stringify({
      preferred_name: 'Orchid',
      curiosity_level: 'high',
      affection: 'warm',
      humor_style: 'dry',
      conflict_style: 'calm',
      voice_traits: ['clear'],
      never_pretend_to_know: ['hidden facts'],
      unmapped: 'canary',
    }),
  };
  assert.deepEqual(profileCoverage(p), { fields: 8, readable: 7, invalid: 0 });
  assert.match(projection('self_profile', p), /calm/);
  assert.doesNotMatch(projection('self_profile', p), /canary/);
  assert.equal(profileCoverage({ profile_json: '[]' }).invalid, 1);
});

test('calendar steps reset by civil month and short minute intervals cannot send or create tasks', async (t) => {
  assert.equal(calendarNext({ zone: 'UTC', expr: '30 8 */3 * *' }, Date.parse('2026-01-31T09:00:00Z')), Date.parse('2026-02-01T08:30:00Z'));
  assert.equal(calendarNext({ zone: 'UTC', expr: '*/15 * * * *' }, Date.parse('2026-02-01T10:58:13Z')), Date.parse('2026-02-01T11:00:00Z'));
  const root = dir(t);
  mkdirSync(join(root, 'cron'));
  writeFileSync(
    join(root, 'cron', 'jobs.json'),
    JSON.stringify([{ name: 'Test', enabled: true, schedule: { kind: 'interval', minutes: 5 }, next_run_at: when }]),
  );
  const r = inspectHome(root);
  const op = r.operations[0];
  assert.equal(op.interval, 5);
  const request = {
    agent: 'demo',
    source: op.ref,
    fingerprint: r.fingerprint,
    action: 'probe' as const,
    dependencies: [],
    route: '',
    origin: '',
    owner: 0,
    text: 'Check scheduler',
    due: 0,
  };
  const job = compileRecipe(root, request, Date.parse(when) + 120000);
  assert.equal(job.due, Date.parse(when) + 300000);
  assert.throws(() => compileRecipe(root, { ...request, action: 'task' }, Date.parse(when)));
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  schedule(db, 'demo', job);
  await runDue({ db, agent: 'demo' }, job.due);
  assert.equal(receipts(db, 'demo')[0].due, job.due + 300000);
});
