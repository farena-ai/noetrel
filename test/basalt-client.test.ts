import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { encodePngRgba } from '../src/app-icon.ts';
import { setNetTransport, setPrivateLocal } from '../src/net-guard.ts';
import {
  basaltBase,
  discoverBasalt,
  discoverBasaltInfo,
  renderBasalt,
  validateBasaltImage,
  validateBasaltSize,
  type BasaltOptions,
} from '../src/imaging/basalt.ts';

const provider = { id: 'example', kind: 'openai-compatible', label: 'Example', local: true, baseUrl: 'http://127.0.0.1:1234/v1/' } as const;
const key = 'example-only';
const options = { model: 'paint', prompt: 'A lake', size: '256x256' };
const models = [
  { id: 'paint', default: true, edit: true, references: true, family: 'flux', loras: [], sampler: 'euler', steps: 4, cfg: 1 },
  { id: 'sketch', default: false, edit: true, references: false, family: 'xl', loras: ['ink', 'line'], sampler: 'heun', steps: 15, cfg: 5 },
];
const picture = (value: number, w = 256) => encodePngRgba({ w, h: w, px: new Uint8Array(w * w * 4).fill(value) });
const png = picture(255);
const success = { model: 'paint', seed: 0, native_size: '256x256', backend: 'CPU', data: [{ b64_json: png.toString('base64') }] };
afterEach(() => {
  setNetTransport();
  setPrivateLocal(false);
});

test('Basalt joins advertised image capabilities with engine defaults, excluding chat and private activity', async () => {
  const calls: string[] = [];
  setNetTransport(async (url, init) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + key);
    assert.equal(init?.redirect, 'manual');
    calls.push(String(url));
    return String(url).endsWith('/models')
      ? Response.json({ data: [{ id: 'chat' }, ...models.map((m) => ({ id: m.id, capabilities: { image_generation: true, image_edit: true } }))] })
      : Response.json({
          phase: 'loading',
          active: 'someone else',
          queued: 2,
          device: 'cuda',
          default: 'paint',
          models: { paint: models[0], sketch: models[1], chat: models[0] },
        });
  });
  const info = await discoverBasaltInfo(provider, key);
  assert.deepEqual(info, { phase: 'loading', queued: 2, device: 'cuda', models });
  assert.deepEqual(
    calls.sort(),
    ['images/status', 'models'].map((p) => provider.baseUrl + p),
  );
});

test('generation sends raw references in order, seed zero and only supported options', async () => {
  const refs = [picture(5), picture(7)];
  setNetTransport(async (url, init) => {
    assert.equal(url, provider.baseUrl + 'images/generations');
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init.headers).get('content-type'), 'application/json');
    assert.deepEqual(JSON.parse(String(init.body)), {
      ...options,
      n: 1,
      response_format: 'b64_json',
      seed: 0,
      references: refs.map((p) => p.toString('base64')),
      negative_prompt: 'boats',
      upscale: 2,
    });
    return Response.json({ ...success, data: [{ b64_json: picture(7, 512).toString('base64') }] });
  });
  const out = await renderBasalt(provider, key, { ...options, seed: 0, negativePrompt: 'boats', references: refs, upscale: 2 }, undefined, models);
  assert.deepEqual(out, { bytes: picture(7, 512), model: 'paint', seed: 0, nativeSize: '256x256', backend: 'CPU' });
});

test('masked editing sends original separately from additional references, without strength on FLUX', async () => {
  const image = picture(22),
    reference = picture(33);
  setNetTransport(async (url, init) => {
    assert.equal(url, provider.baseUrl + 'images/edits');
    assert.deepEqual(JSON.parse(String(init?.body)), {
      ...options,
      n: 1,
      response_format: 'b64_json',
      image: image.toString('base64'),
      mask: png.toString('base64'),
      references: [reference.toString('base64')],
    });
    return Response.json(success);
  });
  await renderBasalt(provider, key, { ...options, image, mask: png, references: [reference] }, undefined, models);
});

test('SD expansion respects configured weighted adapters, strength and sampler', async () => {
  const edit = {
    ...options,
    model: 'sketch',
    image: png,
    expand: true,
    loras: { ink: -0.1, line: 1.25 },
    sampler: 'dpm++2m',
    steps: 10,
    strength: 0.25,
  };
  setNetTransport(async (_, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)), { ...edit, image: png.toString('base64'), cfg_scale: 0, n: 1, response_format: 'b64_json' });
    return Response.json({ ...success, model: 'sketch' });
  });
  await renderBasalt(provider, key, { ...edit, cfg: 0 }, undefined, models);
});

test('invalid parameters, incompatible models and missing inputs fail before submission', async () => {
  let posts = 0;
  setNetTransport(async () => {
    posts++;
    return Response.json(success);
  });
  const invalid: Partial<BasaltOptions>[] = [
    { model: 'chat' },
    { prompt: ' ' },
    { prompt: 'x'.repeat(4001) },
    { negativePrompt: 'x'.repeat(2001) },
    { seed: -1 },
    { seed: 2147483648 },
    { steps: 41 },
    { steps: 1.1 },
    { cfg: NaN },
    { sampler: 'unknown' },
    { strength: 0.5 },
    { image: png, strength: 0.5 },
    { image: png, mask: png, expand: true },
    { mask: png },
    { expand: true },
    { image: Buffer.from('fake') },
    { references: [png, png, png] },
    { references: [png], model: 'sketch' },
    { loras: { ink: 2 } },
    { model: 'sketch', loras: { ink: -2.1 } },
    { upscale: 3 },
    { references: [Buffer.alloc(6000001)] },
  ];
  for (const item of invalid) await assert.rejects(renderBasalt(provider, key, { ...options, ...item }, undefined, models));
  assert.equal(posts, 0);
  for (const size of ['512x1025', '512x1280', '1536x1536', '192x256', '256x256x']) assert.throws(() => validateBasaltSize(size));
  validateBasaltSize('1536x1024');
  assert.deepEqual(validateBasaltImage(png), { width: 256, height: 256, mime: 'image/png' });
  assert.throws(() => validateBasaltImage(png.subarray(0, -2)));
});

test('credentials never leave the configured private endpoint, including in private local mode', async () => {
  let requests = 0;
  setNetTransport(async () => {
    requests++;
    return Response.json({});
  });
  for (const baseUrl of ['https://203.0.113.5', 'http://user@localhost', 'file:///tmp', 'http://localhost/?key=x', 'http://169.254.169.254']) {
    await assert.rejects(discoverBasalt({ ...provider, baseUrl }, key));
  }
  await assert.rejects(discoverBasalt({ ...provider, local: false }, key));
  await assert.rejects(discoverBasalt(provider, ''));
  setPrivateLocal(true);
  await assert.rejects(discoverBasalt({ ...provider, baseUrl: 'http://192.168.1.2' }, key), /private local/i);
  assert.equal(requests, 0);
  assert.equal(basaltBase({ ...provider, baseUrl: 'http://localhost:1234' }), 'http://localhost:1234/v1');
});

test('no retries, redirect follow, raw provider errors or unverified outputs', async () => {
  let requests = 0;
  const send = (signal?: AbortSignal) => renderBasalt(provider, key, options, signal, models);
  for (const status of [302, 400, 401, 404, 415, 429, 503, 504]) {
    setNetTransport(async () => {
      requests++;
      return new Response('private error', { status, headers: { 'Retry-After': '5', location: 'https://example.org' } });
    });
    await assert.rejects(send(), (err: Error) => !err.message.includes('private error') && (status !== 429 || /5 seconds/.test(err.message)));
  }
  assert.equal(requests, 8);
  await assert.rejects(send(AbortSignal.abort()), /stop|cancel/i);
  assert.equal(requests, 8);
  for (const data of [{ model: 'unknown' }, { seed: -1 }, { data: [{ url: 'https://example.org' }] }, { data: [{ b64_json: 'YWJj' }] }]) {
    setNetTransport(async () => Response.json({ ...success, ...data }));
    await assert.rejects(send());
  }
  setNetTransport(async () => {
    throw new Error('private error');
  });
  await assert.rejects(send(), (err: Error) => !err.message.includes('private error'));
  setNetTransport(async () => Response.json(success));
  assert.equal((await send()).seed, 0);
});

test('loopback JSON transport sets body length and stops at redirects', async (t) => {
  const { createServer } = await import('node:http');

  let redirected = false,
    body = '',
    length = 0;
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/images/generations') {
      for await (const chunk of req) body += chunk;
      length = Number(req.headers['content-length']);
      res.writeHead(302, { location: '/other' });
    } else redirected = true;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
  });

  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  await assert.rejects(renderBasalt({ ...provider, baseUrl }, key, options, undefined, models), /address/);
  assert.equal(JSON.parse(body).prompt, options.prompt);
  assert.equal(length, Buffer.byteLength(body));
  assert.equal(redirected, false);
});

test('oriented PNG input keeps rotation but loses private camera information before submission', async () => {
  const { crc32 } = await import('node:zlib');
  const chunk = (name: string, bytes: Buffer) => {
    const result = Buffer.concat([Buffer.alloc(4), Buffer.from(name), bytes, Buffer.alloc(4)]);
    result.writeUInt32BE(bytes.length);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  };
  const original = encodePngRgba({ w: 4, h: 2, px: new Uint8Array(32).fill(255) });
  const insert = (extra: Buffer) => Buffer.concat([original.subarray(0, 33), extra, original.subarray(33)]);
  const exif = Buffer.from('49492a0008000000010012010300010000000600000000000000', 'hex');
  const image = insert(chunk('eXIf', Buffer.concat([exif, Buffer.from('private camera info')])));
  assert.deepEqual(validateBasaltImage(image), { width: 2, height: 4, mime: 'image/png' });
  assert.throws(() => validateBasaltImage(insert(chunk('acTL', Buffer.alloc(8)))));
  const oversized = Buffer.from(original);
  oversized.writeUInt32BE(16000001, 16);
  assert.throws(() => validateBasaltImage(oversized));
  setNetTransport(async (_, init) => {
    const sent = Buffer.from(JSON.parse(String(init?.body)).image, 'base64');
    assert.deepEqual(sent, insert(chunk('eXIf', exif)));
    return Response.json(success);
  });
  await renderBasalt(provider, key, { ...options, image }, undefined, models);
});

test('opaque grayscale masks must match the source and contain an edit', async () => {
  const pixels = new Uint8Array(256 * 256 * 4);
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
  const empty = encodePngRgba({ w: 256, h: 256, px: pixels });
  pixels[0] = 255;
  for (const mask of [picture(255, 128), picture(200), empty, encodePngRgba({ w: 256, h: 256, px: pixels })]) {
    await assert.rejects(renderBasalt(provider, key, { ...options, image: png, mask }, undefined, models), /mask/);
  }
});

test('explicit private reverse proxy prefix is retained and never guessed', () => {
  const baseUrl = 'https://node.example.test/art/v1';
  assert.equal(basaltBase({ ...provider, baseUrl }), baseUrl);
  for (const bad of ['/art/../v1', '/%2f/v1', '/art?token=secret'])
    assert.throws(() => basaltBase({ ...provider, baseUrl: 'https://node.example.test' + bad }));
});
