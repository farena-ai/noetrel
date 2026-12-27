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

/** Common Discord/Slack `:shortcode:` names mapped to actual Unicode emoji for native reactions. */
const DISCORD_EMOJI_SHORTCODES: Readonly<Record<string, string>> = {
  candle: '🕯️',
  fire: '🔥',
  flame: '🔥',
  rocket: '🚀',
  heart: '❤️',
  red_heart: '❤️',
  joy: '😂',
  laughing: '😂',
  rofl: '🤣',
  smirk: '😏',
  wink: '😉',
  sunglasses: '😎',
  rolling_eyes: '🙄',
  skull: '💀',
  sob: '😭',
  sweat_smile: '😅',
  thinking: '🤔',
  exploding_head: '🤯',
  mind_blown: '🤯',
  saluting_face: '🫡',
  salute: '🫡',
  shrug: '🤷',
  facepalm: '🤦',
  thumbsup: '👍',
  '+1': '👍',
  thumbs_up: '👍',
  thumbsdown: '👎',
  '-1': '👎',
  clap: '👏',
  pray: '🙏',
  raised_hands: '🙌',
  wave: '👋',
  ok_hand: '👌',
  muscle: '💪',
  handshake: '🤝',
  crossed_fingers: '🤞',
  eyes: '👀',
  brain: '🧠',
  '100': '💯',
  sparkles: '✨',
  zap: '⚡',
  star: '⭐',
  tada: '🎉',
  party_popper: '🎉',
  confetti_ball: '🎊',
  trophy: '🏆',
  crown: '👑',
  gem: '💎',
  money_with_wings: '💸',
  coffee: '☕',
  whiskey: '🥃',
  tumbler_glass: '🥃',
  clinking_glasses: '🥂',
  champagne_glass: '🥂',
  beers: '🍻',
  beer: '🍺',
  wine_glass: '🍷',
  wrench: '🔧',
  hammer_and_wrench: '🛠️',
  tools: '🛠️',
  hammer: '🔨',
  gear: '⚙️',
  shield: '🛡️',
  lock: '🔒',
  key: '🗝️',
  old_key: '🗝️',
  books: '📚',
  book: '📖',
  test_tube: '🧪',
  microphone: '🎤',
  control_knobs: '🎛️',
  clapper: '🎬',
  vhs: '📼',
  bus: '🚌',
  racing_car: '🏎️',
  brick: '🧱',
  bricks: '🧱',
  building_construction: '🏗️',
  dart: '🎯',
  bullseye: '🎯',
  check: '✅',
  white_check_mark: '✅',
  x: '❌',
  warning: '⚠️',
  bulb: '💡',
  bug: '🐛',
  memo: '📝',
  package: '📦',
  computer: '💻',
  desktop: '🖥️',
  keyboard: '⌨️',
  house: '🏠',
  moon: '🌙',
  sun: '☀️',
  puzzle_piece: '🧩',
};

/** Resolve a Unicode emoji or `:shortcode:` into a valid Unicode emoji for Discord reactions. */
export function resolveDiscordEmoji(raw: string): string | undefined {
  const s = String(raw ?? '').trim();
  if (!s) return undefined;
  const sc = /^:?([a-z0-9_+-]{1,36}):?$/i.exec(s);
  if (sc) {
    const key = sc[1].toLowerCase().replace(/[\s-]+/g, '_');
    return DISCORD_EMOJI_SHORTCODES[key];
  }
  if (/\p{Extended_Pictographic}/u.test(s)) return s;
  return undefined;
}

/**
 * Parse natural reaction-only or reaction+text directives from a Discord casual reply:
 * - `[react: 😂]` -> `{ reaction: '😂', spoken: '' }` (reaction-only, no text spam!)
 * - `[react: :candle:]` -> `{ reaction: '🕯️', spoken: '' }` (shortcode resolved to Unicode!)
 * - `[react: 🔥] That setup is clean.` -> `{ reaction: '🔥', spoken: 'That setup is clean.' }`
 * - `(pass)` -> `{ pass: true, spoken: '' }` (quiet pass when a sibling already covered it)
 */
export function parseDiscordSocialDirective(raw: string): { spoken: string; reaction?: string; pass?: boolean } {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { spoken: '' };
  if (/^\(pass\)\.?$/i.test(trimmed)) return { spoken: '', pass: true };
  const m = /^\[react:\s*([^\]]{1,40})\]\s*([\s\S]*)$/i.exec(trimmed);
  if (m) {
    const emoji = resolveDiscordEmoji(m[1]);
    const rest = m[2].trim();
    return { spoken: rest, ...(emoji ? { reaction: emoji } : {}) };
  }
  return { spoken: trimmed };
}

const ECHO_STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'are', 'was', 'were', 'have', 'has', 'had',
  'not', 'but', 'just', 'out', 'now', 'all', 'can', 'its', 'get', 'got', 'what', 'how', 'who', 'when',
  'where', 'why', 'still', 'been', 'from', 'into', 'about', 'after', 'before', 'here', 'there', 'they',
  'them', 'their', 'she', 'her', 'him', 'his', 'one', 'two', 'too', 'very', 'really', 'yeah', 'yep', 'nah',
  'lol', 'haha', 'well', 'also', 'then', 'than', 'only', 'more', 'some', 'much', 'like', 'going', 'gonna',
  'want', 'tell', 'say', 'said', 'know', 'think', 'look', 'make', 'take', 'come', 'back', 'over', 'down',
  'off', 'right', 'good', 'nice', 'time', 'day', 'way', 'both', 'same', 'thing', 'stuff', 'actually',
]);

function contentTokens(text: string): string[] {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[*_~`"“”()[\]]/g, ' ')
    .replace(/['’]s\b/g, '')
    .split(/[^a-z0-9]+/i)
    .filter((w) => w.length >= 3 && !ECHO_STOPWORDS.has(w));
}

function contentBigrams(tokens: string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i++) out.add(`${tokens[i]} ${tokens[i + 1]}`);
  return out;
}

/**
 * 8.3.3: Detects when a secondary companion's unaddressed reply echoes/parrots the primary
 * companion's reply (reusing the same content words, jokes, or phrasing) so Discord doesn't get
 * two overlapping mini-essays back-to-back.
 */
export function isPeerEcho(peerTexts: string[], candidate: string): boolean {
  const candToks = contentTokens(candidate);
  const candSet = new Set(candToks);
  if (candSet.size < 4) return false;
  const candBi = contentBigrams(candToks);
  for (const peer of peerTexts) {
    const peerToks = contentTokens(peer);
    const peerSet = new Set(peerToks);
    if (peerSet.size < 4) continue;
    let sharedWords = 0;
    for (const w of candSet) if (peerSet.has(w)) sharedWords++;
    const ratio = sharedWords / Math.min(peerSet.size, candSet.size);
    const peerBi = contentBigrams(peerToks);
    let sharedBi = 0;
    for (const bi of candBi) if (peerBi.has(bi)) sharedBi++;
    if ((sharedWords >= 4 && ratio >= 0.34) || sharedBi >= 2 || (sharedWords >= 4 && sharedBi >= 1)) return true;
  }
  return false;
}

/** Prompt cue given to a secondary sibling companion in a shared Discord channel. */
export function secondaryBrokerCue(peerReplies: Array<{ name: string; text: string }>): string {
  const peerLines = peerReplies.map((p) => `- ${p.name}: "${p.text.slice(0, 320)}"`).join('\n');
  return [
    'Multi-companion room awareness: another companion already responded to this message just moments ago:',
    peerLines || '(A sibling companion already jumped in.)',
    'Act like a real second friend in the same room — do NOT pile on a second paragraph or echo their reply. If they already covered the moment naturally (an arrival, a quick reaction, or casual banter), prefer replying with ONLY `[react: <emoji>]` using an actual Unicode emoji (for example `[react: 🥃]` or `[react: 😂]`, NEVER colon shortcodes like `:candle:`) or `(pass)` to stay quiet. Only speak if you have a genuinely distinct 1–2 line side-comment or playful tease, and NEVER reuse their key words, jokes, callbacks, or sentence structure.',
  ].join('\n');
}
