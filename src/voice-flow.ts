/**
 * 7.14.0: Real-time voice & call realism helpers.
 * - Semantic End-of-Turn (EOT) timing: avoids cutting off mid-thought pauses while answering crisp turns faster.
 * - Exact spoken barge-in truncation: records only what the user actually heard before interrupting.
 * - Mood- and time-of-day-coupled prosody: gentle speaking-rate & warmth modulation within safe provider bounds.
 */
import type { CallMood } from './call-mood.ts';
import type { InnerState } from './inner.ts';

export interface EndOfTurnDecision {
  /** Recommended silence threshold in ms before closing the user's turn. */
  waitMs: number;
  /** Whether the transcript reads as mid-thought, complete, or neutral. */
  state: 'incomplete' | 'complete' | 'neutral';
}

const INCOMPLETE_TAIL = /\b(?:and|or|but|so|because|since|though|although|while|when|if|that|which|like|wait|um+|uh+|hmm+|er+|well|actually|basically|maybe|just|then|also|plus|still|about|with|for|to|of|in|on|at)\s*,?$/i;
const COMPLETE_SHORT = /^(?:yeah|yep|yes|no|nope|nah|sure|okay|ok|alright|right|got it|sounds good|thanks|thank you|bye|goodbye|stop|cancel|never mind|go ahead|do it|perfect|nice|cool|exactly|true|same|agreed)[.!?]*$/i;

/**
 * Semantic end-of-turn classifier. Extends pause tolerance (+850ms) when the user trails off
 * mid-clause ("so I was thinking about...") and trims delay (-350ms) on crisp complete responses.
 */
export function assessEndOfTurn(transcript: string, baseSilenceMs = 1100): EndOfTurnDecision {
  const s = String(transcript ?? '').trim();
  const base = Math.max(500, Math.min(3000, Math.round(baseSilenceMs)));
  if (!s) return { waitMs: base, state: 'neutral' };

  if (s.endsWith('...') || s.endsWith('…') || s.endsWith(',') || s.endsWith('—') || s.endsWith('-')) {
    return { waitMs: Math.min(2800, base + 850), state: 'incomplete' };
  }
  if (INCOMPLETE_TAIL.test(s)) {
    return { waitMs: Math.min(2800, base + 850), state: 'incomplete' };
  }
  if (COMPLETE_SHORT.test(s) || (s.endsWith('?') && s.length >= 6)) {
    return { waitMs: Math.max(550, base - 350), state: 'complete' };
  }
  if (/[.!]$/.test(s) && s.split(/\s+/).length >= 4) {
    return { waitMs: Math.max(650, base - 150), state: 'complete' };
  }
  return { waitMs: base, state: 'neutral' };
}

export const BARGE_IN_MARK = '… [interrupted]';

/**
 * Truncate an interrupted assistant reply to the exact spoken character boundary (word-aligned)
 * so conversation history only contains what the user actually heard before barging in.
 */
export function truncateAtSpoken(fullText: string, spokenChars: number): { text: string; truncated: boolean } {
  const raw = String(fullText ?? '').trim();
  if (!raw) return { text: '', truncated: false };
  const n = Math.max(0, Math.floor(spokenChars));
  if (n >= raw.length - 8) return { text: raw, truncated: false };
  if (n < 4) return { text: '[interrupted before speaking]', truncated: true };

  // Snap cleanly to the nearest word boundary around `n` without cutting a word in half.
  let cut = n;
  if (cut < raw.length && /\S/.test(raw[cut])) {
    const back = raw.lastIndexOf(' ', cut);
    if (back > Math.max(4, cut - 24)) cut = back;
  }
  const heard = raw.slice(0, cut).replace(/[,;:\-\s]+$/, '').trim();
  if (!heard) return { text: '[interrupted before speaking]', truncated: true };
  return { text: `${heard}${BARGE_IN_MARK}`, truncated: true };
}

export interface ProsodyAdjustment {
  speed: number;
  mood: CallMood | null;
}

/**
 * Modulate TTS speaking rate (±6% max, clamped to 0.75–1.25) and fallback emotional delivery
 * from live inner state + local hour (softer/slightly slower late at night, brighter on good news).
 */
export function prosodyForTurn(
  baseSpeed: number,
  inner: Pick<InnerState, 'valence' | 'concern' | 'irritation' | 'tension'> | undefined,
  textMood: CallMood | null,
  localHour: number,
  enabled: boolean,
): ProsodyAdjustment {
  const safeBase = Number.isFinite(baseSpeed) && baseSpeed > 0 ? baseSpeed : 1;
  if (!enabled) return { speed: safeBase, mood: textMood };

  let factor = 1;
  let mood = textMood;
  const lateNight = localHour >= 22 || localHour < 6;

  if (lateNight) {
    factor -= 0.04;
    if (!mood) mood = 'soft';
  }
  if (inner) {
    if (inner.concern >= 0.35) {
      factor -= 0.04;
      if (!mood) mood = 'warm';
    } else if (inner.valence >= 0.6 && !lateNight) {
      factor += 0.03;
    } else if (inner.valence <= -0.25) {
      factor -= 0.03;
      if (!mood) mood = 'soft';
    }
  }

  const clamped = Math.round(Math.min(1.25, Math.max(0.75, safeBase * factor)) * 100) / 100;
  return { speed: clamped, mood };
}
