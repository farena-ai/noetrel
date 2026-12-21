/**
 * 7.15.0 Wave 3: The Blinded Council (Anti-Groupthink Multi-Companion Deliberation).
 *
 * Stage 1 (Blinded): Every selected companion answers the question INDEPENDENTLY in parallel
 *   without seeing any other companion's position (eliminating sycophancy & bandwagoning).
 * Stage 2 (Debate): Every companion sees all Stage 1 blinded stances (attributed by name) and
 *   challenges blind spots, defends her reasoning, or explicitly notes if persuaded to shift.
 * Stage 3 (Consensus + Minority Dissent): Synthesizes a clear Majority Consensus Plan while
 *   explicitly preserving Minority Dissenting Opinions and position shifts.
 */
import { bondContext, type AppContext } from './chat.ts';
import type { Companion } from './companions.ts';
import { innerMindOf } from './inner-mind.ts';
import { complete } from './life.ts';
import { selectMemories } from './memory.ts';
import { decayPolicy } from './memory-rank.ts';
import { localDate, memorySettings } from './memory-worker.ts';
import { personaStoreOf } from './persona-session.ts';
import type { ChatMessage } from './providers/types.ts';
import { formatHits, recallMessages, spaceSql } from './recall.ts';
import { relationshipGraphOf } from './relationship-graph.ts';
import { backgroundConversation } from './store.ts';
import { memoryGate } from './work-profile.ts';

export interface CouncilPosition {
  companionId: string;
  name: string;
  stance: string;
  reasoning: string;
  topRisk: string;
  confidence: 'high' | 'medium' | 'low';
}

export interface CouncilDebateEntry {
  round: number;
  companionId: string;
  name: string;
  response: string;
  shifted: boolean;
  revisedStance?: string;
}

export interface CouncilResult {
  question: string;
  members: Array<{ id: string; name: string }>;
  blinded: CouncilPosition[];
  debate: CouncilDebateEntry[];
  consensus: string;
  dissent: string[];
  shifts: Array<{ name: string; from: string; to: string }>;
  createdAt: string;
}

export type CouncilEvent =
  | { type: 'council_stage'; stage: 'blinded' | 'debate' | 'verdict'; label: string }
  | { type: 'council_position'; position: CouncilPosition }
  | { type: 'council_debate'; entry: CouncilDebateEntry }
  | { type: 'council_verdict'; result: CouncilResult };

export interface CouncilRunner {
  (companion: AppContext, messages: ChatMessage[], maxTokens: number, signal?: AbortSignal): Promise<string>;
}

function extractJson(raw: string): Record<string, unknown> | null {
  const clean = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const m = /\{[\s\S]*\}/.exec(clean);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    return j && typeof j === 'object' ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function callCompanion(
  companion: AppContext,
  messages: ChatMessage[],
  maxTokens: number,
  runner?: CouncilRunner,
  signal?: AbortSignal,
): Promise<string> {
  if (runner) return runner(companion, messages, maxTokens, signal);
  const conv = backgroundConversation(companion.store, 'Council');
  return complete(companion, conv, messages, maxTokens, 'planning', signal);
}

export async function* runBlindedCouncil(opts: {
  question: string;
  companions: Companion[];
  rounds?: number;
  signal?: AbortSignal;
  runModel?: CouncilRunner;
}): AsyncGenerator<CouncilEvent, CouncilResult> {
  const question = opts.question.replace(/\s+/g, ' ').trim().slice(0, 3000);
  const list = opts.companions.slice(0, 6);
  const rounds = Math.max(1, Math.min(2, Math.round(Number(opts.rounds ?? 1) || 1)));
  const nowIso = (list[0]?.app.now() ?? new Date()).toISOString();

  // Stage 1: Blinded parallel positions (zero cross-visibility!)
  yield { type: 'council_stage', stage: 'blinded', label: `Stage 1: Gathering ${list.length} blinded independent positions` };

  const blinded: CouncilPosition[] = await Promise.all(
    list.map(async (c): Promise<CouncilPosition> => {
      const s = c.app.settings.get();
      const ownerName = s.ownerName?.trim() || 'the owner';
      const now = c.app.now();
      const today = localDate(now.toISOString(), s.timeZone);
      const memCfg = memorySettings(c.app);
      const personas = personaStoreOf(c.app.store.db);
      const secrets = relationshipGraphOf(c.app.store.db).listSecrets({ activeOnly: true }).map((sec) => sec.topic.toLowerCase()).filter(Boolean);
      const hasSecret = (txt: string) => secrets.some((sec) => sec.length >= 4 && txt.toLowerCase().includes(sec.slice(0, 18)));
      const stances = innerMindOf(c.app.store.db).matchingStances(question, 2);
      const stanceHint = stances.length ? `Your existing views relevant here: ${stances.map((st) => `${st.topic}: ${st.stance}`).join('; ')}.` : '';
      let peopleHint = '';
      if (c.app.people) {
        try {
          const sec = c.app.people.section(question, { owner: ownerName, private: false, maxChars: 900, today });
          if (sec.text) peopleHint = `People you know:\n${sec.text}`;
        } catch { /* best-effort */ }
      }
      let memHint = '';
      if (c.app.memory && memCfg.enabled) {
        try {
          const spaceGate0 = memoryGate(c.app, 'personal');
          const related = c.app.vectors && !c.app.toolMeaning?.resting ? await c.app.vectors.related(question).catch(() => []) : [];
          const allow = (m: { id: number; conversationId: string | null; content: string; supersededBy?: number | null }) => {
            if (m.supersededBy) return false;
            if (hasSecret(m.content)) return false;
            if (m.conversationId) {
              if (personas.isSandbox(m.conversationId)) return false;
              if (c.app.store.getConversation(m.conversationId)?.private) return false;
            }
            if (spaceGate0 && !spaceGate0({ id: m.id, conversationId: m.conversationId })) return false;
            return true;
          };
          const inj = selectMemories(c.app.memory, {
            related,
            userText: question,
            conversationId: '',
            oldestHistoryId: 0,
            budgetChars: 1400,
            policy: decayPolicy(memCfg),
            today,
            extra: [],
            allow,
          });
          if (inj.text) memHint = `Your own memories relevant here:\n${inj.text}`;
        } catch { /* best-effort */ }
      }
      let recallHint = '';
      try {
        const hits = recallMessages(c.app.store, {
          query: question,
          limit: 2,
          timeZone: s.timeZone,
          space: spaceSql(c.app, 'personal'),
          now,
        }).filter((h) => !c.app.store.getConversation(h.conversationId)?.private && !personas.isSandbox(h.conversationId) && !h.lines.some((l) => hasSecret(l.text)));
        if (hits.length) recallHint = formatHits(hits, ownerName);
      } catch { /* best-effort */ }
      const bond = bondContext(c.app);
      const msgs: ChatMessage[] = [
        {
          role: 'system',
          content: [
            `You are ${c.app.persona.name}. ${c.app.persona.summary}`,
            bond.otherCompanions.length ? `Fellow companions on this server: ${bond.otherCompanions.join(', ')}.` : '',
            peopleHint,
            memHint,
            recallHint,
            stanceHint,
            'You are participating in a BLINDED Council deliberation — you have NOT seen any other companion’s answer.',
            'Give your completely independent, honest stance grounded in your real memories and judgment. Do NOT hedge just to be agreeable.',
            'Reply in compact JSON: {"stance":"1 crisp sentence recommendation","reasoning":"2-3 concise sentences why","topRisk":"1 sentence biggest risk or blind spot","confidence":"high|medium|low"}.',
          ].filter(Boolean).join('\n\n'),
        },
        { role: 'user', content: `Council Question: ${question}` },
      ];
      let raw = '';
      try {
        raw = await callCompanion(c.app, msgs, 420, opts.runModel, opts.signal);
      } catch (err) {
        raw = `Unable to respond: ${(err as Error).message}`;
      }
      const parsed = extractJson(raw);
      const conf = parsed?.confidence === 'high' || parsed?.confidence === 'low' ? parsed.confidence : 'medium';
      return {
        companionId: c.id,
        name: c.app.persona.name,
        stance: typeof parsed?.stance === 'string' && parsed.stance.trim() ? parsed.stance.trim().slice(0, 300) : raw.replace(/\s+/g, ' ').trim().slice(0, 260) || 'No stance provided.',
        reasoning: typeof parsed?.reasoning === 'string' && parsed.reasoning.trim() ? parsed.reasoning.trim().slice(0, 700) : raw.trim().slice(0, 500),
        topRisk: typeof parsed?.topRisk === 'string' && parsed.topRisk.trim() ? parsed.topRisk.trim().slice(0, 260) : 'Unstated risk.',
        confidence: conf,
      };
    }),
  );

  for (const pos of blinded) {
    yield { type: 'council_position', position: pos };
  }

  // Stage 2: Structured Debate (everyone sees all blinded positions and challenges / refines)
  const debate: CouncilDebateEntry[] = [];
  const shifts: Array<{ name: string; from: string; to: string }> = [];

  for (let r = 1; r <= rounds; r++) {
    if (opts.signal?.aborted) break;
    yield { type: 'council_stage', stage: 'debate', label: `Stage 2: Cross-examination & debate (round ${r} of ${rounds})` };
    const table = blinded
      .map((p) => `- ${p.name} (${p.confidence}): ${p.stance}\n  Why: ${p.reasoning}\n  Top risk: ${p.topRisk}`)
      .join('\n');
    const priorDebate = debate.length
      ? `\n\nEarlier debate points:\n${debate.map((d) => `- ${d.name}: ${d.response}`).join('\n')}`
      : '';

    for (const c of list) {
      if (opts.signal?.aborted) break;
      const mine = blinded.find((p) => p.companionId === c.id)!;
      const msgs: ChatMessage[] = [
        {
          role: 'system',
          content: [
            `You are ${c.app.persona.name} in Round ${r} of a Council debate.`,
            'Review every companion’s blinded position. Directly challenge weak assumptions or blind spots, defend what still holds, and explicitly say if someone convinced you to change your mind.',
            'Reply in compact JSON: {"response":"2-4 sharp, candid sentences addressing the others by name","shifted":false,"revisedStance":"only if shifted is true, else empty"}.',
          ].join('\n'),
        },
        {
          role: 'user',
          content: `Question: ${question}\n\nYour original blinded stance: ${mine.stance}\n\nAll blinded positions:\n${table}${priorDebate}`,
        },
      ];
      let raw = '';
      try {
        raw = await callCompanion(c.app, msgs, 420, opts.runModel, opts.signal);
      } catch (err) {
        raw = `Debate skipped: ${(err as Error).message}`;
      }
      const parsed = extractJson(raw);
      const shifted = parsed?.shifted === true;
      const revisedStance = shifted && typeof parsed?.revisedStance === 'string' && parsed.revisedStance.trim()
        ? parsed.revisedStance.trim().slice(0, 300)
        : undefined;
      const entry: CouncilDebateEntry = {
        round: r,
        companionId: c.id,
        name: c.app.persona.name,
        response: typeof parsed?.response === 'string' && parsed.response.trim() ? parsed.response.trim().slice(0, 700) : raw.replace(/\s+/g, ' ').trim().slice(0, 500),
        shifted,
        ...(revisedStance ? { revisedStance } : {}),
      };
      debate.push(entry);
      if (shifted && revisedStance) {
        shifts.push({ name: c.app.persona.name, from: mine.stance, to: revisedStance });
      }
      yield { type: 'council_debate', entry };

      // Peer relationship edges evolve from real intellectual debate
      for (const other of list) {
        if (other.id === c.id) continue;
        try {
          relationshipGraphOf(other.app.store.db).observeInteraction({
            entityKind: 'companion',
            entityId: c.id,
            entityName: c.app.persona.name,
            text: entry.response,
            nowIso,
          });
        } catch { /* best-effort */ }
      }
    }
  }

  // Stage 3: Consensus + Preserved Minority Dissent Synthesis
  yield { type: 'council_stage', stage: 'verdict', label: 'Stage 3: Synthesizing Consensus Plan & Minority Dissent' };
  const lead = list[0];
  let consensus = blinded.map((p) => `${p.name}: ${p.stance}`).join(' | ');
  let dissent: string[] = [];

  if (lead && !opts.signal?.aborted) {
    const transcript = [
      `Question: ${question}`,
      'Blinded positions:',
      ...blinded.map((p) => `- ${p.name}: ${p.stance} (risk: ${p.topRisk})`),
      'Debate:',
      ...debate.map((d) => `- ${d.name} (r${d.round}${d.shifted ? ', SHIFTED' : ''}): ${d.response}${d.revisedStance ? ` -> ${d.revisedStance}` : ''}`),
    ].join('\n');
    try {
      const raw = await callCompanion(
        lead.app,
        [
          {
            role: 'system',
            content:
              'Synthesize this multi-companion Council fairly. NEVER erase minority disagreement. Return compact JSON: {"consensus":"2-4 clear sentences stating the majority/best synthesis plan","dissent":["each genuine minority objection or unresolved risk, naming who raised it"]}.',
          },
          { role: 'user', content: transcript },
        ],
        500,
        opts.runModel,
        opts.signal,
      );
      const parsed = extractJson(raw);
      if (typeof parsed?.consensus === 'string' && parsed.consensus.trim()) {
        consensus = parsed.consensus.trim().slice(0, 1200);
      }
      if (Array.isArray(parsed?.dissent)) {
        dissent = parsed.dissent.map((x) => String(x).trim()).filter(Boolean).slice(0, 6);
      }
    } catch { /* fallback stays intact */ }
  }

  // Persist a concise decision memory into each participating companion's Inner Mind
  for (const c of list) {
    const pos = blinded.find((p) => p.companionId === c.id);
    try {
      innerMindOf(c.app.store.db).addThought({
        kind: 'decision',
        topic: question.slice(0, 60),
        text: `Council on "${question.slice(0, 70)}": my take was "${(pos?.stance ?? '').slice(0, 120)}". Consensus: ${consensus.slice(0, 180)}`,
        nowIso,
      });
    } catch { /* best-effort */ }
  }

  const result: CouncilResult = {
    question,
    members: list.map((c) => ({ id: c.id, name: c.app.persona.name })),
    blinded,
    debate,
    consensus,
    dissent,
    shifts,
    createdAt: nowIso,
  };
  yield { type: 'council_verdict', result };
  return result;
}
