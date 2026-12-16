/** One turn only. No filenames, excerpts, account IDs, source paths or credentials. */
export interface Coverage {
  kind: 'audio' | 'video' | 'document';
  expected: number;
  frames: number[];
  pages: number[];
  ranges: [number, number][];
  text: boolean;
  partial: boolean;
  direct?: { id: string; index: number }[];
}

export function coverageOf(rows: Coverage[], sent: string[]): Coverage[] {
  return rows.map(({ direct, ...r }) => {
    const frames = [...r.frames], pages = [...r.pages];
    for (const item of direct ?? []) if (sent.includes(item.id)) {
      const indices = r.kind === 'document' ? pages : frames;
      if (!indices.includes(item.index)) indices.push(item.index);
    }
    return { ...r, frames, pages, partial: r.partial || frames.length + pages.length < r.expected };
  });
}

export function status(r: Coverage) {
  return !r.text && !r.frames.length && !r.pages.length ? 'failed' : r.partial ? 'partial' : 'ready';
}

export function coverageNote(rows: Coverage[]) {
  return 'Attachment evidence in file order. Times in seconds, speech intervals are approximate, not word timings. Cite only observed samples. Never claim continuous viewing, full transcription or page numbers from unpaginated text.\n' +
    rows.map((r, i) => [i + 1, r.kind, status(r), (r.frames.length + r.pages.length) + '/' + r.expected,
      'frames=' + r.frames.join(','), 'pages=' + r.pages.join(','), 'speech=' + r.ranges.map(p => p.join('-')).join(','), 'text=' + r.text].join(' ')).join('\n');
}

/** Conservative check of explicit coverage claims. A sample is not evidence of adjacent events. */
export function correctCoverage(reply: string, rows: Coverage[]): string {
  if (!rows.length) return reply;
  if (!reply || reply.length > 100_000) return reply;
  const media = rows.filter(r => r.kind !== 'document');
  const docs = rows.filter(r => r.kind === 'document');
  const unsupported = (s: string) => {
    if (media.length && /\b(?:i(?:['’]ve)? (?:watched|saw|reviewed|heard|listened to|transcribed) (?:all|every|the (?:whole|entire|full))|i watched .{1,40}from (?:start|beginning) to (?:finish|end))\b/i.test(s)) return true;
    if (docs.length && /\bi(?:['’]ve)? (?:read|reviewed|checked) (?:all|every|the (?:whole|entire|full))\b/i.test(s)) return true;
    if (docs.length && !docs.some(r => r.text || r.pages.length) && /\bi (?:read|reviewed|checked|opened) (?:the|your|this) (?:document|pdf|file)\b/i.test(s)) return true;
    if (docs.length) for (const hit of s.matchAll(/\b(?:on |from |see )?page\s*#?(\d+)\b/gi)) {
      if (docs.length !== 1 || !docs[0].pages.includes(Number(hit[1]))) return true;
    }
    if (!media.length || !/\b(?:i|saw|see|shows?|frame|visible|appears?|hear|heard|audio|voice|spoken|says?|said|speaker|video|clip|at|transcript)\b/i.test(s)) return false;
    const speech = /\b(?:hear|heard|speaker|says?|said|voice|audio|transcript|spoken)\b/i.test(s);
    const sight = /\b(?:see|saw|frame|shows?|appears?|visible|visually|screen)\b/i.test(s);
    if (speech && !media.some(r => r.text) && /\bI (?:hear|heard|transcribed)\b/i.test(s)) return true;
    if (sight && !media.some(r => r.frames.length) && /\bI (?:see|saw|watched)\b/i.test(s)) return true;
    for (const hit of s.matchAll(/\b(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)\b/g)) {
      const sec = Number(hit[1] || 0) * 3600 + Number(hit[2]) * 60 + Number(hit[3]);
      if (media.length !== 1) return true;
      const frame = media[0].frames.includes(sec);
      const heard = media[0].ranges.some(([a, b]) => sec >= a && sec < b);
      if (speech ? !heard || (sight && !frame) : !frame) return true;
    }
    return false;
  };
  const parts = reply.split(/(?<=[.!?])\s+|\n+/u);
  const keep = parts.filter(s => /\b(?:cannot|can't|couldn't|didn't|not able|unable|unavailable|unverified)\b/i.test(s) || !unsupported(s));
  if (keep.length === parts.length) return reply;
  return [...keep.filter(Boolean), 'I can’t verify that detail from the available attachment samples.'].join('\n');
}
