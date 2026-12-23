/**
 * 7.18.0 Pillar 1: In-Process Multi-Companion Discord Voice Broker & Voice-to-Text Continuity.
 *
 * When 2+ companions (e.g., Sara, Stacy, and future agents #3..#N) join the SAME Discord voice
 * channel, every bot receives the same human utterance via its own UDP SSRC stream.
 * Without a voice broker, they speak over each other simultaneously.
 *
 * This broker coordinates live voice channels like real friends on a voice call:
 * - Zero overhead when only 1 companion is connected to a voice channel (instant `solo`).
 * - Brief 220ms claim window when >=2 companions share a voice channel so sibling bots register.
 * - Primary speaker gets the floor first (addressed > highest Relationship Graph affinity > fair rotation).
 * - Secondary companion waits until primary finishes speaking (bounded <= 15s), receives what primary
 *   actually said as peer context, and can chime in with a quick reaction/banter or `(pass)`.
 * - Maintains a compact rolling voice transcript ring buffer per channel (memory-only, never persisted
 *   as raw audio) so text channels in the same server inherit seamless voice-to-text continuity.
 */

export interface VoicePeerPresence {
  guildId: string;
  channelId: string;
  companionId: string;
  companionName: string;
  joinedAt: string;
}

export interface VoiceClaimant {
  companionId: string;
  companionName: string;
  addressed: boolean;
  affinity: number;
}

export interface VoiceClaimResult {
  role: 'solo' | 'primary' | 'secondary';
  peerSpeech: Array<{ name: string; text: string }>;
  yield?: boolean;
}

export interface VoiceTranscriptLine {
  speakerName: string;
  speakerId: string;
  isCompanion: boolean;
  text: string;
  at: string;
}

interface ActiveVoiceClaim {
  claimants: VoiceClaimant[];
  timer?: NodeJS.Timeout;
  decided: boolean;
  primaryId?: string;
  order: string[];
  peerSpeech: Array<{ companionId: string; name: string; text: string }>;
  decideWaiters: Array<() => void>;
  doneWaiters: Array<() => void>;
  primaryDone: boolean;
  createdAt: number;
}

const MAX_ACTIVE_VOICE_CLAIMS = 64;
const MAX_VOICE_TRANSCRIPT_LINES = 20;
const VOICE_TRANSCRIPT_TTL_MS = 2 * 3600_000;

export class DiscordVoiceBroker {
  readonly #presence = new Map<string, Map<string, VoicePeerPresence>>(); // channelId -> companionId -> presence
  readonly #claims = new Map<string, ActiveVoiceClaim>();
  readonly #lastPrimary = new Map<string, string>();
  readonly #transcripts = new Map<string, VoiceTranscriptLine[]>(); // channelId -> recent spoken lines
  readonly #claimWindowMs: number;
  readonly #staggerMs: number;
  readonly #peerWaitMaxMs: number;

  constructor(opts: { claimWindowMs?: number; staggerMs?: number; peerWaitMaxMs?: number } = {}) {
    this.#claimWindowMs = opts.claimWindowMs ?? 220;
    this.#staggerMs = opts.staggerMs ?? 650;
    this.#peerWaitMaxMs = opts.peerWaitMaxMs ?? 15_000;
  }

  /** Record that a companion joined a Discord voice channel. */
  registerPresence(p: { guildId: string; channelId: string; companionId: string; companionName: string; joinedAt?: string }): void {
    this.unregisterPresence(p.companionId);
    let ch = this.#presence.get(p.channelId);
    if (!ch) {
      ch = new Map();
      this.#presence.set(p.channelId, ch);
    }
    ch.set(p.companionId, {
      guildId: p.guildId,
      channelId: p.channelId,
      companionId: p.companionId,
      companionName: p.companionName,
      joinedAt: p.joinedAt ?? new Date().toISOString(),
    });
  }

  /** Remove a companion from any voice channel she was registered in. */
  unregisterPresence(companionId: string): void {
    for (const [channelId, ch] of this.#presence) {
      ch.delete(companionId);
      if (!ch.size) this.#presence.delete(channelId);
    }
  }

  /** How many companions on this server are currently in this voice channel. */
  peersInChannel(channelId: string): VoicePeerPresence[] {
    return [...(this.#presence.get(channelId)?.values() ?? [])];
  }

  /** Snapshot of all active Discord voice channels and the companions inside each. */
  activeChannels(): Array<{ guildId: string; channelId: string; companions: Array<{ id: string; name: string; joinedAt: string }>; recentLines: number }> {
    const out: Array<{ guildId: string; channelId: string; companions: Array<{ id: string; name: string; joinedAt: string }>; recentLines: number }> = [];
    for (const [channelId, ch] of this.#presence) {
      const list = [...ch.values()];
      if (!list.length) continue;
      out.push({
        guildId: list[0]!.guildId,
        channelId,
        companions: list.map((p) => ({ id: p.companionId, name: p.companionName, joinedAt: p.joinedAt })),
        recentLines: this.recentVoiceLines(channelId).length,
      });
    }
    return out;
  }

  /** Record a spoken line (human or companion) into the short-term voice-to-text ring buffer. */
  recordVoiceLine(channelId: string, line: Omit<VoiceTranscriptLine, 'at'> & { at?: string }): void {
    const clean = line.text.replace(/\s+/g, ' ').trim().slice(0, 320);
    if (!clean) return;
    const nowIso = line.at ?? new Date().toISOString();
    let arr = this.#transcripts.get(channelId);
    if (!arr) {
      arr = [];
      this.#transcripts.set(channelId, arr);
    }
    // Deduplicate identical human utterances transcribed by multiple sibling bots in the same second.
    const last = arr[arr.length - 1];
    if (
      last &&
      last.speakerId === line.speakerId &&
      last.text.toLowerCase() === clean.toLowerCase() &&
      Math.abs(Date.parse(nowIso) - Date.parse(last.at)) < 8_000
    ) {
      return;
    }
    arr.push({
      speakerName: line.speakerName.slice(0, 60),
      speakerId: line.speakerId,
      isCompanion: line.isCompanion,
      text: clean,
      at: nowIso,
    });
    if (arr.length > MAX_VOICE_TRANSCRIPT_LINES) arr.splice(0, arr.length - MAX_VOICE_TRANSCRIPT_LINES);
  }

  /** Recent spoken lines in a voice channel (or across all active voice channels in a guild). */
  recentVoiceLines(channelId: string, nowMs = Date.now(), limit = 8): VoiceTranscriptLine[] {
    const arr = this.#transcripts.get(channelId) ?? [];
    const fresh = arr.filter((l) => nowMs - Date.parse(l.at) <= VOICE_TRANSCRIPT_TTL_MS);
    if (fresh.length !== arr.length) this.#transcripts.set(channelId, fresh);
    return fresh.slice(-limit);
  }

  /** Format compact recent voice context for voice-to-text continuity prompts. */
  recentVoiceContext(channelId: string, nowMs = Date.now()): string {
    const lines = this.recentVoiceLines(channelId, nowMs, 6);
    if (!lines.length) return '';
    return [
      'Recent moments from the live Discord voice channel (keep continuity naturally; do not announce transcripts):',
      ...lines.map((l) => `- ${l.speakerName}: ${l.text}`),
    ].join('\n');
  }

  /**
   * Coordinate speaking order for one heard human utterance in a shared voice channel.
   * Returns `solo` immediately when only 1 companion is in the channel.
   */
  async claim(channelId: string, utteranceKey: string, me: VoiceClaimant): Promise<VoiceClaimResult> {
    const peers = this.peersInChannel(channelId);
    if (peers.length < 2) return { role: 'solo', peerSpeech: [] };

    const key = `${channelId}:${utteranceKey}`;
    this.#pruneOld();
    let entry = this.#claims.get(key);
    if (!entry) {
      entry = {
        claimants: [],
        decided: false,
        order: [],
        peerSpeech: [],
        decideWaiters: [],
        doneWaiters: [],
        primaryDone: false,
        createdAt: Date.now(),
      };
      this.#claims.set(key, entry);
      entry.timer = setTimeout(() => this.#finalize(channelId, key), this.#claimWindowMs);
      entry.timer.unref?.();
    }
    if (!entry.claimants.some((c) => c.companionId === me.companionId)) {
      entry.claimants.push(me);
    }
    if (!entry.decided && entry.claimants.length >= peers.length) {
      this.#finalize(channelId, key);
    }
    if (!entry.decided) {
      await new Promise<void>((resolve) => entry!.decideWaiters.push(resolve));
    }
    if (entry.claimants.length <= 1 || entry.primaryId === me.companionId) {
      return { role: entry.claimants.length <= 1 ? 'solo' : 'primary', peerSpeech: [] };
    }
    if (!entry.primaryDone) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.#peerWaitMaxMs);
        timer.unref?.();
        entry!.doneWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    const rank = entry.order.indexOf(me.companionId);
    if (rank >= 2 && entry.peerSpeech.length >= 2) {
      return { role: 'secondary', peerSpeech: entry.peerSpeech.map(({ name, text }) => ({ name, text })), yield: true };
    }
    if (this.#staggerMs > 0) {
      const wait = Math.max(0, this.#staggerMs * Math.max(1, rank));
      await new Promise<void>((r) => {
        const t = setTimeout(r, wait);
        t.unref?.();
      });
    }
    return {
      role: 'secondary',
      peerSpeech: entry.peerSpeech.filter((p) => p.companionId !== me.companionId).map(({ name, text }) => ({ name, text })),
    };
  }

  /** Signal that a companion finished speaking (or passed), waking secondary companions cleanly. */
  finish(channelId: string, utteranceKey: string, companionId: string, companionName: string, spokenText?: string): void {
    const entry = this.#claims.get(`${channelId}:${utteranceKey}`);
    const clean = (spokenText ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
    if (clean) {
      this.recordVoiceLine(channelId, { speakerId: companionId, speakerName: companionName, isCompanion: true, text: clean });
    }
    if (!entry) return;
    if (clean) entry.peerSpeech.push({ companionId, name: companionName, text: clean });
    if (entry.primaryId === companionId && !entry.primaryDone) {
      entry.primaryDone = true;
      for (const fn of entry.doneWaiters.splice(0)) fn();
    }
  }

  #finalize(channelId: string, key: string): void {
    const entry = this.#claims.get(key);
    if (!entry || entry.decided) return;
    entry.decided = true;
    if (entry.timer) clearTimeout(entry.timer);
    const last = this.#lastPrimary.get(channelId);
    const ranked = [...entry.claimants].sort((a, b) => {
      if (a.addressed !== b.addressed) return a.addressed ? -1 : 1;
      const diff = (b.affinity || 0) - (a.affinity || 0);
      if (Math.abs(diff) >= 0.2) return diff;
      if (a.companionId === last && b.companionId !== last) return 1;
      if (b.companionId === last && a.companionId !== last) return -1;
      return a.companionId.localeCompare(b.companionId);
    });
    entry.order = ranked.map((c) => c.companionId);
    entry.primaryId = ranked[0]?.companionId;
    if (entry.primaryId) this.#lastPrimary.set(channelId, entry.primaryId);
    for (const fn of entry.decideWaiters.splice(0)) fn();
  }

  #pruneOld(): void {
    if (this.#claims.size <= MAX_ACTIVE_VOICE_CLAIMS) return;
    const cutoff = Date.now() - 45_000;
    for (const [k, v] of this.#claims) {
      if (v.createdAt < cutoff) this.#claims.delete(k);
    }
  }
}

/** Shared server-wide Discord voice broker coordinating all companions in live voice channels. */
export const discordVoiceBroker = new DiscordVoiceBroker();

/** Build a short prompt cue for a secondary companion chiming into a shared Discord voice channel. */
export function secondaryVoiceCue(peerSpeech: Array<{ name: string; text: string }>, myName: string): string {
  if (!peerSpeech.length) return '';
  const summary = peerSpeech.map((p) => `${p.name} just said out loud: "${p.text.slice(0, 260)}"`).join(' ');
  return (
    `Voice-channel floor coordination: ${summary} ` +
    `You (${myName}) are in the same live voice channel. Only speak if you have a genuine quick reaction, playful banter, or fresh angle to add in 1–2 short spoken sentences. ` +
    `Do not repeat what they already said. If they covered it cleanly, reply with exactly (pass) so you stay quiet.`
  );
}
