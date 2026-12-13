import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findFfmpeg } from '../alive-manifest.ts';
import { MAX_IMAGE_BYTES, sniffImage } from '../uploads.ts';

export type VideoRun = (bin: string, args: string[]) => Promise<{ code: number; stderr: string }>;
export const videoTools: { ffmpeg: () => string | undefined; run: VideoRun } = {
  ffmpeg: () => findFfmpeg(),
  run: (bin, args) =>
    new Promise((resolve) => {
      execFile(bin, args, { timeout: 30_000, windowsHide: true, shell: false, maxBuffer: 4 << 20 }, (err, _out, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stderr: String(stderr ?? '') }));
    }),
};

// Restrict untrusted containers to self-contained formats. In particular, never open
// playlists, concat scripts, URL protocols or a user-supplied input path.
const formats = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,asf,mpeg,mpegts,ogg,mp3,wav,aac,flac,aiff,amr,opus,png_pipe,jpeg_pipe,webp_pipe,gif,bmp_pipe,tiff_pipe';
export function input(src: string): string[] {
  return ['-nostdin', '-protocol_whitelist', 'file', '-format_whitelist', formats, '-max_alloc', '134217728', '-threads', '2', '-i', src];
}

export function scaled(max: number): string {
  return `scale=w='min(${max},iw)':h='min(${max},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
}

export function outputBytes(path: string): Buffer | undefined {
  if (!existsSync(path)) return;
  const size = statSync(path).size;
  if (size > 0 && size <= MAX_IMAGE_BYTES) return readFileSync(path);
}

/** Convert a still to a bounded JPEG or cut two overlapping views for small type. */
export async function renderStill(bytes: Buffer, split = false): Promise<Buffer[]> {
  const bin = videoTools.ffmpeg();
  if (!bin) return [];
  const dir = mkdtempSync(join(tmpdir(), 'noetrel-picture-'));
  try {
    const src = join(dir, 'picture');
    writeFileSync(src, bytes, { mode: 0o600 });
    const result: Buffer[] = [];
    for (let i = 0; i < (split ? 2 : 1); i++) {
      const crop = split ? `crop=w='if(gt(iw,ih),iw*0.56,iw)':h='if(gt(iw,ih),ih,ih*0.56)':x=(iw-ow)*${i}:y=(ih-oh)*${i},` : '';
      const out = join(dir, `view${i}.jpg`);
      const r = await videoTools.run(bin, ['-hide_banner', '-loglevel', 'error', ...input(src), '-frames:v', '1', '-vf', crop + scaled(split ? 1536 : 2560), '-q:v', '3', '-fs', String(MAX_IMAGE_BYTES), out]);
      const view = r.code === 0 && outputBytes(out);
      if (view && sniffImage(view) === 'image/jpeg') result.push(view);
    }
    return result;
  } catch {
    return [];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Rank bounded windows across the entire extracted document. Always include the opening
 * and ending for context. For broad requests, fill the remaining slots evenly. */
export function excerpts(text: string, max: number, query = ''): string {
  if (text.length <= max || max < 1000) return text.slice(0, max);
  const terms = new Set((query.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? []).filter(w => !/^(the|and|that|what|with|this|from|file|does|please|when|can|you|read|about|where|are|for)$/.test(w)).slice(0, 20));
  const count = Math.min(12, Math.floor(max / 500));
  const width = Math.floor(max / count) - 45;
  const n = Math.ceil(text.length / width);
  const selected = new Set([0, n - 1]);
  if (terms.size) {
    const matches: { i: number; score: number }[] = [];
    for (let i = 1; i < n - 1; i++) {
      const chunk = text.slice(i * width, (i + 1) * width).toLowerCase();
      let score = 0;
      for (const term of terms) if (chunk.includes(term)) score++;
      if (score) matches.push({ i, score });
    }
    for (const hit of matches.sort((a, b) => b.score - a.score).slice(0, count - 2)) selected.add(hit.i);
  }
  for (let j = 1; j < count - 1 && selected.size < count; j++) selected.add(Math.round(j * (n - 1) / (count - 1)));
  return [...selected].sort((a, b) => a - b).map(i => `[Excerpt at character ${i * width + 1}]\n${text.slice(i * width, (i + 1) * width)}`).join('\n\n');
}

/** Separate bounded, expiring maps per household. No bytes, files or signed URLs. */
export class AnalysisCache<T> {
  readonly #byApp = new WeakMap<object, Map<string, { value: T; at: number; ttl: number; timer: NodeJS.Timeout }>>();

  open(app: object, now: number, ttl: number, key: string) {
    const entries = this.#byApp.get(app) ?? new Map<string, { value: T; at: number; ttl: number; timer: NodeJS.Timeout }>();
    this.#byApp.set(app, entries);
    const drop = (k: string) => {
      clearTimeout(entries.get(k)?.timer);
      entries.delete(k);
    };
    for (const [k, entry] of entries) if (ttl < entry.ttl || now - entry.at >= entry.ttl) drop(k);
    return {
      hit: key && ttl ? entries.get(key)?.value : undefined,
      put: (value: T) => {
        if (!key || !ttl) return;
        drop(key);
        if (entries.size >= 128) drop(entries.keys().next().value!);
        entries.set(key, { value, at: now, ttl, timer: setTimeout(() => entries.delete(key), ttl).unref() });
      },
    };
  }
}
