// 4.7.0 Sprint 2: Verify-Before-Done Workspace Gate.
// Auto-detects the fastest static check / test command for a workspace (or uses a custom one)
// and returns a concise pass/fail verification receipt.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runWorkspaceCommand, type TerminalResult } from './project-terminal.ts';

export interface DiffSanityResult {
  ok: boolean;
  critical: string[];
  warnings: string[];
}

/** 5.2.0: Silent pre-reply git diff sanity audit — catches merge markers, stray TODO stubs, and accidental truncation. */
export async function runDiffSanityAudit(workspaceDir: string): Promise<DiffSanityResult> {
  const critical: string[] = [];
  const warnings: string[] = [];
  if (!existsSync(join(workspaceDir, '.git'))) return { ok: true, critical, warnings };
  try {
    const { stdout: diff } = await promisify(execFile)('git', ['--no-optional-locks', 'diff', '--no-ext-diff', '--no-textconv', '--unified=0', '--no-color'], {
      cwd: workspaceDir,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    if (!diff.trim()) return { ok: true, critical, warnings };
    let currentFile = '';
    let added = 0;
    let removed = 0;
    for (const line of diff.split(/\r?\n/)) {
      if (line.startsWith('+++ b/')) {
        currentFile = line.slice(6).trim();
        continue;
      }
      if (line.startsWith('+') && !line.startsWith('+++')) {
        added++;
        const body = line.slice(1);
        if (/^(?:<{7}|={7}|>{7})/.test(body)) {
          critical.push(`${currentFile}: unresolved git conflict marker detected`);
        } else if (/\b(?:TODO|FIXME|XXX)\s*:/i.test(body) && !/\.test\.|CHANGELOG|README/i.test(currentFile)) {
          warnings.push(`${currentFile}: added unfinished stub (${body.trim().slice(0, 70)})`);
        }
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        removed++;
      }
    }
    if (removed > 180 && added === 0) {
      warnings.push(`Large deletion detected (${removed} lines removed, 0 added) — double-check nothing was accidentally truncated.`);
    }
  } catch {
    /* ignore if git unavailable */
  }
  return { ok: critical.length === 0, critical: critical.slice(0, 6), warnings: warnings.slice(0, 6) };
}

export interface VerifyGateResult extends TerminalResult {
  command: string;
  summary: string;
}

export function detectVerifyCommand(workspaceDir: string): string | null {
  const pkgPath = join(workspaceDir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
      const scripts = pkg.scripts ?? {};
      if (scripts.typecheck) return 'npm run typecheck';
      if (scripts.test && !/no test specified/i.test(scripts.test)) return 'npm test';
      if (scripts.lint) return 'npm run lint';
    } catch {
      // Fall through.
    }
  }
  if (existsSync(join(workspaceDir, 'Cargo.toml'))) return 'cargo check';
  if (existsSync(join(workspaceDir, 'go.mod'))) return 'go vet ./...';
  if (existsSync(join(workspaceDir, 'pyproject.toml')) || existsSync(join(workspaceDir, 'pytest.ini'))) return 'pytest -q';
  return null;
}

export async function runVerifyGate(workspaceDir: string, customCommand?: string): Promise<VerifyGateResult> {
  const command = (customCommand ?? '').trim() || detectVerifyCommand(workspaceDir) || '';
  if (!command) {
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: 'No verification command detected for this workspace.',
      durationMs: 0,
      timedOut: false,
      command: '',
      summary: 'No verification command detected.',
    };
  }
  const res = await runWorkspaceCommand(workspaceDir, command, { timeoutMs: 45_000 });
  const summary = res.ok
    ? `Verify passed: \`${command}\` (${res.durationMs}ms)`
    : `Verify failed: \`${command}\` (exit ${res.exitCode ?? '?'}, ${res.durationMs}ms)`;
  return { ...res, command, summary };
}

export interface AutoVerifyTurnResult {
  ok: boolean;
  note?: string;
  summary?: string;
}

// Project scripts use the normal approval path. This automatic audit only inspects the diff.
export async function maybeAutoVerifyCodingTurn(
  workspaceDir: string,
  receipts: { name: string; status: string; args?: Record<string, unknown>; output?: string }[],
): Promise<AutoVerifyTurnResult> {
  if (!workspaceDir || !receipts.some(r => r.status === 'ok' && ['write_file', 'edit_file', 'multi_edit'].includes(r.name))) return { ok: true };
  const diffAudit = await runDiffSanityAudit(workspaceDir);
  if (diffAudit.ok) return { ok: true };
  const problems = ['Git diff sanity audit failed:\n- ' + diffAudit.critical.join('\n- ')];
  const warnLine = diffAudit.warnings.length ? '\nAlso check diff warnings:\n- ' + diffAudit.warnings.join('\n- ') : '';
  const summary = diffAudit.critical[0] || 'diff sanity check failed';
  return {
    ok: false,
    summary,
    note: `[Automatic Verify-Before-Done Gate FAILED — fix these errors now before replying to the owner:\n${problems.join('\n\n')}${warnLine}\nFix the root cause directly, verify it passes, and then give one clean final reply.]`,
  };
}
