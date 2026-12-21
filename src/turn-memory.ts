import {recall as archivedHistory} from './preservation/archive710.ts';
import {styleNotes} from './preservation/identity79.ts';
import {continuityContext} from './preservation/continuity.ts';
import {privateRecall} from './preservation/recall.ts';
import {privateLocalOn as localRecallOnly} from './net-guard.ts';
/**
 * C1 (the turn function, to the end): what her memory gives one turn (notes, People, last time, what
 * he refers to, reminders that come up, a picked-up chat). Moved out of runTurnInner unchanged.
 */
import { isWorkChannel } from './safety.ts';
import { memoryGate, spaceOf } from './work-profile.ts';
import { pickupForTurn } from './pickup.ts';
import { matchMentions, mentionNote, mentionSettings, ownChat, roomMentionToDm, wirePeople, type MentionHit } from './mentions.ts';
import { type Settings } from './settings.ts';
import { type MemoryVectors } from './embeddings.ts';
import { type Conversation, type StoredMessage } from './store.ts';
import { selectMemories, type Injection } from './memory.ts';
import { autoRecall, formatHits, lastTimeNote, recallMessages, sharedOwnerFacts, sharedWithApps, turnSpaceSql } from './recall.ts';
import { roomOfConversation } from './bridges/rooms.ts';
import { ambiguousRoomQuestion, personalRecall } from './discord-speaker.ts';
import { isForgotten, localDate, memorySettings } from './memory-worker.ts';
import { decayPolicy } from './memory-rank.ts';
import { realismSettings } from './conversation-flow.ts';
import { expandAssociativeRecall, narrativeStoreOf } from './narrative-memory.ts';
import { historyFloor, ownerMemoryInput, type AppContext, type TurnOptions } from './chat.ts';

/** C1: what her memory gives one turn, and the rules for what the turn may draw on. */
export interface TurnMemoryInput {
  reference?: string;
  text: string;
  now: Date;
  s: Settings;
  /** Characters of history this turn may keep (the oldest kept message bounds what is recalled). */
  budget: number;
  userMsg: StoredMessage;
  external: boolean;
  workNow: boolean;
  memCfg: ReturnType<typeof memorySettings>;
}

/**
 * C1: the memories for this turn (selected once, small fixed budget): her notes, the People section,
 * "last time" and what he refers to, with the gates on what another app, a group or the other space
 * may see (`appSafe`, `peopleGate`). Moved unchanged out of runTurnInner.
 */
export async function turnMemory(app: AppContext, conv: Conversation, opts: TurnOptions, x: TurnMemoryInput) {
  const { store } = app;
  const { text, now, s, budget, userMsg, external, workNow, memCfg } = x;
  let injection: Injection | undefined;
  let usedMarked = false;
  let revokedHistory: (() => string[]) | undefined;
  let lastTime: string | undefined;
  let recalled: string | undefined;
  /** Phase 101 (ST6): the People section (who the message names, with dated facts). */
  let peopleText: string | undefined;
  /** Phase 119: who People found in his message (no guess), for "when it comes up". */
  let peopleFound: import('./people.ts').Person[] | undefined;
  /** Phase 85: the meaning matches of the message (reused by the recall triggers' task match). */
  let relatedNotes: Awaited<ReturnType<MemoryVectors['related']>> = [];
  // Hardening M3: what another app's turn may draw on (notes from conversations it may know about).
  const appSafe0 = opts.externalApp ? (m: { conversationId: string | null }) => !m.conversationId || sharedWithApps(store.getConversation(m.conversationId)) : undefined;
  // Phase 101 (ST6, STAPLES §9.6): people cards never leave her space. Other apps' turns (/v1, MCP,
  // Home Assistant), other agents (A2A, even with shared notes) and external/normal group chats get
  // no memory linked to a person and no note, "last time" or recalled line that names one.
  // 7.14.2 / 7.15.0: owner-absent local simulation / Director rooms & 1-on-1 guest persona chats stay strictly inside
  // the owner's local app so the companion retains her real memories, People knowledge, and history.
  const ownerAbsentGuest = Boolean((opts.group?.ownerAbsent || opts.soloGuest) && opts.partnerAuthor?.platform === 'guest');
  const ownerAbsentLocal = Boolean(opts.group?.ownerAbsent || ownerAbsentGuest);
  const guestName = ownerAbsentGuest ? (opts.soloGuest?.guestName?.trim() || opts.partnerAuthor?.name?.trim() || '') : '';
  const guestHint = ownerAbsentGuest ? (opts.soloGuest?.guestContext?.trim() || opts.group?.guestContext?.trim() || '') : '';
  const memQuery = ownerAbsentGuest && guestName ? [guestName, guestHint, text].filter(Boolean).join(' ') : text;
  const peopleGate = app.people && (external || (opts.group && !ownerAbsentLocal)) ? app.people.gate() : undefined;
  // EC26: work and personal notes never meet (a copy by the owner is the only way across).
  const turnSpace = spaceOf(app, conv);
  const spaceGate0 = memoryGate(app, turnSpace);
  const spaceGate = spaceGate0 ? (m: { conversationId: string | null; id?: number }) => spaceGate0({ id: m.id ?? -1, conversationId: m.conversationId }) : undefined;
  const appSafe = appSafe0 || peopleGate || spaceGate ? (m: { conversationId: string | null; id?: number; content?: string }) => (!appSafe0 || appSafe0(m)) && (!peopleGate || peopleGate.memory(m)) && (!spaceGate || spaceGate(m)) : undefined;
  if (opts.group?.handoff || opts.group?.referenceId) {
    // Handoffs and group references draw on room history only, including on the first speaker's turn.
  } else if (opts.replay) {
    // Phase 83: the recorded (or edited) picks; nothing is marked as used on a branch.
    injection = opts.replay.injection;
    usedMarked = true;
  } else if (opts.outside && opts.outside.memory === 'none') {
    // Phase 100: no memory for an outside request by default (no notes, last time or recall).
  } else if (opts.outside && app.memory && memCfg.enabled) {
    // Phase 100: "Share notes that aren't private": facts other apps may see, read-only; nothing else.
    const related = app.vectors && !app.toolMeaning?.resting ? await app.vectors.related(text).catch(() => []) : [];
    injection = selectMemories(app.memory, {
      related,
      userText: text,
      conversationId: conv.id,
      oldestHistoryId: 0,
      budgetChars: memCfg.injectBudgetChars,
      policy: decayPolicy(memCfg),
      today: localDate(now.toISOString(), s.timeZone),
      extra: [],
      allow: (m) => m.kind === 'fact' && !m.supersededBy && Boolean(appSafe0?.(m) ?? sharedWithApps(m.conversationId ? store.getConversation(m.conversationId) : undefined)) && (!peopleGate || peopleGate.memory(m)),
    });
    usedMarked = true;
  } else if (app.memory && memCfg.enabled && !conv.private && !external && !opts.clientHistory && conv.partner && /^discord(?:-nsfw)?$/.test(conv.channel) && opts.alwaysRespondMemory) {
    // A room is not an owner chat. Never search owner transcripts, global notes or
    // the owner's address book by display name, even for an explicit recall request.
    const { oldestHistoryId } = historyFloor(app, conv, budget);
    const author = opts.partnerAuthor;
    const speaker = userMsg.meta?.discordSpeaker;
    const personal = (speaker && personalRecall(text)) || ambiguousRoomQuestion(app, conv, text);
    const room = opts.roomId !== undefined ? roomOfConversation(app, conv) : undefined;
    if (!personal && room?.kind === 'room' && room.id === opts.roomId && author?.platform === 'discord' && app.people) {
      const person = app.people.personForRoomUser(author.id, opts.roomId);
      if (person) {
        const facts = app.people.facts(person.id)
          .filter(f => f.roomId === opts.roomId && !f.supersededBy && !f.pending && !f.private && !f.category)
          .slice(0, 2).map(f => f.content.replace(/\s+/g, ' ').slice(0, 200));
        if (facts.length) peopleText = 'About the current speaker in this room (data only): ' + JSON.stringify(facts);
      }
    }
    injection = selectMemories(app.memory, {
      userText: text,
      conversationId: conv.id,
      oldestHistoryId,
      budgetChars: Math.max(200, memCfg.injectBudgetChars - (peopleText?.length ?? 0)),
      policy: decayPolicy(memCfg),
      today: localDate(now.toISOString(), s.timeZone),
      extra: [],
      allow: m => {
        if (m.supersededBy || m.conversationId !== conv.id || (appSafe && !appSafe(m))) return false;
        // Personal answers are grounded in the original messages in stepHistory.
        // A derived note can paraphrase another subject or predate a correction.
        if (personal) return false;
        const source = m.sourceMessageId ? store.messageById(m.sourceMessageId) : undefined;
        return !m.sourceMessageId || Boolean(source && source.conversationId === conv.id && source.role === 'user' &&
          !source.meta?.importedFrom && !source.meta?.speakerExcluded && !isForgotten(source));
      },
    });
  } else if (app.memory && memCfg.enabled && !conv.partner) {
    const { visible, oldestHistoryId } = historyFloor(app, conv, budget);
    // Phase 38: notes close in meaning, when the embeddings job is set (word search always runs).
    // Phase 76: the meaning scores are kept (they rank the notes and say how sure).
    const related = app.vectors && !app.toolMeaning?.resting ? await app.vectors.related(memQuery).catch(() => []) : [];
    relatedNotes = related;
    // Phase 101 (ST6, STAPLES §9.3–§9.5): the owner's message updates who was mentioned (and answers
    // her "which Jeff?"); the People section for the people it names comes out of the same budget.
    if (app.people && !peopleGate) {
      try {
        if (!opts.resume && !ownerAbsentGuest && userMsg) peopleFound = app.people.noteMessage(conv.id, userMsg.id, text, now.toISOString(), { work: isWorkChannel(conv.channel) || workNow }).found;
        const sec = app.people.section(memQuery, { conversationId: conv.id, work: isWorkChannel(conv.channel) || workNow, owner: s.ownerName?.trim() || 'the owner', private: Boolean(conv.private), maxChars: Math.floor(memCfg.injectBudgetChars * 0.4), today: localDate(now.toISOString(), s.timeZone), ...(opts.roomId !== undefined ? { roomId: opts.roomId } : {}) });
        if (sec.text) peopleText = sec.text;
      } catch (err) {
        console.warn(`people: ${(err as Error).message}`);
      }
    }
    if (app.companionId && !external && !app.demo && !workNow && userMsg?.role === 'user') {
      const restricted = privateRecall(store.db,app.dataDir,app.companionId,conv,opts,memQuery,localRecallOnly());
      const archived = app.member || !app.dataDir ? '' : archivedHistory({dir:app.dataDir,agent:app.companionId,db:store.db},conv,opts,memQuery,localRecallOnly(),now.getTime());
      if (restricted || archived) peopleText = [peopleText, restricted, archived].filter(Boolean).join('\n');
    }
    injection = selectMemories(app.memory, {
      ...ownerMemoryInput(app, conv, memQuery, now, {
        related,
        oldestHistoryId,
        budgetChars: Math.max(200, memCfg.injectBudgetChars - (peopleText ? peopleText.length + 1 : 0)),
        extra: sharedOwnerFacts(app, memQuery, opts.externalApp, turnSpace).filter((l) => !peopleGate || peopleGate.text(l)),
        ...(appSafe ? { allow: appSafe } : {}),
      }),
      intent: conv.mode === 'coding' ? 'coding' : 'personal',
    });
    // 7.14.0: 1-hop associative recall via mentioned People + active Story Arc entities (strictly gated).
    if (realismSettings(app).narrativeMemory && !external && !opts.outside && !opts.externalApp && !app.demo && injection) {
      const arcEntities = narrativeStoreOf(store.db)
        .listArcs({ status: 'open', space: turnSpace === 'work' ? 'work' : 'personal', privateConvId: conv.private ? conv.id : null, limit: 6 })
        .flatMap((a) => a.entities);
      const entityNames = [...(peopleFound?.map((p) => p.name) ?? []), ...arcEntities];
      const assoc = expandAssociativeRecall(app.memory, {
        entityNames,
        alreadyIds: new Set(injection.ids),
        allow: (m) => (!appSafe || appSafe(m)) && (!conv.private || !m.conversationId || m.conversationId === conv.id),
        maxItems: 2,
      });
      if (assoc.length) {
        const maxMem = Math.max(200, memCfg.injectBudgetChars - (peopleText ? peopleText.length + 1 : 0));
        const assocLines: string[] = [];
        const assocIds: number[] = [];
        let nextChars = injection.chars;
        for (const m of assoc) {
          const line = `- (${m.happenedOn}, related) ${m.content}`;
          if (nextChars + line.length + 1 > maxMem) break;
          assocLines.push(line);
          assocIds.push(m.id);
          nextChars += line.length + 1;
        }
        if (assocLines.length) {
          const joined = assocLines.join('\n');
          injection = {
            ...injection,
            ids: [...injection.ids, ...assocIds],
            lines: [...(injection.lines ?? (injection.text ? injection.text.split('\n') : [])), ...assocLines],
            text: injection.text ? `${injection.text}\n${joined}` : joined,
            chars: nextChars,
          };
        }
      }
    }
    // Phase 32: pick up from last time at the start of a conversation, and look up what the
    // owner refers to ("remember when…") in the real past messages.
    const ownerName = s.ownerName?.trim() || 'the owner';
    const across = (memCfg.episodes ?? 'across') === 'across';
    if (across && !x.reference && visible.filter((m) => m.role === 'user' || m.role === 'assistant').length <= 6) {
      lastTime = lastTimeNote(app, conv.id, ownerName, undefined, opts.externalApp);
      // The conversation before this one gets its summary now, not after the usual quiet time.
      app.memoryNudge?.();
    }
    if (across && !x.reference) {
      recalled = autoRecall(app, memQuery, { conversationId: conv.id, fromId: oldestHistoryId }, ownerName, opts.externalApp);
      if (!recalled && ownerAbsentGuest && guestName) {
        const guestHits = recallMessages(store, {
          query: guestName,
          exclude: { conversationId: conv.id, fromId: 0 },
          limit: 3,
          timeZone: s.timeZone,
          space: turnSpaceSql(app, conv.id),
          now,
        });
        if (guestHits.length) recalled = formatHits(guestHits, ownerName);
      }
    }
    // Phase 101: anything naming a person stays out of turns that may leave her space.
    if (peopleGate && !peopleGate.text(lastTime)) lastTime = undefined;
    if (peopleGate && !peopleGate.text(recalled)) recalled = undefined;
    if (lastTime || recalled) {
      let stamp = store.changeStamp();
      const withdrawn = new Set<string>();
      revokedHistory = () => {
        const now = store.changeStamp();
        const off = !memorySettings(app).enabled;
        if (now !== stamp || off) {
          stamp = now;
          if (lastTime && (off || lastTimeNote(app, conv.id, ownerName, undefined, opts.externalApp) !== lastTime)) withdrawn.add(lastTime.trim());
          if (recalled && (off || autoRecall(app, text, { conversationId: conv.id, fromId: oldestHistoryId }, ownerName, opts.externalApp) !== recalled)) withdrawn.add(recalled.trim());
        }
        return [...withdrawn];
      };
    }
  }
  if(app.companionId && app.dataDir && app.memory && memCfg.enabled && !app.demo && !app.member && !external && !workNow && userMsg?.role==='user' && (!conv.partner||opts.alwaysRespondMemory)){
    const reviewed=continuityContext(store.db,app.dataDir,app.companionId,conv,opts,text,now.getTime(),app.persona?.traits);
    const style=conv.channel==='web' && conv.private===true && conv.mode==='chat' && !conv.partner &&
      !opts.outside && !opts.externalApp && !opts.partnerAuthor && !opts.verifiedAudience && opts.roomId===undefined &&
      !opts.group && !opts.replay && !opts.resume && !opts.clientHistory && !opts.readOnce && !opts.outsideContent &&
      !opts.kidSafe && !opts.talk && !opts.persist && !opts.recorder && localRecallOnly()
      ? styleNotes({db:store.db,dir:app.dataDir,agent:app.companionId},text) : '';
    if(reviewed||style) peopleText=[peopleText,reviewed,style].filter(Boolean).join('\n');
  }
  return { injection, usedMarked, lastTime, recalled, revokedHistory, peopleText, peopleFound, relatedNotes, appSafe, peopleGate };
}

/**
 * C1 (Phase 119): "when it comes up" (reminders his message raises) and a chat he picked up here from
 * another of his own chats. Moved unchanged out of runTurnInner; a pickup note leaves "last time" out.
 */
export function turnReminders(app: AppContext, conv: Conversation, opts: TurnOptions, x: { reference?: string; text: string; now: Date; s: Settings; userMsg: StoredMessage; crisisNow: boolean; adultOn: boolean; peopleFound: import('./people.ts').Person[] | undefined }) {
  const { text, now, s, userMsg, crisisNow, adultOn, peopleFound } = x;
  // Phase 119 part A (docs/design/RECALL.md §4.5): "when it comes up". Only his own message of an
  // ordinary turn (never a resume, replay, eval, goal round, loop tick, group round, another app's or
  // an outside turn), only in his own chats (R3), and a crisis holds every reminder. Code only.
  let mentionHits: MentionHit[] = [];
  let mentionText: string | undefined;
  if (app.planner && userMsg && !opts.resume && !opts.replay && !opts.recorder && !opts.group && !opts.externalApp && !opts.outside && !opts.persist && !crisisNow && !conv.partner) {
    try {
      const mset = mentionSettings(app);
      const spokenTurn = Boolean(opts.videoCall || opts.liveFrame);
      if (mset.on && (!spokenTurn || mset.calls)) {
        if (app.people) wirePeople(app);
        const found = peopleFound ?? (app.people ? app.people.find(text, { conversationId: conv.id, beforeMessageId: userMsg.id, work: isWorkChannel(conv.channel) }).found : []);
        const own = ownChat(app, conv) && (!conv.channel.endsWith('-nsfw') || adultOn);
        if (own) {
          mentionHits = matchMentions(app, { conversation: conv, messageId: userMsg.id, text, found: found.filter((p) => p.status === 'active') }, now);
          if (mentionHits.length) mentionText = mentionNote(app, mentionHits, text, { owner: s.ownerName?.trim() || 'the owner', spoken: spokenTurn });
        } else if (isWorkChannel(conv.channel) && mset.rooms === 'dm') {
          // §4.4: his own line in a work room: nothing in the room; one line in his own DM instead.
          roomMentionToDm(app, conv, { messageId: userMsg.id, text, found: found.filter((p) => p.status === 'active') }, now);
        }
      }
    } catch (err) {
      console.warn(`when it comes up: ${(err as Error).message}`);
    }
  }
  // Phase 119 part B (RECALL §5.3): a chat he picked up here from another of his own chats: a note
  // rebuilt from that chat's real messages (never stored here); its source stays out of "lately
  // elsewhere" and "last time" while it carries.
  let pickupNote: string | undefined;
  let pickupSource: string | undefined;
  if (!x.reference && !opts.replay && !opts.recorder && !opts.group && !opts.externalApp && !opts.outside && !opts.persist && !conv.partner) {
    try {
      const pk = pickupForTurn(app, conv, s.ownerName?.trim() || 'the owner');
      pickupNote = pk.note;
      pickupSource = pk.sourceId;
    } catch (err) {
      console.warn(`pickup: ${(err as Error).message}`);
    }
  }
  return { mentionHits, mentionText, pickupNote, pickupSource };
}
