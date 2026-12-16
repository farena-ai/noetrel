import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApp, tempDir, text } from '../test/helpers.ts';
import { runTurn, type TurnOptions } from '../src/chat.ts';

function setup() {
  const { dir, cleanup } = tempDir();
  const now = new Date('2026-12-12T17:00:00Z');
  const app = makeApp(dir, { now });
  const provider = { id: 'fixture', label: 'Fixture', kind: 'openai-compatible' as const, baseUrl: 'http://127.0.0.1:9/v1', defaultModel: 'fixture' };
  app.settings.update({ providers: [provider], defaultProviderId: provider.id, defaultModel: provider.defaultModel, ownerName: 'Alex', disclosureAcceptedAt: now.toISOString() });
  return { app, close() { app.store.close(); cleanup(); } };
}

async function ask(app: ReturnType<typeof setup>['app'], id: string, line: string, opts: TurnOptions = {}) {
  app.script.push(text('Synthetic reply.'));
  const before = app.requests.length;
  for await (const e of runTurn(app, id, line, undefined, opts)) if (e.type === 'error') throw Error(e.message);
  const request = app.requests.slice(before).at(-1);
  if (!request) throw Error('Missing model request');
  return request.messages;
}

for (const channel of ['discord', 'telegram', 'web']) {
  test(channel + ' keeps a distinct voice and breaks the interview loop', async t => {
    const { app, close } = setup();
    t.after(close);
    app.persona.traits = { casual: 9, playful: 9 };
    app.persona.personality.push('Loves terrible puns.');
    const c = app.store.createConversation({ channel });
    for (const question of ['Did you win?', 'How close was it?']) {
      app.store.addMessage(c.id, 'user', 'ha');
      app.store.addMessage(c.id, 'assistant', question);
    }
    const [sys] = await ask(app, c.id, 'lol damn that was close');
    assert.match(sys.content, /Loves terrible puns/);
    assert.match(sys.content, /Conversation rhythm/);
    assert.match(sys.content, /Swearing can/);
    assert.match(sys.content, /last two replies/);
    assert.match(sys.content, /never invent/i);
  });
}

test('venting and corrections take priority over banter', async t => {
  const { app, close } = setup();
  t.after(close);
  const c = app.store.createConversation({ channel: 'telegram' });
  const [sys] = await ask(app, c.id, 'fuck, what a day. just venting, no advice');
  assert.match(sys.content, /skip advice/);
  const [next] = await ask(app, c.id, 'Actually, the truck is blue now. Keep it clean.');
  assert.match(next.content, /latest correction/);
  assert.doesNotMatch(next.content, /Swearing can/);
});

test('Always Respond never looks through personal chats, global notes or other rooms', async t => {
  const { app, close } = setup();
  t.after(close);
  const room = app.store.createConversation({ channel: 'discord', partner: 'people in a Discord channel' });
  const owner = app.store.createConversation({ channel: 'web' });
  const other = app.store.createConversation({ channel: 'discord', partner: 'other' });
  app.store.addMessage(owner.id, 'user', 'The marmalade password is SecretOtter.');
  for (const [id, label] of [[null, 'GlobalOtter'], [owner.id, 'OwnerOtter'], [other.id, 'OtherOtter'], [room.id, 'RoomOtter']] as const) {
    app.memory!.add({ kind: 'fact', content: 'The marmalade mascot is ' + label, conversationId: id, sourceMessageId: null, happenedOn: '2026-12-01' });
  }
  const result = await ask(app, room.id, 'Remember the marmalade mascot?', { alwaysRespondMemory: true, noTools: true });
  const sent = JSON.stringify(result);
  assert.doesNotMatch(sent, /SecretOtter|GlobalOtter|OtherOtter|OwnerOtter/);
  assert.match(sent, /RoomOtter/);
  assert.match(sent, /Conversation rhythm/);
  assert.doesNotMatch(sent, /Swearing can/);
});

test('work, coding and crisis turns keep their own instructions', async t => {
  const { app, close } = setup();
  t.after(close);
  for (const channel of ['telegram-work', 'discord-work-nsfw', 'web', 'discord']) {
    const c = app.store.createConversation({ channel, mode: channel === 'web' ? 'coding' : 'chat' });
    const [sys] = await ask(app, c.id, channel === 'discord' ? 'I want to kill myself' : 'hey');
    assert.doesNotMatch(sys.content, /Conversation rhythm/);
  }
});

test('an explicit callback finds an old room line at user authority until forgotten', async t => {
  const { app, close } = setup();
  t.after(close);
  const c = app.store.createConversation({ channel: 'discord', partner: 'a public channel' });
  const original = app.store.addMessage(c.id, 'user', 'Kai: The lighthouse mascot is PickleMouse.');
  for (let i = 0; i < 125; i++) {
    app.store.addMessage(c.id, 'user', 'What a day.');
    app.store.addMessage(c.id, 'assistant', 'Indeed.');
  }
  const opts = { alwaysRespondMemory: true, noTools: true };
  const line = 'Remember the lighthouse mascot?';
  const result = await ask(app, c.id, line, opts);
  const quote = result.find(m => m.content.includes('PickleMouse'));
  assert.equal(quote?.role, 'user');
  assert.match(quote!.content, /quoted as context/);
  app.settings.update({ memory: { enabled: false } });
  assert.doesNotMatch(JSON.stringify(await ask(app, c.id, line, opts)), /PickleMouse/);
  app.settings.update({ memory: { enabled: true } });
  app.store.updateMessageMeta(original.id, { forgotten: true });
  assert.doesNotMatch(JSON.stringify(await ask(app, c.id, line, opts)), /PickleMouse/);
});

test('a formal persona and an opt-out both override a rough message', async t => {
  const { app, close } = setup();
  t.after(close);
  const c = app.store.createConversation({ channel: 'discord' });
  app.persona.traits = { casual: 1 };
  const [formal] = await ask(app, c.id, 'well damn');
  assert.match(formal.content, /No earlier personal context/);
  assert.doesNotMatch(formal.content, /Swearing can/);
  app.persona.traits.casual = 10;
  await ask(app, c.id, 'no swearing please');
  const [clean] = await ask(app, c.id, 'that was fucking close');
  assert.doesNotMatch(clean.content, /Swearing can/);
});

test('a companion can use a saved fact in a private DM without inventing a second persona', async t => {
  const { app, close } = setup();
  t.after(close);
  const c = app.store.createConversation({ channel: 'telegram' });
  app.memory!.add({ kind: 'fact', content: 'Alex calls the old truck Rustbucket.', conversationId: null, sourceMessageId: null, happenedOn: '2026-12-01' });
  const [sys] = await ask(app, c.id, 'Remember my old truck?');
  assert.match(sys.content, /Rustbucket/);
  assert.doesNotMatch(sys.content, /No earlier personal context/);
  assert.match(sys.content, /Conversation rhythm/);
  assert.equal(app.requests.length, 1);
});

test('room tone respects adult channel rules, clean requests and ordinary audiences', async t => {
  const { app, close } = setup();
  t.after(close);
  app.persona.traits = { casual: 9 };
  for (const channel of ['discord', 'telegram', 'discord-nsfw', 'telegram-nsfw']) {
    const c = app.store.createConversation({ channel, partner: 'people in a room' });
    const [sys] = await ask(app, c.id, 'damn, printer died again lol');
    assert.match(sys.content, /Play along/);
    assert.equal(sys.content.includes('casual profanity'), channel.endsWith('-nsfw'));
    const [clean] = await ask(app, c.id, 'damn, keep it clean');
    assert.doesNotMatch(clean.content, /casual profanity|Swearing can/);
  }
});

test('active dials take precedence over the usual banter and question defaults', async t => {
  const { app, close } = setup();
  t.after(close);
  const c = app.store.createConversation({ channel: 'telegram' });
  app.persona.traits = { curiosity: 10, talkative: 10, playful: 0 };
  const [sys] = await ask(app, c.id, 'i tried pottery today lol');
  assert.doesNotMatch(sys.content, /Play along|punchy sentence|without an extra question/);
  assert.match(sys.content, /one specific follow-up/);
  assert.match(sys.content, /fuller reply/);
  app.persona.traits = { curiosity: 0, talkative: 0, playful: 10 };
  const result = await ask(app, c.id, 'it fell over lol');
  const [quiet] = result;
  assert.match(result.at(-1)!.content, /one short declarative reaction/);
  assert.match(result.at(-1)!.content, /no follow-up/);
  assert.match(quiet.content, /Play along/);
  assert.match(quiet.content, /one short line/);
  assert.match(quiet.content, /Let them lead/);
});

test('grief has priority over jokes and swearing', async t => {
  const { app, close } = setup();
  t.after(close);
  const c = app.store.createConversation({ channel: 'telegram' });
  const [sys] = await ask(app, c.id, 'my dog died this morning. fucking awful.');
  assert.match(sys.content, /Acknowledge the loss/);
  assert.doesNotMatch(sys.content, /Swearing can|Play along/);
});

test('personal Discord recall filters other speakers, summaries and unverified room facts', async t => {
  const { app, close } = setup();
  t.after(close);
  const room = app.store.createConversation({ channel: 'discord', partner: 'a public room' });
  const opts = (id: string) => ({ alwaysRespondMemory: true, noTools: true, partnerAuthor: { platform: 'discord' as const, id, name: 'Sam' } });
  await ask(app, room.id, '[Sam]: My lighthouse mascot is BlueKite.', opts('12'));
  await ask(app, room.id, '[Sam]: My lighthouse mascot is RedKite.', opts('13'));
  const users = app.store.messages(room.id).filter(m => m.role === 'user');
  for (const [source, label] of [[users[0].id, 'BlueNote'], [users[1].id, 'RedNote'], [null, 'UnknownNote']] as const) {
    app.memory!.add({ kind: 'fact', content: 'The lighthouse mascot is ' + label, conversationId: room.id, sourceMessageId: source, happenedOn: '2026-12-01' });
  }
  for (let i = 0; i < 130; i++) {
    app.store.addMessage(room.id, 'user', '[Sam]: More news.', users[0].meta);
    app.store.addMessage(room.id, 'assistant', 'Thanks.');
  }
  const req = await ask(app, room.id, '[Sam]: Do you remember my lighthouse mascot?', { ...opts('12'), roomNow: 'Sam likes RedSummary.' });
  const prompt = JSON.stringify(req);
  assert.match(prompt, /BlueKite/);
  assert.doesNotMatch(prompt, /RedKite|RedNote|UnknownNote|RedSummary/);
  assert.ok(!prompt.includes(String(users[0].meta?.discordSpeaker)));
});

test('minimum curiosity drops an unsolicited trailing prompt only on casual updates', async t => {
  const { app, close } = setup();
  t.after(close);
  const reply = 'A letter! That sounds unexpected. Tell me more.';
  const line = 'I got a letter today.';
  for (const [value, input, expected] of [
    [0, line, 'A letter! That sounds unexpected.'],
    [1, line, 'A letter! That sounds unexpected.'],
    [5, line, reply],
    [10, line, reply],
    [0, 'I got a letter. Ask me about it.', reply],
    [0, 'Repeat these words exactly.', reply],
    [0, 'I have a question. Can you help?', reply],
  ] as const) {
    const conv = app.store.createConversation({ channel: 'web' });
    app.persona.traits = { curiosity: value };
    app.script.push(text(reply));
    let visible = '';
    for await (const e of runTurn(app, conv.id, input)) {
      if (e.type === 'error') assert.fail(e.message);
      if (e.type === 'token') visible += e.text;
      if (e.type === 'replace') visible = e.text;
    }
    assert.equal(app.store.messages(conv.id).at(-1)?.content, expected);
    assert.equal(visible, expected);
  }
});
