import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { seal, restore } from '../src/preservation/vault.ts';
import { inspectHome, rehearse, deploy, rollback, verifyPair, compare } from '../src/preservation/studio.ts';
import { companionDirs } from '../src/companions.ts';

const key = 'test-only long invented secret passphrase';
function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rehearsal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  mkdirSync(home);
  writeFileSync(join(home, 'SOUL.md'), 'I collect sea glass.\n'.repeat(3000));
  writeFileSync(join(home, '.env'), 'NEVER-COPY');
  const db = new DatabaseSync(join(home, 'inventory.db'));
  db.exec(`CREATE TABLE memories(memory_id,content,stage,contradiction_state,privacy_scope);
  INSERT INTO memories VALUES (1,'Collected blue glass','durable_memory','none','owner'),(2,'Withdrawn','durable_memory','contradicted','owner'),(3,'Collected blue glass','durable_memory','none','owner');
  CREATE TABLE external_identities(person_id,platform,external_id,status);
  INSERT INTO external_identities VALUES ('p','imessage','source','approved'),('p','telegram','123','approved');
  CREATE TABLE mysteries(data); INSERT INTO mysteries VALUES ('UNKNOWN');`);
  db.close();
  return { home, dir };
}
test('encrypted transport preserves the complete identity, rejects tampering and excludes credentials', async (t) => {
  const { dir, home } = fixture(t),
    path = join(dir, 'snapshot');
  await seal(home, path, key);
  const bytes = readFileSync(path);
  assert(!bytes.includes('glass'));
  await restore(path, join(dir, 'out'), key);
  assert.deepEqual(readFileSync(join(home, 'SOUL.md')), readFileSync(join(dir, 'out', 'SOUL.md')));
  assert(!existsSync(join(dir, 'out', '.env')));
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(path, bytes);
  await assert.rejects(restore(path, join(dir, 'bad'), key));
  assert(!existsSync(join(dir, 'bad')));
});

import { CompanionManager, CompanionSettings, type Companion } from '../src/companions.ts';
import { EventHub, CompanionHub } from '../src/events.ts';
import { SettingsStore } from '../src/settings.ts';
import { Store } from '../src/store.ts';
import { MemoryStore } from '../src/memory.ts';
import { loadPersona } from '../src/persona.ts';
import { routeCompanion } from '../src/server.ts';
import type { IncomingMessage } from 'node:http';
import type { Plan } from '../src/preservation/studio.ts';
import { rejectPrivateStore } from '../scripts/public-export.ts';
function plan(home: string, name = 'Vega'): Plan {
  const refs: string[] = [];
  const r = inspectHome(home, (e) => {
    if (!e.hold && (e.family !== 'document' || !refs.length)) refs.push(e.ref);
  });
  return {
    name,
    age: 30,
    pronouns: 'they',
    accepted: refs,
    archiveReviewed: true,
    unmapped: Object.fromEntries(r.unmapped.map((table) => [table, 'archive'])),
    fingerprint: r.fingerprint,
    trials: [{ provider: 'fixture', model: 'fixture', question: 'Collection?', response: 'sea glass', required: ['glass'], forbidden: ['iron'] }],
    operations: {},
    telegram: { [r.routes[0].ref]: '123' },
  };
}
test('three agents with conflicting memories, identity, settings and messaging stay independent through rollback', (t) => {
  const { dir, home } = fixture(t),
    root = join(dir, 'server');
  mkdirSync(root);
  const main = new Store(join(root, 'sara.db'));
  const base = new SettingsStore(root);
  base.update({ telegram: { enabled: true, ownerChatId: 777 }, proactive: { enabled: true } });
  new MemoryStore(main.db).add({ kind: 'fact', content: 'gold canary', happenedOn: '2026-12-12', conversationId: null, sourceMessageId: null });
  main.close();
  const receipts: { id: string; approval: string }[] = [];
  for (const [i, color] of ['green', 'blue'].entries()) {
    writeFileSync(join(home, 'SOUL.md'), 'I collect ' + color + ' glass.');
    const db = new DatabaseSync(join(home, 'inventory.db'));
    db.prepare('UPDATE memories SET content=? WHERE memory_id IN (1,3)').run(color + ' canary');
    db.close();
    const p = plan(home, 'Vega ' + i);
    p.traits = { warmth: i * 10 };
    const shadow = join(dir, 'shadow' + i),
      r = rehearse(home, shadow, p);
    assert.deepEqual(r.blockers, []);
    assert.equal(r.dials.length, 25);
    assert.equal(r.created.fact, 1);
    assert.equal(r.duplicates, 1);
    assert.equal(companionDirs(root).length, i);
    assert.throws(() => deploy(root, shadow, 'invalid', home));
    const id = deploy(root, shadow, r.approval, home);
    receipts.push({ id, approval: r.approval });
    assert.throws(() => deploy(root, shadow, r.approval, home));
    const local = new CompanionSettings(join(root, 'companions', id), base);
    assert.equal(local.get().telegram?.enabled, false);
    assert.equal(local.get().telegram?.ownerChatId, undefined);
    assert.equal(local.get().proactive?.enabled, false);
    assert.throws(() => verifyPair(root, shadow, r.approval, p), /Unconfirmed/);
    local.update({ telegram: { ownerChatId: 123 } });
    assert.deepEqual(verifyPair(root, shadow, r.approval, p), { verified: true, enabled: false, mirroring: false });
    local.update({ telegram: { ownerChatId: 111 + i } });
    assert.throws(() => verifyPair(root, shadow, r.approval, p), /Unconfirmed/);
  }
  for (const [i, { id }] of receipts.entries()) {
    const d = join(root, 'companions', id),
      s = new Store(join(d, 'sara.db'));
    const notes = new MemoryStore(s.db).list({ limit: 10 });
    assert.deepEqual(
      notes.map((n) => n.content),
      [(i ? 'blue' : 'green') + ' canary'],
    );
    s.close();
    const sheet = loadPersona(join(d, 'persona.json'));
    assert.equal(sheet.traits?.warmth, 10 * i);
    assert.match(sheet.summary, i ? /blue/ : /green/);
    assert.equal(new CompanionSettings(d, base).get().telegram?.ownerChatId, 111 + i);
  }
  assert.equal(base.get().telegram?.ownerChatId, 777);
  assert.throws(() => rollback(root, receipts[0].id, receipts[1].approval));
  rollback(root, receipts[0].id, receipts[0].approval);
  assert.deepEqual(
    companionDirs(root).map((x) => x.id),
    [receipts[1].id],
  );
});
test('event subscribers reject unowned messages and stale routes never select the main companion', () => {
  const cm = new CompanionManager('test'),
    events = new EventHub(),
    log: string[] = [];
  for (const id of ['main', 'one', 'two']) {
    cm.add({ id } as Companion);
    new CompanionHub(events, id).subscribe((e) => {
      if (e.type === 'message') log.push(id);
    });
  }
  const message = {
    type: 'message',
    conversationId: 'same',
    message: { id: 1, content: 'hello', role: 'assistant', createdAt: '' },
    reason: 'reply',
  } as const;
  events.publish(message);
  events.publish({ ...message, companion: 'gone' });
  new CompanionHub(events, 'two').publish({ ...message, companion: 'one' });
  assert.deepEqual(log, ['two']);
  const req = (id: string, url = '/api/settings') => ({ url, headers: { 'x-sara-companion': id } }) as unknown as IncomingMessage;
  assert.equal(routeCompanion(cm, req('gone')), undefined);
  assert.equal(routeCompanion(cm, req('main', '/tel/twilio/incoming?c=gone')), undefined);
  assert.equal(routeCompanion(cm, req('one'))?.id, 'one');
});
test('changed sources, disputed rows, scripts, unresolved recipients and held content block promotion', (t) => {
  const { dir, home } = fixture(t);
  const shadow = join(dir, 'dry');
  const p = plan(home);
  let held = '';
  inspectHome(home, (e) => {
    if (e.hold === 'disputed') held = e.ref;
  });
  assert.ok(held);
  assert.throws(() => rehearse(home, shadow, { ...p, accepted: [...p.accepted, held] }), /held/);
  mkdirSync(join(home, 'cron'));
  writeFileSync(join(home, 'cron', 'jobs.json'), JSON.stringify([{ enabled: true, script: 'fake.sh', deliver: 'imessage' }]));
  assert.throws(() => rehearse(home, shadow, p), /changed/);
  const next = plan(home);
  next.telegram = {};
  next.trials = [];
  const result = rehearse(home, shadow, next);
  assert.deepEqual(result.blockers, ['unresolved operations', 'unverified recipients', 'behavioral evidence']);
  assert.throws(() => deploy(dir, shadow, result.approval, home), /blocked/);
  const revised = plan(home);
  revised.operations[inspectHome(home).operations[0].ref] = 'task: Review replacement';
  const fixed = rehearse(home, join(dir, 'new'), revised);
  assert.deepEqual(fixed.blockers, []);
  assert.equal(fixed.created.tasks, 1);
  assert.equal(compare(p.trials.map((x) => ({ ...x, response: 'iron glass' })))[0].passed, false);
});
test('public export refuses migration files even under misleading binary extensions', () => {
  for (const data of ['SQLite format 3\0', 'PRESERVE1', '{"privatePreservation":true'])
    assert.throws(() => rejectPrivateStore('logo.png', Buffer.from(data)));
  assert.throws(() => rejectPrivateStore('records/SOUL.md', Buffer.alloc(0)));
});

import { relay, sign, verifyResponse } from '../src/preservation/relay.ts';
test('offline helper binds requests to one companion and rejects changed, expired or foreign requests', (t) => {
  const { dir } = fixture(t);
  const req = { companion: 'guest', nonce: 'c'.repeat(32), issued: 1000, capability: 'read' } as const;
  mkdirSync(join(dir, 'guest'));
  writeFileSync(join(dir, 'guest', 'handoff.txt'), 'local');
  const sig = sign(req, key);
  const result = relay(dir, 'guest', req, sig, key, 1000);
  assert.deepEqual(verifyResponse(req, result, key, 1000), result.response);
  assert.throws(() => verifyResponse({ ...req, nonce: 'd'.repeat(32) }, result, key, 1000));
  assert.throws(() => verifyResponse(req, { ...result, response: { ...result.response, text: 'changed' } }, key, 1000));
  assert.throws(() => verifyResponse(req, result, key, 99999));
  assert.equal(result.response.text, 'local');
  assert.equal(sign(result.response, key), result.signature);
  assert.throws(() => relay(dir, 'guest', { ...req, capability: 'availability' }, sig, key, 1000));
  assert.throws(() => relay(dir, 'other', req, sig, key, 1000));
  assert.throws(() => relay(dir, 'guest', req, sig, key, 99000));
});
test('same-name subjects, private facts, retrospective feelings, projects and room dialogue retain scope', (t) => {
  const { home, dir } = fixture(t),
    db = new DatabaseSync(join(home, 'inventory.db'));
  db.exec(`CREATE TABLE persons(person_id,name); INSERT INTO persons VALUES ('red','Robin'),('blue','Robin'); UPDATE external_identities SET person_id='red';
    CREATE TABLE person_facts(person_id,content); INSERT INTO person_facts VALUES ('red','enjoys pottery'),('blue','enjoys puzzles');
    CREATE TABLE autobiographical_episodes(person_id,content,created_at); INSERT INTO autobiographical_episodes VALUES('red','pottery class','2026-01-01');
    CREATE TABLE affect_state(person_id,emotion,created_at); INSERT INTO affect_state VALUES('red','inspired','2026-01-01');
    CREATE TABLE independent_projects(title,status); INSERT INTO independent_projects VALUES ('lighthouse','open'),('kites','completed');
    CREATE TABLE beliefs(statement); INSERT INTO beliefs VALUES ('glass is beautiful');
    CREATE TABLE intentions(title,status); INSERT INTO intentions VALUES ('learn flute','done'),('learn bass','open');
    CREATE TABLE messages(room_id,speaker,content,active); INSERT INTO messages VALUES ('a','Robin','green',1),('b','Robin','orange',1),('a','Robin','removed',0);
    CREATE TABLE memory_corrections(memory_id); INSERT INTO memory_corrections VALUES (1);`);
  db.close();
  const shadow = join(dir, 'try'),
    p = plan(home);
  const blocked: string[] = [];
  inspectHome(home, (e) => {
    if (e.status.endsWith('#1')) {
      assert.equal(e.hold, 'disputed');
      blocked.push(e.ref);
    }
  });
  assert.ok(blocked.length);
  assert.throws(() => rehearse(home, shadow, { ...p, accepted: [...p.accepted, ...blocked] }), /held/);
  inspectHome(home, (e) => {
    if (e.status.endsWith('#1')) p.accepted = p.accepted.filter((x) => x !== e.ref);
  });
  p.recall = [{ cue: 'blue glass', expect: ['blue glass'], exclude: ['Withdrawn'] }];
  const r = rehearse(home, shadow, p);
  assert.deepEqual(r.recall, [true]);
  assert.equal(r.created.privateFacts, 2);
  assert.equal(r.created.people, 2);
  assert.equal(r.created.self, 1);
  assert.equal(r.created.promise, 1);
  assert.equal(r.created.reflection, 3);
  assert.equal(r.created.dialogue, 2);
  const s = new Store(join(shadow, 'sara.db'));
  try {
    assert.equal(s.db.prepare('select count(distinct person_id) n from person_facts where private=1').get()!.n, 2);
    assert.equal(s.db.prepare('select count(distinct conversation_id) n from messages').get()!.n, 2);
    assert.equal(s.db.prepare("select count(*) n from sara_threads where status='active'").get()!.n, 1);
  } finally {
    s.close();
  }
});

test('unmapped populated tables require individual decisions even when the general review is signed off', (t) => {
  const { home, dir } = fixture(t);
  const p = plan(home);
  p.unmapped = {};
  assert.ok(rehearse(home, join(dir, 'unmapped'), p).blockers.includes('review each unmapped table'));
});
