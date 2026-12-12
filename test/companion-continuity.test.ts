import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, tempDir, text } from './helpers.ts';
import { runTurn } from '../src/chat.ts';
import { LifeWorker } from '../src/life.ts';
import { continuity } from '../src/companion-continuity.ts';
import { roomAside } from '../src/bridges/rules.ts';
import { socialRead } from '../src/bridges/now.ts';
import type { RoomLine } from '../src/bridges/keepup.ts';

function setup(t: import('node:test').TestContext) {
  const d = tempDir();
  const clock = { now: new Date('2026-12-11T17:00:00Z') };
  const app = makeApp(d.dir, clock);
  t.after(() => { app.store.close(); d.cleanup(); });
  app.settings.update({
    providers: [{ id: 'p', label: 'Fixture', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1' }],
    defaultProviderId: 'p', defaultModel: 'm', timeZone: 'UTC', disclosureAcceptedAt: clock.now.toISOString(),
    proactive: { enabled: true, maxPerDay: 2, minGapHours: 1, quietStart: 23, quietEnd: 7 },
  });
  const chat = app.store.createConversation({ channel: 'discord' });
  function say(line: string, id = chat.id) {
    const m = app.store.addMessage(id, 'user', line);
    app.store.markDirectOwnerMessage(m.id);
    return m;
  }
  return { app, clock, chat, say };
}

test('personal history connects direct reports in order at user authority and reflects edits', async t => {
  const { app, chat, say } = setup(t);
  const m = say('I started restoring the Sunbird with my uncle.');
  say('Maybe I sold the Sunbird.');
  say('I finished the Sunbird last night.');
  const c = app.store.createConversation({ channel: 'telegram' });
  app.script.push(text('That was a project.'));
  for await (const e of runTurn(app, c.id, 'Remember the Sunbird?', undefined, {})) if (e.type === 'error') throw Error(e.message);
  const sent = app.requests.at(-1)!.messages;
  const trail = sent.find(m => m.content.includes('[Shared history'));
  assert.equal(trail?.role, 'user');
  assert.match(trail!.content, /started restoring.*finished the Sunbird/s);
  assert.doesNotMatch(trail!.content, /sold/);
  assert.ok(sent.indexOf(trail!) < sent.findIndex(m => m.content === 'Remember the Sunbird?'));
  app.store.updateMessageContent(m.id, 'I started something else.');
  const next = say('The Sunbird is back!', c.id);
  assert.doesNotMatch(JSON.stringify(continuity(app, c.id, next.id, {})), /started restoring/);
  assert.notEqual(chat.id, c.id);
});

test('a weak match stays uncertain and absent details stay unknown', t => {
  const { app, chat, say } = setup(t);
  say('I made a lavender cake.');
  const read = (line: string) => continuity(app, chat.id, say(line).id, {});
  assert.match(read('Remember our lavender canoe?')!.guide, /partial match/i);
  assert.match(read('Do you remember my telescope?')!.guide, /no matching/i);
});

test('repeated feedback develops a reversible style within the saved dials', t => {
  const { app, chat, say } = setup(t);
  app.persona.traits = { playful: 8 };
  const read = () => continuity(app, chat.id, say('hey').id, {})?.guide ?? '';
  say('I love your dry humor.');
  say('Alex said "I love your dry humor."');
  assert.doesNotMatch(read(), /dry wit/);
  say('I love your dry humor.');
  assert.match(read(), /dry wit/);
  app.persona.traits.playful = 0;
  assert.doesNotMatch(read(), /dry wit/);
  app.persona.traits.playful = 8;
  say('Stop joking.');
  assert.doesNotMatch(read(), /dry wit/);
  assert.deepEqual(app.persona.traits, { playful: 8 });
});

test('separate days of welcomed chats allow familiarity within pace and warmth limits', t => {
  const { app, clock, chat, say } = setup(t);
  const read = () => continuity(app, chat.id, say('hey').id, {})?.guide ?? '';
  say('I love our chats.');
  say('I love our chats.');
  assert.doesNotMatch(read(), /familiar rhythm/);
  clock.now = new Date('2026-12-12T17:00:00Z');
  say('I enjoy talking to you.');
  assert.match(read(), /familiar rhythm/);
  app.persona.traits = { pace: 0 };
  assert.doesNotMatch(read(), /familiar rhythm/);
  app.persona.traits = {};
  say('Give me space.');
  assert.doesNotMatch(read(), /familiar rhythm/);
});

test('the matching character preference reaches the reply boundary without copying unrelated traits', async t => {
  const { app, chat } = setup(t);
  app.persona.personality.push('Loathes pineapple on pizza.', 'Likes hiking.');
  app.script.push(text('No thanks.'));
  for await (const e of runTurn(app, chat.id, 'Pineapple on pizza?')) if (e.type === 'error') throw Error(e.message);
  const notes = app.requests.at(-1)!.messages.slice(1).filter(m => m.role === 'system').map(m => m.content).join(' ');
  assert.match(notes, /Loathes pineapple/);
  assert.doesNotMatch(notes, /Likes hiking/);
});

test('emotional continuity fades and clears on a newer update', t => {
  const { app, chat, clock, say } = setup(t);
  const c = app.store.createConversation({ channel: 'telegram' });
  const read = () => continuity(app, c.id, say('hey', c.id).id, {})?.guide ?? '';
  say('I am overwhelmed.');
  assert.match(read(), /gentle/);
  say('I am fine now.', chat.id);
  assert.doesNotMatch(read(), /gentle/);
  say('I feel anxious.');
  clock.now = new Date('2026-12-12T19:00:00Z');
  assert.doesNotMatch(read(), /gentle/);
});

test('no private, shared, unmarked, coding or imported source contributes a callback', t => {
  const { app, chat, say } = setup(t);
  for (const opts of [{ private: true }, { partner: 'room' }, { mode: 'coding' as const }, { workspace: 'elsewhere' }]) {
    say('I named the Sunbird Hidden.', app.store.createConversation(opts).id);
  }
  app.store.addMessage(chat.id, 'user', 'I named the Sunbird Hidden.');
  const imported = app.store.addMessage(chat.id, 'user', 'I named the Sunbird Hidden.', { importedFrom: 'file' });
  app.store.markDirectOwnerMessage(imported.id);
  const q = say('Remember the Sunbird?');
  assert.equal(continuity(app, chat.id, q.id, {})?.trail, undefined);
  say('I named the Sunbird Comet.');
  const q2 = say('Remember the Sunbird?');
  assert.match(continuity(app, chat.id, q2.id, {})!.trail!, /Comet/);
  assert.equal(continuity(app, chat.id, q2.id, { externalApp: true }), undefined);
  app.settings.update({ memory: { enabled: false, quietMinutes: 30, injectBudgetChars: 2500 } });
  assert.equal(continuity(app, chat.id, q2.id, {}), undefined);
});

test('two speakers can share a running joke, without promoting a single speaker or deleted line', () => {
  const line = (authorId: string, text: string, removed = false) => ({ authorId, who: 'person', flags: { removed }, text }) as RoomLine;
  const a = line('a', 'lol toastergate'), b = line('b', 'haha toastergate');
  assert.match(socialRead([a, b, line('a', 'toastergate returns')]) ?? '', /running joke/);
  assert.doesNotMatch(socialRead([a, a, line('a', 'toastergate returns')]) ?? '', /running joke/);
  assert.doesNotMatch(socialRead([a, { ...b, flags: { removed: true } }, line('a', 'toastergate returns')]) ?? '', /running joke/);
  assert.match(socialRead([line('a', 'great another outage /s')]) ?? '', /sarcasm/);
  assert.match(socialRead([line('a', 'my best friend just joined')]) ?? '', /friendship/);
});

test('room turn taking distinguishes explicit requests for space from a question or crisis', () => {
  assert.equal(roomAside('Sara, no reply needed.'), true);
  assert.equal(roomAside('Can you reply, Sara?'), false);
  assert.equal(roomAside('No reply needed. I want to kill myself.'), false);
  assert.equal(roomAside('He said "no reply needed".'), false);
});

for (const action of ['send', 'answered', 'revoked', 'disabled', 'quiet', 'during', 'switched off'] as const) {
  test('invited next-day check-in: ' + action, async t => {
    const { app, clock, chat, say } = setup(t);
    const m = say('Check in tomorrow about my audition.');
    app.store.addMessage(chat.id, 'assistant', 'Good luck.');
    if (action === 'answered') say('My audition went great.');
    if (action === 'revoked') say('Never mind, do not ask me about that.');
    if (action === 'disabled') app.settings.update({ memory: { enabled: false, quietMinutes: 30, injectBudgetChars: 2500 } });
    clock.now = new Date(action === 'quiet' ? '2026-12-12T03:00:00Z' : '2026-12-12T17:00:00Z');
    let calls = 0;
    app.providerFactory = config => ({ config, async listModels() { return ['m']; }, async *stream(req) {
      calls++;
      assert.match(JSON.stringify(req.messages), /invited a check-in/);
      if (action === 'during') app.store.updateMessageContent(m.id, 'Changed my mind.');
      if (action === 'switched off') app.settings.update({ proactive: { ...app.settings.get().proactive!, enabled: false } });
      yield { type: 'text', text: 'How did your audition go?' };
    } });
    const worker = new LifeWorker(app, app.life!, app.inner!, () => 0.99);
    const result = await worker.maybeProactive();
    assert.equal(calls, ['send', 'during', 'switched off'].includes(action) ? 1 : 0);
    assert.equal(!!result.proactive, action === 'send', result.skipped);
    if (action === 'send') {
      say('Thanks!');
      clock.now = new Date('2026-12-12T20:00:00Z');
      assert.equal((await worker.maybeProactive()).proactive, undefined);
      assert.equal(calls, 1);
    }
  });
}
