// Explicit opt-in only. This is never called by CI, startup, or the normal test suite.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { makeApp, tempDir } from '../test/helpers.ts';
import { vaultKeyFor } from '../src/chat.ts';
import { LibraryStore } from '../src/library/store.ts';
import { decodePng } from '../src/app-icon.ts';
import { studioFor } from '../src/imaging/studio.ts';
import { inspectBasalt } from '../src/imaging/basalt-access.ts';
import { basaltChat } from '../src/imaging/basalt-chat.ts';

const { SARA_BASALT_URL: baseUrl, SARA_BASALT_KEY_FILE: keyFile, SARA_BASALT_FIXTURES: fixtures } = process.env;
if (!baseUrl || !keyFile) throw Error('Configure a private provider and a key file first.');
const key = readFileSync(keyFile, 'utf8').trim();
const dir = tempDir();
const provider = { id: 'test-image', local: true, label: 'Local art', kind: 'openai-compatible', needsKey: true, baseUrl };
const clock = { now: new Date() };
let app;
function open() {
  app = makeApp(dir.dir, clock);
  app.library = new LibraryStore(app.store.db, dir.dir, app.now);
  app.settings.update({ providers: [provider] });
  const get = app.vault.get.bind(app.vault);
  app.vault.get = (k) => (k === vaultKeyFor(provider.id) ? key : get(k));
}
function compare(source, edited, mask) {
  const a = decodePng(source),
    b = decodePng(edited),
    m = mask && decodePng(mask);
  assert.ok(a && b && (!mask || m));
  assert.equal(a.h, b.h);
  const offset = (b.w - a.w) / 2;
  assert.ok(Number.isInteger(offset) && offset >= 0);
  let protectedPixels = 0,
    changedOutside = 0,
    changedInside = 0;
  for (let y = 0; y < a.h; y++)
    for (let x = 0; x < a.w; x++) {
      const i = 4 * (y * a.w + x),
        j = 4 * (y * b.w + x + offset);
      const changed = [0, 1, 2].some((k) => a.px[i + k] !== b.px[j + k]);
      if (!m?.px[i]) {
        protectedPixels++;
        if (changed) changedOutside++;
      } else if (changed) changedInside++;
    }
  console.log({ protectedPixels, changedOutside, changedInside });
  assert.equal(changedOutside, 0);
  if (mask) assert.ok(changedInside > 0);
}
async function run() {
  open();
  const info = await inspectBasalt(app, provider.id, { enabled: true, automatic: true, photos: true });
  console.log(
    'Models',
    info.models.map((m) => m.id),
    'device',
    info.device,
  );
  if (!process.argv.includes('--render')) return;
  assert.ok(fixtures, 'Set SARA_BASALT_FIXTURES to an authorized synthetic test set.');
  assert.ok(!info.queued && (!info.phase || ['idle', 'ready', 'resident'].includes(info.phase)), 'Worker is busy.');
  const input = (name) => readFileSync(join(fixtures, name + '.png'));
  const photo = (name) => 'data:image/png;base64,' + input(name).toString('base64');
  const original = input('subject'),
    mask = input('mask-test');
  const studio = studioFor(app);
  const flux = info.models.find((m) => m.references && m.edit)?.id;
  assert.ok(flux, 'An editing model with reference support is required.');
  mkdirSync('outputs', { recursive: true });
  const folder = mkdtempSync(join('outputs', 'basalt-live-'));
  const create = () => app.store.createConversation({ title: 'Image test' }).id;
  const cid = create();
  const get = (id) => app.library.file(app.library.get(id));
  const draw = async (name, prompt, opts = {}, photos = [], conversationId = cid) => {
    const start = Date.now();
    const { job } = await basaltChat(app, studio, { conversationId, prompt, photos, native: { model: flux, dimensions: '1024x1024', ...opts } });
    const end = await studio.wait(job.id, 240000);
    console.log(name, end.status, Date.now() - start, 'ms');
    assert.equal(end.status, 'done', end.error);
    const id = end.libraryIds[0];
    for (let i = 0; i < 60 && app.store.messages(conversationId).at(-1)?.meta?.nativeFinished !== job.id; i++) await pause(50);
    const message = app.store.messages(conversationId).at(-1);
    assert.deepEqual(message.meta.nativePictures, [id]);
    assert.equal(studio.history().items.find((item) => item.libraryId === id)?.model, opts.model ?? flux);
    const bytes = get(id);
    assert.ok(decodePng(bytes));
    writeFileSync(join(folder, name + '.png'), bytes, { mode: 0o600 });
    return { id, bytes, parent: message.meta.nativeParent };
  };
  const prompt = 'A red lighthouse on a cliff beside the sea at sunset';
  const first = await draw('first', prompt);
  const snow = await draw('snow', 'Change the background to a snowy mountain landscape.');
  assert.equal(snow.parent, first.id);
  const jacket = await draw('jacket', 'Keep that person and give them a blue jacket.');
  assert.equal(jacket.parent, snow.id);
  const wide = await draw('wide', 'Go back to the first version and make it wider.', { dimensions: '1536x1024' });
  assert.equal(wide.parent, first.id);
  compare(first.bytes, wide.bytes);
  await draw('portrait', prompt, { dimensions: '768x1024' });
  await draw('landscape', prompt, { dimensions: '1024x768' });
  await draw('identity', 'Create a portrait using this reference person in a sunny park.', {}, [photo('face')]);
  const instruction =
    'Replace the person in the original photograph with the person from the reference portrait. Preserve the yellow jacket, lighting, background and original camera angle.';
  await draw('replacement', instruction, {}, [photo('subject'), photo('face')]);
  const [sourceId, reference] = app.store.messages(cid).at(-2).meta.nativePictures;
  const doc = app.library.add({ bytes: mask, name: 'Selection.png', keep: true, origin: 'library', learn: false, conversationId: null });
  app.library.setRead(doc.id, { kind: 'image', title: 'Selection', parts: [], warnings: [] });
  const result = await draw('masked', instruction, { sourceId, referenceIds: [reference], maskId: doc.id });
  compare(original, result.bytes, mask);
  await draw('two', 'Create an image of both people together in a park.', { referenceIds: [reference, sourceId] });
  for (const [i, m] of info.models.entries()) {
    if (m.id === flux) continue;
    const loras = Object.fromEntries(m.loras.slice(0, 2).map((name, j) => [name, 0.45 - j * 0.1]));
    await draw('model-' + i, prompt, { model: m.id, ...(m.loras.length ? { loras } : {}) });
  }
  const pair = await Promise.allSettled([draw('sun', 'Draw the sun', {}, [], create()), draw('moon', 'Draw the moon', {}, [], create())]);
  for (const entry of pair) if (entry.status === 'rejected') throw entry.reason;
  await assert.rejects(basaltChat(app, studio, { conversationId: cid, prompt: 'Edit this', photos: ['invalid'] }));
  const recovery = await draw('recovery', prompt);
  app.store.close();
  app = undefined;
  open();
  const restored = studioFor(app);
  assert.equal(restored.preferred(), provider.id);
  assert.ok(restored.history().items.some((item) => item.libraryId === result.id));
  assert.ok(get(recovery.id).equals(recovery.bytes));
  console.log('Isolated image checks passed. Inspect outputs for visual fidelity.');
}
try {
  await run();
} finally {
  app?.store.close();
  dir.cleanup();
}
