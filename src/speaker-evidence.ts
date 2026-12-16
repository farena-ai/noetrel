import type { AppContext } from './chat.ts';
import type { Conversation, StoredMessage } from './store.ts';
import { roomOfConversation, roomsByKey } from './bridges/rooms.ts';
import { sensitiveNote } from './bridges/keepup.ts';
import { normalName, speakerClaim, type SpeakerClaim } from './speaker-claims.ts';

export interface SpeakerEvidence {
  messageId: number;
  date: string;
  speaker: string;
  subject: string;
  topic: string;
  quote: string;
  state: 'active' | 'superseded' | 'excluded' | 'unverified';
  confidence: 'direct' | 'reported' | 'corroborated' | 'unknown';
}

interface Entry {
  account: string;
  claim: SpeakerClaim;
  evidence: SpeakerEvidence;
}

export const EVIDENCE_WINDOW = 2000;
const MAX_AUDIT = 200;

const eligible = (c?: Conversation): c is Conversation => !!c && !c.private && !!c.partner && /^discord(?:-nsfw)?$/.test(c.channel);

export function speakerAuditRooms(app: AppContext) {
  const rooms = roomsByKey(app);
  return app.store.listConversations().filter(eligible).flatMap(c => {
    const room = roomOfConversation(app, c, rooms);
    if (room?.kind !== 'room') return [];
    const name = [room.title, room.parentTitle].filter(Boolean).join(' / ');
    return [{ id: c.id, name }];
  });
}

/** Rebuild from retained history. Corrections, deletion, forget and exclusion
 * need no second copy of any personal data and cannot leave a stale index. */
export function evidenceFor(rows: readonly StoredMessage[], conversationId: string, through = Infinity, aliasesOnly = false) {
  const entries = new Map<number, Entry>();
  const aliases = new Map<string, Set<string>>();
  const numbers = new Map<string, number>();
  const latest = new Map<string, SpeakerEvidence>();
  const end = rows.findLastIndex(row => row.id <= through) + 1;
  for (const row of rows.slice(Math.max(0, end - EVIDENCE_WINDOW), end)) {
    if (row.conversationId !== conversationId || row.id > through || row.role !== 'user' ||
        row.meta?.forgotten || row.meta?.importedFrom || row.meta?.untrusted) continue;
    const parts = /^\[([^\]\r\n]{1,80})\]:[ \t]*([\s\S]*)$/u.exec(row.content);
    if (!parts || row.meta?.discordBot || /\(bot\)$/i.test(parts[1])) continue;
    const [, name, quote] = parts;
    const key = row.meta?.discordSpeaker;
    const account = typeof key === 'string' && /^[a-f0-9]{32}$/.test(key) ? key : '';
    if (account) {
      const alias = normalName(name);
      const ids = aliases.get(alias) ?? new Set<string>();
      ids.add(account);
      aliases.set(alias, ids);
      if (!numbers.has(account)) numbers.set(account, numbers.size + 1);
    }
    if (aliasesOnly) continue;
    const claim = speakerClaim(quote);
    if (!claim || sensitiveNote(quote)) continue;
    const speaker = account ? name + ' (#' + numbers.get(account) + ')' : name;
    const evidence: SpeakerEvidence = {
      messageId: row.id, date: row.createdAt, speaker, subject: claim.target ?? speaker, topic: claim.topic, quote,
      state: !account ? 'unverified' : row.meta?.speakerExcluded ? 'excluded' : 'active',
      confidence: !account ? 'unknown' : claim.target ? 'reported' : 'direct',
    };
    if (!claim.target && evidence.state === 'active') {
      if (claim.retracts) {
        const old = latest.get(JSON.stringify([account, claim.retracts, claim.value]));
        if (old) old.state = 'superseded';
      }
      const slot = JSON.stringify([account, claim.topic, claim.single ? '' : claim.value]);
      const prior = latest.get(slot);
      if (prior) prior.state = 'superseded';
      latest.set(slot, evidence);
    }
    entries.set(row.id, { account, claim, evidence });
  }
  const direct = new Set<string>();
  for (const { claim, evidence, account } of entries.values()) {
    if (evidence.state === 'active' && !claim.target) direct.add(JSON.stringify([account, claim.topic, claim.value]));
  }
  for (const { claim, evidence, account } of entries.values()) {
    if (evidence.state !== 'active' || !claim.target) continue;
    const ids = aliases.get(normalName(claim.target));
    if (ids?.size !== 1 || ids.has(account)) continue;
    const [subject] = ids;
    if (direct.has(JSON.stringify([subject, claim.topic, claim.value]))) evidence.confidence = 'corroborated';
  }
  return { entries, aliases };
}

export function speakerAudit(app: AppContext, conversationId: string): SpeakerEvidence[] {
  const c = app.store.getConversation(conversationId);
  if (!eligible(c) || roomOfConversation(app, c)?.kind !== 'room') return [];
  const rows = app.store.messagesPage(conversationId, { limit: EVIDENCE_WINDOW }).messages;
  return [...evidenceFor(rows, conversationId).entries.values()]
    .slice(-MAX_AUDIT).reverse().map(r => r.evidence);
}

export function setSpeakerEvidence(app: AppContext, conversationId: string, messageId: number, enabled: boolean): boolean {
  if (typeof enabled !== 'boolean' || !Number.isSafeInteger(messageId)) return false;
  const row = speakerAudit(app, conversationId).find(r => r.messageId === messageId);
  if (!row || row.state === 'unverified') return false;
  app.store.updateMessageMeta(messageId, { speakerExcluded: !enabled });
  return true;
}
