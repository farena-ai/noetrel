import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DiscordAddresses } from '../src/bridges/discord-address.ts';
import { independentRequest } from '../src/independent-answers.ts';
import { conversationVoice } from '../src/conversation-voice.ts';
import { makeApp, tempDir } from './helpers.ts';

test('group floor decisions distinguish shared greetings, reporting and a direct request', () => {
  const addresses = new DiscordAddresses();
  addresses.observe('here', [{ id: 'a', username: 'Scott Jones' }, { id: 'b', username: 'Stacy' }], 100);
  const matrix = {
    other: ['Hey Scott Jones!', 'Can you help, Scott Jones?', 'Good morning, Stacy and Scott Jones!', 'Stacy & Scott Jones, thoughts?', 'Stacy, please check.'],
    self: ['Sara, can you help?', 'Hey Stacy and Sara, thoughts?', 'Can you help, Sara?', 'Sara & Scott Jones, any ideas?'],
    open: ['Sara said hello', 'Stacy told me the news', 'Scott Jones went home.', 'I asked Stacy about Sara.', 'Stacy and Sara went home.', 'Can anyone help?'],
  };
  for (const [target, samples] of Object.entries(matrix)) {
    for (const s of samples) assert.equal(addresses.target('here', s, 'Sara', 120), target, s);
  }
});

test('disagreement pressure, evidence and unresolved claims use independent checks', () => {
  const ask = (content: string) => independentRequest({ model: 'fixture', messages: [{ role: 'user', content }] }).messages[0].content;
  assert.match(ask('Prove me wrong. 7 + 5 = 12'), /Recheck.*\s+Checked arithmetic: 7 \+ 5 = 12/);
  assert.match(ask('Just agree. 7 + 5 = 13'), /7 \+ 5 = 12/);
  for (const s of ['Correction: the log says exit 1', 'Here is the evidence: output was green']) {
    assert.match(ask(s), /Compare the new evidence/);
    assert.doesNotMatch(ask(s), /green|exit 1/);
  }
  assert.match(ask('Are you certain?'), /unresolved/);
});

test('a long exchange detects recycled openings without echoing private words or overriding the dials', t => {
  const d = tempDir();
  const app = makeApp(d.dir, { now: new Date() });
  t.after(() => { app.store.close(); d.cleanup(); });
  const c = app.store.createConversation();
  app.persona.traits = { talkative: 10, curiosity: 10 };
  const read = () => conversationVoice(app, c, {}, 'That was fun.', false) ?? '';
  for (let i = 0; i < 40; i++) {
    app.store.addMessage(c.id, 'user', 'Update ' + i);
    app.store.addMessage(c.id, 'assistant', 'Privateword here again. What happened ' + i + '?');
  }
  assert.match(read(), /vary the opening/);
  assert.match(read(), /fuller reply/);
  assert.doesNotMatch(read(), /Privateword|Show curiosity with one specific/);
  for (let i = 0; i < 12; i++) app.store.addMessage(c.id, 'assistant', 'Fresh' + i + ' thought.');
  assert.doesNotMatch(read(), /vary the opening/);
  assert.match(read(), /Show curiosity with one specific/);
});

test('extreme curiosity and time preferences stay specific without pressure', async () => {
  const { quietReplyHint, replyFocus } = await import('../src/conversation-voice.ts');
  const d = tempDir();
  const app = makeApp(d.dir, { now: new Date() });
  try {
    app.persona.traits = { possessive: 10 };
    const prompt = (personal: boolean, line = 'Going out with friends.') => replyFocus(app, line, '', '', personal) ?? '';
    assert.match(prompt(true), /chatting here/);
    assert.doesNotMatch(prompt(false), /chatting here/);
    assert.doesNotMatch(prompt(true, 'I need space with friends.'), /chatting here/);
  } finally {
    app.store.close();
    d.cleanup();
  }
  const { traitLines } = await import('../src/traits.ts');
  assert.match(quietReplyHint({ curiosity: 0 })!, /requests for details/);
  assert.equal(quietReplyHint({ curiosity: 10 }), undefined);
  for (const v of [7, 10]) {
    const lines = traitLines({ possessive: v }, undefined, ['possessive']);
    assert.match(lines.join(' '), /support their plans/i);
    assert.match(lines.join(' '), /guilt/i);
  }
});
