import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { historyAudit, historyDecision } from '../src/preservation/history.ts';
import { inspectHome } from '../src/preservation/catalog.ts';
import { translate } from '../src/preservation/operator.ts';
import { continuityContext, installContinuity } from '../src/preservation/continuity.ts';
import { schedule, runDue, reconcileJob, receipts, cancelJob } from '../src/preservation/automation.ts';

function home(t: test.TestContext, sql = '') {
  const dir = mkdtempSync(join(tmpdir(), 'review-'));
  const db = new DatabaseSync(join(dir, 'demo.db'));
  db.exec(sql);
  db.close();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const schema = `
create table persons(person_id,display_name);
insert into persons values('a','Amber'),('b','Blue');
create table memories(memory_id,content);insert into memories values('m','violet');
create table raw_events(event_id,person_id,privacy_scope,content);
insert into raw_events values('r','a','owner_relationship','sky');
create table migration_imports(memory_id);insert into migration_imports values('old');
create table person_facts(fact_id,person_id,source_memory_id,attribution_status,privacy_scope,content);
insert into person_facts values ('f1','a','consolidation','active','owner_relationship','purple planet'),
 ('f2','a','old','active','owner_relationship','unknown planet'),
 ('f3','b','m','active','owner_relationship','red telescope'),
 ('f4','missing','m','active','owner_relationship','orphan'),
 ('f5','a','consolidation','active','owner_relationship','moon');
create table roadmap_dependencies(source_kind,source_id,derived_kind,derived_id,canonical_person_id,privacy_scope);
insert into roadmap_dependencies values ('RAW_EVENT','r','PERSON_FACT','f1','a','owner_relationship');
create table subject_ownership_assertions(normalized_topic,owner_person_id,excluded_person_ids_json);
insert into subject_ownership_assertions values ('telescope','a','["b"]');`;
test('independent evidence rescues only the verified subject. Missing links and excluded owners stay held', (t) => {
  const p = home(t, schema);
  const rows: any[] = [];
  const r = inspectHome(p, (e) => {
    if (e.family === 'relation') rows.push(e);
  });
  assert.deepEqual(
    rows.filter((x) => x.scope).map((x) => x.text),
    ['purple planet'],
  );
  assert.equal(rows[0].evidence.length, 1);
  assert.equal(r.history['demo.db'].facts.recovered, 1);
  assert.equal(r.history['demo.db'].facts.legacy, 1);
  assert.equal(r.history['demo.db'].facts.consolidated, 2);
  assert.equal(r.history['demo.db'].facts.unbound, 1);
  assert.throws(() => translate(p, { fingerprint: r.fingerprint, restricted: { [rows[1].ref]: '' } }));
});
test('withdrawal follows explicit dependencies, including cycles', (t) => {
  const p = home(
    t,
    schema +
      `create table roadmap_objects(kind,object_id,state);
 insert into roadmap_objects values ('RAW_EVENT','r','QUARANTINED');
 insert into roadmap_dependencies values('PERSON_FACT','f1','RAW_EVENT','r','a','owner_relationship');`,
  );
  inspectHome(p, (e) => {
    if (e.text === 'purple planet') assert.equal(e.hold, 'disputed');
  });
});
test('time, consent and evidence are distinct', () => {
  const now = Date.now();
  assert.equal(historyDecision('roadmap_world_sources', { expires_at: (now - 100) / 1000 }, now).reason, 'stale');
  assert.equal(historyDecision('roadmap_world_sources', { retention_until: now - 1 }, now).reason, 'retention');
  assert.equal(historyDecision('roadmap_communication_intents', { state: 'PREPARED' }, now).reason, 'suspended');
  assert.equal(historyDecision('roadmap_native_tool_receipts', { state: 'UNKNOWN' }, now).reason, 'uncertain');
  assert.equal(historyDecision('person_hypotheses', { status: 'superseded' }, now).reason, 'retired');
  assert.equal(historyDecision('roadmap_epistemic_revisions', { state: 'active', mode: 'hypothetical' }, now).kind, 'hypothetical');
});
import { selectHistory, deadlines } from '../src/preservation/reasoning.ts';
import { searchRecords, type PrivateRecord } from '../src/preservation/records.ts';
import { mountRecords } from '../src/preservation/recall.ts';
import { verifiedEndpoint } from '../src/preservation/continuity.ts';

test('unbound routes, alias collisions and contradictory ownership stay held', (t) => {
  const p = home(
    t,
    schema +
      `create table external_identities(person_id,platform,external_id,status);
 insert into external_identities values ('a','telegram','42','approved'),('b','telegram','42','approved'),('c','imessage','ios','approved'),('c','telegram','77','approved');`,
  );
  const r = inspectHome(p);
  assert.equal(r.history['demo.db'].ambiguous, 1);
  assert.equal(r.routes.length, 0);
  const db = new DatabaseSync(join(p, 'demo.db'));
  db.exec("insert into subject_ownership_assertions values ('telescope','b','[]')");
  db.close();
  assert.equal(inspectHome(p).invalidCorrections.length, 1);
});

test('bundles only describe verified, retained media. Source references stay private', (t) => {
  const end = Date.now() + 1e7;
  const p = home(
    t,
    schema +
      `create table roadmap_experience_bundles(bundle_id,person_id,privacy_scope,created_at);
 insert into roadmap_experience_bundles values ('first','a','owner_relationship',1234567890),('stale','a','owner_relationship',1234567890),('mixed','b','owner_relationship',1234567890);
 create table roadmap_experience_members(bundle_id,source_id,media_kind,media_ref);
 insert into roadmap_experience_members values('first','live','image','hidden'),('stale','old','video','hidden'),('mixed','live','image','hidden');
 create table roadmap_world_sources(source_id,person_id,privacy_scope,observed_at,expires_at,retention_until);
 insert into roadmap_world_sources values('live','a','owner_relationship',1234567890,${end},${end + 100}),('old','a','owner_relationship',1234567890,${end},1234567891);`,
  );
  const rows: any[] = [];
  const report = inspectHome(p, (e) => {
    if (e.source.endsWith('bundles') && e.scope) rows.push(e);
  });
  assert.equal(rows.length, 1);
  assert.match(rows[0].text, /image/);
  assert.doesNotMatch(rows[0].text, /hidden/);
  assert.equal(rows[0].when, '2009-02-13T23:31:30.000Z');
  assert.equal(rows[0].expires, new Date(end).toISOString());
  assert.equal(report.history['demo.db'].conflicts, 1);
});

test('receipt matching needs the same subject, scope, tool and fingerprint, and latest revision', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`create table roadmap_capability_revisions(capability_id,revision,person_id,privacy_scope,tool_name,fingerprint,state,test_receipt_id);
 insert into roadmap_capability_revisions values ('a',1,'p','owner','draw','v1','tested','r'),('b',1,'p','owner','draw','v2','tested','r'),('c',1,'q','owner','draw','v1','tested','r'),('d',2,'p','owner','draw','v1','withdrawn','r'),('d',1,'p','owner','draw','v1','tested','r');
 create table roadmap_native_tool_receipts(call_id,person_id,privacy_scope,tool_name,fingerprint,state);
 insert into roadmap_native_tool_receipts values ('r','p','owner','draw','v1','ok');`);
  assert.deepEqual(historyAudit(db).report.capabilities, { current: 3, withdrawn: 1, positive: 1, unverified: 2, conflicts: 0 });
  db.close();
});

const now = Date.now(),
  when = new Date(now - 1000).toISOString(),
  expiry = now + 86400000;
const source: PrivateRecord = { id: 's', text: 'citrine park', scope: 'owner', recordKey: 'x', when };
test('a correction and an evidence deadline reach dependents through cycles', () => {
  const data = [
    source,
    { ...source, id: 'second', recordKey: 'y', evidence: ['x', 'z'] },
    { ...source, id: 'last', recordKey: 'z', evidence: ['y'] },
  ];
  assert.equal(deadlines([{ ...source, expires: new Date(expiry).toISOString() }, ...data.slice(1)]).get('last'), expiry);
  const revised = [...data, { ...source, id: 'better', recordKey: 'w', supersedes: 's', text: 'corrected' }];
  assert.deepEqual(searchRecords(revised, 'owner', '', 'citrine'), []);
  assert.equal(searchRecords(revised, 'owner', '', 'corrected').length, 1);
});
test('counterfactuals, opposing evidence, current mood and dated commitments remain distinct', () => {
  const item = { summary: 'citrine', kind: 'hypothesis', when, expiry, confidence: 1, counterevidence: true };
  const items = [
    item,
    { ...item, kind: 'hypothetical' },
    { ...item, kind: 'mood', when: new Date(now - 21600000).toISOString() },
    { ...item, kind: 'intention', when: '2001-01-01' },
  ];
  assert.equal(selectHistory(items, 'citrine dose', now).length, 0);
  const hits = selectHistory(items, 'citrine timeline', now);
  assert.deepEqual(
    hits.map((r) => r.kind),
    ['mood', 'hypothesis'],
  );
  assert.equal(hits[0].influence, 0.5);
  assert.equal(hits[1].confidence, 0.25);
  assert.equal(selectHistory(items, 'what if citrine', now).length, 3);
  assert.equal(selectHistory(items, 'what if citrine', expiry).length, 0);
});
test('all channels keep separate agent stores, kind locks, current dials and audience boundaries', (t) => {
  for (const agent of ['orchid', 'topaz', 'violet']) {
    const dir = home(t),
      db = new DatabaseSync(':memory:');
    const plan = {
      agent,
      providerApproved: true,
      links: {
        tel: { channel: 'telegram', account: '42' },
        sc: { channel: 'plugin-signal', account: '42' },
        dc: { channel: 'discord', account: '42' },
      },
      cards: ['interest', 'motivation'].map((kind) => ({
        kind,
        id: kind,
        source: kind,
        audience: ['web', 'tel', 'sc', 'dc'],
        summary: agent + ' citrine ' + kind,
      })),
    } as any;
    const data = plan.cards.map((c: any) => ({ ...source, id: c.id, recordKey: c.id, interpretation: c.kind }));
    installContinuity(db, dir, agent, plan, data);
    assert.throws(() => installContinuity(db, dir, 'stranger', { ...plan, agent: 'stranger' }, data));
    assert.throws(() => mountRecords(db, dir, 'stranger', [source]));
    assert.throws(() => installContinuity(db, dir, agent, { ...plan, cards: [{ ...plan.cards[1], kind: 'fact' }] }, data));
    for (const channel of ['web', 'telegram', 'plugin-signal', 'discord']) {
      const c = { channel, partner: null, mode: 'chat', channelKey: '42' };
      const get = (id: string, curiosity: number, account = '42') =>
        continuityContext(
          db,
          dir,
          id,
          c,
          channel === 'web' ? {} : { verifiedAudience: verifiedEndpoint(channel, account) },
          'citrine',
          now,
          { curiosity, initiative: 10 - curiosity },
        );
      assert.equal(get('stranger', 9), '');
      if (channel !== 'web') assert.equal(get(agent, 1, '41'), '');
      assert.match(get(agent, 10), new RegExp(agent + ' citrine interest.*' + agent + ' citrine motivation'));
      assert.match(get(agent, 0), new RegExp(agent + ' citrine motivation.*' + agent + ' citrine interest'));
    }
    assert.doesNotMatch(JSON.stringify(db.prepare('select * from reviewed_context').all()), /citrine/);
    db.close();
  }
});
test('uncertain jobs require exact agent, id and occurrence. No implicit retries', async () => {
  const db = new DatabaseSync(':memory:');
  const job = { id: 'job', source: 'a'.repeat(64), kind: 'telegram' as const, owner: 42, text: 'citrine', due: 100 };
  for (const a of ['orchid', 'violet']) schedule(db, a, job);
  assert.throws(() => schedule(db, 'orchid', { ...job, id: 'duplicate' }));
  let sends = 0;
  const rt = {
    agent: 'orchid',
    db,
    owner: 42,
    send: async () => {
      sends++;
      throw Error('lost');
    },
  };
  await runDue(rt, 100);
  assert.throws(() => reconcileJob(db, 'violet', 'job', 100, 'confirmed'));
  assert.throws(() => reconcileJob(db, 'orchid', 'job', 101, 'confirmed'));
  reconcileJob(db, 'orchid', 'job', 100, 'not-sent');
  await runDue(rt, 1e6);
  assert.equal(sends, 1);
  assert.equal(receipts(db, 'violet')[0].status, 'ready');
  assert.equal(receipts(db, 'orchid')[0].status, 'not-sent');
  db.close();
});
test('suspension, late delivery, expired relevance, cancellation and lost process do not restart a loop', async () => {
  const db = new DatabaseSync(':memory:'),
    agent = 'orchid';
  const job = { id: 'job', source: 'review', kind: 'telegram' as const, owner: 42, text: 'citrine', due: 100, suspended: true };
  schedule(db, agent, job);
  assert.throws(() => reconcileJob(db, agent, 'job', 100, 'resume', 120));
  reconcileJob(db, agent, 'job', 100, 'resume', 50);
  reconcileJob(db, agent, 'job', 100, 'suspend', 70);
  cancelJob(db, agent, 'job');
  schedule(db, agent, { ...job, id: 'old', validUntil: 120, suspended: false });
  schedule(db, agent, { ...job, id: 'lost', everyMinutes: 15, suspended: false });
  let sends = 0;
  const rt = {
    agent,
    db,
    owner: 42,
    send: async () => {
      sends++;
      await runDue({ db, agent }, 1e6);
      reconcileJob(db, agent, 'lost', 100, 'confirmed');
    },
  };
  await runDue(rt, 130);
  await runDue(rt, 2e6);
  assert.equal(sends, 1);
  assert.deepEqual(
    receipts(db, agent).map((r) => r.status),
    ['cancelled', 'confirmed', 'expired'],
  );
  db.close();
});

test('an existing source cannot widen its audience or override the evidence subject', (t) => {
  const p = home(
    t,
    schema +
      `alter table memories add column privacy_scope;
 update memories set privacy_scope='owner_private';
 insert into person_facts values ('f6','a','m','active','owner_relationship','citrine garden');
 insert into person_facts values ('f7','b','m','active','owner_private','river garden');
 insert into roadmap_dependencies values ('RAW_EVENT','r','PERSON_FACT','f7','a','owner_relationship');`,
  );
  const held: string[] = [];
  inspectHome(p, (e) => {
    if (e.text.endsWith('garden') && e.hold === 'disputed' && !e.scope) held.push(e.text);
  });
  assert.equal(held.length, 2);
});
test('only the latest belief revision is eligible and contrary evidence follows the record', (t) => {
  const p = home(
    t,
    schema +
      `create table roadmap_epistemic_revisions(record_id,revision,person_id,privacy_scope,details_json,mode,state,recorded_at);
 insert into roadmap_epistemic_revisions values ('one',1,'a','owner_relationship','{"summary":"old"}','belief','active',1770000000),
 ('one',2,'a','owner_relationship','{"summary":"new"}','belief','active',1770009999);
 create table roadmap_epistemic_sources(record_id,revision,source_event_id,relation);
 insert into roadmap_epistemic_sources values ('one',2,'r','counter');`,
  );
  const selected: any[] = [];
  inspectHome(p, (e) => {
    if (e.interpretation === 'belief' && e.scope) selected.push(e);
  });
  assert.equal(selected.length, 1);
  assert.equal(selected[0].counterevidence, true);
  assert.match(selected[0].text, /new/);
});
