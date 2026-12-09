// 4.9.0: Global Instant Search (Ctrl+Shift+F).
// Fast unified search across active chats, archived chats, saved memories, NOETREL.md rules, and workspace files.
import { join } from 'node:path';
import type { AppContext } from './chat.ts';
import { readProjectMemory } from './project-memory.ts';
import { listWorkspaceTree } from './stream-terminal.ts';

export interface GlobalSearchHit {
  kind: 'chat' | 'archived' | 'memory' | 'rule' | 'file';
  id: string;
  title: string;
  snippet: string;
}

export function globalInstantSearch(app: AppContext, query: string, wsName?: string, limit = 30): GlobalSearchHit[] {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return [];
  const hits: GlobalSearchHit[] = [];

  try {
    for (const c of app.store.listConversations()) {
      if (hits.length >= limit) break;
      const title = c.title || 'Untitled';
      if (title.toLowerCase().includes(q)) {
        hits.push({
          kind: c.archivedAt ? 'archived' : 'chat',
          id: c.id,
          title,
          snippet: c.archivedAt ? 'Archived conversation' : `${c.mode || 'chat'} · ${c.workspace || 'main'}`,
        });
      }
    }
  } catch {}

  try {
    for (const m of app.memory?.list({ limit: 80 }) ?? []) {
      if (hits.length >= limit) break;
      const text = String(m.content ?? '').replace(/\s+/g, ' ').trim();
      if (text.toLowerCase().includes(q)) {
        hits.push({
          kind: 'memory',
          id: `mem-${m.id}`,
          title: `[${m.kind || 'fact'}]`,
          snippet: text.slice(0, 140),
        });
      }
    }
  } catch {}

  if (wsName && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(wsName)) {
    const wsDir = join(app.dataDir, 'workspaces', wsName);
    const rules = readProjectMemory(wsDir).split('\n').filter((l) => l.trim().startsWith('- '));
    rules.forEach((r, idx) => {
      if (hits.length >= limit) return;
      if (r.toLowerCase().includes(q)) {
        hits.push({ kind: 'rule', id: `rule-${idx}`, title: 'NOETREL.md', snippet: r.replace(/^-\s*/, '').slice(0, 140) });
      }
    });
    for (const entry of listWorkspaceTree(wsDir, 300)) {
      if (hits.length >= limit) break;
      if (entry.kind === 'file' && entry.path.toLowerCase().includes(q)) {
        hits.push({ kind: 'file', id: entry.path, title: entry.name, snippet: entry.path });
      }
    }
  }

  return hits.slice(0, limit);
}
