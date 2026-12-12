// 4.7.0 Sprint 3: Long-Run Mastery — mid-run context compaction, scorecard-backed
// provider failover, and concise progress digests for multi-hour autonomous jobs.
import type { ModelScoreRow } from './model-scorecard.ts';
import { nextFailoverModel, rankModelsForRole, type AutoRouteRole } from './scorecard-route.ts';

export interface SimpleTurnMsg {
  role: string;
  content: string;
  toolName?: string;
  name?: string;
}

/**
 * Compacts verbose tool output older than the last `keepRecent` messages into a crisp
 * single-line stub so step 80 of a long job stays just as sharp as step 1.
 */
export function compactToolHistory<T extends SimpleTurnMsg>(messages: readonly T[], keepRecent = 8, maxOldToolChars = 240): { messages: T[]; compactedCount: number; savedChars: number } {
  const cutoff = Math.max(0, messages.length - keepRecent);
  let compactedCount = 0;
  let savedChars = 0;
  const out = messages.map((m, idx) => {
    if (idx < cutoff && m.role === 'tool' && m.content.length > maxOldToolChars) {
      const name = m.toolName ?? m.name;
      const head = m.content.slice(0, 140).replace(/\s+/g, ' ').trim();
      const tail = m.content.slice(-120).trim();
      const failure = m.content.match(/(?:^|\n)[^\n]{0,70}?\b(?:FAIL(?:ED)?|AssertionError|error TS\d+|expected|panic)\b[^\n]{0,165}/i)?.[0].trim();
      const evidence = [...new Set([head, failure, tail].filter(Boolean))].join(' … ');
      const stub = `[Compacted ${name ? `${name} ` : ''}output (${m.content.length} chars): ${evidence}]`;
      if (stub.length >= m.content.length) return m;
      compactedCount++;
      savedChars += Math.max(0, m.content.length - stub.length);
      return { ...m, content: stub };
    }
    return m;
  });
  return { messages: out, compactedCount, savedChars };
}

/** Picks the next highest-ranked healthy failover model mid-run after a 429/503/timeout. */
export function pickMidRunFailover(
  scorecard: ModelScoreRow[],
  candidates: string[],
  failedModels: Iterable<string>,
  role: AutoRouteRole = 'coding',
): string | null {
  const ranked = rankModelsForRole(scorecard, candidates, role);
  return nextFailoverModel(ranked, failedModels);
}

/** Formats a human-readable progress digest for web/Discord/mobile push check-ins. */
export function buildJobProgressDigest(input: {
  title: string;
  step: number;
  filesTouched: number;
  elapsedSec: number;
  lastTool?: string | null;
}): string {
  const mins = Math.max(1, Math.round(input.elapsedSec / 60));
  const toolPart = input.lastTool ? ` · last tool: ${input.lastTool}` : '';
  return `${input.title} — step ${input.step}, ${input.filesTouched} file(s) touched, ${mins}m elapsed${toolPart}.`;
}
