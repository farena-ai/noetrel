// T212 E (docs/AUDIO_VIDEO.md): the Audio and video place. Owner only (members get 403: 'av' is not a
// member route); never the demo (404). GPU work (clips, songs, stems, cloned voice, dubbing) answers
// { gpu } with the shared connect state when no GPU host is ready; FFmpeg work is capped here.
//   GET    /api/av                      { prefs, ffmpeg, jobs, langs, secondVoices }
//   PUT    /api/av/prefs                { minutes?, cores?, secondVoice?, burnCaptions? } → { prefs }
//   GET    /api/av/items                Library videos and sound files, newest first
//   POST   /api/av/upload?name=&kind=   raw video or sound body → { item }   (a screen recording, a clip)
//   GET    /api/av/file/:id             a Library video or sound file, inline (players)
//   GET    /api/av/jobs | /jobs/:id     POST /api/av/jobs/:id/cancel
//   POST   /api/av/clip                 { prompt, libraryId?, seconds? } → { job } | { gpu }     (A1, GPU)
//   POST   /api/av/edit                 EditAsk → { job }                                         (A1, FFmpeg)
//   POST   /api/av/tutorial             TutorialAsk → { job }                                     (A2, FFmpeg)
//   GET    /api/av/music                { caps, tracks }                                          (A3)
//   POST   /api/av/music/song           { mood, lyrics?, seconds?, engine?, title? } → { job } | { gpu }
//   POST   /api/av/music/:id/stems      → { job } | { gpu };  POST /api/av/music/:id/loop { bpm, bars, start? }
//   GET    /api/av/voice                { caps, samples, consent, sample }                         (A4)
//   POST   /api/av/voice/her            her sample from her own voice → { sample }
//   POST   /api/av/voice/owner?consent=1  raw recording of the owner's own voice → { sample }
//   DELETE /api/av/voice/:slot          forget a sample
//   POST   /api/av/voice/line           { slot, text, lang } → { job } | { gpu }
//   POST   /api/av/dub                  { videoId, langs, slot, bed? } → { job } | { gpu }
//   POST   /api/av/podcast              { source, libraryIds?, text?, minutes?, title? } → { job }  (A5)
import { createReadStream, statSync } from 'node:fs';
import { parseRange } from '../alive-serve.ts';
import type { AppContext } from '../chat.ts';
import { HttpError, readJson, readRaw, send, SECURITY_HEADERS } from '../http.ts';
import { en, trOwner } from '../i18n.ts';
import { mediaFor, type MediaJob } from '../media-studio.ts';
import { herVoice } from '../persona-style.ts';
import { ToolError } from '../tools/types.ts';
import { ComfyAvError } from '../av/comfy.ts';
import { avJob, avJobs, avPrefs, AvError, cancelAvJob, keepResult, setAvPrefs, type AvJob } from '../av/core.ts';
import { avTools } from '../av/ffmpeg.ts';
import { musicFor } from '../av/music.ts';
import { startPodcast } from '../av/podcast.ts';
import { startEdit, startTutorial, startClip } from '../av/studio.ts';
import { APP_LANGS, CONSENT_TEXT, SAMPLE_TEXT, voiceFor } from '../av/voice.ts';
import { NEXT, type RouteCtx, type RouteHandler } from './context.ts';

const MAX_UPLOAD = 100 * 1024 * 1024;

const CLIP_STEPS: Record<MediaJob['phase'], string> = {
  queued: 'Waiting for its turn on the GPU…',
  sending: 'Sending it to ComfyUI…',
  waiting: 'Waiting for ComfyUI…',
  working: 'Working…',
  saving: 'Saving it to the Library…',
};

/** Clips share the media studio's own job IDs and cancellation. */
function clipAsAv(job: MediaJob): AvJob {
  return {
    id: job.id,
    kind: 'clip',
    label: job.prompt?.slice(0, 160) || 'Clip',
    status: job.status,
    step: CLIP_STEPS[job.phase],
    made: job.libraryId === undefined ? [] : [job.libraryId],
    startedAt: job.startedAt,
    ...(job.endedAt === undefined ? {} : { endedAt: job.endedAt }),
    ...(job.error === undefined ? {} : { error: job.error }),
  };
}

function allAvJobs(app: AppContext): AvJob[] {
  const clips = mediaFor(app)?.jobs().filter((job) => job.kind === 'video').map(clipAsAv) ?? [];
  return [...avJobs(app), ...clips].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function clipJob(app: AppContext, id: string, cancel = false): AvJob | undefined {
  const media = mediaFor(app);
  const job = media?.job(id);
  if (!media || job?.kind !== 'video') return undefined;
  return clipAsAv(cancel ? media.cancel(id) ?? job : job);
}

/** The file type of a Library video or sound file, from its first bytes. */
export function mediaType(b: Buffer): string | undefined {
  const h = b.subarray(0, 16).toString('latin1');
  if (h.slice(4, 8) === 'ftyp') return /M4A/.test(h.slice(8, 12)) ? 'audio/mp4' : 'video/mp4';
  if (b.length > 4 && b.readUInt32BE(0) === 0x1a45dfa3) return 'video/webm';
  if (h.startsWith('RIFF') && h.slice(8, 12) === 'WAVE') return 'audio/wav';
  if (h.startsWith('RIFF') && h.slice(8, 12) === 'WEBP') return 'image/webp';
  if (h.startsWith('fLaC')) return 'audio/flac';
  if (h.startsWith('OggS')) return 'audio/ogg';
  if (h.startsWith('ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (h.startsWith('GIF8')) return 'image/gif';
  return undefined;
}

function isAnimatedWebp(head: Buffer | undefined): boolean {
  // The first VP8X payload byte contains the feature flags. Bit 1 marks animation.
  return Boolean(head && head.length >= 30 && mediaType(head) === 'image/webp' &&
    head.toString('ascii', 12, 16) === 'VP8X' && head.readUInt32LE(16) === 10 && (head[20] & 2));
}

export function createAvRoutes(ctx: RouteCtx): RouteHandler {
  const { app } = ctx;
  const T = (s: string) => trOwner(s, app.settings.get());
  return async (req, res, method, parts) => {
    const [a, b, c, d] = parts;
    if (a !== 'av') return NEXT;
    if (ctx.opts.demo) {
      if (method !== 'GET') await readRaw(req, MAX_UPLOAD).catch(() => undefined);
      throw new HttpError(404, 'Not found');
    }
    if (app.member) throw new HttpError(403, 'Only the owner of this server can use this.');
    const wrap = async <R>(f: () => Promise<R> | R): Promise<R> => {
      try {
        return await f();
      } catch (err) {
        if (err instanceof AvError) throw new HttpError(err.status, T(err.message));
        if (err instanceof ToolError || err instanceof ComfyAvError) throw new HttpError(400, T(err.message));
        throw err;
      }
    };
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    const body = async () => (method === 'GET' ? {} : ((await readJson(req)) as Record<string, unknown>));
    const id = (v: unknown) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : 0);

    if (!b && method === 'GET') {
      const her = herVoice(app);
      return send(res, 200, { prefs: avPrefs(app), ffmpeg: Boolean(avTools.ffmpeg()), jobs: allAvJobs(app), langs: APP_LANGS, secondVoices: (app.voice?.voices() ?? []).filter((v) => v.id !== her.local), herEngine: her.tts });
    }
    if (b === 'prefs' && !c && method === 'PUT') return send(res, 200, { prefs: await wrap(async () => setAvPrefs(app, await body())) });
    if (b === 'items' && !c && method === 'GET' && q.get('docs') === '1') {
      // Two-voice audio reads documents whose text has been read (not pictures, videos or sound).
      const docs = (app.library?.list() ?? [])
        .filter((x) => x.status === 'ready' && !['image', 'video', 'audio'].includes(x.kind ?? '') && !/\.(png|jpe?g|webp|gif|mp4|webm|mov|wav|mp3|flac|ogg|m4a)$/i.test(x.name))
        .slice(0, 150)
        .map((x) => ({ id: x.id, name: x.title || x.name, addedAt: x.addedAt }));
      return send(res, 200, { docs });
    }
    if (b === 'items' && !c && method === 'GET') {
      const lib = app.library;
      const items = (lib?.list() ?? [])
        .filter((x) => x.status !== 'failed' && (x.kind === 'video' || x.kind === 'audio' || /\.(mp4|webm|mov|wav|mp3|flac|ogg|m4a)$/i.test(x.name)))
        .slice(0, 150)
        .map((x) => {
          const kind = x.kind === 'audio' || /\.(wav|mp3|flac|ogg|m4a)$/i.test(x.name) ? 'audio' : 'video';
          const animatedImage = x.kind === 'video' && /\.webp$/i.test(x.name) && isAnimatedWebp(lib?.head(x, 30));
          return { id: x.id, name: x.title || x.name, fileName: x.name, kind, addedAt: x.addedAt, collection: x.collection, ...(animatedImage ? { animatedImage } : {}) };
        });
      return send(res, 200, { items });
    }
    if (b === 'upload' && !c && method === 'POST') {
      const chat = q.get('kind') === 'chat';
      const bytes = await readRaw(req, chat ? 20 * 1024 * 1024 : MAX_UPLOAD);
      const type = mediaType(bytes);
      if (!bytes.length || !type || type.startsWith('image/') || (chat && !type.startsWith('video/'))) throw new HttpError(400, T(en('That is not a video or sound file this app knows (MP4, WebM, WAV, MP3, OGG or FLAC).')));
      const ext = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'audio/wav': 'wav', 'audio/flac': 'flac', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a' }[type]!;
      const name = String(q.get('name') ?? '').replace(/\.\w{2,5}$/, '').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || (q.get('kind') === 'recording' ? 'Screen recording' : 'Upload');
      const libId = await wrap(() => keepResult(app, { name: `${name}.${ext}`, bytes, kind: type.startsWith('audio/') ? 'audio' : 'video', text: q.get('kind') === 'recording' ? `Screen recording: ${name}` : name }));
      return send(res, 200, { item: { id: libId, name, kind: type.startsWith('audio/') ? 'audio' : 'video' } });
    }
    if (b === 'file' && id(c) && !d && method === 'GET') {
      const lib = app.library;
      const doc = lib?.get(id(c));
      const path = lib && doc ? lib.filePath(doc) : undefined;
      if (!lib || !doc || !path) throw new HttpError(404, 'Not found');
      const size = statSync(path, { throwIfNoEntry: false })?.size;
      const head = lib.head(doc, 16);
      const type = head ? mediaType(head) : undefined;
      if (!size || !type) throw new HttpError(404, 'Not found');
      const headers = { ...SECURITY_HEADERS, 'content-type': type, 'accept-ranges': 'bytes', 'content-security-policy': "default-src 'none'; sandbox", 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' };
      // These private files don't have validators. An If-Range request must get the whole file.
      const range = req.headers['if-range'] ? undefined : parseRange(req.headers.range, size);
      if (range === 'unsatisfiable') {
        res.writeHead(416, { ...headers, 'content-range': `bytes */${size}`, 'content-length': 0 });
        return void res.end();
      }
      if (range) res.writeHead(206, { ...headers, 'content-range': `bytes ${range.start}-${range.end}/${size}`, 'content-length': range.end - range.start + 1 });
      else res.writeHead(200, { ...headers, 'content-length': size });
      return void createReadStream(path, range).on('error', () => res.destroy()).pipe(res);
    }
    if (b === 'jobs' && !c && method === 'GET') return send(res, 200, { jobs: allAvJobs(app) });
    if (b === 'jobs' && c && !d && method === 'GET') {
      const j = avJob(app, c) ?? clipJob(app, c);
      if (!j) throw new HttpError(404, 'Not found');
      return send(res, 200, { job: j });
    }
    if (b === 'jobs' && c && d === 'cancel' && method === 'POST') {
      await readJson(req).catch(() => undefined);
      const j = cancelAvJob(app, c) ?? clipJob(app, c, true);
      if (!j) throw new HttpError(404, 'Not found');
      return send(res, 200, { job: j });
    }
    // ---- A1, A2
    if (b === 'clip' && !c && method === 'POST') {
      const x = await body();
      return send(res, 200, await wrap(() => startClip(app, { prompt: String(x.prompt ?? ''), libraryId: id(x.libraryId) || undefined, seconds: Number(x.seconds) || undefined })));
    }
    if (b === 'edit' && !c && method === 'POST') {
      const x = await body();
      return send(res, 200, { job: await wrap(() => startEdit(app, x as never)) });
    }
    if (b === 'tutorial' && !c && method === 'POST') {
      const x = await body();
      return send(res, 200, { job: await wrap(() => startTutorial(app, x as never)) });
    }
    // ---- A3
    if (b === 'music') {
      const m = musicFor(app)!;
      if (!c && method === 'GET') return send(res, 200, { caps: await m.caps(), tracks: m.tracks() });
      if (c === 'song' && !d && method === 'POST') {
        const x = await body();
        return send(res, 200, await wrap(() => m.startSong({ mood: String(x.mood ?? ''), lyrics: String(x.lyrics ?? ''), seconds: Number(x.seconds) || undefined, ...(x.engine === 'ace' || x.engine === 'yue' ? { engine: x.engine } : {}), title: String(x.title ?? '') })));
      }
      if (id(c) && d === 'stems' && method === 'POST') {
        await readJson(req).catch(() => undefined);
        return send(res, 200, await wrap(() => m.startStems(id(c))));
      }
      if (id(c) && d === 'loop' && method === 'POST') {
        const x = await body();
        return send(res, 200, { job: await wrap(() => m.startLoop(id(c), { bpm: Number(x.bpm), bars: Number(x.bars), start: Number(x.start) || 0 })) });
      }
    }
    // ---- A4
    if (b === 'voice') {
      const v = voiceFor(app)!;
      if (!c && method === 'GET') return send(res, 200, { caps: await v.caps(), samples: v.samples(), consent: CONSENT_TEXT, sample: SAMPLE_TEXT });
      if (c === 'her' && !d && method === 'POST') {
        await readJson(req).catch(() => undefined);
        return send(res, 200, { sample: await wrap(() => v.makeHerSample()) });
      }
      if (c === 'owner' && !d && method === 'POST') {
        const bytes = await readRaw(req, 26 * 1024 * 1024);
        return send(res, 200, { sample: await wrap(() => v.setOwnerSample(bytes, { consent: q.get('consent') === '1', said: q.get('said') ?? undefined })) });
      }
      if ((c === 'her' || c === 'owner') && !d && method === 'DELETE') return send(res, 200, { ok: await wrap(() => v.forget(c)) });
      if (c === 'line' && !d && method === 'POST') {
        const x = await body();
        return send(res, 200, await wrap(() => v.startLine({ slot: x.slot === 'owner' ? 'owner' : 'her', text: String(x.text ?? ''), lang: String(x.lang ?? 'en') })));
      }
    }
    if (b === 'dub' && !c && method === 'POST') {
      const x = await body();
      const v = voiceFor(app)!;
      return send(res, 200, await wrap(() => v.startDub({ videoId: id(x.videoId), langs: Array.isArray(x.langs) ? x.langs.map(String) : [], slot: x.slot === 'owner' ? 'owner' : 'her', ...(x.bed !== undefined ? { bed: Number(x.bed) } : {}) })));
    }
    // ---- A5
    if (b === 'podcast' && !c && method === 'POST') {
      const x = await body();
      const source = ['docs', 'week', 'briefing', 'text'].includes(String(x.source)) ? (String(x.source) as never) : 'text';
      return send(res, 200, { job: await wrap(() => startPodcast(app, { source, libraryIds: Array.isArray(x.libraryIds) ? x.libraryIds.map(Number) : [], text: String(x.text ?? ''), minutes: Number(x.minutes) || 5, title: String(x.title ?? '') })) });
    }
    throw new HttpError(404, 'Not found');
  };
}
