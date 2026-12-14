import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenAICompatibleProvider, toOpenAIMessages } from '../src/providers/openai-compatible.ts';
import type { ChatRequest } from '../src/providers/types.ts';
import { routeServer } from './helpers/route.ts';
import { currentVideo } from '../src/library/chat-video.ts';
import { LibraryStore } from '../src/library/store.ts';
import { readFileSync } from 'node:fs';
import { text } from './helpers.ts';

const video = { mime: 'video/mp4' as const, data: 'AAAAAGZ0eXBpc29t' };
const messages: ChatRequest['messages'] = [
  { role: 'user', content: 'before' },
  { role: 'assistant', content: 'ok' },
  { role: 'user', content: 'compare', images: [{ mime: 'image/png', data: 'YWJj' }] },
];

test('video goes on the current user message beside photos, never into saved history', () => {
  const wire = toOpenAIMessages(messages, { video });
  assert.deepEqual(wire[0], messages[0]);
  const parts = wire[2].content;
  assert.ok(Array.isArray(parts) && parts[0].type === 'text');
  assert.match(parts[0].text, /^compare\n.*video frames are attached/);
  assert.deepEqual(parts.slice(1), [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } },
    { type: 'video_url', video_url: { url: 'data:video/mp4;base64,AAAAAGZ0eXBpc29t' } },
  ]);
  assert.ok(!JSON.stringify(toOpenAIMessages(messages)).includes(video.data));
});

test('video requires an exact local video model, with redirects disabled', async (t) => {
  let enabled = false;
  let alias = 'qwen4';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(String(url));
    assert.equal(init.redirect, 'error');
    if (String(url).endsWith('/props')) {
      assert.ok(!init.body);
      return Response.json({ model_alias: alias, modalities: { video: enabled } });
    }
    assert.match(String(init.body), /data:video\/mp4;base64,/);
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
  });
  const run = async (local: boolean) => {
    const p = new OpenAICompatibleProvider({ id: 'local', label: 'Local', kind: 'openai-compatible', local, baseUrl: 'https://example.org/prefix/v1' });
    for await (const _ of p.stream({ model: 'qwen4', messages, video })) { /* drain */ }
  };
  await assert.rejects(run(false), /video/i);
  assert.equal(calls.length, 0);
  await assert.rejects(run(true), /video/i);
  enabled = true;
  alias = 'different';
  await assert.rejects(run(true), /video/i);
  assert.ok(calls.every((url) => url.endsWith('/prefix/props')));
  alias = 'qwen4';
  await run(true);
  assert.equal(calls.at(-1), 'https://example.org/prefix/v1/chat/completions');
});

test('owner upload flows to the selected chat once, with no raw video in history', async (t) => {
  const s = await routeServer(t, { setup(app) {
    app.library = new LibraryStore(app.store.db, app.dataDir);
    app.settings.update({ providers: [{ id: 'local', label: 'Local', kind: 'openai-compatible', local: true, baseUrl: 'https://example.org/v1', needsKey: false }], defaultModel: 'qwen4', defaultProviderId: 'local' });
  } });
  const conv = s.app.store.createConversation({ providerId: 'local', model: 'qwen4' });
  const url = '/conversations/' + conv.id + '/messages';
  const bytes = readFileSync(new URL('./fixtures/alive/idle-256.mp4', import.meta.url));
  const upload = (body: Buffer) => fetch(s.base + '/api/av/upload?kind=chat&name=clip.mp4', { method: 'POST', headers: { authorization: 'Bearer ' + s.auth.newToken, 'content-type': 'application/octet-stream' }, body: new Uint8Array(body) });
  assert.equal((await upload(Buffer.from('not a video'))).status, 400);
  const result = await upload(bytes);
  assert.equal(result.status, 200);
  const id = (await result.json()).item.id;
  assert.equal((await s.call(url, { method: 'POST', body: { content: 'Look at this', videoId: id } })).status, 400);
  s.app.script.push(text('The clip shows motion.'));
  const sent = await s.call(url, { method: 'POST', body: { content: 'What moves in this clip?', docs: [id], videoId: id } });
  assert.equal(sent.status, 200);
  assert.equal(s.app.requests.filter((r) => r.video?.data === bytes.toString('base64')).length, 1, String(sent.json.text).slice(-400));
  assert.ok(!JSON.stringify(s.app.store.messages(conv.id)).includes(bytes.toString('base64')));
  await s.call(url, { method: 'POST', body: { content: 'Thanks' } });
  assert.equal(s.app.requests.filter((r) => r.video).length, 1);
});

test('only the selected local model may receive a saved clip, with signature and size checks', async (t) => {
  const s = await routeServer(t);
  const lib = new LibraryStore(s.app.store.db, s.dir);
  const bytes = Buffer.from('1a45dfa30000000000000000', 'hex');
  const { id } = lib.add({ name: 'clip.webm', bytes, keep: true, learn: false });
  lib.setRead(id, { kind: 'video', title: 'clip', parts: [], warnings: [] });
  const docs = [{ id, name: 'clip.webm', keep: true, nativeVideo: true }];
  const conv = { providerId: 'local', model: 'qwen4' };
  const cfg = { id: 'local', label: 'Local', local: true, kind: 'openai-compatible' as const, baseUrl: 'https://example.org/v1' };
  assert.equal(currentVideo(lib, docs, conv, cfg, 'qwen4').mime, 'video/webm');
  assert.throws(() => currentVideo(lib, docs, conv, { ...cfg, id: 'other' }, 'qwen4'));
  assert.throws(() => currentVideo(lib, docs, conv, { ...cfg, local: false }, 'qwen4'));
  assert.throws(() => currentVideo(lib, docs, conv, cfg, 'other'));
  assert.throws(() => currentVideo(lib, [...docs, ...docs], conv, cfg, 'qwen4'));
  const doc = lib.get(id)!;
  const huge = { get: () => ({ ...doc, size: 21 * 1024 * 1024 }), file: () => assert.fail('oversized file was read') };
  assert.throws(() => currentVideo(huge, docs, conv, cfg, 'qwen4'), /20 MB/);
  assert.throws(() => currentVideo({ get: () => doc, file: () => Buffer.alloc(bytes.length) }, docs, conv, cfg, 'qwen4'));
});
