// 4.5.0: Lightweight live git status snapshot for coding workspaces so Sara immediately sees
// the active branch and any manual edits made in VS Code without re-scanning the repository.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface WorkspaceGitState {
  branch: string;
  dirty: string[];
  truncated: boolean;
}

const TIMEOUT_MS = 1500;
const MAX_FILES = 25;

// Only concurrent readers share a process. A completed read is never reused for a mutation.
const pending = new Map<string, Promise<string | undefined>>();
function gitRead(dir: string, args: string[]): Promise<string | undefined> {
  if (!dir || !existsSync(join(dir, '.git'))) return Promise.resolve(undefined);
  const key = JSON.stringify([dir, args]);
  const current = pending.get(key);
  if (current) return current;
  const result = new Promise<string | undefined>((resolve) => {
    execFile('git', ['--no-optional-locks', ...args], {
      cwd: dir, timeout: TIMEOUT_MS, windowsHide: true, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024,
    }, (err, stdout) => resolve(err ? undefined : stdout));
  }).finally(() => pending.delete(key));
  pending.set(key, result);
  return result;
}

const statuses = new Map<string, Promise<WorkspaceGitState | undefined>>();
export function workspaceStatus(dir: string): Promise<WorkspaceGitState | undefined> {
  const current = statuses.get(dir);
  if (current) return current;
  const result = gitRead(dir, ['status', '--porcelain=v1', '--branch']).then(raw => {
    if (!raw?.startsWith('## ')) return undefined;
    const [head, ...lines] = raw.trimEnd().split(/\r?\n/);
    const branch = head.slice(3).replace(/^(No commits yet on |Initial commit on )/, '').split('...')[0].replace(/^HEAD \(no branch\)$/, 'HEAD');
    return { branch, dirty: lines.slice(0, MAX_FILES), truncated: lines.length > MAX_FILES };
  }).finally(() => statuses.delete(dir));
  statuses.set(dir, result);
  return result;
}

export async function workspaceDiff(dir: string, file?: string): Promise<string> {
  const path = file?.trim();
  if (path && (/^[-/\\]|^[A-Za-z]:|\0/.test(path) || path.split(/[\\/]/).includes('..'))) return '';
  const out = await gitRead(dir, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--', ...(path ? [path] : [])]);
  return out && out.length > MAX_DIFF_BYTES ? out.slice(0, MAX_DIFF_BYTES) + '\n…(diff truncated)' : out ?? '';
}

export async function workspaceFiles(dir: string, query = '', limit = 30): Promise<string[]> {
  const raw = await gitRead(dir, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  const q = query.trim().toLowerCase();
  return (raw ?? '').split('\0').filter(f => f && (!q || f.toLowerCase().includes(q))).slice(0, Math.max(1, Math.min(limit, 100)));
}

/** Returns the current git branch and up to 25 dirty file entries, or undefined if not a git repo. */
export function readWorkspaceGit(dir: string): WorkspaceGitState | undefined {
  if (!dir || !existsSync(join(dir, '.git'))) return undefined;
  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, timeout: TIMEOUT_MS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!branch) return undefined;
    const raw = execFileSync('git', ['status', '--short'], { cwd: dir, timeout: TIMEOUT_MS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const lines = raw.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
    return { branch, dirty: lines.slice(0, MAX_FILES), truncated: lines.length > MAX_FILES };
  } catch {
    return undefined;
  }
}

/** One concise prompt block for coding turns (empty string when clean or not a git repo). */
export function formatWorkspaceGitNote(state: WorkspaceGitState | undefined): string {
  if (!state) return '';
  if (!state.dirty.length) return `Workspace git branch: ${state.branch} (clean).`;
  const more = state.truncated ? `\n…and more modified files.` : '';
  return `Workspace git branch: ${state.branch}. Local edits in progress:\n${state.dirty.join('\n')}${more}`;
}

const MAX_DIFF_BYTES = 64 * 1024;

/** 4.5.2: Returns unified git diff for the workspace (or one relative file), capped at 64 KB. */
export function readWorkspaceDiff(dir: string, file?: string): string {
  if (!dir || !existsSync(join(dir, '.git'))) return '';
  const args = ['diff', '--no-color'];
  const cleanFile = String(file ?? '').trim();
  if (cleanFile && !cleanFile.startsWith('-') && !cleanFile.includes('..') && !cleanFile.startsWith('/')) {
    args.push('--', cleanFile);
  }
  try {
    const out = execFileSync('git', args, { cwd: dir, timeout: TIMEOUT_MS, encoding: 'utf8', maxBuffer: MAX_DIFF_BYTES * 2, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.length > MAX_DIFF_BYTES ? `${out.slice(0, MAX_DIFF_BYTES)}\n…(diff truncated)` : out;
  } catch {
    return '';
  }
}

/** 4.5.2: Fast fuzzy-filtered workspace file list for `@file` composer autocomplete. */
export function listWorkspaceFiles(dir: string, query = '', limit = 30): string[] {
  if (!dir || !existsSync(dir)) return [];
  let files: string[] = [];
  if (existsSync(join(dir, '.git'))) {
    try {
      const raw = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: dir, timeout: TIMEOUT_MS, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
      files = raw.split(/\r?\n/).filter(Boolean);
    } catch {
      files = [];
    }
  }
  const q = String(query ?? '').trim().toLowerCase();
  const filtered = q ? files.filter((f) => f.toLowerCase().includes(q)) : files;
  return filtered.slice(0, Math.max(1, Math.min(limit, 100)));
}

/** 4.6.0: Safely reverts a single modified relative file in a git workspace (`git checkout -- <file>`). */
export function revertWorkspaceFile(dir: string, file: string): boolean {
  if (!dir || !existsSync(join(dir, '.git'))) return false;
  const clean = String(file ?? '').trim();
  if (!clean || clean.startsWith('-') || clean.startsWith('/') || clean.includes('..') || clean.includes('\\') || /[\r\n\0]/.test(clean)) return false;
  try {
    execFileSync('git', ['checkout', '--', clean], { cwd: dir, timeout: TIMEOUT_MS, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export interface WorkspaceWorktree {
  path: string;
  branch: string;
}

/** 4.6.0: Lists active git worktrees for a workspace. */
export function listWorkspaceWorktrees(dir: string): WorkspaceWorktree[] {
  if (!dir || !existsSync(join(dir, '.git'))) return [];
  try {
    const raw = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: dir, timeout: TIMEOUT_MS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const out: WorkspaceWorktree[] = [];
    let curPath = '';
    let curBranch = '';
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) curPath = line.slice(9).trim();
      else if (line.startsWith('branch ')) curBranch = line.slice(7).replace(/^refs\/heads\//, '').trim();
      else if (!line.trim() && curPath) {
        out.push({ path: curPath, branch: curBranch || '(detached)' });
        curPath = '';
        curBranch = '';
      }
    }
    if (curPath) out.push({ path: curPath, branch: curBranch || '(detached)' });
    return out;
  } catch {
    return [];
  }
}

/** 4.6.0: Creates an isolated git worktree branch under `.noetrel-worktrees/<slug>`. */
export function createWorkspaceWorktree(dir: string, rawName: string): { ok: true; branch: string; path: string } | { ok: false; error: string } {
  if (!dir || !existsSync(join(dir, '.git'))) return { ok: false, error: 'Not a git repository.' };
  const slug = String(rawName ?? '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  if (!slug) return { ok: false, error: 'Invalid branch name.' };
  const branch = `noetrel/${slug}`;
  const wtPath = join(dir, '.noetrel-worktrees', slug);
  try {
    execFileSync('git', ['worktree', 'add', '-b', branch, wtPath], { cwd: dir, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, branch, path: wtPath };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'Could not create worktree.' };
  }
}
