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
import { extractInnerThought, personaStoreOf } from './persona-session.ts';
import type { ChatMessage } from './providers/types.ts';
import { formatHits, recallMessages, spaceSql } from './recall.ts';
import { relationshipGraphOf, secretMatcher } from './relationship-graph.ts';
import { detectMinorSexualContent, MINOR_BLOCK_REPLY } from './safety.ts';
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

/** What a member said, without her thinking and without anything the minors block stops. */
function clean(raw: string): string {
  const said = extractInnerThought(raw.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '')).spoken;
  return detectMinorSexualContent(said, { fromHer: true }) ? '' : said;
}

async function callCompanion(
  companion: AppContext,
  messages: ChatMessage[],
  maxTokens: number,
  runner?: CouncilRunner,
  signal?: AbortSignal,
): Promise<string> {
  const raw = runner
    ? await runner(companion, messages, maxTokens, signal)
    : await complete(companion, backgroundConversation(companion.store, 'Council'), messages, maxTokens, 'planning', signal);
  return clean(raw);
}

export async function* runBlindedCouncil(opts: {
  question: string;
  companions: Companion[];
  rounds?: number;
  signal?: AbortSignal;
  runModel?: CouncilRunner;
}): AsyncGenerator<CouncilEvent, CouncilResult> {
  const question = opts.question.replace(/\s+/g, ' ').trim().slice(0, 3000);
  if (detectMinorSexualContent(question, { owner: true })) throw new Error(MINOR_BLOCK_REPLY);
  const list = [...new Map(opts.companions.map((c) => [c.id, c])).values()].slice(0, 6);
  /** Members whose model did not answer: they take no part in the debate and nobody judges them for it. */
  const absent = new Set<string>();
  let lastError = '';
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
      const hasSecret = secretMatcher(relationshipGraphOf(c.app.store.db));
      const stances = innerMindOf(c.app.store.db).matchingStances(question, 12).filter((st) => !hasSecret(`${st.topic} ${st.stance}`)).slice(0, 2);
      const stanceHint = stances.length ? `Your existing views relevant here: ${stances.map((st) => `${st.topic}: ${st.stance}`).join('; ')}.` : '';
      let peopleHint = '';
      if (c.app.people) {
        try {
          const sec = c.app.people.section(question, { owner: ownerName, private: false, maxChars: 900, today });
          const known = sec.text.split('\n').filter((l) => l.trim() && !hasSecret(l)).join('\n');
          if (known) peopleHint = `People you know:\n${known}`;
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
        // The provider's own words (addresses, keys in a URL) never go to the other members or into the archive.
        lastError = (err as Error).message;
        console.warn(`council (${c.app.persona.name}): ${lastError}`);
        absent.add(c.id);
        raw = 'Unable to respond this time.';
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

  if (opts.signal?.aborted) throw new Error('The Council was stopped.');
  if (absent.size === list.length) throw new Error(`No companion could answer: ${lastError || 'the model gave no reply'}`);
  const seated = list.filter((c) => !absent.has(c.id));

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

    for (const c of seated) {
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
        console.warn(`council debate (${c.app.persona.name}): ${(err as Error).message}`);
        continue;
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
      for (const other of seated) {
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

  // Stopped (or the page went away): half a council is no verdict, so nothing is kept of it.
  if (opts.signal?.aborted) throw new Error('The Council was stopped.');

  // Stage 3: Consensus + Preserved Minority Dissent Synthesis
  yield { type: 'council_stage', stage: 'verdict', label: 'Stage 3: Synthesizing Consensus Plan & Minority Dissent' };
  const lead = seated[0];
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

  if (opts.signal?.aborted) throw new Error('The Council was stopped.');

  // Persist a concise decision memory into each participating companion's Inner Mind
  for (const c of seated) {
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
