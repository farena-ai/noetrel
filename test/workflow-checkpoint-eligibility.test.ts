import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runOperationalProcessor } from '../src/preservation/processors.ts';
import { tempDir } from './helpers.ts';

test('reminders ignore forgotten or unreadable last turns without resurfacing earlier messages', (t) => {
  const { dir, cleanup } = tempDir();
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); cleanup(); });
  db.exec(`
    CREATE TABLE conversations(id TEXT,private INTEGER,partner TEXT,archived_at TEXT);
    CREATE TABLE messages(id INTEGER PRIMARY KEY,role TEXT,created_at TEXT,conversation_id TEXT,meta TEXT);
  `);
  const insert = db.prepare("INSERT INTO messages(role,created_at,conversation_id,meta) VALUES('user','2024-01-01T00:00:00Z',?,?)");
  for (const [key, meta] of Object.entries({ ok: null, hidden: '{"forgotten":true}', invalid: '{', malformed: 'null' })) {
    db.prepare('INSERT INTO conversations VALUES(?,0,NULL,NULL)').run(key);
    insert.run(key, null);
    insert.run(key, meta);
  }
  const r = runOperationalProcessor({ agent: 'maple', db, dataDir: dir, nowMs: Date.UTC(2026, 11, 29) }, { area: 'reminder-eligibility', params: {} });
  assert.deepEqual(r.outputs.unansweredConversations, ['ok']);
});

test('mention checks preserve durable high water, sticky holds and agent scope across batches', (t) => {
  const { dir, cleanup } = tempDir();
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); cleanup(); });
  const pos = (channelId: string, suspended = false, lastMessageId = '100') => ({ channelId, suspended, lastMessageId });
  const msg = (channelId: string, messageId: string, mentionsBot = true) => ({ channelId, messageId, mentionsBot });
  const tick = (positions: ReturnType<typeof pos>[], incoming: ReturnType<typeof msg>[], agent = 'maple') =>
    runOperationalProcessor({ db, agent, dataDir: dir, nowMs: Date.now() }, { area: 'discord-mentions', params: { positions, incoming } }).outputs;
  const cursor = (id: string) => db.prepare("SELECT last_message_id FROM ops_discord_positions WHERE agent='maple' AND channel_id=?").get(id)?.last_message_id;
  const positions = [pos('1'), pos('2', true)];
  const same = [msg('1', '105'), msg('2', '120')];
  assert.deepEqual(tick(positions, same).newMentions, [{ channelId: '1', messageId: '105' }]);
  assert.deepEqual(tick(positions, same).newMentions, []);
  tick(positions, []);
  assert.equal(cursor('1'), '105');
  assert.deepEqual(tick([pos('2')], same).newMentions, []);
  assert.equal(cursor('2'), '100');
  assert.deepEqual(tick([pos('1')], same, 'willow').newMentions, [{ channelId: '1', messageId: '105' }]);
  const later = [msg('1', '9007199254740993', false), msg('1', '9007199254740992'), msg('1', '106'), msg('1', '106')];
  assert.deepEqual(tick(positions, later).newMentions, [{ channelId: '1', messageId: '106' }, { channelId: '1', messageId: '9007199254740992' }]);
  assert.equal(cursor('1'), '9007199254740993');
  assert.throws(() => tick([pos('1', true), pos('3', false, 'invalid')], []));
  assert.equal(tick([pos('1')], []).activeChannels, 1);
  assert.throws(() => tick([pos('1'), pos('1', true)], []));
  tick([pos('1', true)], []);
  assert.equal(tick([pos('1')], []).suspendedPreserved, 1);
  assert.equal(cursor('1'), '9007199254740993');
});
