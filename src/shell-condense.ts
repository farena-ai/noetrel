// 6.8.0: Structured test & build output condenser for shell runs.
// Large test/typecheck/build logs (> 4,000 chars) burn context window with thousands of passing
// lines while hiding the few real failures. This keeps summary lines, failing test names,
// compiler/assertion diagnostics and compact surrounding context, while optionally saving the
// full raw output to a file so the agent can inspect any line on demand.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Pure leaf command classifiers (kept local so tools/builtin.ts never pulls chat.ts into an ESM init cycle).
const CONDENSABLE_CMD_RE = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|check|typecheck|lint|build|verify)\b|\b(?:vitest|jest|mocha|ava|tap|playwright|cypress|pytest|unittest|tsc|eslint|biome|mypy|pyright|ruff|flake8|phpunit|rspec|ctest)\b|\bnode\s+--test\b|\b(?:cargo|go)\s+(?:test|check|build|vet|clippy)\b|\bdotnet\s+(?:test|build)\b|\b(?:mvn|gradle|gradlew)\s+(?:test|check|build)\b|\bmake\b|\bpython3?\s+-m\s+(?:pytest|unittest|py_compile)\b/i;

const PASS_LINE_RE = /^\s*(?:✔|✓|ok \d+\b|PASS\b|passed\b|·\s)/i;
const SUMMARY_LINE_RE = /^\s*(?:ℹ\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)|#\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b|Tests?:|Test Suites?:|Suites?:|Passed:|Failed:|Ran \d+ tests?|Found \d+ errors?|FAILED\b|test result:|Summary:|Total:|Errors?:|\d+\s+pass(?:ed|ing)?|\d+\s+fail(?:ed|ing)?)/i;
const PY_OK_RE = /^\s*OK(?:\s*\([^)]*\))?\s*$/;
const FAILURE_LINE_RE = /(?:^\s*(?:✖|✗|×|not ok \d+|FAIL\b|FAILED\b|ERROR\b|error\[E\d+\]|error TS\d+|AssertionError|TypeError|SyntaxError|ReferenceError|RangeError|Traceback|panic:|--- FAIL:|E\s+assert)|\b(?:AssertionError|error TS\d+|ERR_ASSERTION|Expected values|expected:|actual:|received:))/i;

export interface CondenseOpts {
  /** Only condense outputs strictly longer than this threshold (default 4,000 chars). */
  thresholdChars?: number;
  /** Maximum characters for the condensed output (default 12,000 chars). */
  maxChars?: number;
  /** Optional directory where the full raw log is written when condensed. */
  logDir?: string | (() => string);
}

export interface CondenseResult {
  text: string;
  condensed: boolean;
  omittedPassing: number;
  logPath?: string;
}

/** True when `command` looks like a test, build, typecheck, or lint run. */
export function isCondensableCommand(command: string): boolean {
  const c = command.trim();
  const executable = c.replace(/^(?:\w+=\S+\s+)*(?:cd\s+[^&;]+&&\s*)?(?:(?:npx|pnpm exec)\s+)?(?:\.\/(?:node_modules\/\.bin\/)?)?/i, '');
  return CONDENSABLE_CMD_RE.exec(executable)?.index === 0;
}

/**
 * Condenses large test/build/typecheck outputs into summary + failing diagnostics + context.
 * Small outputs and non-test/build commands are returned unchanged.
 */
export function condenseShellOutput(command: string, rawOutput: string, opts: CondenseOpts = {}): CondenseResult {
  const threshold = opts.thresholdChars ?? 4_000;
  const maxChars = opts.maxChars ?? 12_000;
  if (!rawOutput || rawOutput.length <= threshold || !isCondensableCommand(command)) {
    return { text: rawOutput, condensed: false, omittedPassing: 0 };
  }

  const lines = rawOutput.split(/\r?\n/);
  const keep = new Set<number>();
  let omittedPassing = 0;

  // Keep the first 6 and last 18 lines for command headers & final runner summaries.
  for (let i = 0; i < Math.min(6, lines.length); i++) keep.add(i);
  for (let i = Math.max(0, lines.length - 18); i < lines.length; i++) keep.add(i);

  // Keep every summary line and every failure line with tight surrounding context (-1..+5).
  let failureBlocks = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (FAILURE_LINE_RE.test(l)) {
      if (failureBlocks < 40) {
        failureBlocks++;
        for (let j = Math.max(0, i - 1); j <= Math.min(lines.length - 1, i + 5); j++) keep.add(j);
      } else {
        keep.add(i);
      }
      continue;
    }
    if (SUMMARY_LINE_RE.test(l) || PY_OK_RE.test(l)) {
      keep.add(i);
      continue;
    }
    if (PASS_LINE_RE.test(l) && !keep.has(i)) omittedPassing++;
  }

  // Only condense if we actually drop a meaningful fraction of lines.
  const keptIndices = [...keep].sort((a, b) => a - b);
  if (keptIndices.length >= lines.length * 0.85) {
    return { text: rawOutput, condensed: false, omittedPassing: 0 };
  }

  const out: string[] = [];
  let prev = -1;
  for (const idx of keptIndices) {
    if (prev >= 0 && idx > prev + 1) {
      const gap = idx - prev - 1;
      out.push(`… [${gap} passing/verbose line${gap === 1 ? '' : 's'} omitted] …`);
    }
    out.push(lines[idx]!);
    prev = idx;
  }

  let logPath: string | undefined;
  if (opts.logDir) {
    try {
      const dir = typeof opts.logDir === 'function' ? opts.logDir() : opts.logDir;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      logPath = join(dir, `shell-${randomUUID()}.log`);
      writeFileSync(logPath, rawOutput, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      if (dir === shellLogDir) {
        temporaryLogs.push(logPath);
        if (temporaryLogs.length > 20) discardLog(temporaryLogs.shift()!);
      }
    } catch {
      logPath = undefined;
    }
  }

  const footer = `[Condensed test/build output: ${rawOutput.length.toLocaleString()} chars → kept summaries & failures (${lines.length - keptIndices.length} verbose lines omitted${logPath ? `; full raw log: ${logPath}` : ''})]`;
  let body = out.join('\n');
  if (body.length + footer.length + 2 > maxChars) {
    const budget = Math.max(800, maxChars - footer.length - 60);
    const head = Math.floor(budget * 0.45);
    const tail = budget - head;
    body = `${body.slice(0, head)}\n… [middle of condensed output truncated] …\n${body.slice(-tail)}`;
  }
  return {
    text: `${body}\n\n${footer}`,
    condensed: true,
    omittedPassing,
    ...(logPath ? { logPath } : {}),
  };
}

/** Allocate only on first use, in a process-private temporary directory. */
const temporaryLogs: string[] = [];
function discardLog(path: string): void {
  try { unlinkSync(path); } catch { /* Already gone or held open by a reader. */ }
}
let shellLogDir: string | undefined;
export function defaultShellLogDir(): string {
  if (!shellLogDir) process.once('exit', () => temporaryLogs.forEach(discardLog));
  return shellLogDir ??= mkdtempSync(join(tmpdir(), 'noetrel-shell-logs-'));
}
