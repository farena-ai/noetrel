// 4.8.0: Agent-Driven Safe Chat Archiving (Never Permanently Delete).
// Allows the assistant to archive conversations when asked to tidy up:
//   - Project chats archive into their project folder (preserving projectId).
//   - Standalone chats archive into the general archive.
// Permanent deletion is strictly prohibited for the agent for user data protection.
import type { Store } from './store.ts';

export const DELETE_REFUSAL_NOTICE =
  'For your data protection, I cannot permanently delete conversations—only you can delete chats directly in the app. I can archive them right away so they are neatly out of sight and easy to restore if needed.';

export interface SafeArchiveResult {
  ok: boolean;
  archivedCount: number;
  scope: 'project' | 'general' | 'mixed';
  titles: string[];
  message: string;
}

export function archiveConversationsSafely(
  store: Pick<Store, 'getConversation' | 'updateConversation'>,
  conversationIds: string[],
): SafeArchiveResult {
  const unique = [...new Set(conversationIds.map((id) => String(id).trim()).filter(Boolean))];
  const titles: string[] = [];
  let inProject = 0;
  let general = 0;
  for (const id of unique) {
    const conv = store.getConversation(id);
    if (!conv) continue;
    store.updateConversation(id, { archived: true });
    titles.push(conv.title || id);
    if (conv.projectId != null) inProject++;
    else general++;
  }
  const scope: SafeArchiveResult['scope'] = inProject > 0 && general > 0 ? 'mixed' : inProject > 0 ? 'project' : 'general';
  const where = scope === 'project' ? 'its project archive' : scope === 'general' ? 'the general archive' : 'their project and general archives';
  const message = titles.length
    ? `Archived ${titles.length} conversation(s) to ${where}: ${titles.join(', ')}.`
    : 'No matching conversations found to archive.';
  return { ok: titles.length > 0, archivedCount: titles.length, scope, titles, message };
}
