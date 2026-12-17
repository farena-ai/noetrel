import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { companionDirs } from '../src/companions.ts';
import { SettingsStore } from '../src/settings.ts';

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'independent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
test('companion discovery fails closed on a borrowed database or mismatched manifest', (t) => {
  const root = fixture(t);
  const dir = join(root, 'companions', 'blue');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'companion.json'), JSON.stringify({ id: 'pink' }));
  assert.throws(() => companionDirs(root), /ownership/);
  writeFileSync(join(dir, 'companion.json'), JSON.stringify({ id: 'blue' }));
  writeFileSync(join(root, 'sara.db'), '');
  linkSync(join(root, 'sara.db'), join(dir, 'sara.db'));
  assert.throws(() => companionDirs(root), /ownership/);
});
test('strict operator policy overrides persisted sharing and rejects new grants', (t) => {
  const root = fixture(t);
  const store = new SettingsStore(root);
  store.update({ memorySharing: 'shared', companionPlanner: 'shared', companionLibrary: 'shared' });
  const old = process.env.NOETREL_STRICT_AGENTS;
  try {
    process.env.NOETREL_STRICT_AGENTS = '1';
    assert.equal(store.get().memorySharing, 'own');
    assert.equal(store.get().companionPlanner, 'separate');
    assert.equal(store.get().companionLibrary, 'separate');
    assert.throws(() => store.update({ memorySharing: 'shared' }), /isolation/);
  } finally {
    if (old === undefined) delete process.env.NOETREL_STRICT_AGENTS;
    else process.env.NOETREL_STRICT_AGENTS = old;
  }
});

import { DatabaseSync } from 'node:sqlite';
import { inspectHome } from '../src/preservation/catalog.ts';
import { openRecords, protectRecords, searchRecords, type PrivateRecord } from '../src/preservation/records.ts';

test('restricted records preserve scope without promoting unknown, disputed or sensitive labels', (t) => {
  const root = fixture(t);
  const db = new DatabaseSync(join(root, 'history.db'));
  db.exec(`create table memories(content,privacy_scope,sensitivity,stage);
 insert into memories values ('blue','owner_private','private','active'),('red','task_private','normal','active'),('green','unknown','private','active'),('gone','owner_private','private','deleted'),('secret','owner','high','active');
 create table executive_decisions(decision);insert into executive_decisions values ('Prefer painting');
 create table mystery(value);insert into mystery values (1);`);
  db.close();
  const result: string[] = [];
  const report = inspectHome(root, (e) => result.push([e.text, e.scope || '', e.hold].join('/')));
  for (const line of ['blue/owner/scope', 'red/task/scope', 'green//scope', 'gone//disputed', 'secret//scope', 'Prefer painting//'])
    assert.ok(result.includes(line), line);
  assert.deepEqual(report.unmapped, ['history.db:mystery']);
});
test('three agents with identical search terms have distinct encrypted records, keys, and contexts', async () => {
  const keys = ['a', 'b', 'c'].map((x) => x.repeat(40));
  await Promise.all(
    keys.map(async (key, i) => {
      const rows: PrivateRecord[] = [
        { id: 'same', scope: 'owner', text: 'lighthouse ' + i, when: '2026-01-01' },
        { id: 'project', scope: 'task', context: 'sample', text: 'lighthouse task', when: '' },
        { id: 'medical', scope: 'measurement', text: 'lighthouse sensitive', when: '' },
      ];
      const blob = protectRecords('agent' + i, key, rows);
      assert.ok(!blob.includes('lighthouse'));
      assert.throws(() => openRecords('agent' + i, keys[(i + 1) % 3], blob));
      assert.throws(() => openRecords('agent' + ((i + 1) % 3), key, blob));
      const own = openRecords('agent' + i, key, blob);
      assert.deepEqual(searchRecords(own, 'owner', '', 'lighthouse'), [rows[0]]);
      assert.deepEqual(searchRecords(own, 'task', 'other', 'lighthouse'), []);
      assert.deepEqual(searchRecords(own, 'task', 'sample', 'lighthouse'), [rows[1]]);
      blob[blob.length - 1] ^= 1;
      assert.throws(() => openRecords('agent' + i, key, blob));
    }),
  );
});

import { translate, writeProtected, baseline } from '../src/preservation/operator.ts';
import { rejectPrivateStore } from '../scripts/public-export.ts';
test('translation requires approval per record, excludes corrected claims and verifies encrypted recovery', (t) => {
  const dir = fixture(t);
  const db = new DatabaseSync(join(dir, 'sample.db'));
  db.exec(`create table memories(memory_id,privacy_scope,sensitivity,content);
 insert into memories values (1,'owner_private','private','rose quartz'),(2,'owner_private','private','old rose');
 create table memory_corrections(memory_id); insert into memory_corrections values(2);`);
  db.close();
  const refs: string[] = [];
  const r = inspectHome(dir, (e) => {
    if (e.family === 'evidence') refs.push(e.ref);
  });
  const plan = { fingerprint: r.fingerprint, restricted: { [refs[0]]: '' } };
  const items = translate(dir, plan);
  assert.equal(items[0].text, 'rose quartz');
  assert.throws(() => translate(dir, { ...plan, restricted: { [refs[1]]: '' } }));
  const path = join(dir, 'test.bin');
  writeProtected(path, 'blue', 'x'.repeat(32), items);
  assert.deepEqual(openRecords('blue', 'x'.repeat(32), readFileSync(path)), items);
  assert.throws(() => rejectPrivateStore(path, readFileSync(path)));
  assert.throws(() => writeProtected(path, 'blue', 'x'.repeat(32), []));
});
test('baseline detects drift and restores only the selected identity', (t) => {
  const dir = fixture(t);
  const path = join(dir, 'persona.json');
  writeFileSync(
    path,
    JSON.stringify({
      name: 'Lumen',
      age: 29,
      summary: 'Sea glass collector',
      speech: [],
      background: [],
      boundaries: [],
      personality: [],
      traits: { warmth: 3 },
    }),
  );
  const digest = baseline(dir, 'create').hash;
  writeFileSync(
    path,
    JSON.stringify({
      name: 'Lumen',
      age: 29,
      summary: 'Sea glass collector',
      speech: [],
      background: [],
      boundaries: [],
      personality: [],
      traits: { warmth: 7 },
    }),
  );
  assert.ok(baseline(dir, 'check').changed.includes('traits'));
  assert.throws(() => baseline(dir, 'restore', 'bad'));
  assert.deepEqual(baseline(dir, 'restore', digest).changed, []);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).traits.warmth, 3);
});

import { schedule, runDue, receipts } from '../src/preservation/automation.ts';
test('simultaneous same-id jobs bind one recipient per agent, survive repeated ticks and quarantine uncertain sends', async (t) => {
  const log: number[] = [];
  const now = Date.now();
  const agents = [101, 102, 103].map((n) => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const agent = 'agent' + n;
    schedule(db, agent, { id: 'same', kind: 'telegram', owner: n, text: 'Check calendar', due: now, source: 'reviewed' });
    return {
      agent,
      db,
      owner: n,
      send: async (id: number) => {
        log.push(id);
        if (id === 102) throw Error('unknown');
      },
    };
  });
  await Promise.all(Array.from({ length: 30 }, (_, i) => runDue(agents[i % 3], now)));
  assert.deepEqual(log.sort(), [101, 102, 103]);
  assert.equal(receipts(agents[1].db, agents[1].agent)[0].status, 'uncertain');
  assert.equal(receipts(agents[0].db, agents[1].agent).length, 0);
  const a = agents[0];
  schedule(a.db, a.agent, { id: 'two', kind: 'telegram', owner: 105, text: 'Review', due: now, source: 'reviewed' });
  await runDue(a, now);
  assert.equal(log.length, 3);
  assert.throws(() => schedule(a.db, a.agent, { id: 'two', kind: 'telegram', owner: 101, text: 'Review', due: now, source: 'reviewed' }));
  await runDue({ ...a, owner: 105 }, now + 120000);
  assert.equal(log.length, 3);
  schedule(a.db, a.agent, { id: 'three', kind: 'telegram', owner: 101, text: 'Review', due: now, source: 'reviewed' });
  await runDue({ ...a, send: undefined }, now);
  await runDue(a, now + 120000);
  assert.equal(log.length, 4);
});

import { Vault } from '../src/vault.ts';
test('a copied account vault cannot be decrypted by a sibling with the same server key', (t) => {
  const root = fixture(t);
  const dir = (name: string) => join(root, 'companions', name, 'accounts');
  for (const id of ['pink', 'blue']) mkdirSync(dir(id), { recursive: true });
  const key = Buffer.alloc(32, 12).toString('base64');
  new Vault(dir('pink'), key).set('example', 'sample-key');
  const file = readFileSync(join(dir('pink'), 'secrets.enc'));
  writeFileSync(join(dir('blue'), 'secrets.enc'), file);
  assert.throws(() => new Vault(dir('blue'), key));
  assert.equal(new Vault(dir('pink'), key).get('example'), 'sample-key');
});

import { mountRecords, privateRecall } from '../src/preservation/recall.ts';
test('private recall is local, owner-only and tied to one active context, even with matching cues', (t) => {
  const root = fixture(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const id = 'blue';
  const rows: PrivateRecord[] = [
    { id: 'a', scope: 'owner', text: 'Coral lantern', when: '' },
    { id: 'b', scope: 'task', context: 'art', text: 'Coral sketch', when: '' },
    { id: 'c', scope: 'measurement', text: 'Coral restricted', when: '' },
  ];
  assert.throws(() => mountRecords(db, root, id, rows));
  mountRecords(db, root, id, rows.slice(0, 2));
  const ctx = { channel: 'web', private: true, mode: 'chat', workspace: 'art', partner: null };
  const search = (over = {}, opts = {}, local = true, agent = id) => privateRecall(db, root, agent, { ...ctx, ...over }, opts, 'Coral', local);
  assert.match(search(), /lantern/);
  assert.doesNotMatch(search(), /sketch/);
  assert.match(search({ mode: 'coding' }), /sketch/);
  assert.equal(search({ mode: 'coding', workspace: 'other' }), '');
  assert.equal(search({ channel: 'discord' }), '');
  assert.equal(search({ private: false }), '');
  assert.equal(search({}, {}, false), '');
  assert.equal(search({}, {}, true, 'pink'), '');
  for (const k of ['group', 'outside', 'externalApp', 'replay', 'partnerAuthor', 'persist', 'clientHistory', 'outsideContent', 'kidSafe', 'recorder'])
    assert.equal(search({}, { [k]: true }), '');
  mountRecords(db, root, id, []);
  assert.equal(search(), '');
});

import { agentSecrets } from '../src/companion-accounts.ts';
test('bot, webhook and plugin key ownership applies to reads, enumeration and mutations', (t) => {
  const root = fixture(t);
  const base = new Vault(root);
  const ids = ['main', 'blue', 'pink'];
  for (const id of ids) {
    const v = agentSecrets(base, id);
    for (const other of ids) {
      const prefix = other === 'main' ? '' : 'companion:' + other + ':';
      for (const k of [prefix + 'bridge:telegram', prefix + 'bridge:discord:hook:123', 'plugin:example:' + prefix + 'token']) {
        base.set(k, 'fixture-' + other);
        if (other === id) {
          assert.equal(v.get(k), 'fixture-' + id);
          continue;
        }
        assert.equal(v.get(k), undefined);
        assert.equal(v.has(k), false);
        assert.throws(() => v.delete(k));
        assert.throws(() => v.set(k, 'bad'));
        assert.equal(base.get(k), 'fixture-' + other);
      }
    }
  }
});

import { healthFor, HealthLog } from '../src/health-log.ts';
import { journalFor, JournalBook } from '../src/journal.ts';
import { myAppsFor, MyApps } from '../src/my-apps.ts';
import { laneOf, closeLanes } from '../src/memory-lane.ts';
import { makeApp } from './helpers.ts';
test('same household companions keep separate medical, journal, timeline and app stores after reopen', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stores-'));
  const apps = ['main', 'blue', 'pink'].map((id) => {
    const dir = id === 'main' ? root : join(root, 'companions', id);
    mkdirSync(dir, { recursive: true });
    const app = makeApp(dir, { now: new Date() });
    app.companionId = id;
    app.rootDir = root;
    app.family = { spaceDirOf: () => root } as never;
    return app;
  });
  t.after(() => {
    closeLanes();
    for (const a of apps) {
      HealthLog.closeFor(a.dataDir);
      JournalBook.closeFor(a.dataDir);
      MyApps.closeFor(a.dataDir);
      a.store.close();
    }
    rmSync(root, { recursive: true, force: true });
  });
  for (const open of [healthFor, journalFor, laneOf, myAppsFor]) assert.equal(new Set(apps.map((a) => open(a))).size, 3);
  for (const [i, a] of apps.entries()) {
    const log = healthFor(a);
    log.addMed({ name: 'Fixture ' + i, dose: 'sample', times: ['12:00'] });
    HealthLog.closeFor(a.dataDir);
  }
  const keys = new Set(apps.map((a) => readFileSync(join(a.dataDir, 'health-log', 'health.key'), 'utf8')));
  assert.equal(keys.size, 3);
  for (const [i, a] of apps.entries())
    assert.deepEqual(
      healthFor(a)
        .meds()
        .map((m) => m.name),
      ['Fixture ' + i],
    );
});

import { convertLegacy, cancelJob } from '../src/preservation/automation.ts';
test('legacy conversion binds both identities in one database and scans scripts without execution', (t) => {
  const home = fixture(t);
  mkdirSync(join(home, 'scripts'));
  writeFileSync(join(home, 'scripts', 'daily.py'), '# imessage localhost osascript');
  const db = new DatabaseSync(join(home, 'people.db'));
  db.exec(
    "create table external_identities(person_id,platform,external_id,status);insert into external_identities values(1,'imessage','legacy-address','approved')",
  );
  const foreign = new DatabaseSync(join(home, 'other.db'));
  foreign.exec(
    "create table external_identities(person_id,platform,external_id,status);insert into external_identities values(1,'telegram','202','approved')",
  );
  foreign.close();
  db.close();
  assert.equal(inspectHome(home).routes[0].target, '');
  const revised = new DatabaseSync(join(home, 'people.db'));
  revised.exec("insert into external_identities values(1,'telegram','101','approved')");
  revised.close();
  const report = inspectHome(home);
  const op = report.operations[0];
  assert.ok(op.dependencies?.includes('macOS'));
  const request = {
    agent: 'blue',
    fingerprint: report.fingerprint,
    source: op.ref,
    route: report.routes[0].ref,
    origin: 'legacy-address',
    owner: 101,
    due: Date.now(),
    text: 'Review the calendar',
  };
  const result = convertLegacy(home, request);
  assert.equal(result.owner, 101);
  assert.equal(result.kind, 'telegram');
  assert.throws(() => convertLegacy(home, { ...request, owner: 202 }));
  assert.throws(() => convertLegacy(home, { ...request, origin: 'another' }));
  const jobs = new DatabaseSync(':memory:');
  schedule(jobs, 'blue', result);
  assert.throws(() => cancelJob(jobs, 'pink', result.id));
  cancelJob(jobs, 'blue', result.id);
  assert.equal(receipts(jobs, 'blue')[0].status, 'cancelled');
  jobs.close();
});

import { createBackup, restoreBackup } from '../src/backup.ts';
test('backup restores each independent health store and key with the correct records', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'health-recovery-'));
  const src = join(root, 'source'),
    dst = join(root, 'restored');
  const agents = ['', 'companions/blue', 'companions/pink'];
  mkdirSync(src);
  mkdirSync(dst);
  t.after(() => {
    for (const agent of agents) for (const folder of [src, dst]) HealthLog.closeFor(join(folder, agent));
    rmSync(root, { recursive: true, force: true });
  });
  for (const [i, agent] of agents.entries()) {
    const dir = join(src, agent);
    mkdirSync(dir, { recursive: true });
    const app = makeApp(dir, { now: new Date('2026-12-01T12:00:00Z') });
    const h = healthFor(app);
    h.addMed({ name: 'Sample ' + i, dose: 'example', times: ['09:00'] });
    h.addAppt({ title: 'Appointment ' + i, when: '2026-12-30T15:00:00.000Z' });
    h.addEntry({ type: 'mood', name: 'mood', value: i + 1, scale: 10 });
    app.store.close();
  }
  const tar = join(root, 'test.tar.gz');
  createBackup(src, tar, { saraVersion: 'test' });
  restoreBackup(tar, dst);
  for (const [i, agent] of agents.entries()) {
    const h = HealthLog.open(join(dst, agent));
    assert.deepEqual(
      h.meds().map((m) => m.name),
      ['Sample ' + i],
    );
    assert.deepEqual(
      h.appts().map((a) => a.title),
      ['Appointment ' + i],
    );
    assert.deepEqual(
      h.entries({}).map((a) => a.value),
      [i + 1],
    );
  }
});
test('export rejects private keys and pretty-printed record packages', () => {
  for (const name of ['health.key', 'lane.key', 'journal.key', 'master.key', 'secrets.enc', 'private-records/index.bin'])
    assert.throws(() => rejectPrivateStore('assets/' + name, Buffer.alloc(0)));
  assert.throws(() => rejectPrivateStore('assets/test.jpg', Buffer.from('  {  "privatePreservation" : true }')));
});

import { moneyStore } from '../src/money/store.ts';
import { workDb } from '../src/tools/work.ts';
import { bookingFor } from '../src/workapps/booking.ts';
import { receptionFor } from '../src/reception.ts';
test('private business data stays with the selected agent even when a primary is present', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'independent-'));
  const agents = ['main', 'blue', 'pink'].map((id) => {
    const dir = join(root, id);
    mkdirSync(dir, { recursive: true });
    const a = makeApp(dir, { now: new Date() });
    a.companionId = id;
    return a;
  });
  t.after(() => {
    agents.forEach((a) => a.store.close());
    rmSync(root, { recursive: true, force: true });
  });
  for (const a of agents) a.companions = { main: { app: agents[0] } } as never;
  for (const fn of [moneyStore, workDb, bookingFor, receptionFor]) assert.equal(new Set(agents.map((a) => fn(a))).size, 3);
});
