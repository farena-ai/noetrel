import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApp, tempDir, text } from './helpers.ts';
import { cleanIntelligence } from '../src/intelligence.ts';
import { turnJob } from '../src/route-resolve.ts';
import { runTurn } from '../src/chat.ts';

function fixture(t: import('node:test').TestContext) {
  const { dir, cleanup } = tempDir();
  const now = new Date('2026-12-12T17:00:00Z');
  const app = makeApp(dir, { now });
  t.after(() => { app.store.close(); cleanup(); });
  const provider = { id: 'fixture', label: 'Fixture', kind: 'openai-compatible' as const, local: true, baseUrl: 'http://127.0.0.1:9/v1', defaultModel: 'talk' };
  const route = (model: string) => ({ providerId: provider.id, model });
  app.settings.update({ providers: [provider], defaultProviderId: provider.id, defaultModel: 'talk', ownerName: 'Alex', disclosureAcceptedAt: now.toISOString(),
    routes: { quick: route('speed'), planning: route('thoughtful'), vision: route('eyes') } });
  const c = app.store.createConversation({ channel: 'web' });
  app.persona.convictions = 'I prefer hand-built furniture.';
  app.persona.expression = { profanity: 9, sarcasm: 9, texting: 10 };
  async function ask(line: string) {
    app.script.push(text('A fixture reply.'));
    for await (const e of runTurn(app, c.id, line, undefined, { noTools: true })) if (e.type === 'error') throw Error(e.message);
    const req = app.requests.at(-1)!;
    return { model: req.model, system: req.messages.filter(m => m.role === 'system').map(m => m.content).join('\n') };
  }
  return { app, ask };
}

test('quick, reasoning and normal turns share one character and report only evidenced actions', async t => {
  const { ask } = fixture(t);
  for (const [line, model] of [['hey!', 'speed'], ['Compare the trade-offs between oak and pine', 'thoughtful'], ['Did you send it yet?', 'talk']]) {
    const result = await ask(line);
    assert.equal(result.model, model);
    assert.match(result.system, /prefer hand-built furniture/);
    assert.match(result.system, /promise.*completion/i);
  }
});

test('a conversational cue cannot invite teasing through distress or an explicit stop', async t => {
  const { ask } = fixture(t);
  for (const line of ["I'm really scared lol", "No jokes please, I finally lost my job lol"]) {
    const { system } = await ask(line);
    assert.doesNotMatch(system, /They are joking|Celebrate in a line|Swearing can/);
    assert.match(system, /skip the banter/i);
  }
});

test('a natural reaction can end the exchange, repeated punctuation is not an invitation to interview', async t => {
  const { ask } = fixture(t);
  assert.match((await ask('😂')).system, /single fitting emoji/);
  assert.match((await ask('welp, that was fucking brilliant 🙄')).system, /dry aside/i);
});

test('smart suggestions cannot promote a paid fallback', async t => {
  const { app, ask } = fixture(t);
  const s = app.settings.get();
  app.settings.update({ providers: [...s.providers, { id: 'other', label: 'Other', kind: 'openai-compatible', baseUrl: 'https://example.invalid/v1' }],
    routes: { quick: { providerId: 'fixture', model: 'speed', fallbacks: [{ providerId: 'other', model: 'costly' }] } } });
  assert.equal((await ask('hey')).model, 'talk');
});

test('opt-outs preserve the normal route and remove extra reaction cues', async t => {
  const { app, ask } = fixture(t);
  app.settings.update({ intelligence: cleanIntelligence({ social: false, routing: false }) });
  assert.equal((await ask('hey')).model, 'talk');
  assert.doesNotMatch((await ask('yeah right 🙄')).system, /dry aside|fresh beat/);
});

test('newer boundaries override earlier permission even on the next joke', async t => {
  const { ask } = fixture(t);
  await ask('I love our banter.');
  assert.match((await ask('lol')).system, /welcomed banter here/);
  await ask('No jokes please.');
  assert.doesNotMatch((await ask('lol')).system, /welcomed banter here|They are joking/);
});

test('relationship style follows the active sheet, including on a quick turn', async t => {
  const { app, ask } = fixture(t);
  app.persona.relationship = 'teammate';
  assert.match((await ask('hey')).system, /Your relationship here: teammate/);
  app.persona.relationship = 'mentor';
  const { system } = await ask('hey');
  assert.match(system, /Your relationship here: mentor/);
  assert.doesNotMatch(system, /Your relationship here: teammate/);
});

test('a status question cannot turn an earlier promise into a receipt or a new request', async t => {
  const { ask } = fixture(t);
  await ask('You promised to send the invitation.');
  const { system } = await ask('Did you send it yet?');
  assert.match(system, /No action result is visible/);
  assert.match(system, /do not repeat the action/i);
});

test('model pins win and picture turns stay with vision', t => {
  const { app } = fixture(t);
  const s = app.settings.get();
  const c = { mode: 'chat' as const, private: false };
  const input = { hint: 'planning' as const, photos: false, quick: false, adult: false, research: false };
  assert.equal(turnJob(s, c, input).job, 'planning');
  assert.equal(turnJob({ ...s, routes: { ...s.routes, chat: { providerId:'explicit', model:'main' } } }, c, input).job, 'turn');
  assert.equal(turnJob(s, c, { ...input, photos: true }).job, 'vision');
  assert.equal(turnJob(s, { ...c, private: true }, input).job, 'turn');
  assert.equal(turnJob(s, { ...c, providerId: 'fixture', model: 'pinned' }, input).job, 'turn');
  assert.equal(turnJob({ ...s, companionModel: {providerId: 'fixture', model: 'pinned'} }, c, input).job, 'turn');
});

test('shared Discord work/nsfw channels preserve sarcasm, opinions, locks and convictions', async t => {
  const { app } = fixture(t);
  app.persona.expression = { profanity: 8, sarcasm: 10, sass: 9, agreeable: 1, opinions: 10 };
  app.persona.locks = ['sarcasm', 'opinions', 'agreeable'];
  app.persona.convictions = 'Call out obvious jokes and hold your own view under pressure.';
  app.persona.relationship = 'partner';
  app.settings.update({ adultMode: { on: true, confirmedAt: '2026-12-12T17:00:00Z' } } as never);

  const nsfwConv = app.store.createConversation({ channel: 'discord-work-nsfw' });
  app.script.push(text('Ha, nice try.'));
  for await (const e of runTurn(app, nsfwConv.id, 'hey look at this fake $49 GPU', undefined, { noTools: true })) if (e.type === 'error') throw Error(e.message);
  const nsfwSys = app.requests.at(-1)!.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  assert.match(nsfwSys, /sarcasm 10\/10/);
  assert.match(nsfwSys, /agreeable 1\/10/);
  assert.match(nsfwSys, /opinions 10\/10/);
  assert.match(nsfwSys, /profanity 8\/10/);
  assert.match(nsfwSys, /Call out obvious jokes/);

  const workConv = app.store.createConversation({ channel: 'discord-work' });
  app.script.push(text('Not buying it.'));
  for await (const e of runTurn(app, workConv.id, 'what do you think?', undefined, { noTools: true })) if (e.type === 'error') throw Error(e.message);
  const workSys = app.requests.at(-1)!.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  assert.match(workSys, /sarcasm 10\/10/);
  assert.match(workSys, /agreeable 1\/10/);
  assert.match(workSys, /Call out obvious jokes/);
  assert.doesNotMatch(workSys, /profanity 8\/10/, 'profanity stays out of non-NSFW shared channels');
  assert.doesNotMatch(workSys, /Your relationship here: partner/, 'partner framing stays out of non-NSFW shared channels');
});
