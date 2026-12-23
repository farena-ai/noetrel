/**
 * 7.18.0 Pillar 6: Living Visual Identity — Real-Time Mood/Expression Presence State &
 * Wardrobe-Aware Spontaneous Candid Moment Planner.
 *
 * Connects each companion's Inner Mind + Time-of-Day + Wardrobe directly to:
 * 1. Live Presence Expression State (mood, aura intensity, idle activity, outfit cue) driving
 *    a subtle living breathing/mood-reactive avatar indicator in the chat header (respecting
 *    reduced-motion and Motion: Off).
 * 2. Spontaneous Candid Moment Planner — opt-in, rate-limited, face-consistent prompts ready
 *    for local ComfyUI or configured image engines, enforcing the EXACT same per-person
 *    social/intimacy boundary tier (`stranger` blocked, `friend` casual SFW, `flirty`/`romantic`
 *    warm SFW, `intimate` only in adult channels with Adult mode on).
 */
import type { AppContext } from './chat.ts';
import type { SocialTier } from './exclusivity.ts';
import { innerMindOf } from './inner-mind.ts';
import { detectMinorSexualContent } from './safety.ts';
import { adultModeOn } from './settings.ts';

function localHourOf(now: Date, timeZone?: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, ...(timeZone ? { timeZone } : {}) }).formatToParts(now);
    const h = Number(parts.find((p) => p.type === 'hour')?.value ?? now.getHours());
    return Number.isFinite(h) ? h % 24 : now.getHours();
  } catch {
    return now.getHours();
  }
}

export type VisualMood = 'calm' | 'happy' | 'playful' | 'caring' | 'focused' | 'sleepy' | 'pensive';

export interface LivingPresenceState {
  companionId: string;
  companionName: string;
  mood: VisualMood;
  auraIntensity: number; // 0.25..1.0
  outfit: string;
  activity: string;
  timeBucket: 'morning' | 'afternoon' | 'evening' | 'late-night';
  localHour: number;
  hasCustomLook: boolean;
}

export interface CandidMomentPolicyInput {
  optIn: boolean;
  privateLocal: boolean;
  tier: 'owner' | SocialTier;
  adultMode: boolean;
  adultChannel: boolean;
  lastSentAtMs: number;
  nowMs: number;
  cooldownHours?: number;
}

export interface CandidMomentPolicyDecision {
  allowed: boolean;
  style: 'casual-sfw' | 'warm-sfw' | 'glamour-adult' | 'blocked';
  reason: string;
}

/**
 * Deterministic policy guard for spontaneous candid photo moments across web, Discord, and Telegram.
 * Enforces exact per-person social/intimacy boundaries so photo sharing never outruns text boundaries.
 */
export function evaluateCandidMomentPolicy(input: CandidMomentPolicyInput): CandidMomentPolicyDecision {
  if (!input.optIn) {
    return { allowed: false, style: 'blocked', reason: 'Spontaneous candid moments are off for this companion.' };
  }
  const cooldownMs = Math.max(1, input.cooldownHours ?? 12) * 3_600_000;
  if (input.lastSentAtMs > 0 && (input.nowMs - input.lastSentAtMs) < cooldownMs) {
    return { allowed: false, style: 'blocked', reason: 'Cooldown active between spontaneous moments.' };
  }
  if (input.tier === 'stranger') {
    return { allowed: false, style: 'blocked', reason: 'Never sends candid photos to Stranger-tier contacts.' };
  }
  if (input.tier === 'friend') {
    return { allowed: true, style: 'casual-sfw', reason: 'Friend tier allows everyday casual SFW moments only.' };
  }
  if (input.tier === 'flirty' || input.tier === 'romantic') {
    return { allowed: true, style: 'warm-sfw', reason: 'Warm/romantic SFW portrait moments allowed.' };
  }
  if (input.tier === 'intimate') {
    if (input.adultMode && input.adultChannel) {
      return { allowed: true, style: 'glamour-adult', reason: 'Intimate tier in verified adult channel with Adult mode on.' };
    }
    return { allowed: true, style: 'warm-sfw', reason: 'Keeping SFW outside an adult-enabled channel.' };
  }
  // Owner 1-on-1 chat
  return {
    allowed: true,
    style: input.adultMode ? 'warm-sfw' : 'casual-sfw',
    reason: 'Owner personal chat.',
  };
}

function timeBucketFor(hour: number): 'morning' | 'afternoon' | 'evening' | 'late-night' {
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 17) return 'afternoon';
  if (hour >= 17 && hour < 22) return 'evening';
  return 'late-night';
}

const DEFAULT_ACTIVITY: Record<'morning' | 'afternoon' | 'evening' | 'late-night', string> = {
  morning: 'sipping morning coffee by sunlit window',
  afternoon: 'at her desk in soft afternoon daylight',
  evening: 'unwinding in warm evening lamp light',
  'late-night': 'cozy late-night lounge glow',
};

const DEFAULT_OUTFIT: Record<'morning' | 'afternoon' | 'evening' | 'late-night', string> = {
  morning: 'relaxed knit sweater and coffee mug in hand',
  afternoon: 'casual layered everyday outfit',
  evening: 'comfortable soft loungewear',
  'late-night': 'oversized cozy hoodie',
};

/** Compute real-time Living Visual Presence state for a companion from her Inner Mind, wardrobe, and local hour. */
export function livePresenceState(app: AppContext): LivingPresenceState {
  const s = app.settings.get();
  const now = app.now();
  const hour = localHourOf(now, s.timeZone);
  const bucket = timeBucketFor(hour);

  let mood: VisualMood = bucket === 'late-night' ? 'sleepy' : 'calm';
  let auraIntensity = 0.45;
  try {
    const drives = innerMindOf(app.store.db).drives(now);
    const inner = app.inner?.get?.();
    if (inner && inner.concern >= 0.4) {
      mood = 'caring';
      auraIntensity = 0.65;
    } else if (bucket === 'late-night' && drives.curiosity < 0.6) {
      mood = 'sleepy';
      auraIntensity = 0.35;
    } else if (drives.creative >= 0.72) {
      mood = 'playful';
      auraIntensity = 0.85;
    } else if (drives.curiosity >= 0.72) {
      mood = 'focused';
      auraIntensity = 0.72;
    } else if (drives.connection >= 0.68) {
      mood = 'happy';
      auraIntensity = 0.78;
    } else if (drives.autonomy >= 0.72) {
      mood = 'pensive';
      auraIntensity = 0.55;
    }
  } catch { /* fallback to clock-derived mood */ }

  const rawWardrobe = (s as unknown as { wardrobe?: { wearing?: string; current?: string } }).wardrobe;
  const outfit = (rawWardrobe?.wearing || rawWardrobe?.current || '').trim().slice(0, 120) || DEFAULT_OUTFIT[bucket];
  const activity = DEFAULT_ACTIVITY[bucket];

  return {
    companionId: app.companionId ?? 'main',
    companionName: app.persona.name,
    mood,
    auraIntensity: Math.round(auraIntensity * 100) / 100,
    outfit,
    activity,
    timeBucket: bucket,
    localHour: hour,
    hasCustomLook: Boolean(app.look?.custom),
  };
}

export interface CandidMomentPlan {
  prompt: string;
  negativePrompt: string;
  caption: string;
  presence: LivingPresenceState;
  style: CandidMomentPolicyDecision['style'];
}

/** Build a face-consistent ComfyUI / image-engine prompt matching her live mood, wardrobe, and time of day. */
export function planCandidMoment(
  app: AppContext,
  opts: { sceneHint?: string; tier?: 'owner' | SocialTier; adultChannel?: boolean } = {},
): CandidMomentPlan {
  const presence = livePresenceState(app);
  const sceneHint = (opts.sceneHint ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (sceneHint && detectMinorSexualContent(sceneHint, { owner: true })) {
    throw new Error('That scene description is not allowed.');
  }
  const tier = opts.tier ?? 'owner';
  const decision = evaluateCandidMomentPolicy({
    optIn: true,
    privateLocal: false,
    tier,
    adultMode: adultModeOn(app.settings.get()),
    adultChannel: Boolean(opts.adultChannel),
    lastSentAtMs: 0,
    nowMs: app.now().getTime(),
  });
  if (!decision.allowed) {
    throw new Error(decision.reason);
  }
  const moodDesc: Record<VisualMood, string> = {
    calm: 'relaxed natural expression, gentle warmth',
    happy: 'bright genuine smile, candid warmth',
    playful: 'mischievous playful smirk, lively eyes',
    caring: 'soft attentive eyes, comforting smile',
    focused: 'curious thoughtful glance toward camera',
    sleepy: 'cozy tired half-smile, soft ambient lighting',
    pensive: 'quiet reflective look, candid documentary feel',
  };
  const lighting = presence.timeBucket === 'morning'
    ? 'soft natural morning sunlight'
    : presence.timeBucket === 'afternoon'
      ? 'bright natural window light'
      : presence.timeBucket === 'evening'
        ? 'warm golden indoor lamp lighting'
        : 'cozy dim late-night ambient lighting';
  const scene = sceneHint || presence.activity;
  const prompt = [
    `Candid natural adult portrait photograph of ${presence.companionName}, preserving exact facial identity.`,
    `Wearing ${presence.outfit}.`,
    `Mood: ${moodDesc[presence.mood]}.`,
    `Scene: ${scene}, ${lighting}, natural 35mm candid camera feel, realistic skin texture.`,
  ].join(' ');
  const negativePrompt = 'extra fingers, deformed face, changing identity, cartoon, watermark, text, blurry, low quality';
  const caption = sceneHint
    ? `Quick candid moment — ${sceneHint.slice(0, 80)}.`
    : `${presence.timeBucket === 'morning' ? 'Morning' : presence.timeBucket === 'late-night' ? 'Late-night' : 'Quick'} check-in — ${presence.activity}.`;

  return { prompt, negativePrompt, caption, presence, style: decision.style };
}
