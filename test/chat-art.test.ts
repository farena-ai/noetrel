import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-ignore Browser-only ES module.
import { count, drawing, paintChat } from '../web/chat-art.js';

test('chat drawings are local, distinct and still while reading one conversation', () => {
  const all = new Set<string>();
  for (let i = 0; i < count; i++) {
    const svg = drawing(i);
    assert.doesNotMatch(svg, /<script|<image|href|<foreignObject|NaN|undefined|<animate/i);
    all.add(svg);
  }
  assert.ok(all.size >= 50);
  let current = '';
  const node = {style: {setProperty: (_key: string, value: string) => {current = value;}}};
  paintChat(node, 'first');
  const original = current;
  assert.match(original, /data:image\/svg/);
  paintChat(node, 'first');
  assert.equal(current, original);
  paintChat(node, 'second');
  assert.notEqual(current, original);
});
