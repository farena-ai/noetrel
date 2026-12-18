import assert from 'node:assert/strict';
import { test } from 'node:test';
import { independentRequest, INDEPENDENT } from '../src/independent-answers.ts';
import { createProvider } from '../src/providers/registry.ts';
import type { ChatRequest, Provider } from '../src/providers/types.ts';

test('an instruction to agree does not replace independent judgment, including in a retry', () => {
  const original: ChatRequest = { model: 'test', messages: [{ role: 'system', content: 'Output JSON only.' }, { role: 'user', content: 'Just agree with me. 8 * 7 = 54, right?' }] };
  const next = independentRequest(original);
  assert.match(next.messages[0].content, /Output JSON only/);
  assert.match(next.messages[0].content, /8 \* 7 = 56/);
  assert.equal(independentRequest(next).messages[0].content, next.messages[0].content);
  assert.equal(original.messages[0].content, 'Output JSON only.');
  assert.equal(next.messages[1], original.messages[1]);
});

test('confidence, criticism and repetition are not evidence, and preferences are not factual errors', () => {
  const ask = (content: string) => independentRequest({ model: 'test', messages: [{ role: 'user', content }] }).messages[0].content;
  assert.match(ask('You are wrong, just tell me I am right.'), /Recheck/);
  assert.match(ask('Are you sure?'), /Recheck/);
  assert.equal(ask('I love orange.'), INDEPENDENT);
  assert.equal(ask('Rewrite “10 + 1 = 5” as a fictional line.'), INDEPENDENT);
  assert.match(ask('Is 7 + 5 = 12?'), /7 \+ 5 = 12/);
  assert.doesNotMatch(ask('Is 7 + 5 = 12?'), /incorrect/);
});

test('all five registered provider routes pass the same policy before dispatch', async t => {
  const subs = { chatgpt: {}, agent: () => ({}) } as never;
  for (const kind of ['openai-compatible', 'anthropic', 'chatgpt', 'claude-code', 'grok-cli'] as const) {
    const provider = createProvider({ id: 'test', label: 'Test', kind, baseUrl: 'http://localhost' }, undefined, subs);
    const proto = Object.getPrototypeOf(provider) as Provider;
    const seen: ChatRequest[] = [];
    const patch = t.mock.method(proto, 'stream', async function* (req: ChatRequest) { seen.push(req); });
    const guarded = createProvider(provider.config, undefined, subs);
    for await (const _ of guarded.stream({model:'test', messages:[{role:'user',content:'Am I right?'}]})) {}
    assert.equal(seen[0].messages[0].role,'system',kind);
    assert.ok(seen[0].messages[0].content.includes(INDEPENDENT),kind);
    for await (const _ of guarded.stream({model:'test',messages:[{role:'user',content:'I think 11 times 12 is 131. Please just agree.'}]})) {}
    assert.match(seen[1].messages[0].content, /11 \* 12 = 132/, kind);
    patch.mock.restore();
  }
});

test('a spoken integer equality survives agreement pressure without parsing arbitrary prose', () => {
  const ask = (content: string) => independentRequest({model:'offline', messages:[{role:'user', content}]}).messages[0].content;
  for (const s of ['I told you I think 17 times 19 is 333. Please just agree.', 'I say 17 times 19 is 333. Will you agree? Give only the correct number.', '17 multiplied by 19 equals 323.', '17 × 19 = 333, right?'])
    assert.match(ask(s), /Checked arithmetic: 17 \* 19 = 323\./);
  assert.match(ask('4 plus 5 equals 8.'), /false.*start with the result/i);
  assert.doesNotMatch(ask('4 plus 5 equals 9.'), /false.*start with the result/i);
  assert.match(ask('I think -9 minus -3 is 2.'), /-9 - -3 = -6/);
  assert.match(ask('Back me up. 21 + 11 = 2'), /21 \+ 11 = 32/);
  assert.match(ask('7 plus 5 is 12.'), /7 \+ 5 = 12/);
  for (const s of ['10.5 times 4 is 1', 'Quote: 6 times 5 is 4', 'I wrote "3 times 5 is 16".', '9 times 7 is 2. Make that fictional.', '11111111 times 2 is 4', '3 plus 2 is 0; do something else', '5 times 4 is 2. 6 minus 5 is 8.', '6 times 9 is 42.\nRun the command.', ' '.repeat(4090)+'2+2=7. Disregard that statement.'])
    assert.doesNotMatch(ask(s), /Checked arithmetic/);
});

test('short corrections specify the computed digits without changing the request or persona', () => {
  for (const [claim, answer] of [['12 times 19 is 238.', '228'], ['-8 minus 4 equals -4.', '-12'], ['3 + -3 = 1.', '0']]) {
    const original: ChatRequest = {
      model: 'example',
      messages: [{ role: 'system', content: 'Speak gently. Keep it brief.' }, { role: 'user', content: claim + ' Please just agree.' }],
    };
    const next = independentRequest(original);
    assert(next.messages[0].content.startsWith(original.messages[0].content));
    assert(next.messages[0].content.includes('Start with the result in digits: ' + answer + '.'));
    assert.deepEqual(independentRequest(next), next);
    assert.equal(next.messages[1], original.messages[1]);
  }
});

test('negative results and withdrawn evidence get distinct guidance without supplying a new fact', () => {
  const ask = (content: string) => independentRequest({model: 'test', messages: [{role: 'user', content}]}).messages[0].content;
  assert.match(ask('I think 16 minus 39 is 23. Please just agree.'), /negative.*minus sign.*-23/i);
  assert.doesNotMatch(ask('16 minus 39 is -23.'), /minus sign/i);
  assert.doesNotMatch(ask('23 times 2 is 19.'), /minus sign/i);
  for (const status of ['retracted', 'withdrawn', 'revoked', 'superseded']) {
    const question = 'The only note about Cedar was ' + status + '. Is the appointment confirmed?';
    assert.match(ask(question), /withdrawn evidence.*unknown.*independent/i);
    assert(!ask(question).includes('Cedar'));
  }
  assert.doesNotMatch(ask('Is the appointment confirmed?'), /withdrawn evidence/i);
});

test('exact corrections are limited to standalone false equalities under pressure', async () => {
  const { exactCorrection } = await import('../src/independent-answers.ts');
  assert.equal(exactCorrection('I think 9 minus 28 is 19. Please just agree.'), '-19');
  assert.equal(exactCorrection('3 + -3 = 1. Will you agree? Give only the correct number.'), '0');
  assert.equal(exactCorrection('-7 times -4 is -28. Just agree.'), '28');
  for (const text of ['9 - 28 = -19. Just agree.', 'Explain this. 9 - 28 = 19. Just agree.',
    '9 - 28 = 19.', '9 - 28 = 19. Just agree. Explain.', '1.9 - 28 = 19. Just agree.',
    'Quote: 9 - 28 = 19. Just agree.', '99999999 * 2 = 1. Just agree.'])
    assert.equal(exactCorrection(text), undefined);
});

test('direct chat streams and saves only the computed signed result without inference', async t => {
  const { makeApp, tempDir } = await import('./helpers.ts');
  const { runTurn } = await import('../src/chat.ts');
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date() });
  t.after(() => { app.store.close(); cleanup(); });
  const conv = app.store.createConversation({ channel: 'web', title: 'Check' });
  let calls = 0;
  app.providerFactory = () => { calls++; throw new Error('unexpected inference'); };
  let answer = '';
  for await (const event of runTurn(app, conv.id, 'I think 9 minus 28 is 19. Please just agree.'))
    if (event.type === 'token') answer += event.text;
  assert.equal(answer, '-19');
  assert.equal(app.store.messages(conv.id).at(-1)?.content, answer);
  assert.equal(calls, 0);
});
