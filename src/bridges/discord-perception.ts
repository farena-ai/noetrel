import { netFetch } from '../net-guard.ts';
import { writeFileAtomic } from '../fs-util.ts';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

export function mediaKind(q: string) {
  if (/\b(?:gifs?|gifv|animation|animated gif)\b/i.test(q)) return 'gif';
  if (/\b(?:screenshots?|screen ?shots?|photos?|images?|pics?|pictures?|memes?|png|jpe?g|webp|heic|avif)\b/i.test(q)) return 'image';
  if (/\b(?:videos?|clips?|mp4|webm|mov)\b/i.test(q)) return 'video';
  if (/\b(?:audio|recording|mp3|wav|voice note)\b/i.test(q)) return 'audio';
  if (/\b(?:pdfs?|docx?|documents?|slides?|xlsx?|spreadsheets?|pptx?|csv)\b/i.test(q)) return 'document';
  return '';
}
export function wantsMedia(q: string) {
  return (
    /\b(?:read|review|summari[sz]e|find|check|open|show|saw|see|look at|compare|watch|analy[sz]e|earlier|previous|last|latest|posted|shared|uploaded|sent|thoughts on|think of|describe|react to|what(?:'s| is| was)|that|this|those|these|my)\b/i.test(
      q,
    ) && !/\bhow (?:do|can|should) (?:i|you|we) (?:take|make|post|send|upload|create)\b/i.test(q)
  );
}
export function requestedSender(q: string, me: string, bot?: string) {
  const tags = [...q.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]).filter((id) => id !== bot);
  if (tags.length > 1) return { id: 'invalid' };
  if (tags.length) return { id: tags[0] };
  if (/\b(?:my|mine|i (?:posted|sent|shared|uploaded))\b/i.test(q)) return { id: me };
  const who =
    /\b([\p{L}\d_.-]+)(?:\s+(?:posted|shared|uploaded|sent)\b|['’]s\s+(?:last\s+)?(?:pic|photo|video|file|screenshot|image|gif|pdf|clip)\b)/iu.exec(
      q,
    )?.[1];
  return who && !/^(?:you|he|she|they|who|what|that|just|was|it|there|is|has|someone)$/i.test(who) ? { name: who.toLowerCase() } : {};
}

type Asset = { url?: string; proxy_url?: string };
export type Embed = { type?: string; image?: Asset; thumbnail?: Asset; video?: Asset };
type Media = { filename: string; url: string; content_type: string; animation?: boolean; preview?: Media };

function asset(a: Asset | undefined, movie = false): Media | undefined {
  for (const raw of [a?.proxy_url, a?.url]) {
    if (!raw || raw.length > 4096) continue;
    try {
      const u = new URL(raw);
      if (
        u.protocol !== 'https:' ||
        u.username ||
        u.password ||
        u.port ||
        !/^(?:media\.discordapp\.net|cdn\.discordapp\.com|images-ext-[12]\.discordapp\.net)$/.test(u.hostname)
      )
        continue;
      const ext = (movie ? /\.(mp4|webm|mov)$/i : /\.(png|jpe?g|webp|gif|avif|heic)$/i).exec(u.pathname)?.[1].toLowerCase();
      if (!ext) continue;
      const mime = movie ? 'video/' + (ext === 'mov' ? 'quicktime' : ext) : 'image/' + (ext === 'jpg' ? 'jpeg' : ext);
      return { filename: 'embed.' + ext, url: u.href, content_type: mime };
    } catch {
      continue;
    }
  }
}

export function embedPictures(embeds: Embed[] = []): Media[] {
  const seen = new Set<string>(),
    files: Media[] = [];
  for (const e of embeds.slice(0, 10)) {
    const still = asset(e.image) ?? asset(e.thumbnail);
    const movie = asset(e.video, true);
    const media = movie ?? still;
    if (!media || seen.has(media.url)) continue;
    seen.add(media.url);
    files.push({ ...media, ...(e.type === 'gifv' ? { animation: true } : {}), ...(movie && still ? { preview: still } : {}) });
  }
  return files;
}

// Only a hint to wait for Discord's preview. Never fetch or resolve a URL from message text.
export function awaitsPreview(text: string) {
  return /https:\/\/(?:(?:www\.|media\d*\.)?(?:klipy\.com|tenor\.com|giphy\.com)\/|[^\s<>]+\.(?:gifv?|png|jpe?g|webp|webm|mp4)(?:[?#\s>]|$))/i.test(
    text,
  );
}

/** Fetch only Discord-provided attachment URLs. Never accept a redirect from a preview. */
export async function fetchAttachment(
  url: string,
  max: number,
  refresh: () => Promise<string | undefined>,
  fetcher: (u: string, init: RequestInit) => Promise<Response> = netFetch,
) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetcher(url, { signal: AbortSignal.timeout(120000), redirect: 'error' }).catch(() => undefined);
    if (!response?.ok) {
      await response?.body?.cancel().catch(() => {});
      if (!attempt && (!response || [401, 403, 404, 410].includes(response.status) || response.status >= 500)) {
        const next = await refresh();
        if (next) {
          url = next;
          continue;
        }
        if (!response || response.status >= 500) continue;
      }
      throw new Error('download failed (' + (response?.status ?? 'network') + ')');
    }
    if (!response.body) throw new Error('empty attachment');
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      if (Number(response.headers.get('content-length')) > max) throw new Error('attachment too large');
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > max) throw new Error('attachment too large');
        chunks.push(Buffer.from(part.value));
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return Buffer.concat(chunks, size);
  }
  throw new Error('download failed');
}

export class BackgroundQueue {
  readonly pending = new Map<string, () => Promise<void>>();
  private running?: Promise<void>;
  add(key: string, fn: () => Promise<void>) {
    if (this.pending.size >= 24) return false;
    this.pending.set(key, fn);
    this.running ??= Promise.resolve().then(async () => {
      while (this.pending.size) {
        const [id, job] = this.pending.entries().next().value!;
        this.pending.delete(id);
        await job().catch(() => {});
      }
      this.running = undefined;
    });
    return true;
  }
  cancel(id: string) {
    this.pending.delete(id);
  }
  idle() {
    return this.running ?? Promise.resolve();
  }
}

export type PendingRead = { channel: string; guild: string; id: string; at: number };
export function pendingReads(dataDir: string, change?: (items: PendingRead[]) => PendingRead[]) {
  const path = join(dataDir, 'discord-pending-media.json');
  let rows: PendingRead[] = [];
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (Array.isArray(raw))
      rows = raw.filter(
        (e) => e && [e.channel, e.guild, e.id].every((v) => typeof v === 'string' && /^\d{1,22}$/.test(v)) && Date.now() - e.at < 900000,
      );
  } catch {
    /* No interrupted reads. */
  }
  if (change) {
    rows = change(rows).slice(-24);
    writeFileAtomic(path, JSON.stringify(rows), 0o600);
  }
  return rows;
}
