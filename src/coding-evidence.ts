import { testCounts } from './cards.ts';
import { lspWrites } from './lsp-writes.ts';

type Action = { name: string; status: string; args: Record<string, unknown>; output: string };
export type CheckResult = 'passed' | 'failed' | 'unchecked';
const command = /^(?:npm (?:t|test|run (?:test|check))|pnpm (?:run )?test|yarn test|node --test|pytest|python3? -m (?:pytest|unittest)|go test|cargo test|dotnet test|bun test|make (?:check|test)|vitest|jest)(?:\s|$)/;

/** Evidence of a project check, never a claim that the requested behavior is correct. */
export function codingEvidence(actions: readonly Action[]): CheckResult | undefined {
  return codingSummary(actions).result;
}

/** Only expose the runner for the outcome being reported. Commands may contain private input. */
export function codingSummary(actions: readonly Action[]): { result?: CheckResult; runner?: string } {
  let runner: string | undefined;
  const failed = new Set<string>();
  let result: CheckResult | undefined;
  for (const a of actions) {
    if (a.status === 'ok' && (['write_file','edit_file','multi_edit','apply_patch'].includes(a.name) || lspWrites(a.name, a.args))) {
      result = 'unchecked';
    } else if (result && a.status === 'ok' && (['worktree_start', 'worktree_finish', 'notebook_edit'].includes(a.name)
      || (a.name === 'time_travel' && a.args.action === 'rollback'))) {
      result = 'unchecked';
    } else if (result && a.name === 'shell') {
      const line = String(a.args.command ?? '').trim();
      const code = /^\[exit code (\d+)(?:, |\])/.exec(a.output);
      result = 'unchecked';
      if (!command.test(line) || /[;&|<>$~\x60\r\n]/.test(line) || !code || a.status === 'denied') continue;
      const counts = testCounts(a.output);
      runner = line.split(/\s+/)[0];
      if (code[1] !== '0' || counts.failed || a.status !== 'ok') {
        failed.add(line);
        result = 'failed';
      } else if (counts.passed && !counts.skipped) {
        failed.delete(line);
        result = failed.size ? 'failed' : 'passed';
        if (failed.size) runner = [...failed].at(-1)?.split(/\s+/)[0];
      }
    }
  }
  return result && result !== 'unchecked' ? { result, runner } : { result };
}
