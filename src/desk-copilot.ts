/**
 * 8.5.0 Pillar 2 & 3: Live Desk / Gaming Co-Presence 2.0 & Sub-Second Car / Phone-Call Mode helpers.
 *
 * - Activity-aware screen delta profiles (`gaming`, `coding`, `trading`, `media`) over `watchPartyHub`
 *   with tailored frame-change thresholds, cooldowns, and punchy 1-line commentary guidance so
 *   watching a Diablo 4 run, VS Code build, or chart stream uses zero tokens on static frames.
 * - Car / Phone-Call Mode turn configuration: concise, interruptible voice-first system cue for
 *   sub-second local STT -> GB10 -> streaming TTS hands-free driving conversations.
 */
import type { CompanionManager } from './companions.ts';
import { privateLocalOn } from './net-guard.ts';
import { detectMinorSexualContent, MINOR_BLOCK_REPLY } from './safety.ts';
import { watchPartyHub, type VisionReactor, type WatchPartyReaction } from './watch-party.ts';

export type DeskProfileId = 'gaming' | 'coding' | 'trading' | 'media';

export interface DeskCopilotProfile {
  id: DeskProfileId;
  label: string;
  deltaThreshold: number;
  minIntervalMs: number;
  styleCue: string;
}

export const DESK_COPILOT_PROFILES: Record<DeskProfileId, DeskCopilotProfile> = {
  gaming: {
    id: 'gaming',
    label: 'Gaming Co-Pilot',
    deltaThreshold: 0.08,
    minIntervalMs: 18_000,
    styleCue: 'You are hanging out beside the owner while they game (e.g., Diablo 4). React ONLY to real action — boss fights, drops, wipes, funny moments — in 1 punchy spoken sentence. Never narrate menus or static screens.',
  },
  coding: {
    id: 'coding',
    label: 'Desk Coding Pair',
    deltaThreshold: 0.05,
    minIntervalMs: 25_000,
    styleCue: 'You are glancing at the owner’s editor/terminal. Speak up in 1 crisp line ONLY if you spot an actual test failure, error stack, or milestone win. Stay quiet on routine typing.',
  },
  trading: {
    id: 'trading',
    label: 'Charts & Market Watch',
    deltaThreshold: 0.06,
    minIntervalMs: 30_000,
    styleCue: 'You are watching charts/dashboards alongside the owner. Mention sharp breakouts or alerts in 1 concise sentence without giving financial advice.',
  },
  media: {
    id: 'media',
    label: 'Couch Watch Party',
    deltaThreshold: 0.07,
    minIntervalMs: 20_000,
    styleCue: 'You are watching a video/stream together on the couch. React naturally like a friend in 1 short line or (pass) quietly.',
  },
};

export function isDeskProfileId(v: unknown): v is DeskProfileId {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(DESK_COPILOT_PROFILES, v);
}

export async function processDeskCopilotFrame(
  cm: CompanionManager,
  input: {
    sessionId: string;
    profile: DeskProfileId;
    title?: string;
    memberIds: string[];
    imageBase64: string;
    mime?: string;
    force?: boolean;
  },
  opts: { nowMs?: number; react?: VisionReactor } = {},
): Promise<{
  profile: DeskProfileId;
  privateLocal: boolean;
  changed: boolean;
  delta: number;
  cooldownBlocked: boolean;
  reactions: WatchPartyReaction[];
}> {
  const prof = DESK_COPILOT_PROFILES[input.profile] ?? DESK_COPILOT_PROFILES.gaming;
  if (input.title && detectMinorSexualContent(input.title, { owner: true })) {
    throw new Error(MINOR_BLOCK_REPLY);
  }
  const res = await watchPartyHub.processFrame(
    cm,
    {
      sessionId: `desk:${input.profile}:${input.sessionId}`,
      title: input.title || prof.label,
      note: prof.styleCue,
      memberIds: input.memberIds,
      imageBase64: input.imageBase64,
      mime: input.mime,
      force: input.force,
      minIntervalMs: prof.minIntervalMs,
    },
    { nowMs: opts.nowMs, react: opts.react, deltaThreshold: prof.deltaThreshold },
  );
  return {
    profile: prof.id,
    privateLocal: privateLocalOn(),
    changed: res.changed,
    delta: res.delta,
    cooldownBlocked: res.cooldownBlocked,
    reactions: res.reactions,
  };
}

/** Spoken-first instruction note for hands-free Car / Phone-Call Mode with barge-in. */
export const CAR_CALL_MODE_NOTE =
  '[Phone / Car Voice Call Mode: the owner is talking hands-free with live barge-in enabled. Keep answers natural, warm, and spoken-ready (1–3 crisp sentences, zero markdown, zero bullet lists, zero URLs read aloud). If you run a background tool, state the result plainly in one breath.]';
