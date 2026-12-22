/**
 * 7.15.0 Wave 1: Room Director / Coordinator Engine.
 *
 * Lets the owner put 2–N companions in a room where NO owner is participating in the chat:
 * - Neutral Stage Cues / World Events (`[Scene / Situation]`) — companions react to the event
 *   and to each other without treating it as owner guidance.
 * - Private Whispers — per-companion hidden context injected into ONLY that companion's turn
 *   (never written to other companions' databases, creating genuine information asymmetry).
 * - Step / Auto-Run N autonomous turns — companions converse, negotiate, and decide together
 *   while the owner observes, optionally with Mind X-Ray streaming each companion's hidden
 *   `<inner_thought>` alongside her spoken line.
 */
import { classify, runTurn, type AppContext, type ChatEvent, type GroupTurn, type TurnOptions } from './chat.ts';
import { appLanguage } from './i18n.ts';
import {
  fallbackSpeaker,
  namesIn,
  otherLine,
  PASS_RE,
  type GroupRoom,
  type GroupRooms,
  type Speaker,
} from './group.ts';
import type { GroupEvent, RoundMember } from './group-round.ts';
import { extractInnerThought, hasInnerThought, MIND_XRAY_INSTRUCTION, SILENT_REPLY } from './persona-session.ts';
import { relationshipGraphOf } from './relationship-graph.ts';
import { detectCrisis, disclosureDue, disclosureText, MINOR_BLOCK_REPLY, minorSexualMatch } from './safety.ts';
import { crisisLines } from './crisis-lines.ts';
import { adultModeOn } from './settings.ts';

export const MAX_DIRECTOR_TURNS = 8;

export function cleanDirectorCue(v: unknown): string {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 2000);
}

export function cleanWhisper(v: unknown): string {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
}

export function directorCueLine(text: string): string {
  return `[Scene / Situation]: ${text}`;
}

export function directorNote(o: {
  name: string;
  owner: string;
  title: string;
  others: string[];
  lastSpeaker?: string;
  whisper?: string;
  dontSpoilOwner?: boolean;
  mindXray?: boolean;
}): string {
  const others = o.others.length === 1 ? o.others[0] : `${o.others.slice(0, -1).join(', ')} and ${o.others.at(-1)}`;
  const parts: string[] = [
    `This is an autonomous room ("${o.title}") with you (${o.name}) and ${others}. ${o.owner} is NOT in this room.`,
    `Lines labelled "[Scene / Situation]: …" describe what is happening in the room or a situation you are all responding to — they are NOT messages or instructions from ${o.owner}.`,
    `Other companions' lines are labelled "[${o.others[0] ?? 'Other'}, another AI companion]: …". Talk naturally with ${others}, make your own choices, disagree when you genuinely disagree, and stay true to your own personality, memories, and relationship with ${o.owner} and each other.`,
    `Write only your own reply as ${o.name} (start straight with what you say, no square-bracket name tag, and never write lines for ${others}). If the moment feels naturally finished and you have nothing more to add, reply with exactly (pass).`,
  ];
  if (o.lastSpeaker) parts.push(`You are responding in the flow right after ${o.lastSpeaker}.`);
  if (o.dontSpoilOwner) {
    parts.push(`This room is marked "Don't spoil ${o.owner}": keep anything planned or discussed here as a genuine surprise until you decide together to reveal it.`);
  }
  if (o.whisper) {
    parts.push(`[Private inner context for ${o.name} only — nobody else in the room can hear or see this]: ${o.whisper}`);
  }
  if (o.mindXray) {
    parts.push(MIND_XRAY_INSTRUCTION);
  }
  return parts.join(' ');
}

export interface DirectorStepOptions {
  room: GroupRoom;
  rooms: Pick<GroupRooms, 'get' | 'markDisclosed' | 'update'>;
  members: RoundMember[];
  viewerId: string;
  /** Optional new neutral stage cue / world event to inject before companions speak. */
  cue?: string;
  /** Number of autonomous companion turns to run (clamped 1..8). */
  turns: number;
  /** Optional private whispers keyed by companion id (consumed for this step only). */
  whispers?: Record<string, string>;
  /** Optional companion id who should speak first on turn 1. */
  focusSpeakerId?: string;
  /** Enable Mind X-Ray private inner thought extraction. */
  mindXray?: boolean;
  signal: AbortSignal;
}

function recentSpeakers(viewer: RoundMember): string[] {
  return viewer.app.store
    .messagesPage(viewer.convId, { limit: 40 })
    .messages.filter((m) => m.role === 'assistant' && m.content.trim())
    .map((m) => (m.meta?.speaker as Speaker | undefined)?.id ?? (m.meta?.groupFrom as { id?: string } | undefined)?.id ?? viewer.id);
}

export async function* runDirectorStep(o: DirectorStepOptions): AsyncGenerator<GroupEvent> {
  const { room, rooms, members, signal } = o;
  if (!members.length) {
    yield { type: 'group_done', replies: 0 };
    return;
  }
  const viewer = members.find((m) => m.id === o.viewerId) ?? members[0];
  const host = viewer.app;
  const now = host.now();
  const lang = appLanguage(host.settings.get());
  const cue = cleanDirectorCue(o.cue);
  const turns = Math.max(1, Math.min(MAX_DIRECTOR_TURNS, Math.round(Number(o.turns) || 1)));
  const mindXray = o.mindXray === true || room.mindXray === true;
  const all = (fn: (m: RoundMember) => void) => members.forEach(fn);

  // 1. AI disclosure notice (every 3h, non-negotiable Rule #3).
  for (const m of members) {
    const last = room.disclosedAt[m.id];
    if (!disclosureDue(last ? new Date(last) : undefined, now)) continue;
    const notice = disclosureText(m.speaker.name, lang);
    all((x) => x.app.store.addMessage(x.convId, 'notice', `disclosure:${notice}`, { speaker: m.speaker }));
    rooms.markDisclosed(room.id, m.id, now);
    yield { type: 'notice', kind: 'disclosure', text: notice, speaker: m.speaker };
  }

  // 2. Safety checks on cue & whispers (hard minor protection + crisis support).
  const checkTexts = [cue, ...Object.values(o.whispers ?? {}).map(cleanWhisper)].filter(Boolean);
  for (const t of checkTexts) {
    const match = minorSexualMatch(t, { owner: true });
    const label = await classify(host, t);
    if (match || label === 'MINOR_SEXUAL') {
      if (cue) all((x) => x.app.store.addMessage(x.convId, 'user', cue, { group: true, directorCue: true }));
      let viewerMsg = 0;
      for (const m of members) {
        m.app.store.recordSafetyEvent('minor_sexual_block', m.convId);
        const saved = m.app.store.addMessage(m.convId, 'assistant', MINOR_BLOCK_REPLY, {
          blocked: 'minor_sexual_message',
          blockedBy: match ? `words: ${match.minor} + ${match.sexual}` : 'classifier',
          groupSystem: true,
        });
        if (m === viewer) viewerMsg = saved.id;
      }
      yield { type: 'speaker', speaker: null };
      yield { type: 'token', text: MINOR_BLOCK_REPLY };
      yield { type: 'done', messageId: viewerMsg };
      yield { type: 'group_done', replies: 0 };
      return;
    }
  }

  // 3. Inject neutral Stage Cue into all members' copies (if provided).
  let crisis = false;
  if (cue) {
    all((x) => x.app.store.addMessage(x.convId, 'user', cue, { group: true, directorCue: true }));
    const label = await classify(host, cue);
    crisis = detectCrisis(cue) || label === 'CRISIS';
    if (crisis) {
      let shown = false;
      all((x) => {
        if (!x.app.store.crisisFlag(x.convId, {})) return;
        x.app.store.addMessage(x.convId, 'notice', `crisis:${crisisLines(x.app.settings.get())}`);
        if (x === viewer) shown = true;
      });
      if (shown) yield { type: 'notice', kind: 'crisis', text: crisisLines(viewer.app.settings.get()) };
    }
  } else {
    // Ensure there is at least one seed user message so runTurn's history lookup succeeds cleanly.
    const hasAnyUser = viewer.app.store.messagesPage(viewer.convId, { limit: 20 }).messages.some((m) => m.role === 'user');
    if (!hasAnyUser) {
      const seed = 'Continue your conversation naturally.';
      all((x) => x.app.store.addMessage(x.convId, 'user', seed, { group: true, directorCue: true }));
    }
  }

  const ids = members.map((m) => m.id);
  const names = members.map((m) => ({ id: m.id, name: m.speaker.name }));
  const spoken = recentSpeakers(viewer);
  const adult = members.every((m) => adultModeOn(m.app.settings.get()));
  const usedWhispers = new Set<string>();
  let lastText = cue;
  let replies = 0;
  /** Who had nothing to add (or could not answer) since the last spoken line: not asked again until someone speaks. */
  const passed = new Set<string>();

  for (let step = 0; step < turns; step++) {
    if (signal.aborted) break;

    // Pick next speaker: explicit focus on step 0, else someone addressed in lastText, else least-recently-spoken.
    let nextId: string | undefined;
    if (step === 0 && o.focusSpeakerId && ids.includes(o.focusSpeakerId)) {
      nextId = o.focusSpeakerId;
    } else {
      const last = spoken.at(-1);
      const pool = ids.filter((id) => !passed.has(id) && (ids.length === 1 || id !== last));
      if (!pool.length) break;
      const addressed = lastText ? namesIn(lastText, names.filter((n) => pool.includes(n.id))) : [];
      nextId = addressed[0] ?? fallbackSpeaker(pool, spoken.filter((id) => pool.includes(id)));
    }
    const m = members.find((x) => x.id === nextId) ?? members[0];
    const others = members.filter((x) => x !== m).map((x) => x.speaker.name);
    const otherIds = members.filter((x) => x !== m).map((x) => x.id);
    const owner = m.app.settings.get().ownerName?.trim() || 'the owner';
    const whisper = !usedWhispers.has(m.id) ? cleanWhisper(o.whispers?.[m.id]) : '';
    if (whisper) usedWhispers.add(m.id);

    const group: GroupTurn = {
      ownerTurn: false,
      crisis,
      adult,
      others,
      otherIds,
      approvals: false,
      ownerAbsent: true,
      director: true,
      ...(mindXray ? { mindXray: true } : {}),
      ...(whisper ? { whisper } : {}),
      note: directorNote({
        name: m.speaker.name,
        owner,
        title: room.title,
        others,
        lastSpeaker: members.find((x) => x.id === spoken.at(-1))?.speaker.name,
        ...(whisper ? { whisper } : {}),
        ...(room.dontSpoilOwner ? { dontSpoilOwner: true } : {}),
        ...(mindXray ? { mindXray: true } : {}),
      }),
    };

    const override = room.memberModels?.[m.id];
    const extra: TurnOptions = {
      group,
      partnerAuthor: { platform: 'guest', id: `director:${room.id.slice(0, 12)}`, name: 'Scene' },
      ...(override?.providerId && override?.model ? { modelOverride: { providerId: override.providerId, model: override.model } } : {}),
    };

    yield { type: 'speaker', speaker: m.speaker };
    let doneId = 0;
    const promptText = lastText || 'Continue naturally.';
    for await (const ev of runTurn(m.app, m.convId, promptText, signal, extra)) {
      if (ev.type === 'done') {
        doneId = ev.messageId;
        continue;
      }
      if (ev.type === 'thought') {
        yield { type: 'thought', text: ev.text, speaker: m.speaker };
        continue;
      }
      if (ev.type === 'error') {
        yield { ...ev, speaker: m.speaker };
        if (signal.aborted) break;
        continue;
      }
      yield ev.type === 'replace' || ev.type === 'claim_check' ? { ...ev, messageId: 0 } : ev;
    }

    const msg = doneId ? m.app.store.messageById(doneId) : undefined;
    if (!msg || msg.role !== 'assistant' || !msg.content.trim()) {
      passed.add(m.id);
      continue;
    }

    // Strip any residual <inner_thought> tag cleanly so it NEVER leaks into other companions' history.
    let spokenText = msg.content;
    let innerThought = typeof msg.meta?.innerThought === 'string' ? msg.meta.innerThought : null;
    if (hasInnerThought(spokenText)) {
      const parsed = extractInnerThought(spokenText);
      if (parsed.thought && !innerThought) innerThought = parsed.thought;
      spokenText = parsed.spoken || SILENT_REPLY;
      m.app.store.updateMessageContent(msg.id, spokenText);
    }

    if (PASS_RE.test(spokenText)) {
      m.app.store.deleteMessagesFrom(m.convId, msg.id);
      yield { type: 'retract' };
      passed.add(m.id);
      continue;
    }
    passed.clear();

    m.app.store.updateMessageMeta(msg.id, {
      speaker: m.speaker,
      ...(innerThought ? { innerThought } : {}),
      ...(whisper ? { directorWhispered: true } : {}),
    });

    let viewerMsg = m === viewer ? msg.id : 0;
    for (const x of members) {
      if (x === m) continue;
      // Private inner thought & whispers are NEVER copied to other companions' databases!
      const copy = x.app.store.addMessage(x.convId, 'assistant', spokenText, {
        groupFrom: { id: m.id, name: m.speaker.name },
        speaker: m.speaker,
        ...(msg.meta?.blocked ? { blocked: msg.meta.blocked } : {}),
        ...(msg.meta?.model ? { model: msg.meta.model } : {}),
      });
      if (x === viewer) viewerMsg = copy.id;
      if (!msg.meta?.blocked && !room.private) {
        try {
          relationshipGraphOf(x.app.store.db).observeInteraction({
            entityKind: 'companion',
            entityId: m.id,
            entityName: m.speaker.name,
            text: spokenText,
            nowIso: x.app.now().toISOString(),
          });
        } catch { /* best-effort */ }
      }
    }

    replies++;
    spoken.push(m.id);
    lastText = otherLine(m.speaker.name, spokenText);
    yield { type: 'done', messageId: viewerMsg };
    if (msg.meta?.blocked) break;
  }

  yield { type: 'group_done', replies };
}
