/**
 * 7.15.0 Wave 3: Multi-Companion Co-Dev Studio Orchestrator.
 *
 * Drives structured multi-companion engineering/creative builds inside an owner-present `work` room:
 * 1. Lead companion decomposes the build goal across the room's companions based on each one's persona.
 * 2. Each companion executes her slice in her own voice, model, and workspace tools (under normal approvals/sandbox).
 * 3. Cross-companion peer review verifies work and flags issues cleanly.
 * 4. Streams live SSE events (`studio_phase`, `speaker`, `token`, `done`, `group_done`) into the room.
 */
import { runTurn, type GroupTurn, type TurnOptions } from './chat.ts';
import type { GroupRoom, GroupRooms } from './group.ts';
import type { GroupEvent, RoundMember } from './group-round.ts';
import { appLanguage } from './i18n.ts';
import { relationshipGraphOf } from './relationship-graph.ts';
import { disclosureDue, disclosureText } from './safety.ts';
import { adultModeOn } from './settings.ts';

export type StudioEvent =
  | GroupEvent
  | { type: 'studio_phase'; phase: 'plan' | 'execute' | 'review' | 'done'; label: string };

export interface StudioRunOptions {
  room: GroupRoom;
  rooms: Pick<GroupRooms, 'get' | 'markDisclosed' | 'update'>;
  members: RoundMember[];
  viewerId: string;
  goal: string;
  signal: AbortSignal;
}

export async function* runCompanionStudio(o: StudioRunOptions): AsyncGenerator<StudioEvent> {
  const { room, rooms, members, signal } = o;
  if (room.ownerAbsent || room.roomKind !== 'work' || members.length < 2) {
    yield { type: 'error', message: 'Co-Dev Studio requires an owner-present Work Studio room with at least 2 companions.' };
    yield { type: 'group_done', replies: 0 };
    return;
  }

  const viewer = members.find((m) => m.id === o.viewerId) ?? members[0];
  const host = viewer.app;
  const now = host.now();
  const lang = appLanguage(host.settings.get());
  const owner = host.settings.get().ownerName?.trim() || 'the owner';
  const goal = o.goal.replace(/\s+/g, ' ').trim().slice(0, 4000);
  const ws = room.workspace || 'main';
  const all = (fn: (m: RoundMember) => void) => members.forEach(fn);

  // Disclosure compliance
  for (const m of members) {
    const last = room.disclosedAt[m.id];
    if (!disclosureDue(last ? new Date(last) : undefined, now)) continue;
    const notice = disclosureText(m.speaker.name, lang);
    all((x) => x.app.store.addMessage(x.convId, 'notice', `disclosure:${notice}`, { speaker: m.speaker }));
    rooms.markDisclosed(room.id, m.id, now);
    yield { type: 'notice', kind: 'disclosure', text: notice, speaker: m.speaker };
  }

  // Record the owner's studio build brief in every member's copy
  all((x) => x.app.store.addMessage(x.convId, 'user', `[Studio Build Goal · workspace: ${ws}] ${goal}`, { group: true, studioGoal: true }));

  const adult = members.every((m) => adultModeOn(m.app.settings.get()));
  let replies = 0;
  /** A reply the minors check stopped ends the build for everyone, as in a group round. */
  let stopped = false;

  async function* runMemberPhase(
    m: RoundMember,
    phase: 'plan' | 'execute' | 'review',
    prompt: string,
    extraNote: string,
  ): AsyncGenerator<StudioEvent, string> {
    const others = members.filter((x) => x !== m).map((x) => x.speaker.name);
    const otherIds = members.filter((x) => x !== m).map((x) => x.id);
    const group: GroupTurn = {
      ownerTurn: true,
      crisis: false,
      adult,
      others,
      otherIds,
      approvals: true,
      workRoom: true,
      note:
        `You (${m.speaker.name}) are collaborating with ${others.join(', ')} in the owner-authorized Work Studio "${room.title}" (workspace "${ws}") for ${owner}. ` +
        `${extraNote} Write only your own reply as ${m.speaker.name} (never write lines for ${others.join(', ')}). Be concrete, cite exact files/receipts you inspected, and stay in your own voice.`,
    };
    const override = room.memberModels?.[m.id];
    const opts: TurnOptions = {
      group,
      ...(override?.providerId && override?.model ? { modelOverride: { providerId: override.providerId, model: override.model } } : {}),
    };
    yield { type: 'speaker', speaker: m.speaker };
    let doneId = 0;
    for await (const ev of runTurn(m.app, m.convId, prompt, signal, opts)) {
      if (ev.type === 'done') {
        doneId = ev.messageId;
        continue;
      }
      if (ev.type === 'error') {
        yield { ...ev, speaker: m.speaker };
        continue;
      }
      yield ev.type === 'replace' || ev.type === 'claim_check' ? { ...ev, messageId: 0 } : ev;
    }
    const msg = doneId ? m.app.store.messageById(doneId) : undefined;
    if (!msg || msg.role !== 'assistant' || !msg.content.trim()) return '';
    m.app.store.updateMessageMeta(msg.id, { speaker: m.speaker, studioPhase: phase });
    let viewerMsg = m === viewer ? msg.id : 0;
    for (const x of members) {
      if (x === m) continue;
      const copy = x.app.store.addMessage(x.convId, 'assistant', msg.content, {
        groupFrom: { id: m.id, name: m.speaker.name },
        speaker: m.speaker,
        studioPhase: phase,
        ...(msg.meta?.blocked ? { blocked: msg.meta.blocked } : {}),
      });
      if (x === viewer) viewerMsg = copy.id;
      if (msg.meta?.blocked || room.private) continue;
      try {
        relationshipGraphOf(x.app.store.db).observeInteraction({
          entityKind: 'companion',
          entityId: m.id,
          entityName: m.speaker.name,
          text: msg.content,
          nowIso: x.app.now().toISOString(),
        });
      } catch { /* best-effort */ }
    }
    replies++;
    if (msg.meta?.blocked) stopped = true;
    yield { type: 'done', messageId: viewerMsg };
    return msg.content;
  }

  // Phase 1: Lead companion decomposes the plan across all companions
  const lead = members[0];
  const roster = members.map((m) => `- ${m.speaker.name}: ${m.app.persona.summary.slice(0, 140)}`).join('\n');
  yield { type: 'studio_phase', phase: 'plan', label: `${lead.speaker.name} is dividing the build plan` };
  const planOut = yield* runMemberPhase(
    lead,
    'plan',
    `Decompose this studio goal across our team:\nGoal: ${goal}\n\nCompanions:\n${roster}`,
    'Phase 1 (Plan): Break the goal into clear, non-overlapping responsibilities for each companion in this room and state how we will verify the final work.',
  );
  if (signal.aborted || stopped) {
    yield { type: 'group_done', replies };
    return;
  }

  // Phase 2: Every other companion executes her assigned slice (then lead executes hers if needed)
  for (const m of members.slice(1)) {
    if (signal.aborted || stopped) break;
    yield { type: 'studio_phase', phase: 'execute', label: `${m.speaker.name} is working on her slice` };
    yield* runMemberPhase(
      m,
      'execute',
      `Execute your assigned part of the plan for: ${goal}\n\nPlan from ${lead.speaker.name}:\n${planOut.slice(0, 2000)}`,
      'Phase 2 (Execute): Carry out your assigned slice using workspace tools as needed (respecting approvals), report concrete files/changes/checks, and flag anything the reviewer should verify.',
    );
  }

  if (signal.aborted || stopped) {
    yield { type: 'group_done', replies };
    return;
  }

  // Phase 3: Cross-companion peer review & final integration summary by lead
  const reviewer = members[members.length - 1];
  const reviewLead = reviewer === lead ? members[0] : lead;
  yield { type: 'studio_phase', phase: 'review', label: `${reviewLead.speaker.name} is running peer review & summary` };
  yield* runMemberPhase(
    reviewLead,
    'review',
    `Review the team's work on "${goal}" and deliver a unified summary with concrete verification status and next steps for ${owner}.`,
    'Phase 3 (Peer Review & Summary): Independently check what your fellow companions proposed or built, note any gaps or disagreements candidly, and present one clear verified summary for the owner.',
  );

  yield { type: 'studio_phase', phase: 'done', label: 'Studio build complete' };
  yield { type: 'group_done', replies };
}
