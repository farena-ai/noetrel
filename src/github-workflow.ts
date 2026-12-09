// 4.9.0: GitHub Issue-to-PR Workflow Helper.
// Lists open GitHub issues via `gh` (no shell) and creates a dedicated `noetrel/issue-<num>` worktree.
import { execFileSync } from 'node:child_process';
import { createWorkspaceWorktree } from './workspace-git.ts';

export interface RepoIssue {
  number: number;
  title: string;
  url: string;
  labels: string[];
}

export function listRepoIssues(workspaceDir: string, limit = 20): { ok: boolean; issues: RepoIssue[]; error?: string } {
  try {
    const raw = execFileSync(
      'gh',
      ['issue', 'list', '--state', 'open', '--limit', String(Math.min(50, Math.max(1, limit))), '--json', 'number,title,url,labels'],
      { cwd: workspaceDir, encoding: 'utf8', timeout: 8000, windowsHide: true },
    );
    const parsed = JSON.parse(raw) as { number: number; title: string; url: string; labels?: { name?: string }[] }[];
    const issues: RepoIssue[] = (Array.isArray(parsed) ? parsed : []).map((i) => ({
      number: Number(i.number),
      title: String(i.title ?? ''),
      url: String(i.url ?? ''),
      labels: (i.labels ?? []).map((l) => String(l.name ?? '')).filter(Boolean),
    }));
    return { ok: true, issues };
  } catch (err) {
    return { ok: false, issues: [], error: (err as Error).message.slice(0, 180) };
  }
}

export function startIssueWorktree(
  workspaceDir: string,
  issueNumber: number,
  issueTitle = '',
): { ok: boolean; branch?: string; path?: string; prompt?: string; error?: string } {
  const num = Math.floor(Number(issueNumber));
  if (!Number.isFinite(num) || num <= 0) return { ok: false, error: 'Invalid issue number.' };
  const wt = createWorkspaceWorktree(workspaceDir, `issue-${num}`);
  if (!wt.ok) return { ok: false, error: wt.error || 'Could not create worktree for issue (is this a git repo?).' };
  const prompt = `Work on GitHub issue #${num}${issueTitle ? ` ("${issueTitle}")` : ''} in branch \`${wt.branch}\`. Inspect the relevant code, implement the fix with tests, run the Verify Gate, and draft a PR summary.`;
  return { ok: true, branch: wt.branch, path: wt.path, prompt };
}
