/**
 * 7.14.0: Conversational realism, rhythm governance, unified turn brief, and opt-in multi-beat flow.
 * Pure deterministic hot-path logic (zero extra model latency). Per-companion settings live under
 * `settings.realism` (in COMPANION_KEYS, isolated per agent).
 */
import type { AppContext, TurnOptions } from './chat.ts';
import type { Settings } from './settings.ts';
import type { Conversation, StoredMessage } from './store.ts';

export const CONVERSATION_FLOW_MARK = '[Conversation flow v1]\n';

export interface RealismSettings {
  /** Rhythm governor: prevent question streaks, repeated openers, and mismatched essay length. */
  rhythmGovernor: boolean;
  /** Living story arcs & 1-hop associative memory expansion across people/topics. */
  narrativeMemory: boolean;
  /** Per-companion shared lore / inside jokes with cooldown enforcement. */
  sharedLore: boolean;
  /** Rolling implicit atmosphere reader (deterministic + optional async post-turn pass). */
  implicitAtmosphere: boolean;
  /** Optional non-blocking post-turn model pass for deeper unspoken subtext (respects private-local). */
  asyncAtmosphere: boolean;
  /** Per-companion cross-channel "top of mind" strip (strictly separated by personal/work & private walls). */
  crossChannelMind: boolean;
  /** Time-of-day progression on her daily life and moment-anchored proactive check-ins. */
  livingDay: boolean;
  /** Semantic end-of-turn detection, exact spoken barge-in truncation, and mood/time prosody on calls. */
  voiceFlow: boolean;
  /** Opt-in natural multi-beat splitting on casual chat replies (off by default). */
  multiBeat: boolean;
  /** Opt-in rapid double-text coalescing window in ms (0 = off, or 1500 / 2500 / 4000). */
  coalesceMs: number;
}

export const COALESCE_OPTIONS = [0, 1500, 2500, 4000] as const;

export const DEFAULT_REALISM: RealismSettings = {
  rhythmGovernor: true,
  narrativeMemory: true,
  sharedLore: true,
  implicitAtmosphere: true,
  asyncAtmosphere: false,
  crossChannelMind: true,
  livingDay: true,
  voiceFlow: true,
  multiBeat: false,
  coalesceMs: 0,
};

export function cleanRealism(v: unknown): RealismSettings {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  const bool = (k: keyof RealismSettings, fallback: boolean): boolean => {
    const val = o[k];
    return typeof val === 'boolean' ? val : fallback;
  };
  const rawMs = Number(o.coalesceMs);
  const coalesceMs = Number.isFinite(rawMs) && (COALESCE_OPTIONS as readonly number[]).includes(rawMs)
    ? rawMs
    : DEFAULT_REALISM.coalesceMs;
  return {
    rhythmGovernor: bool('rhythmGovernor', DEFAULT_REALISM.rhythmGovernor),
    narrativeMemory: bool('narrativeMemory', DEFAULT_REALISM.narrativeMemory),
    sharedLore: bool('sharedLore', DEFAULT_REALISM.sharedLore),
    implicitAtmosphere: bool('implicitAtmosphere', DEFAULT_REALISM.implicitAtmosphere),
    asyncAtmosphere: bool('asyncAtmosphere', DEFAULT_REALISM.asyncAtmosphere),
    crossChannelMind: bool('crossChannelMind', DEFAULT_REALISM.crossChannelMind),
    livingDay: bool('livingDay', DEFAULT_REALISM.livingDay),
    voiceFlow: bool('voiceFlow', DEFAULT_REALISM.voiceFlow),
    multiBeat: bool('multiBeat', DEFAULT_REALISM.multiBeat),
    coalesceMs,
  };
}

export function realismSettings(app: Pick<AppContext, 'settings'>): RealismSettings {
  return cleanRealism((app.settings.get() as Settings & { realism?: Partial<RealismSettings> }).realism);
}

export type RealismScope = 'none' | 'room' | 'owner-work' | 'owner-full';

/** Strip leading `[Speaker]: ` tags added by Discord server / shared-room bridges. */
export function stripSpeakerPrefix(text: string): string {
  return String(text ?? '').replace(/^\s*\[[^\]]{1,60}\]:\s*/, '').trim();
}

/**
 * Determine which conversational realism layers are safe and appropriate for a turn:
 * - `'owner-full'`: 1:1 owner chats (web, Discord DM, Telegram DM) -> full stack.
 * - `'owner-work'`: owner-authenticated Discord work rooms -> rhythm + atmosphere + work-space arcs & working_mind (never personal lore/arcs/mind).
 * - `'room'`: Discord server channels, Telegram groups, and multi-companion group chats -> strictly room-scoped rhythm & deterministic atmosphere ONLY (zero owner private memory/arcs/lore/mind).
 * - `'none'`: demo, replay, external/outside apps, bot turns, farewells, handoffs, or non-chat modes.
 */
export function realismScope(
  app: Pick<AppContext, 'demo' | 'member' | 'offRecord'>,
  conv: Pick<Conversation, 'mode' | 'channel' | 'partner'>,
  opts: Pick<TurnOptions, 'replay' | 'group' | 'externalApp' | 'outside' | 'partnerAuthor' | 'untrusted' | 'clientHistory' | 'recorder' | 'discordTurn'>,
  directOwnerInput: boolean,
): RealismScope {
  if (app.demo || app.offRecord || conv.mode !== 'chat') return 'none';
  if (opts.replay || opts.externalApp || opts.outside || opts.untrusted || opts.clientHistory || opts.recorder) return 'none';
  if (opts.discordTurn?.bot || opts.discordTurn?.farewell) return 'none';
  if (directOwnerInput && !opts.group && !conv.partner) return 'owner-full';
  if (!app.member && !conv.partner && !opts.partnerAuthor && !opts.group && /^discord-work(?:-nsfw)?$/.test(conv.channel)) {
    return 'owner-work';
  }
  if (
    (conv.partner && /^(?:discord|telegram)(?:-nsfw)?$/.test(conv.channel))
    || (opts.group && !opts.group.handoff)
  ) {
    return 'room';
  }
  return 'none';
}

const STOCK_OPENERS = /^(?:yeah|yes|oh|honestly|totally|absolutely|definitely|great|sure|well|actually|that['’]s such a|i totally|i completely|i hear you|you['’]re so right)\b/i;

function openingToken(text: string): string {
  const clean = text.trim().replace(/^[*_~`"'“”‘’(\[]+/, '');
  const m = /^([\p{L}]+(?:['’][\p{L}]+)?)/u.exec(clean);
  return m ? m[1].toLowerCase() : '';
}

function endsWithQuestion(text: string): boolean {
  const trimmed = text.trim().replace(/["'”’)\]*_]+$/, '').trim();
  return trimmed.endsWith('?');
}

export interface RhythmAnalysis {
  questionStreak: number;
  repeatedOpener: string | null;
  stockOpenerStreak: number;
  lengthMismatch: boolean;
  registerReset: boolean;
  cues: string[];
}

/**
 * Inspect recent conversation turns (pure, O(1) over last 8 messages) to detect AI conversational
 * drift: trailing question streaks, repeated openings, over-validation openers, length mismatch on
 * short casual beats, and lingering tool/engineering register when returning to casual chat.
 */
export function analyzeRhythm(
  recent: readonly StoredMessage[],
  userText: string,
  opts: { casual: boolean; taskFocused: boolean; minCuriosity?: boolean; highTalkative?: boolean } = { casual: true, taskFocused: false },
): RhythmAnalysis {
  const empty: RhythmAnalysis = {
    questionStreak: 0,
    repeatedOpener: null,
    stockOpenerStreak: 0,
    lengthMismatch: false,
    registerReset: false,
    cues: [],
  };
  if (!opts.casual || opts.taskFocused) return empty;
  const tail = recent.slice(-10);
  const assistantReplies = tail
    .filter((m) => m.role === 'assistant' && m.content.trim().length > 0 && !(m.meta && typeof m.meta === 'object' && 'groupFrom' in m.meta && m.meta.groupFrom))
    .slice(-5);
  if (!assistantReplies.length) return empty;

  let questionStreak = 0;
  for (let i = assistantReplies.length - 1; i >= 0; i--) {
    if (endsWithQuestion(assistantReplies[i].content)) questionStreak++;
    else break;
  }

  const openerCounts = new Map<string, number>();
  let repeatedOpener: string | null = null;
  for (const m of assistantReplies.slice(-4)) {
    const tok = openingToken(m.content);
    if (!tok || tok.length < 2) continue;
    const n = (openerCounts.get(tok) ?? 0) + 1;
    openerCounts.set(tok, n);
    if (n >= 2) repeatedOpener = tok;
  }

  let stockOpenerStreak = 0;
  for (let i = assistantReplies.length - 1; i >= 0; i--) {
    if (STOCK_OPENERS.test(assistantReplies[i].content.trim())) stockOpenerStreak++;
    else break;
  }

  const trimmedUser = stripSpeakerPrefix(userText);
  const shortCasual = trimmedUser.length > 0 && trimmedUser.length <= 65 && !trimmedUser.includes('?') && !trimmedUser.includes('\n');
  const avgAssistantLen = assistantReplies.slice(-3).reduce((n, m) => n + m.content.length, 0) / Math.min(3, assistantReplies.length);
  const lengthMismatch = !opts.highTalkative && shortCasual && avgAssistantLen >= 180 && avgAssistantLen > trimmedUser.length * 4;

  // Detect transition from tool/code-heavy turn back to casual chat.
  const prevAssistant = assistantReplies[assistantReplies.length - 1];
  const prevHadTools = Boolean(
    (prevAssistant.meta && typeof prevAssistant.meta === 'object' && ('steps' in prevAssistant.meta || 'toolCalls' in prevAssistant.meta))
    || tail.some((m) => m.role === 'tool' && m.id < (prevAssistant.id ?? Number.MAX_SAFE_INTEGER) && m.id > (assistantReplies[assistantReplies.length - 2]?.id ?? 0))
    || /```[\s\S]{40,}```/.test(prevAssistant.content),
  );
  const registerReset = prevHadTools && trimmedUser.length <= 160 && !/[`{}]|\b(?:code|bug|error|test|file|deploy|git|build|branch|commit)\b/i.test(trimmedUser);

  const cues: string[] = [];
  if (questionStreak >= 2 && !opts.minCuriosity) {
    cues.push('Your last few replies ended with questions; this time react naturally on a statement and let them lead unless they asked for something.');
  }
  if (repeatedOpener) {
    cues.push(`Avoid opening with "${repeatedOpener}" again; vary how you start.`);
  } else if (stockOpenerStreak >= 2) {
    cues.push('Skip stock validation openers ("Yeah", "Honestly", "I totally get that") and jump straight into a real reaction.');
  }
  if (lengthMismatch) {
    cues.push('Match their brief, casual energy in 1–2 natural lines instead of a long paragraph.');
  }
  if (registerReset) {
    cues.push('Drop technical/assistant formatting and return to your natural conversational voice.');
  }

  return { questionStreak, repeatedOpener, stockOpenerStreak, lengthMismatch, registerReset, cues };
}

export interface FlowBriefInput {
  rhythm?: RhythmAnalysis;
  atmosphere?: string;
  topOfMind?: string;
  arcs?: string;
  lore?: string;
  dayPhase?: string;
  innerMind?: string;
  relationships?: string;
  maxChars?: number;
}

/**
 * Unified Turn Brief: merges active conversational realism cues into one compact, natural note
 * instead of piling up separate bracketed system blocks.
 */
export function buildTurnFlowBrief(input: FlowBriefInput): string | undefined {
  const maxChars = input.maxChars ?? 950;
  const parts: string[] = [];
  // Priority order: emotional atmosphere > relationships/confidences > inner mind > cross-channel continuity > rhythm > active life arcs > lore > day phase
  const ordered = [
    input.atmosphere?.trim(),
    input.relationships?.trim(),
    input.innerMind?.trim(),
    input.topOfMind?.trim(),
    ...(input.rhythm?.cues.slice(0, 2) ?? []),
    input.arcs?.trim(),
    input.lore?.trim(),
    input.dayPhase?.trim(),
  ].filter((x): x is string => Boolean(x));
  if (!ordered.length) return undefined;

  let used = CONVERSATION_FLOW_MARK.length;
  for (const line of ordered) {
    const clean = line.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const next = parts.length ? `\n- ${clean}` : `- ${clean}`;
    if (used + next.length > maxChars) break;
    parts.push(clean);
    used += next.length;
  }
  if (!parts.length) return undefined;
  return `${CONVERSATION_FLOW_MARK}${parts.map((p) => `- ${p}`).join('\n')}`;
}

export interface NaturalBeat {
  text: string;
  delayMs: number;
}

/**
 * Opt-in multi-beat texting splitter for casual chat replies. Never splits replies containing code,
 * markdown lists, tables, links, headings, or long essays. Returns 1 beat when splitting isn't natural.
 */
export function splitNaturalBeats(reply: string, opts: { enabled: boolean; casual: boolean }): NaturalBeat[] {
  const text = String(reply ?? '').trim();
  if (!text) return [];
  if (!opts.enabled || !opts.casual) return [{ text, delayMs: 0 }];
  if (text.length < 36 || text.length > 420) return [{ text, delayMs: 0 }];
  if (/```|^#{1,6}\s|^\s*[-*+]\s|^\s*\d+\.\s|https?:\/\/|\|/m.test(text)) return [{ text, delayMs: 0 }];

  // Prefer explicit paragraph breaks first (up to 3 short paragraphs).
  const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  if (paras.length >= 2 && paras.length <= 3 && paras.every((p) => p.length <= 220)) {
    return paras.map((p, idx) => ({
      text: p,
      delayMs: idx === 0 ? 0 : Math.min(1600, Math.max(650, Math.round(p.length * 14))),
    }));
  }

  // Otherwise split a short 2–3 sentence casual reply after a crisp reaction opener (<= 65 chars).
  const sentences = text.split(/(?<=[.!?…])\s+(?=["“‘(]?[\p{Lu}\p{N}])/u).map((s) => s.trim()).filter(Boolean);
  if (sentences.length >= 2 && sentences.length <= 3 && sentences[0].length <= 70) {
    const first = sentences[0];
    const rest = sentences.slice(1).join(' ');
    if (rest.length >= 16) {
      return [
        { text: first, delayMs: 0 },
        { text: rest, delayMs: Math.min(1500, Math.max(700, Math.round(rest.length * 12))) },
      ];
    }
  }
  return [{ text, delayMs: 0 }];
}
