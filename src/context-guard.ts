// 6.8.0: Mid-turn context guard — real-token pre-emptive micro-compaction, structured intra-turn
// coding ledger, and reactive context-overflow / local-OOM recovery so long autonomous runs never
// crash with "prompt too long" or KV-cache OOM errors. Pure helpers (no DB writes; stored history
// stays intact).
import { editPaths } from './tools/multi-edit.ts';
import { compactToolHistory } from './long-run-guard.ts';
import type { ChatMessage } from './providers/types.ts';

const OVERFLOW_RE = /\b(?:context_length_exceeded|context_window_exceeded|maximum context length|prompt is too long|input is too long|too many tokens|exceeds? (?:the )?(?:max(?:imum)? )?context(?: window| length)?|token limit exceeded|request too large|reduce the length of the messages|max(?:imum)? prompt tokens|input tokens? .* exceeds?)\b/i;

const LOCAL_OOM_RE = /\b(?:out of memory|cuda out of memory|hip out of memory|metal out of memory|unable to allocate|insufficient (?:memory|vram)|not enough (?:memory|vram)|failed to allocate|alloc_tensor_range|oom)\b/i;

const ERROR_LINE_RE = /(?:^|\n)[^\n]{0,80}?\b(?:FAIL(?:ED)?|AssertionError|TypeError|SyntaxError|ReferenceError|error TS\d+|ENOENT|EPERM|panic:|Traceback|exit code [1-9]\d*)\b[^\n]{0,160}/i;

function errText(err: unknown): string {
  if (!err) return '';
  if (typeof err === 'string') return err;
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  if (typeof err === 'object' && 'message' in err) return String((err as { message?: unknown }).message ?? '');
  return String(err);
}

/** True when a provider rejected the request because the prompt exceeded the model's context window. */
export function isContextOverflowError(err: unknown): boolean {
  return OVERFLOW_RE.test(errText(err));
}

/** True when a local model runtime (Ollama / llama.cpp / CUDA / Metal) ran out of GPU or host memory. */
export function isLocalOomError(err: unknown): boolean {
  return LOCAL_OOM_RE.test(errText(err));
}

/**
 * Pre-emptive compression level from the previous step's actual provider-reported prompt tokens
 * against the active model's context window: 0 = normal, 1 = soft micro-compaction (>=72%),
 * 2 = aggressive intra-turn ledger compaction (>=85%).
 */
export function shouldPreemptivelyCompact(lastPromptTokens: number | undefined, contextWindowTokens: number | undefined): 0 | 1 | 2 {
  if (!lastPromptTokens || !contextWindowTokens || contextWindowTokens <= 0) return 0;
  const ratio = lastPromptTokens / contextWindowTokens;
  if (ratio >= 0.85) return 2;
  if (ratio >= 0.72) return 1;
  return 0;
}

/** Graceful num_ctx step-down (~30% per OOM retry, floor 8192) for local runtimes. */
export function stepDownNumCtx(currentNumCtx: number | undefined, modelContext?: number): number | undefined {
  const base = currentNumCtx && currentNumCtx > 0 ? currentNumCtx : modelContext && modelContext > 0 ? modelContext : undefined;
  if (!base || base <= 8_192) return undefined;
  const next = Math.max(8_192, Math.floor((base * 0.7) / 256) * 256);
  return next < base ? next : undefined;
}

/** Extracts file paths, commands/exit codes, and recent failure lines from folded middle steps. */
export function buildCodingLedger(folded: readonly ChatMessage[], maxChars = 1_600): string {
  const readFiles = new Set<string>();
  const editedFiles = new Set<string>();
  const commands: string[] = [];
  const errors: string[] = [];
  const callNames = new Map<string, { name: string; command?: string; paths?: string[] }>();

  for (const m of folded) {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      for (const c of m.toolCalls) {
        const a = (c.arguments ?? {}) as Record<string, unknown>;
        const path = typeof a.path === 'string' ? a.path : undefined;
        const paths = ['edit_file', 'multi_edit', 'write_file'].includes(c.name) ? editPaths(a) : path ? [path] : [];
        callNames.set(c.id, { name: c.name, paths, command: typeof a.command === 'string' ? a.command.replace(/\s+/g, ' ').trim().slice(0, 90) : undefined });
      }
    } else if (m.role === 'tool') {
      const info = callNames.get(m.toolCallId);
      callNames.delete(m.toolCallId);
      if (!info || info.name !== m.name) continue;
      // Older transcripts may lack receipt metadata. Only recognize affirmative file receipts.
      const result = m.content.replace(/^\[Compacted \w+ output \(\d+ chars\): /, '');
      const ok = m.receiptStatus === 'ok';
      const legacy = m.receiptStatus === undefined;
      if (info.name === 'read_file' && ok) for (const path of info.paths ?? []) readFiles.add(path);
      if (['edit_file', 'write_file', 'multi_edit'].includes(info.name) &&
          (ok || (legacy && /^(?:Edited |Wrote \d+ bytes to )/.test(result)))) {
        for (const path of info.paths ?? []) editedFiles.add(path);
      }
      if (info.name === 'shell' && info.command && m.receiptStatus !== 'denied' && (ok || /^\[(?:exit code |timed out)/i.test(result))) {
        const exit = /^\[exit code (\d+)|^\[timed out/i.exec(result)?.[0] ?? '';
        commands.push(exit ? `${info.command} ${exit}]`.replace(/\]\]$/, ']') : info.command);
      }
      const errMatch = ERROR_LINE_RE.exec(m.content);
      if (errMatch) {
        const line = errMatch[0].replace(/\s+/g, ' ').trim().slice(0, 140);
        if (line && !errors.includes(line)) errors.push(line);
      }
    }
  }

  const lines: string[] = [];
  if (editedFiles.size) lines.push(`Files modified: ${[...editedFiles].slice(-12).join(', ')}`);
  if (readFiles.size) lines.push(`Files inspected: ${[...readFiles].filter((f) => !editedFiles.has(f)).slice(-12).join(', ')}`);
  if (commands.length) lines.push(`Commands run: ${commands.slice(-6).join(' ; ')}`);
  if (errors.length) lines.push(`Recent errors seen: ${errors.slice(-4).join(' | ')}`);
  const body = lines.length ? lines.join('\n') : `${folded.length} earlier intermediate steps compacted to preserve context budget.`;
  return `[Working state from ${folded.length} earlier steps (summary only — re-read files if exact lines are needed):\n${body}]`.slice(0, maxChars);
}

/**
 * Finds the safest index >= `minIdx` where splitting `messages` will not orphan tool results
 * from their preceding assistant tool_calls message.
 */
function safeSplitIndex(messages: readonly ChatMessage[], targetIdx: number, minIdx: number): number {
  let idx = Math.max(minIdx, Math.min(targetIdx, messages.length));
  while (idx > minIdx && messages[idx]?.role === 'tool') idx--;
  return idx;
}

function trimExtremeTool(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;
  const err = ERROR_LINE_RE.exec(content)?.[0].trim();
  const half = Math.max(200, Math.floor((maxChars - (err ? err.length + 40 : 0) - 80) / 2));
  const mid = err ? `\n… [omitted ${content.length - half * 2} chars] …\n${err}\n…\n` : `\n… [omitted ${content.length - half * 2} chars] …\n`;
  return `${content.slice(0, half)}${mid}${content.slice(-half)}`;
}

export interface CompressResult {
  messages: ChatMessage[];
  savedChars: number;
  droppedCount: number;
  compactedTools: number;
}

/**
 * Lossless-first multi-tier message compression for long turns and overflow/OOM retries.
 * Never removes leading system messages or the initial owner request, and always preserves
 * assistant(toolCalls) -> tool pairing.
 */
export function compressMessagesForOverflow(
  messages: readonly ChatMessage[],
  opts: { level: 1 | 2 | 3; keepRecent?: number; maxToolChars?: number },
): CompressResult {
  const beforeChars = messages.reduce((n, m) => n + m.content.length, 0);
  const keepRecent = opts.keepRecent ?? (opts.level === 1 ? 8 : opts.level === 2 ? 6 : 4);
  const maxToolChars = opts.maxToolChars ?? (opts.level === 1 ? 800 : opts.level === 2 ? 320 : 180);

  // Tier 1: compact older tool results beyond keepRecent.
  const first = compactToolHistory(messages, keepRecent, maxToolChars);
  let work: ChatMessage[] = first.messages.slice();
  let droppedCount = 0;

  // Locate leading system messages and the first user turn message (both always preserved).
  let leadEnd = 0;
  while (leadEnd < work.length && work[leadEnd]!.role === 'system') leadEnd++;
  const firstUserIdx = work.findIndex((m, i) => i >= leadEnd && m.role === 'user');
  const protectedEnd = firstUserIdx >= 0 ? firstUserIdx + 1 : leadEnd;

  // Tier 2+: collapse middle turns into a single structured Working-State Ledger.
  if (opts.level >= 2 && work.length - protectedEnd > keepRecent + 2) {
    const tailStart = safeSplitIndex(work, work.length - keepRecent, protectedEnd);
    if (tailStart > protectedEnd + 1) {
      // Keep instructions and corrections in sequence. Tool output is never an owner message.
      const kept = work.slice(0, protectedEnd);
      let start = protectedEnd;
      for (let i = start; i <= tailStart; i++) {
        const m = work[i];
        if (i < tailStart && m?.role !== 'user' && m?.role !== 'system') continue;
        const span = work.slice(start, i);
        if (span.length > 1 && span.some(x => x.role === 'tool')) {
          kept.push({ role: 'assistant', content: buildCodingLedger(span) });
          droppedCount += span.length;
        } else {
          kept.push(...span);
        }
        if (m && i < tailStart) kept.push(m);
        start = i + 1;
      }
      work = kept.concat(work.slice(tailStart));
    }
  }

  // Tier 3 (emergency, or Tier 2 when few messages exist so a single huge recent payload caused overflow):
  // cap oversized tool/assistant payloads inside the kept tail.
  const midChars = work.reduce((n, m) => n + m.content.length, 0);
  if (opts.level >= 3 || (opts.level === 2 && midChars >= beforeChars)) {
    const tailToolCap = opts.level >= 3 ? 3_000 : 4_000;
    const tailAsstCap = opts.level >= 3 ? 3_000 : 4_000;
    work = work.map((m, idx) => {
      if (idx < leadEnd) return m;
      if (m.role === 'tool' && m.content.length > tailToolCap) return { ...m, content: trimExtremeTool(m.content, tailToolCap) };
      if (m.role === 'assistant' && m.content.length > tailAsstCap) return { ...m, content: trimExtremeTool(m.content, tailAsstCap) };
      return m;
    });
  }

  const afterChars = work.reduce((n, m) => n + m.content.length, 0);
  return {
    messages: work,
    savedChars: Math.max(0, beforeChars - afterChars),
    droppedCount,
    compactedTools: first.compactedCount,
  };
}
