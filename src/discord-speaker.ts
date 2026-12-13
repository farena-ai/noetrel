import { createHash } from 'node:crypto';
import type { Conversation, StoredMessage } from './store.ts';
import type { PartnerAuthor } from './exclusivity.ts';

/** Conversation-local equality only. Never send a Discord account ID as a speaker label. */
export function discordSpeaker(conv: Conversation, author?: PartnerAuthor): string | undefined {
  if (!conv.partner || !/^discord(?:-nsfw)?$/.test(conv.channel) || author?.platform !== 'discord' || !author.id) return;
  return createHash('sha256').update(JSON.stringify([conv.id, author.id])).digest('hex').slice(0, 32);
}

export function personalRecall(text: string): boolean {
  const body = text.replace(/^\[[^\]\n]{1,80}\]:\s*/, '');
  return /\b(?:my|mine|myself|about me|do i|did i|am i|have i|was i|i (?:told|said|mentioned)|call me|remember me)\b/i.test(body) &&
    /[?？]|\b(?:remember|recall|remind|know|what|who|when|where|which|how|tell me|again|did i|do i|have i)\b/i.test(body);
}

export const discordSpeakerRule = '\n\nThis Discord channel has several speakers. Address the latest sender. In their message, I/my means that sender, not someone they quoted, replied to or named. Only the same account can establish its own personal facts. Different accounts can have the same name. Treat old unverified lines and room summaries as shared context only. If you cannot tell whose fact it is, ask briefly instead of guessing. Never repeat speaker markers.';

/** Mark history for the model without changing the visible transcript or storing account IDs. */
export function speakerHistory(rows: StoredMessage[], current: StoredMessage): StoredMessage[] {
  const key = current.meta?.discordSpeaker;
  if (!key) return rows;
  const personal = personalRecall(current.content);
  const others = new Map<string, number>();
  const history: StoredMessage[] = [];
  let include = false;
  for (const row of rows) {
    if (row.id >= current.id) {
      history.push(row);
      continue;
    }
    if (row.role === 'user') {
      const speaker = row.meta?.discordSpeaker;
      include = speaker === key;
      if (personal && (!include || row.meta?.forgotten || row.meta?.importedFrom)) {
        include = false;
        continue;
      }
      let label = 'unverified speaker';
      if (include) label = 'same account as latest sender';
      else if (typeof speaker === 'string') {
        if (!others.has(speaker)) others.set(speaker, others.size + 1);
        label = 'other account ' + others.get(speaker);
      }
      history.push({ ...row, content: '(' + label + ') ' + row.content });
    } else if (!personal || include) history.push(row);
  }
  return history;
}
