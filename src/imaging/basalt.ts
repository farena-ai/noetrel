// Basalt's native image API. Only the trusted caller resolves media IDs and opens the vault.
import { decodePng } from '../app-icon.ts';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { crc32, inflateSync } from 'node:zlib';
import { measure } from '../documents/images.ts';
import { stripImageMeta } from '../image-meta.ts';
import { isLanHost, isLoopbackHost, isPrivateLocalError, outboundAllowed, pinnedFetch } from '../net-guard.ts';
import type { ProviderConfig } from '../providers/types.ts';
import { ToolError } from '../tools/types.ts';

export interface BasaltModel {
  id: string;
  family: string;
  loras: string[];
  sampler: string;
  steps: number;
  cfg: number;
  edit: boolean;
  references: boolean;
  default: boolean;
}

export interface BasaltOptions {
  model: string;
  prompt: string;
  size: string;
  image?: Buffer;
  references?: Buffer[];
  /** Already aligned grayscale PNG. White edits, black protects. */
  mask?: Buffer;
  negativePrompt?: string;
  seed?: number;
  steps?: number;
  cfg?: number;
  sampler?: string;
  strength?: number;
  expand?: boolean;
  loras?: Record<string, number>;
  upscale?: number;
}

const samplers = ['euler', 'euler_a', 'lcm', 'dpm++2m', 'heun'];
const privateMessage = 'Private local mode only allows Basalt on this computer.';
const invalidImage = 'Use a valid, still PNG, JPEG or WebP image up to 16 megapixels.';
const invalidResponse = 'Basalt returned an invalid image response. Check the provider version and settings.';

function ensure(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ToolError(message);
}

function privateAddress(host: string) {
  return isLoopbackHost(host) || (isLanHost(host) && (!host.includes(':') || /^f[cd][0-9a-f]{2}:/i.test(host)));
}

export function basaltBase(config: ProviderConfig): string {
  const message = 'Set the local Basalt provider address to a private HTTP or HTTPS server, optionally ending in /v1.';
  ensure(config.local === true && typeof config.baseUrl === 'string', message);
  let url: URL;
  try {
    url = new URL(config.baseUrl);
  } catch {
    throw new ToolError(message);
  }
  ensure(
    ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !/[?#\\]/.test(config.baseUrl) &&
      /^\/(?:(?:[A-Za-z0-9_-]{1,64}\/){0,4}v1\/?)?$/.test(url.pathname) &&
      !/(?:\/\.{1,2}\/|%)/.test(config.baseUrl),
    message,
  );
  const host = url.hostname.replace(/^\[|\]$/g, '');
  ensure(!isIP(host) || privateAddress(host), message);
  return url.origin + (url.pathname === '/' ? '/v1' : url.pathname.replace(/\/$/, ''));
}

function failure(res: Response, discovery: boolean) {
  const reasons: Record<number, string> = {
    400: 'Basalt rejected the image or settings.',
    401: 'Basalt authentication failed. Check the saved API key.',
    403: 'This key cannot access Basalt images.',
    404: discovery
      ? 'Check the Basalt base URL and enable image support on that server.'
      : 'The selected Basalt model or image endpoint is unavailable.',
    413: 'The Basalt image request is too large.',
    415: 'This server does not support Basalt JSON image requests.',
    429: 'The Basalt image queue is full.',
    503: 'The Basalt worker is unavailable. Check GPU memory and model availability.',
    504: 'Basalt exceeded its image deadline.',
  };
  const retry = res.headers.get('retry-after');
  const wait = retry && (/^\d+$/.test(retry) ? Number(retry) : Math.ceil((Date.parse(retry) - Date.now()) / 1000));
  const delay = typeof wait === 'number' && wait > 0 && Number.isSafeInteger(wait) ? ' Try again in ' + wait + ' seconds.' : '';
  return new ToolError((reasons[res.status] ?? 'Basalt did not accept the request. Check the server address and version.') + delay);
}

async function request(config: ProviderConfig, key: string, path: string, signal?: AbortSignal, body?: string) {
  const url = new URL(basaltBase(config) + path);
  ensure(typeof key === 'string' && /^[\x21-\x7e]+$/.test(key), 'Save a valid Basalt API key before connecting.');
  ensure(outboundAllowed(url), privateMessage);
  const timeout = AbortSignal.timeout(body ? 210_000 : 15_000);
  const stop = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  try {
    stop.throwIfAborted();
    // Reject mixed answers and pin the approved address for the socket, including private DNS names.
    const addresses =
      isLoopbackHost(host) && !isIP(host) ? ['127.0.0.1'] : isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
    ensure(addresses.length && addresses.every(privateAddress), 'Basalt needs a private network address.');
    stop.throwIfAborted();
    const res = await pinnedFetch(url, addresses[0], {
      method: body ? 'POST' : 'GET',
      redirect: 'manual',
      body,
      signal: stop,
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'application/json' },
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw failure(res, !body);
    }
    ensure(res.body, invalidResponse);
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > (body ? 36_000_000 : 2_000_000)) {
        void reader.cancel().catch(() => {});
        throw new ToolError('Basalt returned too much data.');
      }
      chunks.push(value);
    }
    stop.throwIfAborted();
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new ToolError('Expected Basalt JSON. Check the base URL and server version.');
    }
  } catch (err) {
    if (signal?.aborted) throw new ToolError('Stopped waiting for Basalt. A submitted image may still finish on the server.');
    if (timeout.aborted || (err as Error)?.name === 'TimeoutError') throw new ToolError('Basalt timed out. Check the server before retrying.');
    if (isPrivateLocalError(err)) throw new ToolError(privateMessage);
    if (err instanceof ToolError) throw err;
    throw new ToolError(
      'Cannot reach Basalt. Check that the server or private connector is running.' +
        (isLoopbackHost(host) ? ' Localhost means the machine running this app server.' : ''),
    );
  }
}

function inRange(n: unknown, min: number, max: number, integer = false): n is number {
  return typeof n === 'number' && n >= min && n <= max && (!integer || Number.isInteger(n));
}

function alias(name: unknown): name is string {
  return typeof name === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(name) && !Object.hasOwn(Object.prototype, name);
}

export async function discoverBasaltInfo(config: ProviderConfig, key: string, signal?: AbortSignal) {
  const list = await request(config, key, '/models', signal);
  ensure(Array.isArray(list?.data), 'Expected Basalt model discovery. Check the base URL.');
  const info = await request(config, key, '/images/status', signal);
  ensure(info?.models && typeof info.models === 'object' && !Array.isArray(info.models), 'This server lacks compatible Basalt image support.');
  const models: BasaltModel[] = [];
  for (const row of list.data) {
    const id = row?.id;
    if (!alias(id) || row?.capabilities?.image_generation !== true || !Object.hasOwn(info.models, id)) continue;
    const m = info.models[id];
    if (!alias(m?.family) || !Array.isArray(m.loras) || !samplers.includes(m.sampler) || !inRange(m.steps, 1, 40, true) || !inRange(m.cfg, 0, 20))
      continue;
    models.push({
      id,
      family: m.family,
      loras: m.loras.filter(alias),
      sampler: m.sampler,
      steps: m.steps,
      cfg: m.cfg,
      edit: row.capabilities.image_edit === true,
      references: m.family === 'flux',
      default: id === info.default,
    });
  }
  ensure(models.length, 'No compatible image models found. Check the Basalt image configuration.');
  // Engine-wide status is never attributed to an individual job.
  return {
    models,
    phase: alias(info.phase) ? info.phase : undefined,
    device: alias(info.device) ? info.device : undefined,
    queued: inRange(info.queued, 0, 1_000_000, true) ? info.queued : undefined,
  };
}

export async function discoverBasalt(config: ProviderConfig, key: string, signal?: AbortSignal): Promise<BasaltModel[]> {
  return (await discoverBasaltInfo(config, key, signal)).models;
}

export function validateBasaltSize(size: string): void {
  const message = 'Use dimensions from 256 to 1536 in steps of 64, at most 2:1 and 1,572,864 pixels.';
  ensure(typeof size === 'string' && /^[1-9]\d{2,3}x[1-9]\d{2,3}$/.test(size), message);
  const [w, h] = size.split('x').map(Number);
  ensure(
    w % 64 === 0 && h % 64 === 0 && Math.min(w, h) >= 256 && Math.max(w, h) <= 1536 && w * h <= 1_572_864 && Math.max(w, h) <= 2 * Math.min(w, h),
    message,
  );
}

// Retain only the orientation field so the worker's EXIF transpose still agrees with browser masks.
function orientation(data: Buffer): number {
  const t = data.toString('latin1', 0, 6) === 'Exif\0\0' ? data.subarray(6) : data;
  if (t.length < 10) return 1;
  const little = t.readUInt16BE() === 0x4949;
  const short = (at: number) => (little ? t.readUInt16LE(at) : t.readUInt16BE(at));
  const long = (at: number) => (little ? t.readUInt32LE(at) : t.readUInt32BE(at));
  if (short(2) !== 42) return 1;
  const table = long(4);
  if (table + 2 > t.length) return 1;
  for (let i = 0; i < short(table); i++) {
    const at = table + 2 + i * 12;
    if (at + 12 > t.length) break;
    if (short(at) === 274 && short(at + 2) === 3 && long(at + 4) === 1 && inRange(short(at + 8), 1, 8)) return short(at + 8);
  }
  return 1;
}

function orient(bytes: Buffer, mime: string, rotation: number) {
  if (rotation === 1) return bytes;
  const tiff = Buffer.from('49492a0008000000010012010300010000000100000000000000', 'hex');
  tiff[18] = rotation;
  if (mime === 'image/jpeg') {
    return Buffer.concat([bytes.subarray(0, 2), Buffer.from('ffe10022457869660000', 'hex'), tiff, bytes.subarray(2)]);
  }
  if (mime === 'image/png') {
    const exif = Buffer.concat([Buffer.from('0000001a65584966', 'hex'), tiff, Buffer.alloc(4)]);
    exif.writeUInt32BE(crc32(exif.subarray(4, -4)), exif.length - 4);
    return Buffer.concat([bytes.subarray(0, 33), exif, bytes.subarray(33)]);
  }
  ensure(bytes.toString('latin1', 12, 16) === 'VP8X', invalidImage);
  const out = Buffer.concat([bytes, Buffer.from('455849461a000000', 'hex'), tiff]);
  out[20] |= 8;
  out.writeUInt32LE(out.length - 8, 4);
  return out;
}

function inspectPng(b: Buffer, width: number, height: number) {
  ensure(b.length >= 57 && b.readUInt32BE(8) === 13 && b.toString('latin1', 12, 16) === 'IHDR', invalidImage);
  const channels = [1, 0, 3, 1, 2, 0, 4][b[25]];
  ensure(channels && [1, 2, 4, 8, 16].includes(b[24]) && !b[26] && !b[27] && b[28] <= 1, invalidImage);
  const data: Buffer[] = [];
  ensure(b[25] === 0 || (b[25] === 3 && b[24] !== 16) || (b[25] !== 3 && b[24] >= 8), invalidImage);
  let palette = false;
  let rotation = 1,
    end = false;
  for (let at = 8, count = 0; at + 12 <= b.length && count++ < 16384; ) {
    const next = at + 12 + b.readUInt32BE(at);
    const type = b.toString('latin1', at + 4, at + 8);
    ensure(
      next <= b.length &&
        type !== 'acTL' &&
        type !== 'fdAT' &&
        (at === 8 || type !== 'IHDR') &&
        b.readUInt32BE(next - 4) === crc32(b.subarray(at + 4, next - 4)),
      invalidImage,
    );
    const chunk = b.subarray(at + 8, next - 4);
    if (type === 'PLTE') {
      ensure(!palette && !data.length && chunk.length && chunk.length % 3 === 0 && chunk.length <= 768, invalidImage);
      palette = true;
    }
    if (type === 'eXIf') rotation = orientation(chunk);
    if (type === 'IDAT') data.push(chunk);
    if (type === 'IEND') {
      end = !chunk.length && next === b.length;
      break;
    }
    at = next;
  }
  ensure(end && data.length && (b[25] !== 3 || palette), invalidImage);
  // Compute the exact decompressed row budget, including filter bytes and Adam7 passes.
  const passes = b[28]
    ? [
        [0, 0, 8, 8],
        [4, 0, 8, 8],
        [0, 4, 4, 8],
        [2, 0, 4, 4],
        [0, 2, 2, 4],
        [1, 0, 2, 2],
        [0, 1, 1, 2],
      ]
    : [[0, 0, 1, 1]];
  const rows = passes.map(([x, y, dx, dy]) => {
    const cols = Math.ceil((width - x) / dx);
    return { stride: 1 + Math.ceil((cols * channels * b[24]) / 8), count: cols > 0 ? Math.ceil((height - y) / dy) : 0 };
  });
  const limit = rows.reduce((n, row) => n + row.stride * row.count, 0);
  const raw = inflateSync(Buffer.concat(data), { maxOutputLength: limit });
  ensure(raw.length === limit, invalidImage);
  let offset = 0;
  for (const { stride, count } of rows) {
    for (let i = 0; i < count; i++, offset += stride) ensure(raw[offset] < 5, invalidImage);
  }
  return rotation;
}

function inspectWebp(b: Buffer, width: number, height: number) {
  ensure(b.readUInt32LE(4) + 8 === b.length, invalidImage);
  let rotation = 1,
    frames = 0,
    at = 12;
  for (let count = 0; at + 8 <= b.length && count++ < 16384; ) {
    const type = b.toString('latin1', at, at + 4);
    const len = b.readUInt32LE(at + 4);
    const start = at + 8;
    at = start + len + (len & 1);
    ensure(at <= b.length && type !== 'ANIM' && type !== 'ANMF', invalidImage);
    if (type === 'VP8X') ensure(start === 20 && len === 10 && !(b[start] & 2), invalidImage);
    if (type === 'EXIF') rotation = orientation(b.subarray(start, start + len));
    if (type === 'VP8 ') {
      ensure(
        len > 10 &&
          b.readUIntBE(start + 3, 3) === 0x9d012a &&
          (b.readUInt16LE(start + 6) & 0x3fff) === width &&
          (b.readUInt16LE(start + 8) & 0x3fff) === height,
        invalidImage,
      );
      frames++;
    }
    if (type === 'VP8L') {
      const bits = b.readUInt32LE(start + 1);
      ensure(len > 5 && b[start] === 47 && (bits & 0x3fff) + 1 === width && ((bits >> 14) & 0x3fff) + 1 === height, invalidImage);
      frames++;
    }
  }
  ensure(at === b.length && frames === 1, invalidImage);
  return rotation;
}

function inspectJpeg(b: Buffer) {
  ensure(b.readUInt16BE(b.length - 2) === 0xffd9, invalidImage);
  let rotation = 1;
  for (let at = 2, count = 0; at + 4 <= b.length && count++ < 16384; ) {
    const marker = b[at + 1],
      next = at + 2 + b.readUInt16BE(at + 2);
    ensure(b[at] === 0xff && next >= at + 4 && next <= b.length, invalidImage);
    if (marker === 0xe1 && b.toString('latin1', at + 4, at + 10) === 'Exif\0\0') rotation = orientation(b.subarray(at + 4, next));
    if (marker === 0xda && next < b.length - 2) return rotation;
    at = next;
  }
  throw new ToolError(invalidImage);
}

function picture(bytes: Buffer, output = false) {
  ensure(Buffer.isBuffer(bytes) && bytes.length <= (output ? 26_000_000 : 6_000_000), 'Each Basalt input must be an image no larger than 6 MB.');
  try {
    const image = measure(bytes);
    ensure(image && image.width && image.height && image.width * image.height <= 16_000_000, invalidImage);
    const { width, height, mime } = image;
    ensure(!output || mime === 'image/png', invalidImage);
    const rotation =
      mime === 'image/png'
        ? inspectPng(bytes, width, height)
        : mime === 'image/webp'
          ? inspectWebp(bytes, width, height)
          : mime === 'image/jpeg'
            ? inspectJpeg(bytes)
            : 0;
    ensure(rotation, invalidImage);
    const clean = stripImageMeta(mime, bytes);
    ensure(clean, invalidImage);
    return { bytes: orient(clean, mime, rotation), mime, width: rotation >= 5 ? height : width, height: rotation >= 5 ? width : height };
  } catch {
    throw new ToolError(output ? invalidResponse : invalidImage);
  }
}

export function validateBasaltImage(bytes: Buffer) {
  const { width, height, mime } = picture(bytes);
  return { width, height, mime };
}

function payload(o: BasaltOptions, model: BasaltModel) {
  validateBasaltSize(o.size);
  ensure(
    typeof o.prompt === 'string' && o.prompt.trim() && !o.prompt.includes('\0') && [...o.prompt].length <= 4000,
    'Use a Basalt prompt between 1 and 4,000 characters.',
  );
  ensure(
    o.negativePrompt === undefined ||
      (typeof o.negativePrompt === 'string' && !o.negativePrompt.includes('\0') && [...o.negativePrompt].length <= 2000),
    'Use up to 2,000 characters for the negative prompt.',
  );
  ensure(o.steps === undefined || inRange(o.steps, 1, 40, true), 'Use 1 to 40 whole steps.');
  ensure(o.cfg === undefined || inRange(o.cfg, 0, 20), 'Use guidance from 0 to 20.');
  ensure(o.seed === undefined || inRange(o.seed, 0, 2147483647, true), 'Use a whole seed from 0 to 2147483647.');
  ensure(o.upscale === undefined || inRange(o.upscale, 1, 2, true), 'Choose 1× or 2× output.');
  ensure(o.sampler === undefined || samplers.includes(o.sampler), 'Choose a supported Basalt sampler.');
  ensure(o.expand === undefined || typeof o.expand === 'boolean', 'Choose whether to expand the original.');
  ensure(o.image === undefined || model.edit, 'Choose a Basalt model that supports edits.');
  ensure(o.image !== undefined || (!o.expand && o.mask === undefined && o.strength === undefined), 'Select the original image first.');
  ensure(o.mask === undefined || !o.expand, 'Choose a mask or expansion, one at a time.');
  ensure(
    o.strength === undefined || (model.family !== 'flux' && inRange(o.strength, 0.05, 1)),
    'Editing strength is available on SD models from 0.05 to 1.',
  );
  ensure(
    o.references === undefined || (Array.isArray(o.references) && o.references.length <= 2 && (!o.references.length || model.references)),
    'Select a reference-capable Basalt model and up to two reference photos.',
  );
  let loras: Record<string, number> | undefined;
  if (o.loras !== undefined) {
    ensure(
      o.loras && typeof o.loras === 'object' && !Array.isArray(o.loras) && [Object.prototype, null].includes(Object.getPrototypeOf(o.loras)),
      'Choose configured Basalt LoRAs.',
    );
    const entries = Object.entries(o.loras);
    ensure(
      entries.length <= 3 && entries.every(([name, weight]) => model.loras.includes(name) && inRange(weight, -2, 2)),
      'Choose up to three LoRAs configured on this model, with weights from −2 to 2.',
    );
    loras = Object.fromEntries(entries);
  }
  const source = o.image === undefined ? undefined : picture(o.image);
  const mask = o.mask === undefined ? undefined : picture(o.mask);
  if (mask && o.mask) {
    const reason = 'Paint a nonempty, opaque grayscale PNG mask aligned with the original photo.';
    ensure(mask.mime === 'image/png' && mask.width === source?.width && mask.height === source?.height, reason);
    for (let at = 8; at + 12 <= o.mask.length; at += 12 + o.mask.readUInt32BE(at)) {
      ensure(!['tRNS', 'eXIf'].includes(o.mask.toString('latin1', at + 4, at + 8)), reason);
    }
    const pixels = decodePng(o.mask)?.px;
    ensure(pixels, reason);
    let painted = false;
    for (let i = 0; i < pixels.length; i += 4) {
      ensure(pixels[i] === pixels[i + 1] && pixels[i] === pixels[i + 2] && pixels[i + 3] === 255, reason);
      if (pixels[i]) painted = true;
    }
    ensure(painted, reason);
  }
  const body = JSON.stringify({
    model: model.id,
    prompt: o.prompt,
    size: o.size,
    response_format: 'b64_json',
    n: 1,
    seed: o.seed,
    steps: o.steps,
    sampler: o.sampler,
    cfg_scale: o.cfg,
    negative_prompt: o.negativePrompt,
    upscale: o.upscale,
    loras,
    image: source?.bytes.toString('base64'),
    mask: mask?.bytes.toString('base64'),
    expand: source ? o.expand : undefined,
    strength: o.strength,
    references: o.references && Array.from(o.references, (ref) => picture(ref).bytes.toString('base64')),
  });
  ensure(Buffer.byteLength(body) <= (source ? 32_500_000 : 16_200_000), 'Reduce the size of the Basalt images.');
  return body;
}

/** Pass only freshly discovered models from this same authorized provider. Never retry uncertain submissions. */
export async function renderBasalt(
  config: ProviderConfig,
  key: string,
  options: BasaltOptions,
  signal?: AbortSignal,
  knownModels?: readonly BasaltModel[],
) {
  const models = knownModels ?? (await discoverBasalt(config, key, signal));
  const model = models.find((m) => m.id === options.model);
  ensure(model, 'Choose an available Basalt image model.');
  const body = payload(options, model);
  const reply = await request(config, key, options.image ? '/images/edits' : '/images/generations', signal, body);
  const encoded = reply?.data?.[0]?.b64_json;
  ensure(
    reply?.model === model.id &&
      inRange(reply.seed, 0, 2147483647, true) &&
      alias(reply.backend) &&
      typeof reply.native_size === 'string' &&
      Array.isArray(reply.data) &&
      reply.data.length === 1 &&
      typeof encoded === 'string' &&
      encoded.length <= 34_666_668,
    invalidResponse,
  );
  validateBasaltSize(reply.native_size);
  const bytes = Buffer.from(encoded, 'base64');
  ensure(bytes.toString('base64') === encoded, invalidResponse);
  const image = picture(bytes, true);
  const [w, h] = options.size.split('x').map((n) => Number(n) * (options.upscale ?? 1));
  ensure(image.width === w && image.height === h, invalidResponse);
  return { bytes: image.bytes, model: model.id, seed: Number(reply.seed), nativeSize: String(reply.native_size), backend: String(reply.backend) };
}
