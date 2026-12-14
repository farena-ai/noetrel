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
    patch.mock.restore();
  }
});
