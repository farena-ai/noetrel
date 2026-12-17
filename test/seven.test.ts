import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeApp, text, tempDir } from './helpers.ts';
import { runTurn } from '../src/chat.ts';
import { continuity, timeline } from '../src/companion-continuity.ts';
import { correctReport, outcome } from '../src/episodes.ts';
import { measure, quality, rateable, timed, WINDOW } from '../src/turn-quality.ts';
import { band, TRAITS } from '../src/traits.ts';
import { savePersona } from '../src/studio.ts';
import { loadPersona, validatePersona } from '../src/persona.ts';
import { RunStore } from '../src/runs.ts';
import { UsageStore } from '../src/usage.ts';
import { complete } from '../src/life.ts';

function world(t: TestContext) {
  const d = tempDir();
  const clock = { now: new Date('2026-12-16T09:00:00Z') };
  const app = makeApp(d.dir, clock);
  t.after(() => { app.store.close(); d.cleanup(); });
  app.settings.update({ providers: [{ id: 'p', label: 'Fixture', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1' }],
    defaultProviderId: 'p', defaultModel: 'a', ownerName: 'Alex', timeZone: 'UTC', disclosureAcceptedAt: clock.now.toISOString() });
  const web = app.store.createConversation();
  const dm = app.store.createConversation({ channel: 'telegram', channelKey: 'owner' });
  function say(s: string, id = web.id) {
    const row = app.store.addMessage(id, 'user', s);
    app.store.markDirectOwnerMessage(row.id);
    return row;
  }
  return { app, web, dm, say, dir: d.dir, clock };
}

test('cross-channel event retrieval after 400 lines, edits, withdrawal, owner-only scope and deletion', t => {
  const { app, web, dm, say, clock } = world(t);
  const first = say('I finished restoring my violet automobile.');
  clock.now = new Date('2027-12-16T09:00:00Z');
  app.store.db.exec('BEGIN');
  for (let i = 0; i < 420; i++) say('I read a book ' + i);
  app.store.db.exec('COMMIT');
  const question = say('Remember my violet vehicle?', dm.id);
  const recall = () => continuity(app, dm.id, question.id, {})?.trail;
  assert.match(recall()!, /violet automobile/);
  assert.equal(continuity(app, dm.id, question.id, { partnerAuthor: { id: 'peer', platform: 'telegram', name: 'Peer' } }), undefined);
  app.settings.update({ memory: { episodes: 'here' } });
  assert.equal(recall(), undefined);
  app.settings.update({ memory: { episodes: 'off' } });
  assert.deepEqual(timeline(app, web.id, 'violet'), []);
  app.settings.update({ memory: { episodes: 'across' } });
  assert.equal(correctReport(app, first, 'I actually restored the violet truck.'), true);
  assert.match(recall()!, /violet truck/);
  assert.equal(timeline(app, dm.id, 'truck')[0]?.id, first.id);
  assert.equal(app.store.messageById(first.id)?.content, first.content);
  app.store.updateMessageMeta(first.id, { forgotten: true });
  assert.equal(recall(), undefined);
  assert.deepEqual(timeline(app, dm.id, 'violet automobile'), []);
  const next = say('We won the orchard award.');
  correctReport(app, next, 'We missed the orchard award.');
  app.store.deleteMessagesFrom(web.id, next.id);
  assert.equal(app.store.db.prepare('SELECT 1 FROM episode_changes').get(), undefined);
});

test('owner ratings, phase times and coding results stay scoped to each installation and model', async t => {
  const { app, web } = world(t);
  const peer = world(t);
  app.script.push(text('Good luck tomorrow.'));
  for await (const _ of runTurn(app, web.id, 'I have an audition tomorrow.')) { /* consume */ }
  const line = app.store.messages(web.id).find(m => m.role === 'user')!;
  const reply = rateable(app, line)!;
  assert.ok(reply);
  measure(app, { model: reply.model, reply: reply.id, dialogue: 'rejected' });
  measure(app, { model: reply.model, reply: reply.id, dialogue: 'accepted' });
  measure(app, { model: 'p/b', coding: 'failed' });
  const a = quality(app).find(r => r.model === 'p/a')!;
  assert.equal(a.accepted, 1);
  assert.equal(a.rated, 1);
  assert.equal(a.failed, 0);
  assert.ok(a.first !== null && a.retrieval !== null && a.generation !== null);
  assert.deepEqual(quality(peer.app), []);
  app.store.updateMessageMeta(reply.id, { forgotten: true });
  assert.equal(quality(app).find(r => r.model === 'p/a')?.rated, 0);
  async function* broken(): AsyncGenerator<never> { throw new Error('fixture'); }
  await assert.rejects(async () => { for await (const _ of timed(app, 'p/b', broken())) {} });
  assert.equal(quality(app).find(r => r.model === 'p/b')?.interrupted, 1);
  for (let i = 0; i < WINDOW + 40; i++) measure(app, { model: 'p/b', coding: 'passed' });
  assert.equal(quality(app)[0].passed, WINDOW);
  assert.equal(quality(app).length, 1);
});

test('a metered proactive draft hitting the exact cap cannot be delivered as complete', async t => {
  const { app, web } = world(t);
  app.usage = new UsageStore(app.store.db, app.now);
  app.script.push([{ type: 'text', text: 'Interrupted' }, { type: 'usage', input: 50, output: 512 }]);
  assert.equal(await complete(app, web, [{ role: 'user', content: 'Hello' }], 512, 'quick', undefined, undefined, true), '');
});

test('outcome trace never upgrades dialogue or exposes private action arguments', t => {
  const { app, web, say } = world(t);
  const source = say('I finished my orchard plan.');
  app.runs = new RunStore(app.store.db, app.now);
  const db = app.store.db;
  assert.equal(outcome(app, source), undefined);
  const id = db.prepare("INSERT INTO runs (kind,conversation_id,user_message_id,title,started_at,status) VALUES ('turn',?,?,?,?,'ok')").run(web.id, source.id, 'fixture', app.now().toISOString()).lastInsertRowid;
  const tools = [{ name: 'write_file', args: { path: 'SECRET' }, status: 'ok', output: 'SECRET' },
    { name: 'shell', status: 'denied', args: { command: 'npm test' }, output: 'SECRET' }];
  db.prepare('INSERT INTO run_steps (run_id,idx,at,tool_calls) VALUES (?,?,?,?)').run(id, 0, app.now().toISOString(), JSON.stringify(tools));
  const info = outcome(app, source)!;
  const reply = app.store.addMessage(web.id, 'assistant', 'I suggested a blue gate.', { runId: Number(id) });
  db.prepare('UPDATE runs SET reply_message_id=? WHERE id=?').run(reply.id, id);
  const ask = say('What did you say about the orchard?');
  const view = () => continuity(app, web.id, ask.id, {})!;
  assert.match(view().trail!, /yourReply.*blue gate/);
  assert.match(view().guide, /does not prove/);
  app.store.updateMessageMeta(reply.id, { forgotten: true });
  assert.doesNotMatch(view().trail!, /blue gate/);
  assert.equal(info.receipts[1].status, 'denied');
  assert.equal(info.receipts[1].performed, false);
  assert.equal(info.receipts[0].performed, true);
  assert.ok(info.receipts[0].currentPermission);
  assert.notEqual(info.test, 'passed');
  assert.doesNotMatch(JSON.stringify(info), /SECRET/);
});

test('every personality dial survives reload and reaches the provider after model and channel switches', async t => {
  const { app, dir, web, dm } = world(t);
  const base = app.persona;
  for (const level of [0, 10]) {
    const traits = Object.fromEntries(TRAITS.map(d => [d.id, level]));
    savePersona(app, validatePersona({ ...base, traits }));
    app.persona = loadPersona(join(dir, 'persona.json'));
    app.settings.update({ defaultModel: level ? 'b' : 'a' });
    for (const chat of [web, dm, app.store.createConversation({ mode: 'coding' })]) {
      app.script.push(text('Okay.'));
      for await (const _ of runTurn(app, chat.id, 'Tell me about the orchard design.')) {}
      const request = app.requests.at(-1)!;
      assert.equal(request.model, level ? 'b' : 'a');
      const system = request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
      for (const d of TRAITS) {
        if (d.group === 'Work' && chat.mode !== 'coding') continue;
        const b = band(level);
        assert.ok(system.includes(d.lines[b > 2 ? b - 1 : b]), d.id + ' ' + level + ' ' + chat.channel + ' ' + chat.mode);
      }
    }
  }
});

test('evaluation separates fixtures, scored replies, trace evidence and independent live judgments', async () => {
  const { evaluate } = await import('../scripts/eval-seven.ts');
  const key = { model: 'local-a', version: '7.0.0', language: 'en', domain: 'companion' } as const;
  const output = { ...key, kind: 'output', reply: 'Mia chose green.', required: ['Mia', 'green'], forbidden: ['Sara'] } as const;
  const data = evaluate([
    { ...key, kind: 'fixture' },
    { ...output, required: [...output.required], forbidden: [...output.forbidden] },
    { ...key, kind: 'acceptance', accepted: false },
    { ...key, version: '6.12.2', kind: 'fixture' },
    { ...key, language: 'es', kind: 'output', reply: 'No lo sé.', required: ['azul'], forbidden: [] },
    { ...key, domain: 'coding', kind: 'output', actions: [] },
    { ...key, domain: 'coding', kind: 'output', actions: [
      { name: 'write_file', status: 'ok', args: {}, output: '' },
      { name: 'shell', status: 'ok', args: { command: 'node --test' }, output: '[exit code 0]\nℹ pass 2\nℹ fail 0' },
    ] },
  ]);
  assert.equal(data.length, 4);
  assert.deepEqual(data[0], { ...key, fixtures: 1, passed: 1, failed: 0, unscored: 0, accepted: 0, reviewed: 1 });
  assert.equal(data[2].failed, 1);
  assert.equal(data[3].unscored, 1);
  assert.equal(data[3].passed, 1);
  assert.doesNotMatch(JSON.stringify(data), /Mia|green/);
});
