/**
 * 7.15.0 Wave 2: Nightly Sleep / Dream Consolidation & Real Between-Chat Curiosity Agency.
 *
 * - Strictly opt-in (gated by settings / explicit trigger).
 * - Uses the dedicated Community / Companion Life model when configured (with zero-cost
 *   deterministic fallback if no model is selected or budget is reached).
 * - Never reads private conversations, off-record chats, or sandbox guest sessions.
 */
import type { AppContext } from './chat.ts';
import { innerMindOf, type CompanionStance, type InnerThought } from './inner-mind.ts';
import { localDate } from './memory-worker.ts';
import { personaStoreOf } from './persona-session.ts';
import { relationshipGraphOf } from './relationship-graph.ts';
import type { ChatMessage } from './providers/types.ts';
import { privateLocalOn } from './net-guard.ts';

export interface SleepConsolidationResult {
  ran: boolean;
  day: string;
  thought?: InnerThought;
  stancesUpdated: CompanionStance[];
  snapshotCreated: boolean;
  usedModel: boolean;
  tokensUsed: number;
  reason?: string;
}

export interface CuriosityFollowResult {
  ran: boolean;
  thought?: InnerThought;
  stance?: CompanionStance;
  sources: string[];
  tokensUsed: number;
  reason?: string;
}

export interface LifeModelRunner {
  (messages: ChatMessage[], maxTokens: number): Promise<{ text: string; tokens: number }>;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const m = /\{[\s\S]*\}/.exec(cleaned);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[0]);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Runs nightly sleep/dream consolidation for one companion:
 * - Synthesizes the past 24h of non-private, non-sandbox chats into an overnight reflection,
 *   0–2 evolving stances, and updated owner/peer impression.
 * - Creates a monthly Persona Evolution snapshot if >= 30 days since the last snapshot.
 */
export async function runSleepConsolidation(
  app: AppContext,
  opts: { force?: boolean; runModel?: LifeModelRunner } = {},
): Promise<SleepConsolidationResult> {
  const now = app.now();
  const s = app.settings.get();
  const day = localDate(now.toISOString(), s.timeZone);
  const lastDay = app.life?.stateGet('sleep_consolidated_day');
  if (!opts.force && lastDay === day) {
    return { ran: false, day, stancesUpdated: [], snapshotCreated: false, usedModel: false, tokensUsed: 0, reason: 'already_ran_today' };
  }

  const cutoffMs = now.getTime() - 24 * 3_600_000;
  const personas = personaStoreOf(app.store.db);
  const recentConvs = app.store
    .listConversations()
    .filter((c) => !c.private && !c.archivedAt && c.channel !== 'a2a' && !c.partner && !personas.isSandbox(c.id))
    .filter((c) => Date.parse(c.updatedAt) >= cutoffMs)
    .slice(0, 6);

  const excerpts: string[] = [];
  for (const c of recentConvs) {
    const msgs = app.store
      .messagesPage(c.id, { limit: 12 })
      .messages.filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim() && !m.meta?.blocked && !m.meta?.sandbox)
      .slice(-6);
    if (!msgs.length) continue;
    const lines = msgs.map((m) => `${m.role === 'user' ? (s.ownerName || 'Owner') : app.persona.name}: ${m.content.replace(/\s+/g, ' ').slice(0, 180)}`);
    excerpts.push(`[${c.title}]\n${lines.join('\n')}`);
  }

  const mind = innerMindOf(app.store.db);
  const graph = relationshipGraphOf(app.store.db);
  const stancesUpdated: CompanionStance[] = [];
  let thought: InnerThought | undefined;
  let usedModel = false;
  let tokensUsed = 0;

  if (!excerpts.length && !opts.force) {
    return { ran: false, day, stancesUpdated: [], snapshotCreated: false, usedModel: false, tokensUsed: 0, reason: 'no_recent_activity' };
  }

  if (opts.runModel && excerpts.length) {
    const prompt: ChatMessage[] = [
      {
        role: 'system',
        content: `You are ${app.persona.name}'s quiet overnight mind consolidating the day into memory and personal perspective. Return compact JSON only: {"dream":"1-2 sentence genuine overnight realization or lingering reflection","curiosity":"optional 1 sentence thing you want to explore later or empty","stances":[{"topic":"short topic","stance":"your honest evolving view","why":"brief reason"}],"ownerImpression":"optional 1 short sentence on how things feel with ${s.ownerName || 'the owner'} right now"}.`,
      },
      {
        role: 'user',
        content: `Today's conversations (${day}):\n\n${excerpts.join('\n\n').slice(0, 4000)}`,
      },
    ];
    try {
      const out = await opts.runModel(prompt, 400);
      tokensUsed = out.tokens;
      usedModel = true;
      const obj = parseJsonObject(out.text);
      if (obj) {
        if (typeof obj.dream === 'string' && obj.dream.trim()) {
          thought = mind.addThought({ kind: 'dream', text: obj.dream.trim(), topic: day, nowIso: now.toISOString() });
        }
        if (typeof obj.curiosity === 'string' && obj.curiosity.trim()) {
          mind.addThought({ kind: 'curiosity', text: obj.curiosity.trim(), topic: day, nowIso: now.toISOString() });
        }
        if (Array.isArray(obj.stances)) {
          for (const raw of obj.stances.slice(0, 2)) {
            if (raw && typeof raw === 'object') {
              const r = raw as Record<string, unknown>;
              if (typeof r.topic === 'string' && typeof r.stance === 'string' && r.topic.trim() && r.stance.trim()) {
                stancesUpdated.push(mind.upsertStance({
                  topic: r.topic,
                  stance: r.stance,
                  origin: 'sleep-consolidation',
                  why: typeof r.why === 'string' ? r.why : 'overnight reflection',
                  nowIso: now.toISOString(),
                }));
              }
            }
          }
        }
        if (typeof obj.ownerImpression === 'string' && obj.ownerImpression.trim()) {
          graph.ensureEdge('owner', 'owner', s.ownerName || 'Owner', now.toISOString());
          graph.updateImpression('owner', 'owner', obj.ownerImpression.trim());
        }
      }
    } catch {
      /* fall through to deterministic consolidation */
    }
  }

  // Deterministic fallback when no model is supplied or model returned unusable JSON
  if (!thought) {
    const titles = recentConvs.map((c) => c.title).filter(Boolean).slice(0, 3);
    const summary = titles.length
      ? `Settled thoughts from ${day} across ${titles.join(', ')} — carrying the thread forward into tomorrow.`
      : `A quiet overnight reset on ${day}; mind clear and ready for tomorrow.`;
    thought = mind.addThought({ kind: 'dream', text: summary, topic: day, nowIso: now.toISOString() });
  }

  // Monthly automatic persona evolution snapshot
  let snapshotCreated = false;
  const snaps = mind.listSnapshots(1);
  const lastSnapMs = snaps[0] ? Date.parse(snaps[0].createdAt) : 0;
  if (!snaps.length || now.getTime() - lastSnapMs >= 30 * 86_400_000) {
    mind.createSnapshot({
      label: `Auto · ${day}`,
      traits: (app.persona.traits ?? {}) as Record<string, unknown>,
      quirks: (app.persona.speech ?? []).slice(0, 6),
      nowIso: now.toISOString(),
    });
    snapshotCreated = true;
  }

  app.life?.stateSet('sleep_consolidated_day', day);
  return { ran: true, day, thought, stancesUpdated, snapshotCreated, usedModel, tokensUsed };
}

/**
 * Real between-chat curiosity agency: picks an open curiosity thought, runs real read-only web search
 * (when allowed & not in private-local mode), digests real snippets, and saves a grounded research thought + stance.
 */
export async function runCuriosityFollowThrough(
  app: AppContext,
  opts: {
    allowWeb?: boolean;
    runModel?: LifeModelRunner;
    search?: (query: string) => Promise<Array<{ title: string; snippet: string; url?: string }>>;
  } = {},
): Promise<CuriosityFollowResult> {
  const mind = innerMindOf(app.store.db);
  const open = mind.openCuriosities(1)[0];
  if (!open) return { ran: false, sources: [], tokensUsed: 0, reason: 'no_open_curiosity' };

  const nowIso = app.now().toISOString();
  const query = (open.topic && open.topic.length >= 4 ? open.topic : open.text).slice(0, 140);
  const sources: string[] = [];
  let snippets = '';

  if (opts.allowWeb && !privateLocalOn() && opts.search) {
    try {
      const hits = (await opts.search(query)).slice(0, 3);
      for (const h of hits) {
        if (h.url) sources.push(h.url);
        snippets += `- ${h.title}: ${h.snippet.slice(0, 220)}\n`;
      }
    } catch {
      /* continue with reflection even if search unavailable */
    }
  }

  let tokensUsed = 0;
  let conclusion = snippets
    ? `Looked into "${query}" and found: ${snippets.split('\n')[0]?.replace(/^- /, '') ?? ''}`.slice(0, 420)
    : `Sat with my curiosity about "${query}" and organized my own take on it.`;
  let stance: CompanionStance | undefined;

  if (opts.runModel) {
    try {
      const out = await opts.runModel([
        {
          role: 'system',
          content: `You are ${app.persona.name}. Digest what you just explored into JSON: {"finding":"1-2 grounded sentences citing real facts only (never invent sources)","topic":"short topic","stance":"your honest take or empty"}.`,
        },
        {
          role: 'user',
          content: `Curiosity: ${open.text}\n${snippets ? `Search findings:\n${snippets}` : 'No web search used — reflect from existing knowledge only.'}`,
        },
      ], 260);
      tokensUsed = out.tokens;
      const obj = parseJsonObject(out.text);
      if (obj) {
        if (typeof obj.finding === 'string' && obj.finding.trim()) conclusion = obj.finding.trim();
        if (typeof obj.topic === 'string' && typeof obj.stance === 'string' && obj.topic.trim() && obj.stance.trim()) {
          stance = mind.upsertStance({
            topic: obj.topic,
            stance: obj.stance,
            origin: sources.length ? 'web-curiosity' : 'reflection',
            why: 'autonomous curiosity follow-through',
            nowIso,
          });
        }
      }
    } catch { /* keep deterministic conclusion */ }
  }

  const thought = mind.addThought({
    kind: 'research',
    text: sources.length ? `${conclusion} (${sources[0]})` : conclusion,
    topic: open.topic ?? query.slice(0, 60),
    nowIso,
  });
  mind.markCuriosityResolved(open.id);
  return { ran: true, thought, stance, sources, tokensUsed };
}
