// 4.9.0: Conversation "Fork From Here" (with optional fresh git worktree).
import { join } from 'node:path';
import type { Store } from './store.ts';
import { createWorkspaceWorktree } from './workspace-git.ts';

export interface ForkResult {
  ok: boolean;
  conversationId?: string;
  title?: string;
  copiedMessages?: number;
  worktreeBranch?: string | null;
  error?: string;
}

export function forkConversationFrom(
  store: Pick<Store, 'getConversation' | 'messages' | 'createConversation' | 'addMessage'>,
  dataDir: string,
  conversationId: string,
  upToMessageId?: number,
  opts: { createWorktree?: boolean } = {},
): ForkResult {
  const src = store.getConversation(conversationId);
  if (!src) return { ok: false, error: 'Conversation not found.' };
  const all = store.messages(conversationId);
  const sliced = upToMessageId ? all.filter((m) => m.id <= upToMessageId) : all;
  const title = `Fork: ${(src.title || 'Chat').replace(/^Fork:\s*/i, '').slice(0, 72)}`;
  const created = store.createConversation({
    title,
    mode: src.mode,
    workspace: src.workspace,
    providerId: src.providerId,
    model: src.model,
    private: src.private,
    projectId: src.projectId,
  });
  for (const m of sliced) {
    store.addMessage(created.id, m.role, m.content, m.meta);
  }
  let worktreeBranch: string | null = null;
  if (opts.createWorktree && src.workspace && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(src.workspace)) {
    const wsDir = join(dataDir, 'workspaces', src.workspace);
    const wt = createWorkspaceWorktree(wsDir, `fork-${created.id.slice(0, 8)}`);
    if (wt.ok) worktreeBranch = wt.branch;
  }
  return {
    ok: true,
    conversationId: created.id,
    title: created.title,
    copiedMessages: sliced.length,
    worktreeBranch,
  };
}
