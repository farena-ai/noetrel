import { plugin } from './sara-plugin.mjs';

const EXT_RE = /\.(mkv|mp4|avi|mov|m4v|ts|webm|flac|mp3|m4a|srt|ass)$/i;
const QUALITY_RE = /\b(2160p|4k|uhd|1080p|720p|480p|remux|bluray|blu-ray|bdrip|brrip|web-dl|webdl|webrip|hdtv|hdr10\+?|hdr|dv|dovi|dolby\s*vision|x265|h265|hevc|x264|h264|av1|10bit|aac|dts(?:-hd)?|truehd|atmos|ddp5\.?1|5\.1|7\.1|proper|repack|extended|unrated|directors?\.?cut|imax|yify|yts|rarbg|psa|qxr|tigole)\b/gi;
const TV_RE = /^(.*?)[\s._-]+S(\d{1,2})E(\d{1,3})(?:[-E](\d{1,3}))?/i;
const YEAR_RE = /^(.*?)[\s._(-]+((?:19|20)\d{2})\b/;

function titleCase(s) {
  const minor = new Set(['a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'in', 'nor', 'of', 'on', 'or', 'the', 'to', 'vs']);
  return s.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim().split(' ').map((w, i) => {
    const lo = w.toLowerCase();
    if (i > 0 && minor.has(lo)) return lo;
    return w.length ? w[0].toUpperCase() + w.slice(1) : w;
  }).join(' ');
}

function parseMedia(rawName) {
  const name = String(rawName ?? '').trim();
  const extMatch = EXT_RE.exec(name);
  const ext = extMatch ? extMatch[0].toLowerCase() : '';
  const stem = ext ? name.slice(0, -ext.length) : name;
  const tags = [...new Set([...stem.matchAll(QUALITY_RE)].map((m) => m[0].toUpperCase()))];
  const res = tags.find((t) => /2160P|4K|UHD/.test(t)) ? 2160 : tags.includes('1080P') ? 1080 : tags.includes('720P') ? 720 : 0;

  const tv = TV_RE.exec(stem);
  if (tv) {
    const show = titleCase(tv[1].replace(/[(\[]+$/, ''));
    const season = String(Number(tv[2])).padStart(2, '0');
    const ep = String(Number(tv[3])).padStart(2, '0');
    const epEnd = tv[4] ? `-E${String(Number(tv[4])).padStart(2, '0')}` : '';
    const proposed = `${show} - S${season}E${ep}${epEnd}${ext}`;
    return { kind: 'tv', original: name, canonicalKey: `tv:${show.toLowerCase()}:s${season}e${ep}`, title: show, season: Number(season), episode: Number(ep), resolution: res, tags, proposed, folder: `${show}/Season ${season}` };
  }

  const mv = YEAR_RE.exec(stem);
  const rawTitle = mv ? mv[1] : stem.replace(QUALITY_RE, '').replace(/\[[^\]]*\]|\([^)]*\)/g, '');
  const title = titleCase(rawTitle.replace(/[-–—\s]+$/, ''));
  const year = mv ? Number(mv[2]) : null;
  const proposed = year ? `${title} (${year})${ext}` : `${title}${ext}`;
  return { kind: 'movie', original: name, canonicalKey: `movie:${title.toLowerCase()}:${year ?? 'ny'}`, title, year, resolution: res, tags, proposed, folder: year ? `${title} (${year})` : title };
}

async function run(args) {
  const op = String(args?.operation ?? 'plan');
  const files = Array.isArray(args?.files) ? args.files.slice(0, 200).map((f) => (typeof f === 'string' ? { name: f } : f)) : [];
  if (!files.length) throw new Error('files must be a non-empty array of filenames or {name, sizeMb} objects.');

  const parsed = files.map((f) => ({ ...parseMedia(f.name), ...(Number.isFinite(f.sizeMb) ? { sizeMb: f.sizeMb } : {}) }));
  const groups = new Map();
  for (const item of parsed) {
    const arr = groups.get(item.canonicalKey) ?? [];
    arr.push(item);
    groups.set(item.canonicalKey, arr);
  }
  const duplicates = [];
  for (const [key, list] of groups) {
    if (list.length > 1) {
      const sorted = [...list].sort((a, b) => (b.resolution - a.resolution) || ((b.sizeMb ?? 0) - (a.sizeMb ?? 0)));
      duplicates.push({ key, keep: sorted[0].original, review: sorted.slice(1).map((x) => x.original), count: list.length });
    }
  }
  if (op === 'duplicates') {
    return { content: JSON.stringify({ total: parsed.length, duplicateGroups: duplicates }), card: { title: 'Media Duplicate Check', lines: [`Scanned ${parsed.length} file(s) · ${duplicates.length} duplicate group(s)`] } };
  }
  const renames = parsed.map((p) => ({ from: p.original, to: p.proposed, folder: p.folder, kind: p.kind, resolution: p.resolution || null, tags: p.tags, changed: p.original !== p.proposed }));
  return {
    content: JSON.stringify({ dryRun: true, total: renames.length, changedCount: renames.filter((r) => r.changed).length, duplicateCount: duplicates.length, renames, duplicates }),
    card: { title: 'Media Library Plan (Dry-Run)', lines: [`${renames.filter((r) => r.changed).length}/${renames.length} rename(s) · ${duplicates.length} duplicate group(s)`] },
  };
}

plugin({
  tools: [{
    name: 'media',
    description: 'Normalize movie/TV filenames to Plex/Jellyfin standards, detect duplicates and build dry-run rename plans: plan, duplicates.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['files'],
      properties: {
        operation: { type: 'string', enum: ['plan', 'duplicates'] },
        files: { type: 'array', items: {} },
      },
    },
    run,
  }],
});
