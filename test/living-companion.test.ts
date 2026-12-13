import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApp, tempDir, text } from './helpers.ts';
import { validatePersona, buildSystemPrompt } from '../src/persona.ts';
import { EXPRESSION, expressionLines, smallTalk, roomPreference, stateView } from '../src/expression.ts';
import { continuity, timeline } from '../src/companion-continuity.ts';
import { runTurn } from '../src/chat.ts';
import { trySamples } from '../src/studio.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reactionMedia, naturalParts } from '../src/bridges/pace.ts';

test('sticker and animation mappings are destination-specific, bounded and never fetch URLs', t => {
  const d = tempDir();
  t.after(d.cleanup);
  const sticker = { kind: 'sticker', id: '1234567890123456' };
  const animation = { kind: 'animation', id: 'example_animation' };
  writeFileSync(join(d.dir, 'reaction-media.json'), JSON.stringify({
    discord: { '1': { '👍': sticker } },
    telegram: { '2': { '👍': animation, '🤣': { kind: 'animation', id: 'https://invalid.example' } } },
  }));
  assert.deepEqual(reactionMedia(d.dir, 'discord', '1', '👍'), sticker);
  assert.deepEqual(reactionMedia(d.dir, 'telegram', '2', '👍'), animation);
  assert.equal(reactionMedia(d.dir, 'discord', '2', '👍'), undefined);
  assert.equal(reactionMedia(d.dir, 'telegram', '2', '🤣'), undefined);
  assert.deepEqual(naturalParts('Oh no.\n\nAgain?', 9), ['Oh no.', 'Again?']);
  assert.deepEqual(naturalParts('Oh no.\n\nAgain?', 5), ['Oh no.\n\nAgain?']);
});

function fixture(t: import('node:test').TestContext) {
  const d = tempDir();
  const clock = { now: new Date('2026-01-01T12:00:00Z') };
  const app = makeApp(d.dir, clock);
  t.after(() => { app.store.close(); d.cleanup(); });
  app.settings.update({ providers: [{ id: 'p', label: 'Fixture', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1' }], defaultProviderId: 'p', defaultModel: 'fixture', disclosureAcceptedAt: clock.now.toISOString() });
  const c = app.store.createConversation({ channel: 'telegram' });
  const say = (line: string) => {
    const m = app.store.addMessage(c.id, 'user', line);
    app.store.markDirectOwnerMessage(m.id);
    return m;
  };
  return { app, c, say, clock };
}

test('the recurring red permission banner is gone, with a direct off action retained', () => {
  const html = readFileSync('web/index.html', 'utf8');
  assert.doesNotMatch(html, /id="alw-banner"/);
  assert.match(html, /id="alw-status-chip"/);
  assert.match(html, /id="alw-banner-off"/);
});

test('all twelve expressive dials have eleven distinct settings and survive validation', t => {
  const { app } = fixture(t);
  assert.equal(EXPRESSION.length, 12);
  for (const { id } of EXPRESSION) {
    const variants = new Set<string>();
    for (let v = 0; v <= 10; v++) {
      const p = validatePersona({ ...app.persona, expression: { [id]: v }, locks: [id, 'playful', 'bogus'] });
      assert.equal(p.expression?.[id], v);
      assert.deepEqual(p.locks, [id, 'playful']);
      variants.add(expressionLines(p).join(' '));
    }
    assert.equal(variants.size, 11);
  }
});

test('identity stays on the selected sheet and outside work prompts', t => {
  const { app } = fixture(t);
  const p = validatePersona({ ...app.persona, convictions: 'Likes loaches because of their whiskers.' });
  const ctx = { now: app.now(), safetyNotes: [], personalCharacter: true };
  assert.doesNotMatch(buildSystemPrompt(p, { ...ctx, partner: true }), /loaches/);
  assert.match(buildSystemPrompt(p, ctx), /loaches/);
  assert.doesNotMatch(buildSystemPrompt(p, { ...ctx, coding: true }), /loaches/);
  assert.doesNotMatch(buildSystemPrompt(app.persona, ctx), /loaches/);
});

test('a style lock vetoes adaptive dry wit and state is bounded', t => {
  const { app, say, c } = fixture(t);
  app.persona.traits = { playful: 8 };
  app.persona.locks = ['playful'];
  say('I love your dry humor.');
  say('I love your dry humor.');
  assert.doesNotMatch(continuity(app, c.id, say('hi').id, {})?.guide ?? '', /dry wit/);
  const state = stateView(app.inner!.get(app.now()), app.persona, app.now(), 'UTC');
  assert.equal(state.length, 8);
  assert.ok(state.every(x => x >= 0 && x <= 100));
});

test('old evidence remains searchable after 200 newer messages and edits revoke it', t => {
  const { app, say, c, clock } = fixture(t);
  const old = say('I restored the Sunbird with my uncle.');
  clock.now = new Date('2026-12-12T12:00:00Z');
  for (let i = 0; i < 205; i++) say('Just taking a break.');
  const q = say('Remember the Sunbird?');
  const view = () => continuity(app, c.id, q.id, {})?.trail ?? '';
  assert.match(view(), /uncle/);
  assert.ok(timeline(app, c.id, 'Sunbird').some(m => m.id === old.id));
  app.store.updateMessageContent(old.id, 'I worked on something else.');
  assert.doesNotMatch(view(), /uncle/);
  assert.equal(timeline(app, c.id, 'Sunbird').length, 0);
});

test('preferences are tied to the actual speaker, not display names', () => {
  const a = { authorId: 'a', text: 'Please do not tease me.', who: 'person', flags: {} };
  assert.match(roomPreference([a], 'a') ?? '', /avoid teasing/i);
  assert.equal(roomPreference([a], 'b'), undefined);
  assert.equal(roomPreference([{ ...a, flags: { removed: true } }], 'a'), undefined);
});

test('chatter drops tool schemas but action and engineering requests keep tools', async t => {
  assert.equal(smallTalk('hey, send my mail'), false);
  const { app, c } = fixture(t);
  for (const line of ['hey', 'Set a reminder for tomorrow.']) {
    app.script.push(text('hello'));
    for await (const ev of runTurn(app, c.id, line)) if (ev.type === 'error') throw Error(ev.message);
    assert.equal(!!app.requests.at(-1)?.tools?.length, line !== 'hey');
  }
});

test('custom comparison sends two isolated model requests, never stored as chat', async t => {
  const { app, c } = fixture(t);
  app.script.push(text('first'), text('second'));
  const pair = await trySamples(app, app.persona, { ...app.persona, expression: { sass: 10 } }, undefined, 'personality', 'How was that?');
  assert.equal(pair.length, 1);
  assert.equal(app.requests.length, 2);
  assert.ok(app.requests.every(r => r.messages.at(-1)?.content === 'How was that?' && !r.tools?.length));
  assert.equal(app.store.messages(c.id).length, 0);
});
