import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { makeApp, tempDir, text } from './helpers.ts';
import { noteRoom } from '../src/bridges/rooms.ts';
import { setRoom, logLine } from '../src/bridges/keepup.ts';
import { nowBlock } from '../src/bridges/now.ts';
import { PeopleStore } from '../src/people.ts';
import { runTurn } from '../src/chat.ts';
import { ambiguousRoomQuestion, discordSpeaker, speakerCallback } from '../src/discord-speaker.ts';
import { evidenceFor, speakerAudit, speakerAuditRooms, setSpeakerEvidence } from '../src/speaker-evidence.ts';

function fixture(t: TestContext) {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date('2026-12-12T17:00:00Z') });
  t.after(() => { app.store.close(); cleanup(); });
  const provider = { id: 'fixture', label: 'Fixture', kind: 'openai-compatible' as const, baseUrl: 'http://127.0.0.1:9/v1', defaultModel: 'fixture' };
  app.settings.update({ providers: [provider], defaultProviderId: provider.id, defaultModel: provider.defaultModel, disclosureAcceptedAt: app.now().toISOString() });
  noteRoom(app, { bridge: 'discord', key: '719', kind: 'room', title: 'General' });
  const room = app.store.createConversation({ channel: 'discord', channelKey: '719', partner: 'a room' });
  const say = (id: string, value: string, name = 'Sam') => app.store.addMessage(room.id, 'user', '[' + name + ']: ' + value, { discordSpeaker: discordSpeaker(room, { platform: 'discord', id }) });
  async function prompt(id: string, value: string, readOnce?: string) {
    app.script.push(text('Synthetic reply.'));
    for await (const e of runTurn(app, room.id, '[Sam]: ' + value, undefined, {
      alwaysRespondMemory: true, noTools: true, partnerAuthor: { platform: 'discord', id, name: 'Sam' }, roomNow: 'OldSummary', readOnce,
    })) if (e.type === 'error') throw Error(e.message);
    return JSON.stringify(app.requests.at(-1)!.messages);
  }
  return { app, room, say, prompt };
}

test('a report about another person needs independent, unambiguous evidence', t => {
  const { app, room, say } = fixture(t);
  say('one', 'Scott bought a new truck.');
  const report = () => speakerAudit(app, room.id).at(-1)!;
  assert.equal(report().subject, 'Scott');
  assert.equal(report().confidence, 'reported');
  say('two', 'I bought a new truck!', 'Scott');
  assert.equal(report().confidence, 'corroborated');
  say('three', 'Hey!', 'Scott');
  assert.equal(report().confidence, 'reported');
  assert.equal(speakerAudit(app, room.id).length, 2);
});

test('corrections are account-specific and reversible without changing the transcript', async t => {
  const { app, room, say, prompt } = fixture(t);
  const original = say('one', 'My dog is named Jasper.');
  const latest = say('one', 'Actually, my dog’s name is Orbit.');
  say('two', 'My dog is named OtherPup.');
  say('one', 'Scott bought a new truck.');
  app.store.addMessage(room.id, 'assistant', 'Your dog is HallucinatedPup.');
  app.memory!.add({ kind: 'fact', content: 'Dog named ObsoletePup', conversationId: room.id, sourceMessageId: original.id, happenedOn: '2026-12-01' });
  const state = () => speakerAudit(app, room.id).find(r => r.messageId === original.id)?.state;
  assert.equal(state(), 'superseded');
  const first = await prompt('one', 'What is my dog called?');
  assert.match(first, /Orbit/);
  assert.doesNotMatch(first, /Jasper|OtherPup|HallucinatedPup|OldSummary|ObsoletePup|new truck/);
  assert.ok(setSpeakerEvidence(app, room.id, latest.id, false));
  assert.equal(state(), 'active');
  const next = await prompt('one', 'What is my dog called?');
  assert.match(next, /Jasper/);
  assert.doesNotMatch(next, /Orbit/);
  assert.ok(setSpeakerEvidence(app, room.id, latest.id, true));
  assert.equal(state(), 'superseded');
  assert.equal(app.store.messageById(latest.id)?.content, latest.content);
});

test('legacy evidence is review-only, private and forgotten records never surface', t => {
  const { room, app, say } = fixture(t);
  const legacy = app.store.addMessage(room.id, 'user', '[Sam]: My favorite color is violet.');
  const gone = say('one', 'My dog is named Noodle.');
  app.store.updateMessageMeta(gone.id, { forgotten: true });
  say('one', 'My salary is 5000.');
  say('one', 'My dog is called Echo.', 'Foo (bot)');
  assert.deepEqual(speakerAudit(app, room.id).map(r => r.state), ['unverified']);
  assert.equal(setSpeakerEvidence(app, room.id, legacy.id, true), false);
  for (const c of [{ channel: 'discord', private: true, partner: 'room' }, { channel: 'discord' }, { channel: 'web' }, { channel: 'discord-work', partner: 'room' }]) {
    const other = app.store.createConversation(c);
    const row = app.store.addMessage(other.id, 'user', '[Sam]: My favorite color is teal.', gone.meta);
    assert.deepEqual(speakerAudit(app, other.id), []);
    assert.equal(setSpeakerEvidence(app, room.id, row.id, false), false);
  }
  assert.deepEqual(speakerAuditRooms(app).map(c => c.id), [room.id]);
});

test('recall finds direct relationship evidence outside the window without assigning it to a namesake', async t => {
  const { say, prompt, app, room } = fixture(t);
  say('one', 'Riley is my sister.');
  say('two', 'Parker is my sister.');
  for (let i = 0; i < 180; i++) say('one', 'More news.');
  app.memory!.add({ kind: 'summary', content: 'LegacySister', conversationId: room.id, sourceMessageId: null, happenedOn: '2026-12-01' });
  const result = await prompt('one', 'Who is my sister?');
  assert.match(result, /Riley/);
  assert.doesNotMatch(result, /Parker|LegacySister/);
  assert.equal(speakerAudit(app, room.id).length, 2);
});

test('room follow-ups stay at the calling line and distinguish replies between namesakes', t => {
  const { app } = fixture(t);
  const room = setRoom(app, noteRoom(app, { bridge: 'discord', key: '720', kind: 'room', title: 'Workshop' }).id, { keepUp: true })!;
  const add = (authorId: string, platformId: string, value: string) =>
    logLine(app, room, { author: 'Jo', authorId, who: 'person', platformId, text: value, at: app.now().toISOString() });
  add('accountA', 'first', 'The dock is blue.');
  add('accountB', 'second', 'My bike is green.');
  add('accountB', 'call', 'How large is it?');
  add('accountA', 'after', 'FutureOnly.');
  const block = nowBlock(app, room, { callerId: 'call', replyTo: 'first' });
  assert.match(block.text, /different account/);
  assert.match(block.text, /same account as sender/);
  assert.match(block.text, /dock is blue/);
  assert.doesNotMatch(block.text, /FutureOnly|accountA|accountB/);
});

test('DM metadata blocks audit even for legacy Discord partner records', t => {
  const { app } = fixture(t);
  noteRoom(app, { bridge: 'discord', key: '930', kind: 'dm', title: 'Private' });
  const dm = app.store.createConversation({ channelKey: '930', channel: 'discord', partner: 'recipient' });
  app.store.addMessage(dm.id, 'user', '[Sam]: I bought a motorbike.');
  assert.deepEqual(speakerAudit(app, dm.id), []);
  assert.equal(speakerAuditRooms(app).some(r => r.id === dm.id), false);
});

test('same-name questions ask for clarification and never revive an ambiguous callback', async t => {
  const { app, room, say, prompt } = fixture(t);
  say('one', 'I bought a CobaltTruck.', 'Jo');
  say('two', 'I bought a ScarletTruck.', 'Jo');
  app.memory!.add({ kind: 'fact', content: 'Jo bought a small tractor. WrongJo', conversationId: room.id, sourceMessageId: null, happenedOn: '2026-12-01' });
  assert.equal(ambiguousRoomQuestion(app, room, 'What did Jo buy?'), true);
  const result = await prompt('three', 'What did Jo buy?', 'ObservedRoomJo');
  assert.match(result, /ask which account/i);
  assert.doesNotMatch(result, /CobaltTruck|ScarletTruck|OldSummary|WrongJo|ObservedRoomJo/);
  const report = say('one', 'My friend Tori bought a new truck.');
  const row = speakerAudit(app, room.id).find(r => r.messageId === report.id);
  assert.equal(row?.subject, 'Tori');
  assert.equal(row?.confidence, 'reported');
});

test('recall level bounds old quotes and strict mode declines third-party lookups', t => {
  const { app, room, say } = fixture(t);
  for (const value of ['a truck', 'a kayak', 'a lamp', 'a book']) say('one', 'I bought ' + value + '.');
  const current = say('one', 'What did I buy?');
  const other = say('two', 'What did Sam buy?', 'Jo');
  const index = evidenceFor(app.store.messages(room.id), room.id);
  for (const [mode, count] of [['strict', 1], ['balanced', 3], ['rich', 4]] as const) {
    assert.equal(speakerCallback(index, current, current.id, mode)?.match(/I bought/g)?.length, count);
  }
  assert.equal(speakerCallback(index, other, other.id, 'strict'), undefined);
  assert.match(speakerCallback(index, other, other.id, 'balanced')!, /I bought/);
});

test('past statements do not override current answers and missing room records fail closed', t => {
  const { app, room, say } = fixture(t);
  say('one', 'My favorite color is violet.');
  say('one', 'My favorite color was green.');
  const rows = speakerAudit(app, room.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'active');
  assert.match(rows[0].quote, /violet/);
  const unknown = app.store.createConversation({ channel: 'discord', channelKey: '998', partner: 'someone' });
  app.store.addMessage(unknown.id, 'user', '[Sam]: My favorite color is green.');
  assert.deepEqual(speakerAudit(app, unknown.id), []);
  assert.equal(speakerAuditRooms(app).some(r => r.id === unknown.id), false);
});

test('long-room review scans only the latest 2,000 rows and returns at most 200 sources', t => {
  const { app, room, say } = fixture(t);
  const original = say('one', 'My favorite color is violet.');
  app.store.db.exec('BEGIN');
  try {
    for (let i = 0; i < 1800; i++) say('one', 'More news.');
    for (let i = 0; i < 201; i++) say('one', 'I bought a book ' + i);
  } finally { app.store.db.exec('COMMIT'); }
  assert.equal(speakerAudit(app, room.id).length, 200);
  assert.equal(setSpeakerEvidence(app, room.id, original.id, false), false);
});

test('explicit room sharing is for general context within one bridge only', t => {
  const { app } = fixture(t);
  app.people = new PeopleStore(app.store.db, { now: app.now });
  const person = app.people.create({ name: 'Jo', origin: 'room', status: 'active' });
  const create = (bridge: 'discord' | 'telegram', key: string, note: string) => {
    const r = setRoom(app, noteRoom(app, { bridge, key, kind: 'room', title: 'Friends' }).id, { keepUp: true })!;
    logLine(app, r, { platformId: 'start', authorId: 'shared', author: 'Jo', who: 'person', text: 'Hello!', at: app.now().toISOString() });
    app.people!.linkRoom(person.id, r.id, 'shared');
    app.people!.setRoomSwitches(person.id, r.id, { shareRooms: true });
    app.store.db.prepare('UPDATE room_people SET person_id=?, notes=? WHERE room_id=?').run(person.id, JSON.stringify(note ? [{ note, week: '2026-W01' }] : []), r.id);
    return r;
  };
  const here = create('discord', '450', '');
  const other = create('discord', '451', 'SharedHobby');
  create('telegram', '452', 'DifferentPlatform');
  const general = nowBlock(app, here, { callerId: 'start' }).text;
  assert.match(general, /SharedHobby/);
  assert.doesNotMatch(general, /DifferentPlatform/);
  logLine(app, here, { platformId: 'ask', authorId: 'shared', author: 'Jo', who: 'person', text: 'What is my hobby?', at: app.now().toISOString() });
  assert.doesNotMatch(nowBlock(app, here, { callerId: 'ask' }).text, /SharedHobby/);
  app.people.setRoomSwitches(person.id, other.id, { shareRooms: false });
  assert.doesNotMatch(nowBlock(app, here, { callerId: 'start' }).text, /SharedHobby/);
});

test('a trusted bot flag survives a display-name change and cannot establish a relationship', t => {
  const { app, room, say } = fixture(t);
  const bot = say('bot-one', 'My sister is Avery.', 'Friendly');
  app.store.updateMessageMeta(bot.id, { discordBot: true });
  say('human', 'My sister is Casey.', 'Friendly');
  const rows = speakerAudit(app, room.id);
  assert.equal(rows.length, 1);
  assert.match(rows[0].quote, /Casey/);
});

test('multiword names, a shared name in a mixed question and explicit relationship corrections', async t => {
  const { app, room, say, prompt } = fixture(t);
  const old = say('one', 'Alex is my brother.', 'Sam Green');
  say('one', 'Correction: Alex is my cousin, not my brother.', 'Sam Green');
  say('two', 'Alex is my brother.', 'Chris');
  const q = say('three', 'Who is the cousin of Sam Green?', 'Dana');
  const index = evidenceFor(app.store.messages(room.id), room.id);
  assert.equal(index.entries.get(old.id)?.evidence.state, 'superseded');
  assert.match(speakerCallback(index, q, q.id, 'rich') ?? '', /Alex is my cousin/);
  assert.equal(speakerAudit(app, room.id).filter(e => e.topic === 'brother' && e.state === 'active').length, 1);
  say('four', 'Hi', 'Sam Green');
  const req = await prompt('three', 'Do I know the cousin of Sam Green?');
  assert.match(req, /Several accounts/);
  assert.doesNotMatch(req, /Alex is my/);
});
