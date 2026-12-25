/**
 * 7.17.0: In-Process Multi-Companion Discord Social Broker.
 *
 * When multiple companions (e.g., Sara, Stacy, future agents #3..#N) run inside the same Noetrel
 * server and share a Discord channel, their separate bots receive the exact same MESSAGE_CREATE
 * milliseconds apart. Without coordination, both reply simultaneously with overlapping points.
 *
 * This lightweight local broker coordinates companions sharing a channel like friends sitting on
 * the same couch:
 * - Zero overhead when only 1 companion is present in a channel (instant primary).
 * - Brief claim window (default 300ms) when >=2 companions share a channel so sibling bots register.
 * - Ranks primary speaker: explicitly addressed > highest speaker relationship affinity > fair rotation.
 * - Primary replies immediately; secondary companions wait until primary posts (bounded <= 12s)
 *   plus a natural stagger beat, receive the primary's actual reply as fenced peer context, and
 *   can naturally build on/tease it, drop a reaction-only emoji (`[react: 😂]`), or `(pass)`.
 */

export interface SocialClaimant {
  companionId: string;
  companionName: string;
  addressed: boolean;
  /** 0..2 affinity score from this companion's Relationship Graph edge with the speaker. */
  affinity: number;
}

export interface SocialClaimResult {
  role: 'solo' | 'primary' | 'secondary';
  peerReplies: Array<{ name: string; text: string }>;
  /** True when the companion should skip posting text (e.g., too many peers already answered). */
  yield?: boolean;
}

interface ActiveClaim {
  claimants: SocialClaimant[];
  timer?: NodeJS.Timeout;
  decided: boolean;
  primaryId?: string;
  order: string[];
  peerReplies: Array<{ companionId: string; name: string; text: string }>;
  decideWaiters: Array<() => void>;
  doneWaiters: Array<() => void>;
  primaryDone: boolean;
  createdAt: number;
}

const MAX_ACTIVE_CLAIMS = 128;

export class DiscordSocialBroker {
  readonly #channels = new Map<string, Set<string>>();
  readonly #claims = new Map<string, ActiveClaim>();
  readonly #lastPrimary = new Map<string, string>();
  readonly #claimWindowMs: number;
  readonly #staggerMs: number;
  readonly #peerWaitMaxMs: number;

  constructor(opts: { claimWindowMs?: number; staggerMs?: number; peerWaitMaxMs?: number } = {}) {
    this.#claimWindowMs = opts.claimWindowMs ?? 300;
    this.#staggerMs = opts.staggerMs ?? 2200;
    // 8.3.2: Local GPU / GB10 models routinely take 15-25s per reply; wait up to 35s so secondary
    // companions receive the primary's actual reply instead of timing out blind and duplicating it.
    this.#peerWaitMaxMs = opts.peerWaitMaxMs ?? 35_000;
  }

  /** Record that a companion's bot has seen/is active in this Discord channel. */
  registerChannel(companionId: string, channelId: string): void {
    let set = this.#channels.get(channelId);
    if (!set) {
      set = new Set();
      this.#channels.set(channelId, set);
    }
    set.add(companionId);
  }

  /** Unregister a stopped companion from all channels. */
  unregister(companionId: string): void {
    for (const [ch, set] of this.#channels) {
      set.delete(companionId);
      if (!set.size) this.#channels.delete(ch);
    }
  }

  /** How many distinct companions on this server share this Discord channel. */
  peersInChannel(channelId: string): number {
    return this.#channels.get(channelId)?.size ?? 0;
  }

  /**
   * Coordinate turn order for one Discord message.
   * Returns immediately (`solo`) when only 1 companion is in this channel.
   */
  async claim(channelId: string, messageId: string, me: SocialClaimant): Promise<SocialClaimResult> {
    this.registerChannel(me.companionId, channelId);
    if (this.peersInChannel(channelId) < 2) {
      return { role: 'solo', peerReplies: [] };
    }
    const key = `${channelId}:${messageId}`;
    this.#pruneOld();
    let entry = this.#claims.get(key);
    if (!entry) {
      entry = {
        claimants: [],
        decided: false,
        order: [],
        peerReplies: [],
        decideWaiters: [],
        doneWaiters: [],
        primaryDone: false,
        createdAt: Date.now(),
      };
      this.#claims.set(key, entry);
      entry.timer = setTimeout(() => this.#finalizeDecision(channelId, key), this.#claimWindowMs);
      entry.timer.unref?.();
    }
    if (!entry.claimants.some((c) => c.companionId === me.companionId)) {
      entry.claimants.push(me);
    }
    // If every registered peer in this channel has already claimed, decide immediately without waiting!
    if (!entry.decided && entry.claimants.length >= this.peersInChannel(channelId)) {
      this.#finalizeDecision(channelId, key);
    }
    if (!entry.decided) {
      await new Promise<void>((resolve) => entry!.decideWaiters.push(resolve));
    }
    if (entry.claimants.length <= 1 || entry.primaryId === me.companionId) {
      return { role: entry.claimants.length <= 1 ? 'solo' : 'primary', peerReplies: [] };
    }
    // Secondary companion: wait for the primary companion to finish posting (bounded), then stagger naturally.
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
    if (rank >= 2 && entry.peerReplies.length >= 2) {
      return { role: 'secondary', peerReplies: entry.peerReplies.map(({ name, text }) => ({ name, text })), yield: true };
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
      peerReplies: entry.peerReplies.filter((p) => p.companionId !== me.companionId).map(({ name, text }) => ({ name, text })),
    };
  }

  /** Record a companion's posted reply (or pass/reaction) so waiting siblings see it and resume. */
  finish(channelId: string, messageId: string, companionId: string, companionName: string, replyText?: string): void {
    const entry = this.#claims.get(`${channelId}:${messageId}`);
    if (!entry) return;
    const clean = (replyText ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (clean && !entry.peerReplies.some((p) => p.companionId === companionId)) {
      entry.peerReplies.push({ companionId, name: companionName, text: clean });
    }
    if (entry.primaryId === companionId && !entry.primaryDone) {
      entry.primaryDone = true;
      for (const wake of entry.doneWaiters.splice(0)) wake();
    }
  }

  #finalizeDecision(channelId: string, key: string): void {
    const entry = this.#claims.get(key);
    if (!entry || entry.decided) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.decided = true;
    const prev = this.#lastPrimary.get(channelId);
    const ranked = [...entry.claimants].sort((a, b) => {
      if (a.addressed !== b.addressed) return a.addressed ? -1 : 1;
      if (Math.abs(a.affinity - b.affinity) > 0.12) return b.affinity - a.affinity;
      const aWasLast = a.companionId === prev ? 1 : 0;
      const bWasLast = b.companionId === prev ? 1 : 0;
      if (aWasLast !== bWasLast) return aWasLast - bWasLast;
      return a.companionId.localeCompare(b.companionId);
    });
    entry.order = ranked.map((c) => c.companionId);
    entry.primaryId = ranked[0]?.companionId;
    if (entry.primaryId) this.#lastPrimary.set(channelId, entry.primaryId);
    for (const wake of entry.decideWaiters.splice(0)) wake();
  }

  #pruneOld(): void {
    const now = Date.now();
    for (const [k, v] of this.#claims) {
      if (now - v.createdAt > 60_000) this.#claims.delete(k);
    }
    while (this.#claims.size > MAX_ACTIVE_CLAIMS) {
      const oldest = this.#claims.keys().next().value;
      if (!oldest) break;
      this.#claims.delete(oldest);
    }
  }

  reset(): void {
    for (const v of this.#claims.values()) {
      if (v.timer) clearTimeout(v.timer);
      for (const wake of v.decideWaiters) wake();
      for (const wake of v.doneWaiters) wake();
    }
    this.#claims.clear();
    this.#channels.clear();
    this.#lastPrimary.clear();
  }
}

/** Shared server-wide Discord broker instance across all companions in this process. */
export const discordSocialBroker = new DiscordSocialBroker();

/**
 * Parse natural reaction-only or reaction+text directives from a Discord casual reply:
 * - `[react: 😂]` -> `{ reaction: '😂', spoken: '' }` (reaction-only, no text spam!)
 * - `[react: 🔥] That setup is clean.` -> `{ reaction: '🔥', spoken: 'That setup is clean.' }`
 * - `(pass)` -> `{ pass: true, spoken: '' }` (quiet pass when a sibling already covered it)
 */
export function parseDiscordSocialDirective(raw: string): { spoken: string; reaction?: string; pass?: boolean } {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { spoken: '' };
  if (/^\(pass\)\.?$/i.test(trimmed)) return { spoken: '', pass: true };
  const m = /^\[react:\s*([^\]]{1,16})\]\s*([\s\S]*)$/i.exec(trimmed);
  if (m) {
    const emoji = m[1].trim();
    const rest = m[2].trim();
    return { spoken: rest, ...(emoji ? { reaction: emoji } : {}) };
  }
  return { spoken: trimmed };
}

/** Prompt cue given to a secondary sibling companion in a shared Discord channel. */
export function secondaryBrokerCue(peerReplies: Array<{ name: string; text: string }>): string {
  const peerLines = peerReplies.map((p) => `- ${p.name}: "${p.text.slice(0, 320)}"`).join('\n');
  return [
    'Multi-companion room awareness: another companion already responded to this message just moments ago:',
    peerLines || '(A sibling companion already jumped in.)',
    'Respond naturally like a second friend in the same chat: do NOT repeat what they already said. Either add a genuinely fresh angle/tease/follow-up in 1-2 short sentences, reply with ONLY `[react: <emoji>]` (for example `[react: 😂]` or `[react: 🔥]`) to drop a reaction without cluttering the chat, or reply `(pass)` to stay quiet if nothing else needs saying.',
  ].join('\n');
}
