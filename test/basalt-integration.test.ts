import { OpenAICompatibleProvider } from '../src/providers/openai-compatible.ts';
import { saveBrand } from '../src/imaging/brand.ts';
import { saveCharacter } from '../src/imaging/characters.ts';
import test, { afterEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { encodePngRgba } from '../src/app-icon.ts';
import { vaultKeyFor } from '../src/chat.ts';
import { makeApp, tempDir } from './helpers.ts';
import { LibraryStore } from '../src/library/store.ts';
import { setNetTransport, setPrivateLocal } from '../src/net-guard.ts';
import { studioFor } from '../src/imaging/studio.ts';
import { basaltChat, imageTurn } from '../src/imaging/basalt-chat.ts';
import { authorizedBasalt, grantFor, inspectBasalt, nativeInput, revokeBasalt } from '../src/imaging/basalt-access.ts';

const p = { id: 'test-art', label: 'Artist', baseUrl: 'http://127.0.0.1:1234/v1', local: true, kind: 'openai-compatible', needsKey: true } as const;
const grant = { enabled: true, photos: true, automatic: true };
const model = { family: 'flux', loras: [], sampler: 'euler', steps: 4, cfg: 1 };
const png = (v: number, w = 256, h = 256) => encodePngRgba({ w, h, px: new Uint8Array(w * h * 4).fill(v) }).toString('base64');
const photo = (v: number) => 'data:image/png;base64,' + png(v);
afterEach(() => {
  setNetTransport();
  setPrivateLocal(false);
});
function fixture(t: TestContext) {
  const dir = tempDir();
  const app = makeApp(dir.dir, { now: new Date() });
  app.library = new LibraryStore(app.store.db, dir.dir, app.now);
  let open = app;
  t.after(() => {
    open.store.close();
    dir.cleanup();
  });
  const s = studioFor(app)!;
  const cid = app.store.createConversation({ title: 'Test' }).id;
  const calls: Record<string, unknown>[] = [];
  let code = 200;
  setNetTransport(async (url, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-only');
    if (String(url).endsWith('/models'))
      return Response.json({ data: [{ id: 'paint', capabilities: { image_generation: true, image_edit: true } }] });
    if (String(url).endsWith('/status')) return Response.json({ models: { paint: model }, default: 'paint' });
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    if (code !== 200) return new Response('test-only private failure', { status: code });
    return Response.json({
      model: 'paint',
      seed: body.seed ?? 123,
      native_size: body.size,
      backend: 'CPU',
      data: [{ b64_json: png(calls.length, ...body.size.split('x').map(Number)) }],
    });
  });
  const setup = async (opts = grant) => {
    app.settings.update({ providers: [p] });
    app.vault.set(vaultKeyFor(p.id), 'test-only');
    await inspectBasalt(app, p.id, opts);
  };
  const chat = async (prompt: string, more: Record<string, unknown> = {}) => {
    const { job } = await basaltChat(app, s, { conversationId: cid, prompt, automatic: true, ...more });
    assert.ok(job);
    const end = await s.wait(job.id, 5000);
    for (let i = 0; i < 100 && !app.store.messages(cid).at(-1)?.meta?.nativeStatus; i++) await new Promise((r) => setTimeout(r, 10));
    return end;
  };
  return {
    reopen: () => {
      open.store.close();
      open = makeApp(dir.dir, { now: new Date() });
      open.library = new LibraryStore(open.store.db, dir.dir, open.now);
      return open;
    },
    app,
    s,
    cid,
    calls,
    setup,
    chat,
    status: (n: number) => {
      code = n;
    },
  };
}
test('fresh installations have no grant or key and cannot inherit another installation', async (t) => {
  const a = fixture(t),
    b = fixture(t);
  assert.equal(a.s.preferred(), undefined);
  await a.setup();
  b.app.settings.update({ providers: [p] });
  assert.equal(b.s.preferred(), undefined);
  assert.ok(!b.app.vault.get(vaultKeyFor(p.id)));
  await assert.rejects(inspectBasalt(b.app, p.id), /key/);
  assert.equal((await a.s.resolveEngine({})).providerId, p.id);
  assert.equal((await a.s.resolveEngine({ engine: 'provider', providerId: p.id })).reason, 'Basalt');
  assert.doesNotMatch(JSON.stringify(a.app.settings.get()), /test-only/);
});
test('member, demo and off-record contexts cannot use the owner connection', async (t) => {
  const { app, setup } = fixture(t);
  await setup();
  for (const k of ['member', 'offRecord', 'demo']) assert.throws(() => authorizedBasalt({ ...app, [k]: true }, p.id, true), /owner/);
});
test('photo consent, automatic consent, disable, remove and address changes fail closed', async (t) => {
  const { app, s, setup } = fixture(t);
  await setup({ ...grant, photos: false, automatic: false });
  assert.throws(() => authorizedBasalt(app, p.id, true), /Photo/);
  assert.throws(() => authorizedBasalt(app, p.id, false, true), /Automatic/);
  await setup();
  app.settings.update({ providers: [{ ...p, baseUrl: p.baseUrl + '/other' }] });
  await assert.rejects(s.resolveEngine({}), /disabled/);
  await setup();
  await inspectBasalt(app, p.id, { enabled: false });
  await assert.rejects(s.resolveEngine({}), /disabled/);
  s.setPrefs({ defaultEngine: 'provider:' + p.id });
  revokeBasalt(app, p.id);
  app.settings.update({ providers: [] });
  await assert.rejects(s.resolveEngine({}), /removed/);
  assert.equal(grantFor(app, p.id)?.enabled, false);
  await assert.rejects(s.resolveEngine({ engine: 'provider', providerId: p.id }), /removed/);
  app.settings.update({ providers: [p] });
  await assert.rejects(s.resolveEngine({}), /disabled/);
});
test('private local blocks a configured remote before sending a request', async (t) => {
  const { app } = fixture(t);
  app.settings.update({ providers: [{ ...p, baseUrl: 'https://example.invalid/v1' }] });
  setPrivateLocal(true);
  await assert.rejects(inspectBasalt(app, p.id), /server itself/);
});
test('conversation orders original and reference, edits newest, then expands first', async (t) => {
  const { setup, chat, app, cid, calls, s } = fixture(t);
  await setup();
  const first = await chat('Replace the person with the reference portrait', { photos: [photo(66), photo(77)] });
  assert.equal(first.status, 'done', first.error);
  assert.equal(calls[0].image, png(66));
  assert.deepEqual(calls[0].references, [png(77)]);
  await chat('Change the background to a lake');
  await chat('Go back to the first version and make it wider');
  assert.equal(calls[1].image, png(1, 1024, 1024));
  assert.equal(calls[2].image, png(1, 1024, 1024));
  assert.equal(calls[2].expand, true);
  assert.equal(s.history().items[0].parent, first.libraryIds[0]);
  assert.doesNotMatch(JSON.stringify(app.store.messages(cid)), /base64|test-only/);
  const original = (app.store.messages(cid)[0].meta?.nativePictures as number[])[0];
  const other = app.store.createConversation({ title: 'Other' }).id;
  const start = await s.make({ engine: 'provider', providerId: p.id, prompt: 'Edit photo', conversationId: other, native: { sourceId: original } });
  assert.ok('id' in start);
  assert.equal((await s.wait(start.id, 3000)).status, 'failed');
  app.library!.delete(original);
  const replay = await s.replay(first.libraryIds[0]);
  assert.ok('id' in replay);
  assert.equal((await s.wait(replay.id, 3000)).status, 'failed');
  assert.equal(calls.length, 3);
});
test('variations serialize single-image requests, including seed zero, replay uses stored settings', async (t) => {
  const { s, calls, setup } = fixture(t);
  await setup();
  const j = await s.make({ engine: 'provider', providerId: p.id, prompt: 'A lake', native: { dimensions: '256x256' }, count: 3, seed: 0 });
  assert.ok('id' in j);
  assert.equal((await s.wait(j.id, 4000)).status, 'done');
  assert.deepEqual(
    calls.map((c) => c.seed),
    [0, 1, 2],
  );
  const row = s.history().items.find((r) => Number(r.seed) === 0)!;
  const next = await s.replay(row.libraryId);
  assert.ok('id' in next);
  await s.wait(next.id, 3000);
  assert.deepEqual(calls[3], calls[0]);
});
test('busy and failed workers never trigger a retry or paid fallback, later requests recover', async (t) => {
  const { setup, chat, calls, status } = fixture(t);
  await setup();
  for (const n of [429, 503, 200]) {
    status(n);
    const j = await chat('Draw a lighthouse');
    assert.equal(j.status, n === 200 ? 'done' : 'failed');
    assert.doesNotMatch(j.error ?? '', /test-only/);
  }
  assert.equal(calls.length, 3);
});
test('duplicate turns and unsupported options cannot start another job', async (t) => {
  const { setup, app, s, cid, calls } = fixture(t);
  await setup();
  const x = { conversationId: cid, prompt: 'Draw a sunset', requestId: 'test-0001' };
  const [one, two] = await Promise.allSettled([basaltChat(app, s, x), basaltChat(app, s, x)]);
  assert.equal(one.status, 'fulfilled');
  assert.equal(two.status, 'rejected');
  if (one.status === 'fulfilled') s.cancel(one.value.job!.id);
  await new Promise((r) => setTimeout(r, 350));
  await assert.rejects(basaltChat(app, s, x), /already/);
  assert.equal(calls.length, 0);
  for (const v of [{ maskId: 1 }, { expand: true }, { referenceIds: [1, 2, 3] }, { url: 'invalid' }, { sourceId: -1 }])
    assert.throws(() => nativeInput(v));
});
test('vision and questions stay with chat', () => {
  for (const text of ['Describe this image', 'How do I edit a photo?', 'What is the person wearing?', 'Do not draw a picture'])
    assert.equal(imageTurn(text, true), false);
});

test('character and project prompts replay unchanged with the same reference', async (t) => {
  const { app, s, setup, calls } = fixture(t);
  await setup();
  const ref = app.library!.add({
    bytes: Buffer.from(png(54), 'base64'),
    name: 'Test.png',
    origin: 'library',
    keep: true,
    learn: false,
    conversationId: null,
  });
  app.library!.setRead(ref.id, { kind: 'image', title: 'Test', parts: [], warnings: [] });
  const character = saveCharacter(app, s.store, {
    name: 'Avery',
    refs: [ref.id],
    method: 'reference',
    description: 'An adult with short brown hair',
  });
  const projectId = app.planner!.projectId('Album')!;
  saveBrand(app, app.planner!.projects().find((p) => p.id === projectId)!, {
    colors: { primary: '#1d4ed8', secondary: '#f97316', accent: '#16a34a' },
    use: { images: true },
  });
  const start = await s.make({
    engine: 'provider',
    providerId: p.id,
    prompt: 'On a boat',
    projectId,
    characterId: character.id,
    seed: 9,
    native: { dimensions: '256x256' },
  });
  assert.ok('id' in start);
  const result = await s.wait(start.id, 4000);
  assert.equal(result.status, 'done', result.error);
  assert.deepEqual(calls[0].references, [png(54)]);
  const second = await s.replay(result.libraryIds[0]);
  assert.ok('id' in second);
  await s.wait(second.id, 4000);
  assert.deepEqual(calls[0], calls[1]);
});
test('prior vision photos stay scoped to their conversation, editing requires consent', async (t) => {
  const { app, s, cid, setup, chat, calls } = fixture(t);
  await setup();
  const file = app.uploads!.save(photo(33));
  app.store.addMessage(cid, 'user', 'Describe this.', { images: [file.id] });
  const other = app.store.createConversation({ title: 'Empty' }).id;
  assert.ok((await basaltChat(app, s, { conversationId: other, automatic: true, prompt: 'Edit my uploaded photo' })).skip);
  await chat('Edit my uploaded photo to add a lighthouse');
  assert.equal(calls[0].image, png(33));
  await setup({ ...grant, photos: false });
  await assert.rejects(chat('Edit my uploaded photo'), /Photo processing/);
  assert.equal(calls.length, 1);
});
test('two isolated sessions submit simultaneously and receive their own result, no duplicate posts', async (t) => {
  const { app, s, cid, setup, chat, calls } = fixture(t);
  await setup();
  const other = app.store.createConversation({ title: 'Second' }).id;
  const [a, b] = await Promise.all([chat('Draw a lighthouse'), basaltChat(app, s, { conversationId: other, prompt: 'Draw an island' })]);
  assert.ok(b.job);
  const second = await s.wait(b.job.id, 3000);
  assert.equal(calls.length, 2);
  assert.notEqual(a.libraryIds[0], second.libraryIds[0]);
  for (const [conversation, id] of [
    [cid, a.libraryIds[0]],
    [other, second.libraryIds[0]],
  ] as const) {
    for (let i = 0; i < 60 && !app.store.messages(conversation).at(-1)?.meta?.nativeStatus; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(app.store.messages(conversation).at(-1)?.meta?.nativePictures, [id]);
  }
});
test('testing a saved server-only grant cannot contact a changed network address', async (t) => {
  const { app, setup } = fixture(t);
  await setup();
  await inspectBasalt(app, p.id, { ...grant, loopbackOnly: true });
  app.settings.update({ providers: [{ ...p, baseUrl: 'https://example.invalid/v1' }] });
  await assert.rejects(inspectBasalt(app, p.id), /server itself/);
});

test('prompt can reverse attachment roles or combine both without silently editing the first', async (t) => {
  const { chat, calls, setup } = fixture(t);
  await setup();
  const photos = [photo(22), photo(43)];
  await chat('Use the first photo as the reference and change the second photo', { photos: [...photos] });
  assert.equal(calls[0].image, png(43));
  assert.deepEqual(calls[0].references, [png(22)]);
  await chat('Use these two photographs to create a new image.', { photos: [...photos] });
  assert.equal(calls[1].image, undefined);
  assert.deepEqual(calls[1].references, [png(22), png(43)]);
});
test('reference consent required when using a generated image as the original', async (t) => {
  const { chat, calls, setup } = fixture(t);
  await setup();
  await chat('Draw a lighthouse');
  await setup({ ...grant, photos: false });
  await assert.rejects(chat('Edit the previous image'), /Photo processing/);
  assert.equal(calls.length, 1);
});

test('chat discovery excludes image-only aliases but keeps traditional and multimodal chat models', async () => {
  setNetTransport(async () =>
    Response.json({
      data: [
        { id: 'traditional' },
        { id: 'mixed', capabilities: { image_generation: true, chat: true } },
        { id: 'paint', capabilities: { image_generation: true } },
      ],
    }),
  );
  const provider = new OpenAICompatibleProvider(p, 'test-only');
  assert.deepEqual(await provider.listModels(), ['mixed', 'traditional']);
});
test('public prompts and ordinary chat requests do not inherit a past image edit', () => {
  for (const prompt of [
    'Give me a list of restaurants',
    'Add a meeting to my calendar',
    'Change my account password',
    'Keep going',
    'Tell me about the picture',
  ])
    assert.equal(imageTurn(prompt, true), false);
});

test('upgrade prior configuration then reopen native library and replay', async (t) => {
  const { app, reopen, calls } = fixture(t);
  app.settings.update({ providers: [p] });
  app.vault.set(vaultKeyFor(p.id), 'test-only');
  const upgrade = reopen();
  assert.equal(upgrade.vault.get(vaultKeyFor(p.id)), 'test-only');
  assert.equal(grantFor(upgrade, p.id), undefined);
  await inspectBasalt(upgrade, p.id, grant);
  const s = studioFor(upgrade)!;
  const cid = upgrade.store.createConversation({ title: 'Test' }).id;
  const { job } = await basaltChat(upgrade, s, {
    conversationId: cid,
    prompt: 'Replace the person with the reference portrait',
    photos: [photo(14), photo(88)],
  });
  const j = await s.wait(job!.id, 4000);
  await new Promise((r) => setTimeout(r, 260));
  assert.equal(j.status, 'done');
  const again = reopen(),
    next = studioFor(again)!;
  assert.equal(next.preferred(), p.id);
  assert.deepEqual(again.store.messages(cid).at(-1)?.meta?.nativePictures, j.libraryIds);
  const history = next.history().items[0];
  assert.equal(history.libraryId, j.libraryIds[0]);
  assert.ok(again.library!.file(again.library!.get(history.libraryId)!));
  for (const vary of [false, true]) {
    const repeat = await next.replay(history.libraryId, vary);
    assert.ok('id' in repeat);
    const end = await next.wait(repeat.id, 4000);
    assert.equal(end.status, 'done', end.error);
    assert.deepEqual(calls.at(-1)?.references, calls[0].references);
    assert.equal(calls.at(-1)?.image, calls[0].image);
    assert.equal(calls.at(-1)?.seed, vary ? undefined : 123);
  }
});
