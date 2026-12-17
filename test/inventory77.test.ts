import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from '../src/preservation/vault.ts';
import * as review from '../src/preservation/recovery.ts';
import * as trials from '../src/preservation/qualification.ts';
const agent = 'orchid',
  start = Date.parse('2025-01-01'),
  day = 86400000;
function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'source77-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = join(dir, 'base.db'),
    db = new DatabaseSync(file);
  db.exec(`create table persons(person_id);insert into persons values('a'),('b');
create table raw_events(event_id,person_id,privacy_scope,content,created_at,metadata_json);
create table person_facts(fact_id,person_id,privacy_scope,content,source_memory_id,evidence_event_ids_json,attribution_status,created_at,metadata_json,use_count);
create table memories(memory_id,content);insert into memories values('m1','Garden grows');
insert into person_facts values ('one','a','task_private','Garden grows','m1','[]','active',1735689600000,'{}',500),
('two','b','task_private','Garden grows','consolidation','["e"]','active',1735689600000,'{}',0),
('three','a','owner_private','Collects stones',null,'[]','active',1735689600000,'{}',0);
insert into raw_events values('e','b','task_private','Garden grows',1735689599000,'{"session_id":"summer","role":"user"}');`);
  db.close();
  const spec = { agent, database: 'base.db', zone: 'UTC', profile: 'green', installation: 'unit', documents: [] };
  const q = review.readSnapshot(dir, spec);
  return { q, dir, file, spec };
}
test('a direct source without task audience remains sealed and is counted once on each axis', (t) => {
  const { q } = setup(t);
  const row = q.items.find((x) => x.category === 'direct')!;
  assert.equal(row.reason, 'context');
  assert.equal(row.claim, '');
  assert.equal(row.sourceClass, 'direct');
  const totals = review.inventory(q);
  assert.deepEqual(totals.sources, { direct: 1, missing: 1, absent: 1 });
  assert.equal(totals.total, 3);
  assert.equal(totals.blocked, 3);
  assert.deepEqual(totals.reasons, { context: 2, unresolved: 1 });
  assert.equal(q.items.find((x) => x.category === 'consolidation')!.batch === row.batch, false);
  assert.throws(() => review.reconcileQueues(q, { ...q, profileKey: digest('other') }));
});
test('empty days differ from missed occurrences even when both observation logs agree', () => {
  assert.equal(typeof trials.expectedRuns, 'function');
  const p = {
    agent,
    id: 'test',
    version: 1,
    source: digest('job'),
    action: 'monitor' as const,
    body: 'Check garden',
    due: start,
    until: start + day * 12,
    minutes: 5,
    limit: 288,
  };
  const expected = trials.expectedRuns([p], start, start + day);
  assert.equal(expected.length, 288);
  const both = expected.slice(1);
  assert.equal(trials.checkRuns(expected, both, 0).missing, 1);
  assert.equal(trials.checkRuns(expected, expected, 0).matched, true);
  assert.equal(trials.expectedRuns([{ ...p, due: start + day * 9 }], start, start + day).length, 0);
  assert.equal(trials.checkRuns(expected, [...expected, expected[0]], 0).duplicates, 1);
  assert.equal(
    trials.checkRuns(
      expected,
      expected.map((x) => ({ ...x, at: x.at + 30 })),
      10,
    ).late,
    288,
  );
});
test('a reviewed session record binds to its own frozen profile and one verified audience', (t) => {
  const { dir, file, q, spec } = setup(t);
  const item = q.items.find((x) => x.category === 'consolidation')!;
  const meta = {
    agent,
    profile: spec.profile,
    installation: spec.installation,
    sessions: [{ id: 'summer', person_id: 'b', workspace: 'garden' }],
  };
  function archive(data: typeof meta) {
    const path = join(dir, 'selected.json');
    writeFileSync(path, JSON.stringify(data));
    return { name: 'selected.json', kind: 'sessions' as const, hash: digest(readFileSync(path)) };
  }
  const sources = [archive(meta)];
  const params = {
    ...spec,
    sources,
    bindings: [
      {
        ref: item.ref,
        revision: item.revision!,
        session: 'summer',
        events: ['e'],
        person: 'b',
        workspace: 'garden',
        source: sources[0].hash,
        ownerReviewed: true,
      },
    ],
  };
  const x = review.readSnapshot(dir, params);
  assert.equal(x.counts.explicit, 1);
  assert.equal(x.counts.context, 1);
  assert.throws(() => review.readSnapshot(dir, { ...params, profile: 'different' }));
  assert.throws(() => review.readSnapshot(dir, { ...params, bindings: [{ ...params.bindings[0], workspace: 'other' }] }));
  assert.throws(() => review.readSnapshot(dir, { ...params, sources: [...sources, ...sources] }));
  archive({ ...meta, agent: 'other' });
  assert.throws(() => review.readSnapshot(dir, params));
  const db = new DatabaseSync(file);
  db.exec("update person_facts set content='Changed' where fact_id='two'");
  db.close();
  assert.throws(() => review.readSnapshot(dir, params));
});
test('retention is distinct from exclusion and sealed testimony cannot inherit task authority', (t) => {
  const { q } = setup(t),
    row = q.items.find((x) => x.category === 'direct')!;
  const d = { agent, ref: row.ref, fingerprint: q.fingerprint, action: 'retain' as const };
  const sealed = review.decide(q, [d]);
  assert.equal(sealed.records.length, 0);
  assert.equal(sealed.pending, 2);
  const next = review.decide(q, [{ ...d, action: 'statement', correction: 'Gardens are quiet' }], start + day);
  assert.equal(next.records[0].when, new Date(start + day).toISOString());
  assert.equal(next.records[0].scope, 'owner');
  assert.notEqual(next.records[0].recordKey, row.ref);
  assert.throws(() => review.decide(q, [{ ...d, action: 'statement', correction: 'Gardens are quiet', context: 'other' }]));
});
test('cross-audience qualifiers, quotations and stale decision attestations do not become testimony', (t) => {
  const { q } = setup(t),
    row = q.items.find((x) => x.category === 'direct')!;
  assert.throws(() => review.decide(q, [{ agent, ref: row.ref, fingerprint: q.fingerprint, action: 'confirm', correction: 'garden' }]));
  assert.notEqual(review.relationTo('Alex collects stones', 'Morgan said “Alex collects stones”'), 'phrase');
});
test('transport can prove an absent event role only for a verified account, author, room and platform message', (t) => {
  const { dir, file, spec } = setup(t);
  const db = new DatabaseSync(file);
  db.exec(`create table external_identities(platform,external_id,person_id,status);insert into external_identities values ('discord','123','b','approved');
update person_facts set privacy_scope='server_context',metadata_json='{"platform":"discord","channel_id":"alpha","author_id":"123"}' where fact_id='two';
update raw_events set privacy_scope='server_context',metadata_json='{"platform":"discord","channel_id":"alpha","author_id":"123","platform_message_id":"55","account_id":"unit"}'`);
  db.close();
  const name = 'messages.json';
  const m = {
    platform: 'discord',
    account: 'unit',
    room: 'alpha',
    author: '123',
    person_id: 'b',
    event_id: 'e',
    platform_message_id: '55',
    at: start - 1000,
    is_bot: false,
    forwarded: false,
    quoted: false,
    direction: 'inbound',
    role: 'human',
  };
  const bytes = JSON.stringify({ agent, profile: 'green', installation: 'unit', messages: [m] });
  writeFileSync(join(dir, name), bytes);
  const source = digest(bytes),
    a = {
      source,
      platform: 'discord',
      account: 'unit',
      event: 'e',
      person: 'b',
      room: 'alpha',
      author: '123',
      message: '55',
      from: start - 2000,
      until: start,
      ownerReviewed: true,
    };
  const plan = { ...spec, sources: [{ name, kind: 'messages' as const, hash: source }], transport: [a] };
  assert.equal(review.readSnapshot(dir, spec).counts.unavailable, 1);
  assert.equal(review.readSnapshot(dir, plan).counts.explicit, 1);
  for (const mismatch of [{ account: 'else' }, { room: 'beta' }, { author: '456' }, { from: start }, { person: 'a' }])
    assert.throws(() => review.readSnapshot(dir, { ...plan, transport: [{ ...a, ...mismatch }] }));
});

test('history comparison counts exact identifiers only and does not promote a prior edition', (t) => {
  const { spec, dir } = setup(t),
    path = join(dir, 'history.db'),
    db = new DatabaseSync(path);
  db.exec(`create table memories(memory_id);insert into memories values('consolidation'),('m1');
 create table person_facts(fact_id,source_memory_id,privacy_scope,person_id);insert into person_facts values('one','old','task_private','a'),('two','old','task_private','b')`);
  db.close();
  const history = {
    name: 'history.db',
    kind: 'history' as const,
    hash: digest(readFileSync(path)),
    profileKey: digest(JSON.stringify(['unit', agent, 'green'])),
  };
  const q = review.readSnapshot(dir, { ...spec, sources: [history] });
  assert.equal(q.inputs[0].events, false);
  assert.equal(q.inputs[0].comparison?.matched, 2);
  assert.equal(q.inputs[0].comparison?.differentSource, 2);
  assert.equal(q.counts.context, 2);
});
test('earlier document wording and changed quantities require an explicit review', () => {
  assert.notEqual(review.relationTo('Alex walks 5 miles', 'Alex walks 5 miles instead of 12 miles'), 'phrase');
  assert.notEqual(review.relationTo('Alex walks 5 miles', 'Alex walks 5 miles or maybe 12 miles'), 'phrase');
});
