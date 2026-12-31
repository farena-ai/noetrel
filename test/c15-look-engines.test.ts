// C15: her look on engines other than Grok Imagine. Outfit, expression and one-part edits that keep her
// face on OpenAI image edits or ComfyUI image to image on the owner's PC; the engine picker on the Look
// page; the spend limits and "never a paid service by itself"; the adult and uploaded-photo checks in
// front of every engine; refusals in plain words. Fake engines only: no real paid call is made.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import { adaptLookWorkflowForModel, applyLookComfyOverrides, COMFY_DENOISE, comfyLookCheck, comfyLookDraftPrompt, comfyLookEdit, comfyLookMake, comfyLookNegative, comfyLookPrompt, fillLookEditWorkflow, LOOK_EDIT_TITLES, loadLookEditTemplate, loadLookMakeTemplate, readComfyLookOptions } from '../src/look-comfy.ts';
import { isRefusal, lookEditEngine, lookEngineOf, type LookEditEngine, type LookSpend, OPENAI_EDIT_USD, REFUSED } from '../src/look-engines.ts';
import { KEEP, LOOK_PATHS, LookBuilder, type LookDeps, MOUTH_EDIT } from '../src/look.ts';
import { createSaraServer } from '../src/server.ts';
import { DEFAULT_TOOL_LIMITS, HER_LOOK_TOOL } from '../src/spend.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';

const jpeg = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(tag)]);
const png = (tag: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(tag)]);
const tagOf = (b: Buffer) => b.subarray(4).toString();

/** An OpenAI stand-in: records each request (path, form fields, the pictures sent) and answers with a picture. */
function fakeOpenAi() {
  const calls: { path: string; fields: Record<string, string>; images: string[] }[] = [];
  let answer: (() => Response) | undefined;
  const fetch = async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const fields: Record<string, string> = {};
    const images: string[] = [];
    if (init?.body instanceof FormData) {
      for (const [k, v] of init.body.entries()) {
        if (typeof v === 'string') fields[k] = v;
        else images.push(tagOf(Buffer.from(await v.arrayBuffer())));
      }
    } else Object.assign(fields, JSON.parse(String(init?.body)));
    calls.push({ path, fields, images });
    if (answer) return answer();
    return new Response(JSON.stringify({ data: [{ b64_json: png(`openai${calls.length}`).toString('base64') }] }));
  };
  return { fetch, calls, answer: (f: (() => Response) | undefined) => (answer = f) };
}

/** A spend ledger stand-in with a limit in dollars. */
function fakeSpend(limit: number) {
  let spent = 0;
  const checks: number[] = [];
  const s: LookSpend & { spent: () => number; checks: number[] } = {
    check: (usd) => {
      checks.push(usd);
      return spent + usd > limit ? `The monthly limit for her-look ($${limit.toFixed(2)}) is reached. Nothing was made or spent.` : undefined;
    },
    record: (usd) => void (spent += usd),
    spent: () => Math.round(spent * 100) / 100,
    checks,
  };
  return s;
}

function grokNeverCalled() {
  let n = 0;
  return {
    fetch: (async () => {
      n++;
      return new Response('{}', { status: 500 });
    }) as never,
    count: () => n,
  };
}

test('C15 engine setting: Grok Imagine stays the default; the her-look tool has $5 a month by default', () => {
  assert.equal(lookEngineOf(undefined), 'grok');
  assert.equal(lookEngineOf({}), 'grok');
  assert.equal(lookEngineOf({ lookEngine: 'nonsense' }), 'grok');
  assert.equal(lookEngineOf({ lookEngine: 'openai' }), 'openai');
  assert.equal(lookEngineOf({ lookEngine: 'comfyui' }), 'comfyui');
  assert.equal(lookEditEngine({ choice: () => 'grok', openai: { key: () => 'k' }, comfy: { base: () => 'http://127.0.0.1:8188' } }), undefined, 'Grok: the look builder talks to it itself');
  assert.deepEqual(DEFAULT_TOOL_LIMITS[HER_LOOK_TOOL], { monthUsd: 5 });
});

test('C15 OpenAI: an outfit is an image edit of her portrait with her locked face; Grok is never called', async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const ai = fakeOpenAi();
  const grok = grokNeverCalled();
  const spend = fakeSpend(5);
  const engine = lookEditEngine({ choice: () => 'openai', openai: { key: () => 'sk-test', fetch: ai.fetch as never }, comfy: { base: () => 'http://x' } })!;
  const look = new LookBuilder({ dataDir: dir, key: async () => undefined, fetch: grok.fetch, editEngine: () => engine, spend });
  writeFileSync(look.faceFile, jpeg('face'));
  await look.outfit(jpeg('portrait'), 'cozy');
  assert.equal(look.status.state, 'draft-ready');
  assert.equal(ai.calls.length, 1);
  const c = ai.calls[0]!;
  assert.equal(c.path, '/v1/images/edits');
  assert.equal(c.fields.model, 'gpt-image-1');
  assert.equal(c.fields.input_fidelity, 'high');
  assert.deepEqual(c.images, ['portrait', 'face'], 'her portrait first, her locked face second');
  assert.match(c.fields.prompt!, /Only change the clothes[\s\S]*chunky knit sweater[\s\S]*face in the second picture/);
  assert.equal(tagOf(look.draftBytes()!), 'openai1');
  assert.equal(grok.count(), 0);
  assert.equal(spend.spent(), OPENAI_EDIT_USD, 'the picture is on the ledger');
  assert.equal(look.noFramesEngine(), undefined, 'an engine that edits makes blink and talk frames');
  assert.equal(look.engineId(), 'openai');
  assert.equal(look.paidEdits(), true);
});

test('C15 OpenAI: a whole set is checked against the limit before the first picture, and recorded per picture', async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const ai = fakeOpenAi();
  const tight = fakeSpend(1); // 35 pictures × $0.06 = $2.10 would pass it
  const engine: LookEditEngine = lookEditEngine({ choice: () => 'openai', openai: { key: () => 'sk-test', fetch: ai.fetch as never }, comfy: { base: () => 'http://x' } })!;
  const look = new LookBuilder({ dataDir: dir, key: async () => undefined, editEngine: () => engine, spend: tight, parallel: 4 });
  await assert.rejects(look.build(jpeg('base'), { newFace: true, place: 'room' }), /monthly limit for her-look \(\$1\.00\) is reached/);
  assert.equal(ai.calls.length, 0, 'nothing sent, nothing paid');
  assert.equal(look.status.state, 'failed');
  assert.equal(look.custom, false);
  const roomy = fakeSpend(5);
  const look2 = new LookBuilder({ dataDir: dir, key: async () => undefined, editEngine: () => engine, spend: roomy, parallel: 4 });
  await look2.build(jpeg('base'), { newFace: true, place: 'room' });
  assert.equal(look2.status.state, 'done');
  assert.equal(ai.calls.length, 35, '5 moods + 6 × (blink + 4 mouths)');
  assert.ok(ai.calls.every((c) => c.path === '/v1/images/edits'));
  assert.equal(roomy.spent(), Math.round(35 * OPENAI_EDIT_USD * 100) / 100);
  for (const rel of LOOK_PATHS) assert.ok(look2.fileFor(rel), rel);
});

test('C15 never a paid service by itself: missing pictures on OpenAI wait for a button; ComfyUI (free) may', async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  mkdirSync(join(dir, 'look', 'sara', 'frames'), { recursive: true });
  writeFileSync(join(dir, 'look', 'sara-portrait.jpg'), jpeg('only'));
  const ai = fakeOpenAi();
  const paid = lookEditEngine({ choice: () => 'openai', openai: { key: () => 'sk-test', fetch: ai.fetch as never }, comfy: { base: () => 'http://x' } })!;
  const look = new LookBuilder({ dataDir: dir, key: async () => undefined, editEngine: () => paid, spend: fakeSpend(5) });
  await assert.rejects(look.complete({ auto: true }), /OpenAI images is paid per picture, so her missing pictures are never made on their own/);
  assert.equal(ai.calls.length, 0);
  const free: LookEditEngine = { id: 'comfyui', label: 'ComfyUI on your PC', usd: 0, edit: async (from) => png(`comfy-${tagOf(from)}`) };
  const look2 = new LookBuilder({ dataDir: dir, key: async () => undefined, editEngine: () => free });
  await look2.complete({ auto: true });
  assert.equal(look2.missingFrames().length, 0, 'free on his PC: made on its own');
});

test('C15 refusals are said in plain words (OpenAI, Grok Imagine), and the look is left as it was', async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const ai = fakeOpenAi();
  ai.answer(() => new Response(JSON.stringify({ error: { message: 'Your request was rejected by the safety system.', code: 'moderation_blocked' } }), { status: 400 }));
  const spend = fakeSpend(5);
  const engine = lookEditEngine({ choice: () => 'openai', openai: { key: () => 'sk-test', fetch: ai.fetch as never }, comfy: { base: () => 'http://x' } })!;
  const look = new LookBuilder({ dataDir: dir, key: async () => undefined, editEngine: () => engine, spend });
  await assert.rejects(look.tweak(jpeg('p'), 'hair', 'blonde'), (err: Error) => err.message === REFUSED.openai);
  assert.equal(look.status.state, 'failed');
  assert.equal(look.status.error, REFUSED.openai);
  assert.equal(spend.spent(), 0, 'a refused picture is not on the ledger');
  assert.equal(look.draftBytes(), undefined);
  // A wrong key is not a refusal.
  ai.answer(() => new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), { status: 401 }));
  await assert.rejects(look.tweak(jpeg('p'), 'hair', 'blonde'), /didn't accept the API key/);
  // No key at all: it says so, never falls back to another paid service.
  const none = new LookBuilder({ dataDir: dir, key: async () => 'grok-key', fetch: grokNeverCalled().fetch, editEngine: () => lookEditEngine({ choice: () => 'openai', openai: { key: () => undefined }, comfy: { base: () => 'http://x' } }) });
  await assert.rejects(none.tweak(jpeg('p'), 'hair', 'blonde'), /Add an OpenAI API key[\s\S]*ChatGPT sign-in can't make pictures/);
  // Grok Imagine (the default) too.
  const grok = new LookBuilder({ dataDir: dir, key: async () => 'k', fetch: (async () => new Response(JSON.stringify({ error: 'Generated image rejected by content moderation.' }), { status: 400 })) as never });
  await assert.rejects(grok.tweak(jpeg('p'), 'hair', 'blonde'), (err: Error) => err.message === REFUSED.grok);
  const quota = new LookBuilder({ dataDir: dir, key: async () => 'k', fetch: (async () => new Response(JSON.stringify({ error: 'limit reached' }), { status: 429 })) as never });
  await assert.rejects(quota.tweak(jpeg('p'), 'hair', 'blonde'), /The picture service said 429: limit reached/, 'other errors read as before');
  assert.equal(isRefusal(500, 'moderation'), false);
});

test('C15 the adult rules come before every engine', async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  let calls = 0;
  const engine: LookEditEngine = { id: 'comfyui', label: 'ComfyUI on your PC', usd: 0, edit: async () => (calls++, png('x')) };
  const look = new LookBuilder({ dataDir: dir, key: async () => undefined, editEngine: () => engine });
  await assert.rejects(look.outfit(jpeg('p'), 'lingerie'), /adults-only: turn on Adult mode/);
  await assert.rejects(look.outfit(jpeg('p'), 'a school uniform for a 16 year old'), /must be an adult/);
  await assert.rejects(look.tweak(jpeg('p'), 'hair', 'like a teenager'), /must be an adult/);
  assert.equal(calls, 0);
});

// ------------------------------------------------------------------------------------------------
// ComfyUI image to image
// ------------------------------------------------------------------------------------------------

test('C15 ComfyUI: the shipped workflow has the titles Sara fills, only core nodes, and no private paths', () => {
  const wf = loadLookEditTemplate(ROOT);
  const titles = Object.values(wf).map((n) => n._meta?.title);
  for (const t of LOOK_EDIT_TITLES) assert.ok(titles.includes(t), t);
  const core = new Set(['CheckpointLoaderSimple', 'LoadImage', 'ImageScale', 'VAEEncode', 'CLIPTextEncode', 'KSampler', 'VAEDecode', 'SaveImage']);
  for (const n of Object.values(wf)) assert.ok(core.has(String(n.class_type)), String(n.class_type));
  const raw = readFileSync(join(ROOT, 'assets', 'comfy', 'look-edit-img2img.json'), 'utf8');
  assert.match(raw, /NOT YET RUN/, "says plainly it has not had a real run");
  assert.doesNotMatch(raw, /[A-Z]:\\\\/, 'no local paths');
  const filled = fillLookEditWorkflow(wf, { image: 'sara-look/p.png', prompt: 'P', negative: 'N', seed: 7, denoise: 0.35, prefix: 'sara-look' });
  const by = (t: string) => Object.values(filled).find((n) => n._meta?.title === t)!.inputs!;
  assert.equal(by('SARA_IMAGE').image, 'sara-look/p.png');
  assert.equal(by('SARA_PROMPT').text, 'P');
  assert.equal(by('SARA_NEG').text, 'N');
  assert.equal(by('SARA_SAMPLER').seed, 7);
  assert.equal(by('SARA_SAMPLER').denoise, 0.35);
  assert.deepEqual(by('SARA_SAMPLER').model, ['1', 0], 'links untouched');
  assert.throws(() => fillLookEditWorkflow({ a: { class_type: 'KSampler', inputs: {} } }, { image: 'x', prompt: 'p', negative: 'n', seed: 1, denoise: 0.5, prefix: 'x' }), /no node titled SARA_IMAGE/);
});

test('C15 ComfyUI: the edit words become a description, and the negative never allows a minor', () => {
  const p = comfyLookPrompt(MOUTH_EDIT.oo);
  assert.doesNotMatch(p, /Edit this exact picture|Keep everything|Nothing else changes/);
  assert.match(p, /^Head-and-shoulders portrait of the same adult person/);
  assert.match(p, /lips gently rounded/);
  assert.match(comfyLookPrompt(`${KEEP} Only change the expression: a genuine happy smile.`), /the same face and hair\. a genuine happy smile\./);
  assert.match(comfyLookNegative(false), /child, minor, teen[\s\S]*nsfw/);
  assert.match(comfyLookNegative(true), /child, minor, teen/);
  assert.doesNotMatch(comfyLookNegative(true), /nsfw/);
});

/** A ComfyUI stand-in over its HTTP API (upload, prompt, history, view). */
function fakeComfy(o: { history?: 'error' | 'empty'; down?: boolean; missingNode?: boolean } = {}) {
  const uploads: string[] = [];
  let queued: Record<string, { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } }> | undefined;
  let polls = 0;
  const fetch = async (url: string, init?: RequestInit) => {
    if (o.down) throw new TypeError('fetch failed');
    const u = new URL(url);
    if (u.pathname === '/upload/image') {
      const f = (init!.body as FormData).get('image') as File;
      uploads.push(`${f.name}:${tagOf(Buffer.from(await f.arrayBuffer()))}`);
      return Response.json({ name: f.name, subfolder: 'sara-look' });
    }
    if (u.pathname === '/prompt') {
      queued = JSON.parse(String(init!.body)).prompt;
      return Response.json({ prompt_id: 'p-1' });
    }
    if (u.pathname === '/history/p-1') {
      if (++polls < 2) return Response.json({});
      if (o.history === 'error') return Response.json({ 'p-1': { status: { status_str: 'error', messages: [['execution_error', { exception_message: 'out of memory', node_type: 'KSampler' }]] } } });
      if (o.history === 'empty') return Response.json({ 'p-1': { status: { status_str: 'success', completed: true }, outputs: {} } });
      return Response.json({ 'p-1': { status: { status_str: 'success', completed: true }, outputs: { '9': { images: [{ filename: 'sara-look_00001_.png', subfolder: '', type: 'output' }] } } } });
    }
    if (u.pathname === '/view') return new Response(new Uint8Array(png(`comfy:${u.searchParams.get('filename')}`)));
    if (u.pathname === '/system_stats') return Response.json({ devices: [{ name: 'GPU', vram_free: 30 * 1024 ** 3 }] });
    if (u.pathname === '/object_info') {
      const info: Record<string, unknown> = { CheckpointLoaderSimple: { input: { required: { ckpt_name: [['sd_xl_base_1.0.safetensors']] } } }, EmptyLatentImage: {}, LoadImage: {}, ImageScale: {}, VAEEncode: {}, CLIPTextEncode: {}, KSampler: {}, VAEDecode: {}, SaveImage: {} };
      if (o.missingNode) delete info.ImageScale;
      return Response.json(info);
    }
    return new Response('not here', { status: 404 });
  };
  return { fetch, uploads, queued: () => queued };
}

test('C15 ComfyUI: one edit uploads her picture, queues the filled workflow and brings the picture back', async () => {
  const c = fakeComfy();
  const d = { base: () => 'http://127.0.0.1:8188', fetch: c.fetch as never, sleep: async () => {}, template: () => loadLookEditTemplate(ROOT), random: () => 0.5 };
  const img = await comfyLookEdit(d, jpeg('her'), `${KEEP} Only change the expression: a genuine happy smile.`, { change: 'small', face: jpeg('face') });
  assert.equal(tagOf(img), 'comfy:sara-look_00001_.png');
  assert.deepEqual(c.uploads, ['portrait.jpg:her'], 'the shipped workflow has no SARA_FACE node: only her picture is sent');
  const wf = c.queued()!;
  const by = (t: string) => Object.values(wf).find((n) => n._meta?.title === t)!.inputs!;
  assert.equal(by('SARA_IMAGE').image, 'sara-look/portrait.jpg');
  assert.equal(by('SARA_SAMPLER').denoise, COMFY_DENOISE.small);
  assert.match(String(by('SARA_PROMPT').text), /happy smile/);
  assert.match(String(by('SARA_NEG').text), /nsfw/);
  // An outfit changes more of the picture.
  const c2 = fakeComfy();
  await comfyLookEdit({ ...d, fetch: c2.fetch as never }, jpeg('her'), 'Only change the clothes: a hoodie.', { change: 'large', adult: true });
  const s2 = Object.values(c2.queued()!).find((n) => n._meta?.title === 'SARA_SAMPLER')!.inputs!;
  assert.equal(s2.denoise, COMFY_DENOISE.large);
  // A workflow with a SARA_FACE node gets her locked face too.
  const withFace = { ...loadLookEditTemplate(ROOT), f: { class_type: 'LoadImage', inputs: { image: 'x' }, _meta: { title: 'SARA_FACE' } } };
  const c3 = fakeComfy();
  await comfyLookEdit({ ...d, fetch: c3.fetch as never, template: () => withFace }, jpeg('her'), 'x', { change: 'small', face: jpeg('face') });
  assert.deepEqual(c3.uploads, ['portrait.jpg:her', 'face.jpg:face']);
  assert.equal(c3.queued()!.f!.inputs!.image, 'sara-look/face.jpg');
});

test('C15 ComfyUI: off, failed or empty runs and a missing node are said plainly', async () => {
  const d = (c: ReturnType<typeof fakeComfy>) => ({ base: () => 'http://127.0.0.1:8188', fetch: c.fetch as never, sleep: async () => {}, template: () => loadLookEditTemplate(ROOT) });
  await assert.rejects(comfyLookEdit(d(fakeComfy({ down: true })), jpeg('p'), 'x', { change: 'small' }), /Your PC didn't answer: is it on, with ComfyUI running\?/);
  await assert.rejects(comfyLookEdit(d(fakeComfy({ history: 'error' })), jpeg('p'), 'x', { change: 'small' }), /ComfyUI couldn't finish the picture: out of memory \(KSampler\)/);
  await assert.rejects(comfyLookEdit(d(fakeComfy({ history: 'empty' })), jpeg('p'), 'x', { change: 'small' }), /saved no picture/);
  assert.deepEqual(await comfyLookCheck(d(fakeComfy())), { ok: true, model: 'sd_xl_base_1.0.safetensors', insteadOf: 'RealVisXL_V4.0.safetensors' });
  const miss = await comfyLookCheck(d(fakeComfy({ missingNode: true })));
  assert.equal(miss.ok, false);
  assert.match(miss.message!, /missing these nodes: ImageScale/);
  assert.match((await comfyLookCheck(d(fakeComfy({ down: true })))).message!, /didn't answer/);
});

test('C15 ComfyUI through the look builder: a whole set on his PC, free, no spend check', async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const c = fakeComfy();
  const spend = fakeSpend(0);
  const engine = lookEditEngine({ choice: () => 'comfyui', openai: { key: () => undefined }, comfy: { base: () => 'http://127.0.0.1:8188', fetch: c.fetch as never, sleep: async () => {}, template: () => loadLookEditTemplate(ROOT) } })!;
  assert.equal(engine.usd, 0);
  assert.equal(typeof engine.make, 'function', 'ComfyUI Look engine supports txt2img portrait drafting');
  const look = new LookBuilder({ dataDir: dir, key: async () => undefined, editEngine: () => engine, spend, parallel: 1 });
  await look.draft('a smiling adult woman with green eyes', 'photo');
  assert.equal(look.status.state, 'draft-ready');
  await look.build(jpeg('base'), { newFace: true, place: 'room' });
  assert.equal(look.status.state, 'done');
  assert.equal(look.paidEdits(), false);
  assert.deepEqual(spend.checks, [], 'free: never checked against a limit');
});

// ------------------------------------------------------------------------------------------------
// the Look page routes
// ------------------------------------------------------------------------------------------------

async function rig(t: TestContext, mode: 'owner' | 'member' | 'demo' = 'owner', deps: Partial<LookDeps> = {}) {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date('2026-11-29T10:00:00Z') });
  const ai = fakeOpenAi();
  const grok = grokNeverCalled();
  const spend = fakeSpend(5);
  const engine = () => lookEditEngine({ choice: () => (app.settings.get().photos as { lookEngine?: 'openai' } | undefined)?.lookEngine ?? 'grok', openai: { key: () => 'sk-test', fetch: ai.fetch as never }, comfy: { base: () => 'http://x' } });
  app.look = new LookBuilder({ dataDir: dir, key: async () => 'k', fetch: grok.fetch, editEngine: engine, engineReady: () => ({ grok: true, openai: true, comfyui: false }), spend, parallel: 4, ...deps }) as never;
  const auth = new OwnerAuth(dir);
  const server = createSaraServer({ app, auth, webDir: join(ROOT, 'web'), ...(mode === 'demo' ? { demo: true } : {}), ...(mode === 'member' ? { spaceId: 'm1', member: { record: () => ({ id: 'm1', name: 'Alex', status: 'active', limits: { voice: true, pictures: true } }), apps: () => [app], deleteSelf: async () => {} } } : {}) } as never);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    app.store.close();
    cleanup();
  });
  const api = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
    const res = await fetch(base + path, { method, headers: { Origin: base, authorization: `Bearer ${auth.newToken}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const settled = async () => {
    for (let i = 0; i < 200; i++) {
      if (!['drafting', 'building'].includes((await api('/api/look')).body.status.state)) return;
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return { app, dir, ai, grok, spend, api, settled };
}

/** A look on disk made from a photo the owner uploaded (before C15: no OK for other engines yet). */
function uploadLook(dir: string): void {
  const look = join(dir, 'look');
  mkdirSync(join(look, 'sara', 'frames'), { recursive: true });
  for (const rel of LOOK_PATHS) writeFileSync(join(look, rel), jpeg(rel === 'sara-portrait.jpg' ? 'photo' : `old-${rel}`));
  writeFileSync(join(look, 'meta.json'), JSON.stringify({ place: 'room', style: 'photo', source: 'upload' }));
}

test('C15 /api/look/engine: Grok by default, the owner picks another, the page is told cost and readiness', async (t) => {
  const { app, api, ai, grok, settled } = await rig(t);
  const v = (await api('/api/look')).body;
  assert.equal(v.engine.id, 'grok');
  assert.equal(v.engine.paid, false);
  assert.deepEqual(v.engine.ready, { grok: true, openai: true, comfyui: false });
  assert.equal((await api('/api/look/engine', { engine: 'midjourney' }, 'PUT')).status, 400);
  const r = await api('/api/look/engine', { engine: 'openai' }, 'PUT');
  assert.equal(r.status, 200);
  assert.equal(r.body.engine.id, 'openai');
  assert.equal(r.body.engine.paid, true);
  assert.equal(r.body.engine.perPicture, OPENAI_EDIT_USD);
  assert.equal(r.body.engine.wholeSet, Math.round(35 * OPENAI_EDIT_USD * 100) / 100);
  assert.equal((app.settings.get().photos as { lookEngine?: string }).lookEngine, 'openai', 'kept with her picture settings');
  // An outfit now goes to OpenAI.
  assert.equal((await api('/api/look/outfit', { outfit: 'hoodie' })).status, 202);
  await settled();
  assert.equal(ai.calls.length, 1);
  assert.equal(grok.count(), 0);
  // Accepting it (35 paid pictures) asks with the price first.
  const ask = await api('/api/look/build', { from: 'draft' });
  assert.equal(ask.status, 400);
  assert.equal(ask.body.needsCost, true);
  assert.match(ask.body.error, /This makes 35 pictures with OpenAI images, about \$2\.10\. Confirm first\./);
  assert.equal(ai.calls.length, 1, 'nothing made before the OK');
  assert.equal((await api('/api/look/build', { from: 'draft', confirm: true })).status, 202);
  await settled();
  assert.equal((await api('/api/look')).body.status.state, 'done');
  assert.equal(ai.calls.length, 36);
});

test('C15 /api/look/engine: owner only, never on the demo; the apps get no picker', async (t) => {
  for (const mode of ['member', 'demo'] as const) {
    const { api } = await rig(t, mode);
    assert.equal((await api('/api/look/engine', { engine: 'comfyui' }, 'PUT')).status, 403, mode);
    assert.equal((await api('/api/look/engine/check')).status, 403, mode);
    assert.equal((await api('/api/look')).body.engine, null, mode);
  }
  const { api } = await rig(t, 'owner', { engineReady: () => ({ grok: true, openai: false }) });
  const r = await api('/api/look/engine', { engine: 'openai' }, 'PUT');
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Add an OpenAI API key/);
});

test('C15 an uploaded-photo look asks once before it goes to another engine; Grok Imagine as before', async (t) => {
  const { app, dir, api, ai, settled } = await rig(t);
  uploadLook(dir);
  // Grok Imagine (the default): no new question.
  assert.equal((await api('/api/look')).body.engine.needsUploadOk, false);
  app.settings.update({ photos: { mode: 'set', lookEngine: 'openai' } } as never);
  assert.equal((await api('/api/look')).body.engine.needsUploadOk, true);
  const ask = await api('/api/look/tweak', { part: 'hair', value: 'shorter' });
  assert.equal(ask.status, 400);
  assert.equal(ask.body.needsUploadOk, true);
  assert.match(ask.body.error, /made from an uploaded photo\. Before it goes to OpenAI images, confirm/);
  assert.equal(ai.calls.length, 0, 'nothing sent before the OK');
  assert.equal((await api('/api/look/tweak', { part: 'hair', value: 'shorter', consent: true })).status, 202);
  await settled();
  assert.equal(ai.calls.length, 1);
  assert.ok(JSON.parse(readFileSync(join(dir, 'look', 'meta.json'), 'utf8')).editOk, 'the OK is kept with the look');
  assert.equal((await api('/api/look')).body.engine.needsUploadOk, false, 'asked once');
});

test('C15 adults-only outfits need Adult mode on every engine (checked before the engine)', async (t) => {
  const { app, api, ai } = await rig(t);
  app.settings.update({ photos: { mode: 'set', lookEngine: 'openai' } } as never);
  const r = await api('/api/look/outfit', { outfit: 'lingerie' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /adults-only/);
  assert.equal((await api('/api/look/outfit', { outfit: 'a teen school uniform' })).status, 400);
  assert.equal(ai.calls.length, 0);
});

test('C15 ComfyUI Look model, workflow and LoRA overrides: applyLookComfyOverrides + readComfyLookOptions + HTTP route', async (t) => {
  const wf = loadLookMakeTemplate(ROOT);
  const overridden = applyLookComfyOverrides(wf, {
    checkpoint: 'SDXL/sd_xl_base_1.0.safetensors',
    loras: [
      { name: 'style/soft-light.safetensors', strength: 0.75 },
      { name: 'detail/portrait.safetensors', strength: 0.4 },
    ],
  });
  assert.equal(overridden['1']?.inputs?.ckpt_name, 'SDXL/sd_xl_base_1.0.safetensors');
  assert.equal((overridden['1']?._meta as Record<string, unknown>)?.sara_alternatives, undefined);
  assert.equal(overridden.sara_lora_1?.class_type, 'LoraLoader');
  assert.deepEqual(overridden.sara_lora_1?.inputs?.model, ['1', 0]);
  assert.deepEqual(overridden.sara_lora_2?.inputs?.model, ['sara_lora_1', 0]);
  assert.deepEqual(overridden['5']?.inputs?.model, ['sara_lora_2', 0], 'KSampler model rewired after final LoRA');
  assert.deepEqual(overridden['3']?.inputs?.clip, ['sara_lora_2', 1], 'CLIP rewired after final LoRA');
  assert.deepEqual(overridden['6']?.inputs?.vae, ['1', 2], 'VAE remains connected directly to checkpoint');

  // readComfyLookOptions lists image checkpoints first, plus LoRAs and saved workflows.
  const opts = await readComfyLookOptions(
    {
      base: () => 'http://127.0.0.1:8188',
      fetch: (async () =>
        Response.json({
          CheckpointLoaderSimple: { input: { required: { ckpt_name: [['ltx-2.3.safetensors', 'SDXL/sd_xl_base_1.0.safetensors']] } } },
          LoraLoader: { input: { required: { lora_name: [['style/a.safetensors', 'style/b.safetensors']] } } },
        })) as never,
    },
    async () => ['Portrait.json'],
  );
  assert.equal(opts.ok, true);
  assert.deepEqual(opts.checkpoints, ['SDXL/sd_xl_base_1.0.safetensors', 'ltx-2.3.safetensors']);
  assert.deepEqual(opts.loras, ['style/a.safetensors', 'style/b.safetensors']);
  assert.deepEqual(opts.workflows, ['Portrait.json']);

  // comfyLookMake queues the selected checkpoint and LoRAs.
  const c = fakeComfy();
  const baseFetch = c.fetch;
  const fetchWithLora = async (url: string, init?: RequestInit) => {
    const r = await baseFetch(url, init);
    if (new URL(url).pathname === '/object_info') {
      const info = (await r.json()) as Record<string, unknown>;
      info.LoraLoader = { input: { required: { lora_name: [['style/a.safetensors']] } } };
      return Response.json(info);
    }
    return r;
  };
  await comfyLookMake(
    {
      base: () => 'http://127.0.0.1:8188',
      fetch: fetchWithLora as never,
      sleep: async () => {},
      makeTemplate: () => loadLookMakeTemplate(ROOT),
      options: () => ({ checkpoint: 'sd_xl_base_1.0.safetensors', loras: [{ name: 'style/a.safetensors', strength: 0.65 }] }),
    },
    'portrait of an adult woman',
  );
  const queued = c.queued()!;
  assert.equal(queued['1']?.inputs?.ckpt_name, 'sd_xl_base_1.0.safetensors');
  assert.equal(queued.sara_lora_1?.inputs?.lora_name, 'style/a.safetensors');
  assert.equal(queued.sara_lora_1?.inputs?.strength_model, 0.65);

  // HTTP route saves per-companion ComfyUI Look config and stays owner-only.
  const { api } = await rig(t);
  const saved = await api('/api/look/engine', { engine: 'comfyui', comfy: { checkpoint: 'SDXL/sd_xl_base_1.0.safetensors', workflow: 'Portrait.json', loras: [{ name: 'style/a.safetensors', strength: 0.7 }] } }, 'PUT');
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.engine.comfy, { checkpoint: 'SDXL/sd_xl_base_1.0.safetensors', workflow: 'Portrait.json', loras: [{ name: 'style/a.safetensors', strength: 0.7 }] });
  assert.equal((await api('/api/look/engine', { comfy: { workflow: '../evil.json' } }, 'PUT')).status, 400);
  const { api: memberApi } = await rig(t, 'member');
  assert.equal((await memberApi('/api/look/engine/options')).status, 403);

  // Model-family adaptation: Flux Schnell gets 16-ch EmptySD3LatentImage + 4 steps CFG 1 euler/simple;
  // Flux Dev gets 20 steps CFG 1; Turbo/DMD gets 6 steps CFG 1.5; SDXL keeps 28 steps CFG 6.
  const fluxSchnell = adaptLookWorkflowForModel(wf, 'Flux/Flux.1/flux1-schnell-fp8.safetensors');
  assert.equal(fluxSchnell['2']?.class_type, 'EmptySD3LatentImage');
  assert.equal(fluxSchnell['5']?.inputs?.steps, 4);
  assert.equal(fluxSchnell['5']?.inputs?.cfg, 1);
  assert.equal(fluxSchnell['5']?.inputs?.sampler_name, 'euler');
  assert.equal(fluxSchnell['5']?.inputs?.scheduler, 'simple');

  const fluxDev = adaptLookWorkflowForModel(wf, 'Flux/flux1-dev-fp8.safetensors');
  assert.equal(fluxDev['2']?.class_type, 'EmptySD3LatentImage');
  assert.equal(fluxDev['5']?.inputs?.steps, 20);
  assert.equal(fluxDev['5']?.inputs?.cfg, 1);

  const turbo = adaptLookWorkflowForModel(wf, 'gonzalomoXL_DMD_turbo.safetensors');
  assert.equal(turbo['2']?.class_type, 'EmptyLatentImage');
  assert.equal(turbo['5']?.inputs?.steps, 6);
  assert.equal(turbo['5']?.inputs?.cfg, 1.5);

  const sdxl = adaptLookWorkflowForModel(wf, 'SDXL/sd_xl_base_1.0.safetensors');
  assert.equal(sdxl['2']?.class_type, 'EmptyLatentImage');
  assert.equal(sdxl['5']?.inputs?.steps, 28);
  assert.equal(sdxl['5']?.inputs?.cfg, 6);

  // Photorealistic Look prompts add anti-painting negative terms and DSLR camera cues.
  assert.match(comfyLookNegative(false, true), /painting, illustration, digital art/);
  assert.doesNotMatch(comfyLookNegative(false, false), /painting/);
  assert.match(comfyLookDraftPrompt('Head-and-shoulders portrait. realistic photograph, natural skin texture.'), /DSLR photograph/);

  // defaultCheckpoint fallback (e.g. Pictures from her -> Flux) is honored when Look model is on Automatic.
  const cFlux = fakeComfy();
  const baseFluxFetch = cFlux.fetch;
  await comfyLookMake(
    {
      base: () => 'http://127.0.0.1:8188',
      fetch: (async (url: string, init?: RequestInit) => {
        const r = await baseFluxFetch(url, init);
        if (new URL(url).pathname === '/object_info') {
          const info = (await r.json()) as Record<string, unknown>;
          info.EmptySD3LatentImage = {};
          info.CheckpointLoaderSimple = { input: { required: { ckpt_name: [['Flux/Flux.1/flux1-schnell-fp8.safetensors', 'SDXL/sd_xl_base_1.0.safetensors']] } } };
          return Response.json(info);
        }
        return r;
      }) as never,
      sleep: async () => {},
      makeTemplate: () => loadLookMakeTemplate(ROOT),
      defaultCheckpoint: () => 'Flux/Flux.1/flux1-schnell-fp8.safetensors',
    },
    'Head-and-shoulders portrait of an adult woman. realistic photograph, natural skin texture.',
  );
  const qFlux = cFlux.queued()!;
  assert.equal(qFlux['1']?.inputs?.ckpt_name, 'Flux/Flux.1/flux1-schnell-fp8.safetensors');
  assert.equal(qFlux['2']?.class_type, 'EmptySD3LatentImage');
  assert.equal(qFlux['5']?.inputs?.steps, 4);
  assert.equal(qFlux['5']?.inputs?.cfg, 1);
  assert.match(String(qFlux['4']?.inputs?.text), /painting, illustration/);

  // Standalone diffusion/UNET models (Krea2, Qwen Image 2.1, Moss) are discovered alongside checkpoints
  // and auto-wired to UNETLoader + matching CLIPLoader + VAELoader + ConditioningZeroOut + LoraLoaderModelOnly.
  const unetInfo = {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: [['Flux/Flux.1/flux1-schnell-fp8.safetensors', 'SDXL/sd_xl_base_1.0.safetensors']] } } },
    UNETLoader: { input: { required: { unet_name: [['Krea2/krea2_turbo_int8_convrot.safetensors', 'Moss/moss_image_sft_int8_convrot.safetensors', 'qwen_image_2.1_turbo_int8_convrot.safetensors', 'ltx-2.5-22b-distilled-transformer.safetensors']], weight_dtype: [['default']] } } },
    CLIPLoader: { input: { required: { clip_name: [['Krea2/qwen3vl_4b_fp8_scaled.safetensors', 'Moss/qwen3.5_9b_w4a8_gptq.safetensors', 'qwen3.5_9b_qwen_image_2.1_pe_t2i.int8_convrot.safetensors']], type: [['stable_diffusion', 'krea2', 'qwen_image', 'moss_image']], device: [['default']] } } },
    VAELoader: { input: { required: { vae_name: [['Krea2/qwen_image_vae.safetensors', 'Moss/flux2-vae_small.safetensors', 'qwen_image_2.1_vae_bf16.safetensors']] } } },
    LoraLoader: { input: { required: { lora_name: [['Krea2/krea2_darkbrush.safetensors']] } } },
    LoraLoaderModelOnly: { input: { required: { lora_name: [['Krea2/krea2_darkbrush.safetensors']] } } },
    EmptySD3LatentImage: {},
    EmptyFlux2LatentImage: {},
    ConditioningZeroOut: {},
    CLIPTextEncode: {},
    KSampler: {},
    VAEDecode: {},
    SaveImage: {},
  };
  const allOpts = await readComfyLookOptions({ base: () => 'http://127.0.0.1:8188', fetch: (async () => Response.json(unetInfo)) as never });
  assert.equal(allOpts.ok, true);
  assert.ok(allOpts.checkpoints.includes('Krea2/krea2_turbo_int8_convrot.safetensors'));
  assert.ok(allOpts.checkpoints.includes('qwen_image_2.1_turbo_int8_convrot.safetensors'));
  assert.ok(allOpts.checkpoints.includes('Moss/moss_image_sft_int8_convrot.safetensors'));
  assert.ok(allOpts.checkpoints.indexOf('qwen_image_2.1_turbo_int8_convrot.safetensors') < allOpts.checkpoints.indexOf('ltx-2.5-22b-distilled-transformer.safetensors'));

  const cKrea = fakeComfy();
  const baseKreaFetch = cKrea.fetch;
  await comfyLookMake(
    {
      base: () => 'http://127.0.0.1:8188',
      fetch: (async (url: string, init?: RequestInit) => (new URL(url).pathname === '/object_info' ? Response.json(unetInfo) : baseKreaFetch(url, init))) as never,
      sleep: async () => {},
      makeTemplate: () => loadLookMakeTemplate(ROOT),
      options: () => ({ checkpoint: 'Krea2/krea2_turbo_int8_convrot.safetensors', loras: [{ name: 'Krea2/krea2_darkbrush.safetensors', strength: 0.5 }] }),
    },
    'Head-and-shoulders portrait of an adult woman. realistic photograph.',
  );
  const qKrea = cKrea.queued()!;
  assert.equal(qKrea['1']?.class_type, 'UNETLoader');
  assert.equal(qKrea['1']?.inputs?.unet_name, 'Krea2/krea2_turbo_int8_convrot.safetensors');
  assert.equal(qKrea.sara_clip?.class_type, 'CLIPLoader');
  assert.equal(qKrea.sara_clip?.inputs?.type, 'krea2');
  assert.equal(qKrea.sara_vae?.inputs?.vae_name, 'Krea2/qwen_image_vae.safetensors');
  assert.equal(qKrea.sara_lora_1?.class_type, 'LoraLoaderModelOnly');
  assert.equal(qKrea['4']?.class_type, 'ConditioningZeroOut');
  assert.equal(qKrea['5']?.inputs?.steps, 6);
  assert.equal(qKrea['5']?.inputs?.cfg, 1);
  assert.equal(qKrea['5']?.inputs?.scheduler, 'beta');
});
