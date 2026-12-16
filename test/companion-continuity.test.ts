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

for (const action of ['send', 'answered', 'revoked', 'disabled', 'quiet', 'during', 'switched off', 'length', 'cap', 'refusal', 'broken'] as const) {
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
      assert.ok(req.maxTokens! > 220);
      yield { type: 'text', text: 'How did your audition go?' };
      if (action === 'broken') throw new Error('interrupted');
      if (action === 'cap') yield { type: 'usage', input: 100, output: req.maxTokens! };
      if (action === 'length' || action === 'refusal') yield { type: 'stop', reason: action };
    } });
    const worker = new LifeWorker(app, app.life!, app.inner!, () => 0.99);
    const result = await worker.maybeProactive();
    assert.equal(calls, ['send', 'during', 'switched off', 'length', 'cap', 'refusal', 'broken'].includes(action) ? 1 : 0);
    assert.equal(!!result.proactive, action === 'send', result.skipped);
    if (action !== 'send') assert.ok(!app.store.messages(chat.id).some(row => row.meta?.proactive));
    if (action === 'send') {
      say('Thanks!');
      clock.now = new Date('2026-12-12T20:00:00Z');
      assert.equal((await worker.maybeProactive()).proactive, undefined);
      assert.equal(calls, 1);
    }
  });
}

test('Signal direct continuity stays inside each companion in both directions', async t => {
  for (const [from, to] of [['plugin-signal', 'web'], ['telegram', 'plugin-signal']]) {
    const a = setup(t), b = setup(t);
    for (const [agent, detail] of [[a, 'blue'], [b, 'green']] as const) {
      agent.app.persona.name = agent === a ? 'Aster' : 'Juniper';
      const room = agent.app.store.createConversation({ channel: 'plugin-signal', channelKey: 'bridge:room:test' });
      agent.say('I painted the Sunbird purple.', room.id);
      const source = agent.app.store.createConversation({ channel: from, channelKey: 'same-owner' });
      agent.say('I painted the Sunbird ' + detail + '.', source.id);
    }
    for (const agent of [a, b]) {
      const c = agent.app.store.createConversation({ channel: to, channelKey: 'same-destination' });
      agent.app.script.push(text('Ok.'));
      for await (const e of runTurn(agent.app, c.id, 'Remember the Sunbird?', undefined, {})) if (e.type === 'error') throw Error(e.message);
      const sent = agent.app.requests.at(-1)!.messages;
      const rhythm = sent.find(m => m.content.includes('## Conversation rhythm'))?.content ?? '';
      assert.match(rhythm, agent === a ? /Aster/ : /Juniper/);
      assert.doesNotMatch(rhythm, agent === a ? /Juniper/ : /Aster/);
      assert.doesNotMatch(JSON.stringify(sent), /Sunbird purple/);
      const trail = sent.find(m => m.content.includes('[Shared history'))?.content ?? '';
      assert.match(trail, agent === a ? /Sunbird blue/ : /Sunbird green/);
      assert.doesNotMatch(trail, agent === a ? /Sunbird green/ : /Sunbird blue/);
    }
  }
});

test('a shared fact withdrawn in the other store while waiting never reaches the model', async t => {
  for (const remove of [false, true]) {
    const { app, chat } = setup(t);
    const other = setup(t);
    app.settings.update({ memorySharing: 'shared' });
    app.companions = { all: () => [{ app: other.app }], view: () => [] } as unknown as typeof app.companions;
    const fact = other.app.memory!.addOwner({ kind: 'fact', content: 'Alex restores the Bluebird.', happenedOn: '2026-12-11' });
    app.script.push(text('Ok.'));
    for await (const e of runTurn(app, chat.id, 'Tell me about the Bluebird.', undefined, { hooks: { beforeModelCall() {
      if (remove) other.app.memory!.delete(fact.id);
    } } })) if (e.type === 'error') throw Error(e.message);
    assert.equal(JSON.stringify(app.requests.at(-1)!.messages).includes(fact.content), !remove);
  }
});

test('withdrawn and corrected notes and old transcript excerpts are removed during a model wait', async t => {
  for (const change of ['edit', 'supersede', 'forget', 'source']) {
    const { app, chat, say } = setup(t);
    const prior = say('I painted the Sunbird ultraviolet.', app.store.createConversation().id);
    const note = app.memory!.addOwner({ kind: 'fact', content: 'My Sunbird is vermilion.', happenedOn: '2026-12-11' });
    app.script.push(text('Ok.'));
    for await (const e of runTurn(app, chat.id, 'Remember the Sunbird?', undefined, { hooks: { beforeModelCall() {
      if (change === 'edit') app.memory!.update(note.id, 'My Sunbird is blue.');
      if (change === 'supersede') app.memory!.supersede(note.id, app.memory!.addOwner({ kind: 'fact', content: 'My Sunbird is green.', happenedOn: '2026-12-11' }).id);
      if (change === 'forget') app.memory!.delete(note.id);
      if (change === 'source') app.store.updateMessageContent(prior.id, 'I painted the Sunbird silver.');
    } } })) if (e.type === 'error') throw Error(e.message);
    const sent = JSON.stringify(app.requests.at(-1)!.messages);
    assert.doesNotMatch(sent, change === 'source' ? /ultraviolet/ : /vermilion/, change);
    assert.match(sent, change === 'source' ? /vermilion/ : /ultraviolet/);
  }
});

test('same-model companion voices and personal reports stay independent across a multilingual channel round trip', async t => {
  const prompts = ['Remember the Sunbird?', '¿Recuerdas el Sunbird?', 'Tu te souviens de la Sunbird ?', 'Erinnerst du dich an den Sunbird?', 'Ricordi la Sunbird?', 'Lembra do Sunbird?'];
  for (const brief of [true, false]) {
    const { app, say } = setup(t);
    const name = brief ? 'Aster' : 'Juniper';
    app.persona.name = name;
    app.persona.traits = { ...app.persona.traits, blunt: brief ? 10 : 0, talkative: brief ? 0 : 10, curiosity: brief ? 0 : 10 };
    say('I painted the Sunbird ' + (brief ? 'blue' : 'green') + '.', app.store.createConversation().id);
    for (const [i, channel] of ['web', 'discord', 'telegram', 'plugin-signal', 'web', 'plugin-signal'].entries()) {
      const c = app.store.createConversation({ channel, channelKey: 'verified-user' });
      app.script.push(text('Ok.'));
      for await (const e of runTurn(app, c.id, prompts[i], undefined, {})) if (e.type === 'error') throw Error(e.message);
      const messages = app.requests.at(-1)!.messages;
      const rhythm = messages.find(m => m.content.includes('## Conversation rhythm'))!.content;
      assert.ok(rhythm.includes(name));
      assert.match(rhythm, brief ? /candid assessment/ : /tactfully/);
      assert.match(rhythm, brief ? /one short line/ : /Show curiosity/);
      assert.doesNotMatch(JSON.stringify(messages), brief ? /Sunbird green|Juniper/ : /Sunbird blue|Aster/);
      assert.match(JSON.stringify(messages), brief ? /Sunbird blue/ : /Sunbird green/);
    }
  }
});

test('a shorter direct correction survives a stronger lexical match and stays attributed', t => {
  const { app, chat, say } = setup(t);
  say('My Sunbird restoration project has a red roof.');
  say('Correction: my Sunbird is blue.');
  const current = say('Remember my Sunbird restoration project?');
  const result = continuity(app, chat.id, current.id, {});
  assert.match(result?.trail ?? '', /Sunbird is blue/);
  assert.match(result?.guide ?? '', /explicit correction/);
});

test('delayed recall keeps one fact per slot and distinct events and open plans', t => {
  const { app, clock, chat, say } = setup(t);
  say('My Sunbird color is red.');
  say('Correction: my Sunbird color is blue.');
  say('I will repaint the Sunbird.');
  say('I started the Sunbird.');
  say('I drove the Sunbird.');
  say('I parked the Sunbird.');
  clock.now = new Date('2027-06-01T12:00:00Z');
  const read = () => continuity(app, chat.id, say('Remember the Sunbird?').id, {})?.trail ?? '';
  const trail = read();
  assert.match(trail, /blue.*plan.*repaint.*event.*parked/i);
  assert.doesNotMatch(trail, /\bred\b/);
  say('I finished repainting the Sunbird.');
  assert.doesNotMatch(read(), /will repaint/);
});

test('verified handoff requires an explicit continuation and one recent plan', t => {
  const { app, say, clock } = setup(t);
  const read = (channel: string, partner?: string) => {
    const c = app.store.createConversation({ channel, partner });
    return continuity(app, c.id, say('Where did we leave off?', c.id).id, {})?.trail ?? '';
  };
  say('I will rotate the server password.');
  assert.doesNotMatch(read('web'), /password/);
  say('I plan to restore the Sunbird.');
  assert.match(read('plugin-signal'), /Sunbird/);
  assert.doesNotMatch(read('discord', 'room'), /Sunbird/);
  clock.now = new Date(clock.now.getTime() + 4 * 86400000);
  assert.doesNotMatch(read('web'), /Sunbird/);
  say('I plan to restore the Sunbird.');
  say('I will finish the bicycle.');
  assert.doesNotMatch(read('telegram'), /Sunbird|bicycle/);
});

test('provider changes preserve identity and dials while learned style yields and mood expires', async t => {
  const { app, chat, say, clock } = setup(t);
  const p = app.settings.get().providers[0]!;
  app.settings.update({ providers: [p, { ...p, id: 'other' }] });
  app.persona.name = 'Indigo';
  app.persona.traits = { talkative: 10 };
  say('I prefer short replies.');
  say('I prefer short replies.');
  say('I feel overwhelmed.');
  for (const provider of ['p', 'other']) {
    app.settings.update({ defaultProviderId: provider, defaultModel: provider + '-model' });
    app.script.push(text('Okay.'));
    const c = provider === 'p' ? chat : app.store.createConversation({ channel: 'telegram' });
    for await (const e of runTurn(app, c.id, 'Any thoughts on gardening?')) if (e.type === 'error') throw Error(e.message);
    const req = app.requests.at(-1)!;
    assert.equal(req.model, provider + '-model');
    const system = req.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
    assert.match(system, /Indigo/);
    assert.match(system, /fuller reply/);
    assert.doesNotMatch(system, /welcomed short replies/);
    assert.equal(system.includes('gentle pace'), provider === 'p');
    clock.now = new Date(clock.now.getTime() + 2 * 86400000);
  }
});

for (const mode of ['due', 'revoked', 'resolved', 'ambiguous', 'secret', 'room', 'quiet', 'changed', 'limit'] as const) {
  test('dated owner commitment: ' + mode, async t => {
    const { app, clock, chat, say } = setup(t);
    const m = say(mode === 'secret' ? 'I will reset my password tomorrow.' : 'I will finish the Sunbird tomorrow.');
    if (mode === 'revoked') say('Please do not follow up.');
    if (mode === 'resolved') say('I finished the Sunbird.');
    if (mode === 'ambiguous') say('I will finish the canoe tomorrow.');
    if (mode === 'room') app.store.updateMessageContent(m.id, 'They will finish the Sunbird tomorrow.');
    if (mode === 'limit') app.inner!.save({ ...app.inner!.get(clock.now), proactiveDay: '2026-12-12', proactiveCount: 2 });
    clock.now = new Date(mode === 'quiet' ? '2026-12-12T02:00:00Z' : '2026-12-12T17:00:00Z');
    let calls = 0;
    app.providerFactory = config => ({ config, async listModels() { return ['m']; }, async *stream(req) {
      calls++;
      assert.match(JSON.stringify(req.messages), /Sunbird/);
      assert.match(JSON.stringify(req.messages), /commitment/);
      if (mode === 'changed') app.store.updateMessageContent(m.id, 'Canceled.');
      yield { type: 'text', text: 'How is the Sunbird going?' };
    } });
    const worker = new LifeWorker(app, app.life!, app.inner!, () => 0.99);
    const result = await worker.maybeProactive();
    assert.equal(calls, mode === 'due' || mode === 'changed' ? 1 : 0, result.skipped);
    assert.equal(!!result.proactive, mode === 'due');
    if (mode === 'due') {
      say('Thanks!');
      clock.now = new Date('2026-12-12T20:00:00Z');
      assert.equal((await worker.maybeProactive()).proactive, undefined);
      assert.equal(calls, 1);
    }
  });
}

test('initiative settings gate the same plan at low and high positions, including across quiet hours', async t => {
  const { initiativeToProactive } = await import('../src/traits.ts');
  for (const value of [0, 10]) {
    const { app, say, clock } = setup(t);
    app.persona.traits = { initiative: value };
    app.settings.update({ proactive: { enabled: true, ...initiativeToProactive(value), quietStart: 22, quietEnd: 8 } });
    say('I will finish the Sunbird tomorrow.');
    app.script.push(text('How is the Sunbird coming along?'));
    const worker = new LifeWorker(app, app.life!, app.inner!, () => 0.99);
    clock.now = new Date('2026-12-12T07:59:00Z');
    assert.equal((await worker.maybeProactive()).proactive, undefined);
    clock.now = new Date('2026-12-12T08:01:00Z');
    assert.equal(!!(await worker.maybeProactive()).proactive, value === 10);
  }
});
