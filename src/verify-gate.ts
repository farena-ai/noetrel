// 4.7.0 Sprint 2: Verify-Before-Done Workspace Gate.
// Auto-detects the fastest static check / test command for a workspace (or uses a custom one)
// and returns a concise pass/fail verification receipt.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runWorkspaceCommand, type TerminalResult } from './project-terminal.ts';

export interface DiffSanityResult {
  ok: boolean;
  critical: string[];
  warnings: string[];
}

/** 5.2.0: Silent pre-reply git diff sanity audit — catches merge markers, stray TODO stubs, and accidental truncation. */
export function runDiffSanityAudit(workspaceDir: string): DiffSanityResult {
  const critical: string[] = [];
  const warnings: string[] = [];
  if (!existsSync(join(workspaceDir, '.git'))) return { ok: true, critical, warnings };
  try {
    const diff = execFileSync('git', ['diff', '--unified=0', '--no-color'], {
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

const CODE_FILE_RE = /\.(?:[cm]?[tj]sx?|py|rs|go|html?|css|scss|json|svelte|vue|java|kt|rb|php|sh|sql)$/i;
const VERIFY_SHELL_RE = /\b(?:test|tsc|typecheck|lint|pytest|cargo\s+(?:check|test)|go\s+(?:test|vet)|vitest|jest|mocha|build)\b/i;

function receiptEditedCode(r: { name: string; args?: Record<string, unknown>; output?: string }): boolean {
  const args = r.args ?? {};
  const paths: string[] = [];
  if (typeof args.path === 'string') paths.push(args.path);
  if (Array.isArray(args.edits)) {
    for (const e of args.edits) {
      if (e && typeof e === 'object' && typeof (e as { path?: unknown }).path === 'string') {
        paths.push((e as { path: string }).path);
      }
    }
  }
  if (paths.length) return paths.some((p) => CODE_FILE_RE.test(p));
  return CODE_FILE_RE.test(String(r.output ?? ''));
}

export interface AutoVerifyTurnResult {
  ok: boolean;
  note?: string;
  summary?: string;
}

/**
 * 5.2.0: Mandatory Automatic Verify-Before-Done Gate + Silent Diff Sanity Audit.
 * Runs silently right before a coding turn finishes:
 * - Zero overhead and zero noise when clean.
 * - On conflict markers or failing workspace typecheck/tests, returns a focused fix note
 *   so the agent repairs its own bug automatically before replying to the owner.
 */
export async function maybeAutoVerifyCodingTurn(
  workspaceDir: string,
  receipts: { name: string; status: string; args?: Record<string, unknown>; output?: string }[],
): Promise<AutoVerifyTurnResult> {
  if (!workspaceDir || !receipts.length) return { ok: true };
  let lastEditIdx = -1;
  let editedCode = false;
  for (let i = 0; i < receipts.length; i++) {
    const r = receipts[i];
    if (r.status === 'ok' && (r.name === 'write_file' || r.name === 'edit_file' || r.name === 'multi_edit')) {
      lastEditIdx = i;
      if (receiptEditedCode(r)) editedCode = true;
    }
  }
  if (lastEditIdx < 0) return { ok: true };

  const diffAudit = runDiffSanityAudit(workspaceDir);
  const alreadyVerified = receipts.slice(lastEditIdx + 1).some(
    (r) => r.status === 'ok' && r.name === 'shell' && VERIFY_SHELL_RE.test(String(r.args?.command ?? '')),
  );

  let verifyRes: VerifyGateResult | undefined;
  if (editedCode && !alreadyVerified) {
    const cmd = detectVerifyCommand(workspaceDir);
    if (cmd) {
      verifyRes = await runVerifyGate(workspaceDir, cmd);
    }
  }

  const problems: string[] = [];
  if (!diffAudit.ok) {
    problems.push(`Git diff sanity audit failed:\n- ${diffAudit.critical.join('\n- ')}`);
  }
  if (verifyRes && !verifyRes.ok) {
    const rawOut = `${verifyRes.stderr || ''}\n${verifyRes.stdout || ''}`.trim();
    const tail = rawOut.length > 900 ? `…${rawOut.slice(-900)}` : rawOut;
    problems.push(`${verifyRes.summary}${tail ? `\n${tail}` : ''}`);
  }
  if (!problems.length) return { ok: true };

  const warnLine = diffAudit.warnings.length ? `\nAlso check diff warnings:\n- ${diffAudit.warnings.join('\n- ')}` : '';
  const summary = verifyRes && !verifyRes.ok
    ? `${verifyRes.command} failed (exit ${verifyRes.exitCode ?? '?'})`
    : diffAudit.critical[0] || 'diff sanity check failed';
  return {
    ok: false,
    summary,
    note: `[Automatic Verify-Before-Done Gate FAILED — fix these errors now before replying to the owner:\n${problems.join('\n\n')}${warnLine}\nFix the root cause directly, verify it passes, and then give one clean final reply.]`,
  };
}
