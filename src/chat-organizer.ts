// 5.0.5: Proactive Chat Organizer — clusters related standalone chats into suggested
// new projects, matches orphan chats to existing projects, and safely archives old one-offs.
// Never permanently deletes any conversation.
import type { AppContext } from './chat.ts';
import { archiveConversationsSafely } from './safe-archive.ts';
import type { Tool } from './tools/types.ts';

export interface OrganizeChatItem {
  id: string;
  title: string;
  updatedAt: string;
  ageDays: number;
}

export interface SuggestedProject {
  name: string;
  reason: string;
  chats: OrganizeChatItem[];
}

export interface MoveToExistingSuggestion {
  projectId: number;
  projectName: string;
  chats: OrganizeChatItem[];
}

export interface ChatOrganizePlan {
  scanned: number;
  staleDays: number;
  suggestedProjects: SuggestedProject[];
  moveToExisting: MoveToExistingSuggestion[];
  staleOneOffs: OrganizeChatItem[];
  summary: string;
}

export interface ChatOrganizeApplyInput {
  createProjects?: Array<{ name: string; chatIds: string[] }>;
  moveChats?: Array<{ projectId: number; chatIds: string[] }>;
  archiveIds?: string[];
}

export interface ChatOrganizeApplyResult {
  ok: boolean;
  createdProjects: string[];
  movedChats: number;
  archivedChats: number;
  summary: string;
}

const STOP = new Set([
  'about', 'after', 'again', 'also', 'always', 'another', 'around', 'because', 'before',
  'being', 'between', 'build', 'chat', 'chats', 'check', 'conversation', 'could', 'create',
  'doing', 'every', 'first', 'from', 'going', 'good', 'have', 'help', 'here', 'into',
  'just', 'keep', 'know', 'like', 'look', 'make', 'more', 'most', 'need', 'new', 'next',
  'note', 'notes', 'only', 'other', 'over', 'please', 'question', 'quick', 'really',
  'right', 'same', 'sara', 'should', 'some', 'something', 'start', 'still', 'sure',
  'talk', 'test', 'that', 'their', 'them', 'then', 'there', 'these', 'they', 'thing',
  'things', 'think', 'this', 'time', 'today', 'untitled', 'update', 'using', 'very',
  'want', 'what', 'when', 'where', 'which', 'while', 'with', 'work', 'would', 'your',
]);

function tokenize(text: string): string[] {
  const raw = text.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/);
  const out: string[] = [];
  for (const w of raw) {
    if (w.length < 4 || STOP.has(w) || /^\d+$/.test(w)) continue;
    out.push(w);
  }
  return [...new Set(out)];
}

function titleCase(word: string): string {
  return word.replace(/(^|[-\s])([a-z])/g, (_, p, c) => `${p}${c.toUpperCase()}`);
}

export function analyzeChatsForOrganization(
  app: Pick<AppContext, 'store' | 'planner' | 'now'>,
  opts: { staleDays?: number } = {},
): ChatOrganizePlan {
  const staleDays = Math.max(3, Math.min(365, Math.round(opts.staleDays ?? 14)));
  const nowMs = (typeof app.now === 'function' ? app.now() : new Date()).getTime();
  const all = app.store.listConversations();
  const standalone = all.filter(
    (c) => !c.archivedAt && !c.private && !c.partner && c.projectId === null && (c.channel === 'web' || !c.channel),
  );
  const existingProjects = (app.planner?.projects() ?? []).filter((p) => !p.builtin && p.status === 'active');

  const items = standalone.map((c) => {
    const msgs = app.store.messagesPage(c.id, { limit: 4 }).messages;
    const sample = [c.title, ...msgs.filter((m) => m.role === 'user').map((m) => m.content.slice(0, 160))].join(' ');
    const ageDays = Math.max(0, Math.floor((nowMs - Date.parse(c.updatedAt || c.createdAt)) / 86_400_000));
    return {
      conv: c,
      item: { id: c.id, title: c.title, updatedAt: c.updatedAt, ageDays } satisfies OrganizeChatItem,
      tokens: tokenize(sample),
      titleTokens: tokenize(c.title),
    };
  });

  const claimed = new Set<string>();
  const moveToExisting: MoveToExistingSuggestion[] = [];

  // 1. Match standalone chats to existing projects
  for (const proj of existingProjects) {
    const pTokens = new Set(tokenize(`${proj.name} ${proj.description ?? ''}`));
    if (!pTokens.size) continue;
    const matched: OrganizeChatItem[] = [];
    for (const entry of items) {
      if (claimed.has(entry.conv.id)) continue;
      const overlap = entry.tokens.filter((t) => pTokens.has(t));
      const titleHit = entry.titleTokens.some((t) => pTokens.has(t));
      if (titleHit || overlap.length >= 2) {
        matched.push(entry.item);
        claimed.add(entry.conv.id);
      }
    }
    if (matched.length) {
      moveToExisting.push({ projectId: proj.id, projectName: proj.name, chats: matched });
    }
  }

  // 2. Cluster remaining standalone chats by shared distinctive topic tokens (2+ chats -> suggest new project)
  const remaining = items.filter((e) => !claimed.has(e.conv.id));
  const tokenMap = new Map<string, typeof remaining>();
  for (const entry of remaining) {
    for (const tok of entry.tokens) {
      const list = tokenMap.get(tok) ?? [];
      list.push(entry);
      tokenMap.set(tok, list);
    }
  }
  const rankedTopics = [...tokenMap.entries()]
    .filter(([, list]) => list.length >= 2)
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));

  const suggestedProjects: SuggestedProject[] = [];
  for (const [topic, group] of rankedTopics) {
    const fresh = group.filter((e) => !claimed.has(e.conv.id));
    if (fresh.length < 2) continue;
    fresh.forEach((e) => claimed.add(e.conv.id));
    suggestedProjects.push({
      name: titleCase(topic),
      reason: `${fresh.length} related chats share the topic "${topic}"`,
      chats: fresh.map((e) => e.item),
    });
    if (suggestedProjects.length >= 8) break;
  }

  // 3. Identify stale one-off chats older than staleDays for safe archiving
  const staleOneOffs = items
    .filter((e) => !claimed.has(e.conv.id) && e.item.ageDays >= staleDays)
    .sort((a, b) => b.item.ageDays - a.item.ageDays)
    .map((e) => e.item)
    .slice(0, 40);

  const parts: string[] = [];
  if (suggestedProjects.length) parts.push(`${suggestedProjects.length} suggested new project(s)`);
  if (moveToExisting.length) parts.push(`${moveToExisting.reduce((n, m) => n + m.chats.length, 0)} chat(s) matching existing projects`);
  if (staleOneOffs.length) parts.push(`${staleOneOffs.length} stale one-off chat(s) to archive`);

  return {
    scanned: standalone.length,
    staleDays,
    suggestedProjects,
    moveToExisting,
    staleOneOffs,
    summary: parts.length ? `Found ${parts.join(', ')}.` : 'Your chats already look cleanly organized.',
  };
}

export function applyChatOrganization(
  app: Pick<AppContext, 'store' | 'planner'>,
  input: ChatOrganizeApplyInput,
): ChatOrganizeApplyResult {
  const createdProjects: string[] = [];
  let movedChats = 0;

  for (const p of input.createProjects ?? []) {
    const name = String(p.name || '').trim().slice(0, 80);
    if (!name || !Array.isArray(p.chatIds) || !p.chatIds.length) continue;
    const projectId = app.planner?.projectId(name) ?? null;
    if (projectId === null) continue;
    createdProjects.push(name);
    for (const cid of p.chatIds) {
      if (app.store.updateConversation(cid, { projectId })) movedChats++;
    }
  }

  for (const m of input.moveChats ?? []) {
    if (!Number.isFinite(m.projectId) || !Array.isArray(m.chatIds)) continue;
    for (const cid of m.chatIds) {
      if (app.store.updateConversation(cid, { projectId: Number(m.projectId) })) movedChats++;
    }
  }

  const archiveIds = Array.isArray(input.archiveIds) ? input.archiveIds.filter((id) => typeof id === 'string' && id.trim()) : [];
  let archivedChats = 0;
  if (archiveIds.length) {
    const res = archiveConversationsSafely(app.store, archiveIds);
    archivedChats = res.archivedCount;
  }

  const parts: string[] = [];
  if (createdProjects.length) parts.push(`created ${createdProjects.length} project(s)`);
  if (movedChats) parts.push(`organized ${movedChats} chat(s)`);
  if (archivedChats) parts.push(`safely archived ${archivedChats} old one-off chat(s)`);

  return {
    ok: true,
    createdProjects,
    movedChats,
    archivedChats,
    summary: parts.length ? `Done: ${parts.join(', ')}.` : 'No changes were applied.',
  };
}

export function createOrganizeChatsTool(getApp: () => AppContext): Tool {
  return {
    defaultPermission: 'auto',
    spec: {
      name: 'organize_chats',
      description:
        'Proactively analyze or organize the owner\'s standalone chats: cluster related chats into suggested new projects, move matching chats into existing projects, and safely archive old one-off chats (never deletes). Call with action "plan" first or "apply" to execute.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['plan', 'apply'], description: '"plan" to analyze and propose groupings/archives; "apply" to execute the approved plan.' },
          staleDays: { type: 'number', description: 'Days of inactivity before a standalone one-off chat is suggested for safe archiving (default 14).' },
          createProjects: {
            type: 'array',
            items: {
              type: 'object',
              properties: { name: { type: 'string' }, chatIds: { type: 'array', items: { type: 'string' } } },
              required: ['name', 'chatIds'],
            },
          },
          moveChats: {
            type: 'array',
            items: {
              type: 'object',
              properties: { projectId: { type: 'number' }, chatIds: { type: 'array', items: { type: 'string' } } },
              required: ['projectId', 'chatIds'],
            },
          },
          archiveIds: { type: 'array', items: { type: 'string' } },
        },
        required: ['action'],
      },
    },
    summarize: (a) => (a.action === 'apply' ? 'organize and archive chats' : 'analyze chats for organization'),
    async run(args) {
      const app = getApp();
      if (args.action === 'apply') {
        const res = applyChatOrganization(app, {
          createProjects: Array.isArray(args.createProjects) ? (args.createProjects as ChatOrganizeApplyInput['createProjects']) : [],
          moveChats: Array.isArray(args.moveChats) ? (args.moveChats as ChatOrganizeApplyInput['moveChats']) : [],
          archiveIds: Array.isArray(args.archiveIds) ? (args.archiveIds as string[]) : [],
        });
        return JSON.stringify(res, null, 2);
      }
      const plan = analyzeChatsForOrganization(app, {
        staleDays: typeof args.staleDays === 'number' ? args.staleDays : 14,
      });
      return JSON.stringify(plan, null, 2);
    },
  };
}
