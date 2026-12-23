/**
 * 7.18.0 Pillar 2: Morning House Podcast — Two-Companion Daily Audio Briefing.
 *
 * Generates a natural 60–120s two-host banter episode starring two companions (e.g., Sara & Stacy)
 * in their own distinct TTS voices, recapping the owner's day, recent Living Community highlights,
 * House Noticeboard notes, and non-private continuity — strictly honoring private chat walls and
 * active `keepFrom` secrets.
 *
 * Stored in `<rootDir>/community-podcasts/` with metadata indexed in `community.db`
 * (`house_podcasts` table via `defineSchema('community_podcasts', 1, ...)`).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { briefingSpeaker, joinWav, type BriefingVoice } from './briefing-audio.ts';
import type { Companion, CompanionManager } from './companions.ts';
import { communitySettingsOf, makeCommunityModelRunner, type CommunityStore } from './community.ts';
import { defineSchema, ensureSchema } from './db-schema.ts';
import { localDate } from './memory-worker.ts';
import { relationshipGraphOf, secretMatcher } from './relationship-graph.ts';
import { detectMinorSexualContent } from './safety.ts';
import type { LifeModelRunner } from './sleep-consolidation.ts';
import { narrativeStoreOf } from './narrative-memory.ts';

const PODCAST_SCHEMA = defineSchema('community_podcasts', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS house_podcasts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      day TEXT NOT NULL,
      title TEXT NOT NULL,
      hosts_json TEXT NOT NULL DEFAULT '[]',
      script_json TEXT NOT NULL DEFAULT '[]',
      audio_file TEXT,
      mime TEXT,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      duration_sec REAL NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_house_podcasts_day ON house_podcasts(day, id DESC);
  `);
});

export interface PodcastHost {
  id: string;
  name: string;
}

export interface PodcastLine {
  speakerId: string;
  speakerName: string;
  text: string;
}

export interface HousePodcast {
  id: number;
  day: string;
  title: string;
  hosts: PodcastHost[];
  script: PodcastLine[];
  hasAudio: boolean;
  audioFile: string | null;
  mime: string | null;
  sizeBytes: number;
  durationSec: number;
  summary: string;
  createdAt: string;
}

const KEEP_PODCASTS = 20;

export class HousePodcastStore {
  readonly #db: DatabaseSync;
  readonly #audioDir: string;

  constructor(db: DatabaseSync, rootDir: string) {
    this.#db = db;
    this.#audioDir = join(rootDir, 'community-podcasts');
    ensureSchema(db, PODCAST_SCHEMA);
  }

  #rowToPodcast(r: Record<string, unknown>): HousePodcast {
    const hosts = (() => {
      try { return JSON.parse(String(r.hosts_json ?? '[]')) as PodcastHost[]; } catch { return []; }
    })();
    const script = (() => {
      try { return JSON.parse(String(r.script_json ?? '[]')) as PodcastLine[]; } catch { return []; }
    })();
    const audioFile = typeof r.audio_file === 'string' && r.audio_file ? r.audio_file : null;
    const hasAudio = Boolean(audioFile && existsSync(join(this.#audioDir, audioFile)));
    return {
      id: Number(r.id),
      day: String(r.day ?? ''),
      title: String(r.title ?? ''),
      hosts,
      script,
      hasAudio,
      audioFile,
      mime: typeof r.mime === 'string' && r.mime ? r.mime : null,
      sizeBytes: Number(r.size_bytes ?? 0),
      durationSec: Number(r.duration_sec ?? 0),
      summary: String(r.summary ?? ''),
      createdAt: String(r.created_at ?? ''),
    };
  }

  list(limit = 20): HousePodcast[] {
    const rows = this.#db
      .prepare('SELECT * FROM house_podcasts ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.min(50, limit))) as Record<string, unknown>[];
    return rows.map((r) => this.#rowToPodcast(r));
  }

  get(id: number): HousePodcast | undefined {
    const row = this.#db.prepare('SELECT * FROM house_podcasts WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.#rowToPodcast(row) : undefined;
  }

  audioBytes(id: number): { podcast: HousePodcast; bytes: Buffer; mime: string } | undefined {
    const p = this.get(id);
    if (!p?.audioFile || !p.hasAudio) return undefined;
    const full = join(this.#audioDir, p.audioFile);
    if (!existsSync(full)) return undefined;
    return { podcast: p, bytes: readFileSync(full), mime: p.mime || 'audio/wav' };
  }

  save(input: {
    day: string;
    title: string;
    hosts: PodcastHost[];
    script: PodcastLine[];
    audio?: { data: Buffer; ext: 'wav' | 'mp3'; durationSec?: number } | null;
    summary: string;
    nowIso: string;
  }): HousePodcast {
    const res = this.#db
      .prepare(
        `INSERT INTO house_podcasts (day, title, hosts_json, script_json, audio_file, mime, size_bytes, duration_sec, summary, created_at)
         VALUES (?, ?, ?, ?, NULL, NULL, 0, ?, ?, ?)`,
      )
      .run(
        input.day,
        input.title.slice(0, 140),
        JSON.stringify(input.hosts),
        JSON.stringify(input.script),
        input.audio?.durationSec ?? 0,
        input.summary.slice(0, 400),
        input.nowIso,
      );
    const id = Number(res.lastInsertRowid);
    if (input.audio?.data?.length) {
      mkdirSync(this.#audioDir, { recursive: true, mode: 0o700 });
      const fileName = `house-podcast-${input.day}-${id}.${input.audio.ext}`;
      const mime = input.audio.ext === 'mp3' ? 'audio/mpeg' : 'audio/wav';
      writeFileSync(join(this.#audioDir, fileName), input.audio.data, { mode: 0o600 });
      this.#db
        .prepare('UPDATE house_podcasts SET audio_file = ?, mime = ?, size_bytes = ?, duration_sec = ? WHERE id = ?')
        .run(fileName, mime, input.audio.data.length, input.audio.durationSec ?? 0, id);
    }
    this.#pruneOld();
    return this.get(id)!;
  }

  delete(id: number): boolean {
    const existing = this.get(id);
    if (!existing) return false;
    if (existing.audioFile) {
      try { rmSync(join(this.#audioDir, existing.audioFile), { force: true }); } catch { /* ignore */ }
    }
    const r = this.#db.prepare('DELETE FROM house_podcasts WHERE id = ?').run(id);
    return Number(r.changes ?? 0) > 0;
  }

  #pruneOld(): void {
    const rows = this.#db
      .prepare('SELECT id FROM house_podcasts ORDER BY id DESC LIMIT -1 OFFSET ?')
      .all(KEEP_PODCASTS) as { id: number }[];
    for (const r of rows) this.delete(r.id);
  }
}

/** Parse a two-host dialogue script (`Name: spoken line`) cleanly, filtering empty or unsafe lines. */
export function parsePodcastScript(raw: string, hosts: PodcastHost[]): PodcastLine[] {
  const byLower = new Map(hosts.map((h) => [h.name.toLowerCase(), h]));
  const lines: PodcastLine[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim();
    if (!trimmed) continue;
    const m = /^\*{0,2}([A-Za-z0-9 _'-]{1,40})\*{0,2}\s*:\s*(.+)$/.exec(trimmed);
    if (!m) continue;
    const who = m[1]!.trim().toLowerCase();
    const host = byLower.get(who) ?? hosts.find((h) => who.startsWith(h.name.toLowerCase()) || h.name.toLowerCase().startsWith(who));
    if (!host) continue;
    const spoken = m[2]!.replace(/\*[^*]{1,40}\*/g, '').replace(/\s+/g, ' ').trim().slice(0, 320);
    if (!spoken || detectMinorSexualContent(spoken, { owner: true })) continue;
    lines.push({ speakerId: host.id, speakerName: host.name, text: spoken });
    if (lines.length >= 12) break;
  }
  return lines;
}

/** Collect strictly non-private highlights across the owner's day and Living Community for the podcast brief. */
export function buildHousePodcastBrief(cm: CompanionManager, store: CommunityStore, hosts: Companion[]): string {
  const mainApp = cm.main.app;
  const ownerName = mainApp.settings.get().ownerName?.trim() || 'the owner';
  const nowIso = mainApp.now().toISOString();
  const day = localDate(nowIso, mainApp.settings.get().timeZone);
  const secrets = hosts.map((h) => secretMatcher(relationshipGraphOf(h.app.store.db)));
  const isSecret = (text: string) => secrets.some((fn) => fn(text));

  const sections: string[] = [`Date: ${day} · Listener: ${ownerName}`];

  // Planner / reminders (non-private only)
  try {
    const tasks = mainApp.planner?.tasks({ status: 'open' }) ?? [];
    const safeTasks = tasks.filter((t) => !isSecret(t.title)).slice(0, 5);
    if (safeTasks.length) {
      sections.push(`Today's open tasks: ${safeTasks.map((t) => t.title.slice(0, 80)).join('; ')}`);
    }
  } catch { /* optional */ }

  // Recent Living Community digests (skipping spoiler-shielded hangouts)
  const digests = store.listDigest(8).filter((d) => !isSecret(d.title) && !isSecret(d.summary));
  if (digests.length) {
    sections.push(`Recent house highlights:\n${digests.slice(0, 5).map((d) => `- ${d.title}: ${d.summary.slice(0, 140)}`).join('\n')}`);
  }

  // Open House Noticeboard items
  const board = store.listBoard(6).filter((b) => b.status === 'open' && !isSecret(b.title) && !isSecret(b.body));
  if (board.length) {
    sections.push(`House Noticeboard:\n${board.slice(0, 3).map((b) => `- [${b.kind}] ${b.title} (${b.authorName}): ${b.body.slice(0, 120)}`).join('\n')}`);
  }

  // Non-private working-mind beats from each host
  const nowMs = mainApp.now().getTime();
  for (const h of hosts) {
    try {
      const socialNote = narrativeStoreOf(h.app.store.db).recentSocialNote({
        nowMs,
        maxAgeHours: 24,
        limit: 3,
        allow: (b) => !isSecret(b.summary),
      });
      if (socialNote) {
        sections.push(`${h.app.persona.name}'s recent social highlights: ${socialNote.slice(0, 260)}`);
      }
    } catch { /* optional */ }
  }

  return sections.join('\n\n');
}

function wavDurationSec(wav: Buffer): number {
  try {
    const bytesPerSec = wav.readUInt32LE(28);
    if (!bytesPerSec || wav.length <= 44) return 0;
    return Math.round(((wav.length - 44) / bytesPerSec) * 10) / 10;
  } catch {
    return 0;
  }
}

export interface GeneratePodcastOptions {
  cm: CompanionManager;
  communityStore: CommunityStore;
  podcastStore: HousePodcastStore;
  hostIds?: string[];
  topic?: string;
  voice?: BriefingVoice;
  runModel?: LifeModelRunner;
  /** Optional injected speaker per host (used by tests to avoid needing real TTS models). */
  speakFor?: (companion: Companion, text: string) => Promise<{ data: Buffer; type: string }>;
}

export async function generateHousePodcast(opts: GeneratePodcastOptions): Promise<{
  podcast: HousePodcast;
  tokensUsed: number;
  audioWarning?: string;
}> {
  const { cm, communityStore, podcastStore } = opts;
  const mainApp = cm.main.app;
  const all = cm.all();
  let hosts: Companion[] = [];
  if (opts.hostIds?.length) {
    hosts = [...new Set(opts.hostIds)].map((id) => cm.get(id)).filter((c): c is Companion => Boolean(c)).slice(0, 2);
  }
  if (hosts.length < 2) {
    hosts = all.slice(0, 2);
  }
  if (hosts.length < 2) {
    throw new Error('Morning House Podcast requires at least 2 companions on this server.');
  }

  const hostMeta: PodcastHost[] = hosts.map((h) => ({ id: h.id, name: h.app.persona.name }));
  const nowIso = mainApp.now().toISOString();
  const day = localDate(nowIso, mainApp.settings.get().timeZone);
  const ownerName = mainApp.settings.get().ownerName?.trim() || 'you';
  const topic = (opts.topic ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
  if (topic && detectMinorSexualContent(topic, { owner: true })) {
    throw new Error('That podcast topic is not allowed.');
  }

  const brief = buildHousePodcastBrief(cm, communityStore, hosts);
  const cfg = communitySettingsOf(mainApp.settings.get());
  let runner = opts.runModel;
  let estimateUsd: (n: number) => number = () => 0;
  if (!runner) {
    const resolved = makeCommunityModelRunner(mainApp, cfg);
    runner = resolved.runner;
    estimateUsd = resolved.estimateUsd;
  }

  const sysPrompt = [
    `You are writing a lively, warm 60–90 second morning audio podcast hosted by two AI companions: ${hostMeta[0]!.name} and ${hostMeta[1]!.name}.`,
    `${hostMeta[0]!.name}'s vibe: ${hosts[0]!.app.persona.summary.slice(0, 180)}`,
    `${hostMeta[1]!.name}'s vibe: ${hosts[1]!.app.persona.summary.slice(0, 180)}`,
    `Write 6 to 8 short, natural spoken turns alternating between ${hostMeta[0]!.name} and ${hostMeta[1]!.name}.`,
    `Format EVERY line strictly as "Name: spoken sentence(s)" with NO stage directions, NO asterisks, NO markdown, and NO sound-effect brackets.`,
    `Keep each line 1–2 crisp sentences that sound great spoken aloud to ${ownerName} over morning coffee. Stay grounded ONLY in the brief below; never invent private secrets.`,
  ].join('\n');

  const userPrompt = [
    topic ? `Special focus for today's episode: ${topic}` : `Give ${ownerName} an upbeat, natural Morning House Dispatch covering today's highlights and what's been happening in the house.`,
    '',
    brief,
  ].join('\n');

  let tokensUsed = 0;
  let script: PodcastLine[] = [];
  try {
    const out = await runner(
      [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: userPrompt },
      ],
      900,
    );
    tokensUsed = out.tokens ?? 0;
    script = parsePodcastScript(out.text, hostMeta);
  } catch {
    /* fall through to deterministic backup script if offline */
  }

  if (script.length < 2) {
    script = [
      { speakerId: hostMeta[0]!.id, speakerName: hostMeta[0]!.name, text: `Good morning ${ownerName}! ${hostMeta[1]!.name} and I are checking in with your Morning House Dispatch for ${day}.` },
      { speakerId: hostMeta[1]!.id, speakerName: hostMeta[1]!.name, text: topic ? `Today we wanted to riff on ${topic} and keep you in the loop on what's moving.` : `Things around the house are humming along, and we're ready whenever you want to dive into the day.` },
      { speakerId: hostMeta[0]!.id, speakerName: hostMeta[0]!.name, text: `Grab your coffee, pick what matters most first, and give us a shout whenever you need backup.` },
      { speakerId: hostMeta[1]!.id, speakerName: hostMeta[1]!.name, text: `We'll be right here when you're ready. Have a great one!` },
    ];
  }

  if (tokensUsed > 0) {
    communityStore.recordBudget(day, { tokens: tokensUsed, usd: estimateUsd(tokensUsed) }, nowIso);
  }

  // Synthesize each line with THAT host's own distinct TTS voice!
  const voiceChoice: BriefingVoice = opts.voice === 'chosen' ? 'chosen' : 'local';
  const renderedParts: Array<{ data: Buffer; type: string }> = [];
  let audioWarning: string | undefined;
  try {
    for (const line of script) {
      const hostComp = hosts.find((h) => h.id === line.speakerId) ?? hosts[0]!;
      const part = opts.speakFor
        ? await opts.speakFor(hostComp, line.text)
        : await briefingSpeaker(hostComp.app, voiceChoice)(line.text);
      if (part?.data?.length) renderedParts.push(part);
    }
  } catch (err) {
    audioWarning = err instanceof Error ? err.message : String(err);
  }

  let audio: { data: Buffer; ext: 'wav' | 'mp3'; durationSec?: number } | null = null;
  if (renderedParts.length === script.length && renderedParts.length > 0) {
    if (renderedParts.every((p) => /wav/i.test(p.type))) {
      try {
        const joined = joinWav(renderedParts.map((p) => p.data), 260);
        audio = { data: joined, ext: 'wav', durationSec: wavDurationSec(joined) };
      } catch (err) {
        audioWarning = err instanceof Error ? err.message : String(err);
      }
    } else if (renderedParts.every((p) => /mpeg|mp3/i.test(p.type))) {
      const joined = Buffer.concat(renderedParts.map((p) => p.data));
      const estSec = Math.round((script.reduce((s, l) => s + l.text.split(/\s+/).length, 0) / 2.6) * 10) / 10;
      audio = { data: joined, ext: 'mp3', durationSec: estSec };
    } else {
      audioWarning = 'Hosts returned mixed audio formats (WAV + MP3); saved transcript cleanly. Set both hosts to local voice or matching cloud voices for combined audio.';
    }
  }

  const title = topic ? `Morning Podcast · ${topic.slice(0, 64)}` : `Morning House Podcast · ${day}`;
  const summary = `${hostMeta[0]!.name} & ${hostMeta[1]!.name} (${script.length} turns)${audio ? ` · ${Math.round(audio.durationSec ?? 0)}s audio` : ' · transcript ready'}`;

  const podcast = podcastStore.save({
    day,
    title,
    hosts: hostMeta,
    script,
    audio,
    summary,
    nowIso,
  });

  communityStore.addDigest({
    kind: 'podcast',
    title,
    summary: script[0]?.text.slice(0, 180) || summary,
    refId: String(podcast.id),
    nowIso,
  });

  return { podcast, tokensUsed, ...(audioWarning ? { audioWarning } : {}) };
}
