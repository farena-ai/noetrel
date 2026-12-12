// 4.9.0 / 5.4.0: Autonomous GitHub Issue → Branch → PR → CI-Watch Workflow Helper.
// Lists open GitHub issues, creates dedicated `noetrel/issue-<num>` worktrees, opens draft PRs,
// watches GitHub Actions CI checks, and extracts failing CI logs via `gh` (zero shell interpolation).
import { execFileSync } from 'node:child_process';
import { createWorkspaceWorktree } from './workspace-git.ts';
import { ToolError, type Tool } from './tools/types.ts';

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

export interface CiCheckItem {
  name: string;
  state: string;
  bucket: string;
  link: string;
}

export interface CiWatchResult {
  ok: boolean;
  allPassed: boolean;
  hasPending: boolean;
  hasFailures: boolean;
  checks: CiCheckItem[];
  failedRunIds: number[];
  error?: string;
}

/** Opens a GitHub PR (draft by default) for the current branch using `gh pr create`. */
export function createGithubPr(
  workspaceDir: string,
  opts: { title: string; body?: string; draft?: boolean; base?: string },
): { ok: boolean; url?: string; error?: string } {
  const title = String(opts.title ?? '').trim();
  if (!title) return { ok: false, error: 'PR title is required.' };
  const args = ['pr', 'create', '--title', title, '--body', String(opts.body ?? 'Automated PR created by Noetrel.')];
  if (opts.draft !== false) args.push('--draft');
  if (opts.base) args.push('--base', String(opts.base).trim());
  try {
    const out = execFileSync('gh', args, { cwd: workspaceDir, encoding: 'utf8', timeout: 15_000, windowsHide: true }).trim();
    return { ok: true, url: out.split(/\r?\n/).at(-1)?.trim() || out };
  } catch (err) {
    return { ok: false, error: (err as Error).message.slice(0, 240) };
  }
}

/** Inspects GitHub Actions CI checks for a PR or current branch and returns pass/pending/fail summary + failing run IDs. */
export function inspectGithubCiChecks(workspaceDir: string, prRef?: string): CiWatchResult {
  try {
    const args = ['pr', 'checks'];
    if (prRef && prRef.trim()) args.push(prRef.trim());
    args.push('--json', 'name,state,bucket,link');
    const raw = execFileSync('gh', args, { cwd: workspaceDir, encoding: 'utf8', timeout: 12_000, windowsHide: true });
    const parsed = JSON.parse(raw) as { name?: string; state?: string; bucket?: string; link?: string }[];
    const checks: CiCheckItem[] = (Array.isArray(parsed) ? parsed : []).map((c) => ({
      name: String(c.name ?? ''),
      state: String(c.state ?? ''),
      bucket: String(c.bucket ?? '').toLowerCase(),
      link: String(c.link ?? ''),
    }));
    const failedRunIds: number[] = [];
    for (const c of checks) {
      if (c.bucket === 'fail' || /fail/i.test(c.state)) {
        const m = /\/actions\/runs\/(\d+)/.exec(c.link);
        if (m) {
          const id = Number(m[1]);
          if (!failedRunIds.includes(id)) failedRunIds.push(id);
        }
      }
    }
    const hasFailures = checks.some((c) => c.bucket === 'fail' || /fail/i.test(c.state));
    const hasPending = checks.some((c) => c.bucket === 'pending' || /pending|queued|in_progress/i.test(c.state));
    const allPassed = checks.length > 0 && !hasFailures && !hasPending;
    return { ok: true, allPassed, hasPending, hasFailures, checks, failedRunIds };
  } catch (err) {
    return {
      ok: false,
      allPassed: false,
      hasPending: false,
      hasFailures: false,
      checks: [],
      failedRunIds: [],
      error: (err as Error).message.slice(0, 240),
    };
  }
}

/** Pulls the concise failed-step log tail from a failing GitHub Actions run ID so Noetrel can auto-fix CI failures. */
export function fetchFailedCiLog(workspaceDir: string, runId: number): { ok: boolean; log: string; error?: string } {
  const id = Math.floor(Number(runId));
  if (!Number.isFinite(id) || id <= 0) return { ok: false, log: '', error: 'Valid GitHub Actions runId required.' };
  try {
    const out = execFileSync('gh', ['run', 'view', String(id), '--log-failed'], {
      cwd: workspaceDir,
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });
    const tail = out.length > 6000 ? `…${out.slice(-6000)}` : out;
    return { ok: true, log: tail.trim() };
  } catch (err) {
    return { ok: false, log: '', error: (err as Error).message.slice(0, 240) };
  }
}

/** Agent tool powering the end-to-end GitHub Issue → Worktree → PR → CI-Watch → Auto-Fix loop. */
export function createGithubWorkflowTool(): Tool {
  return {
    changes: (args) => ['start_issue', 'create_pr'].includes(String(args.action)),
    defaultPermission: 'auto',
    spec: {
      name: 'github_workflow',
      description:
        'Autonomous GitHub Issue-to-PR & CI-Watch workflow via gh CLI: list open issues ("list_issues"), create an isolated worktree branch for an issue ("start_issue"), open a draft/ready PR ("create_pr"), inspect GitHub Actions CI checks ("watch_ci"), or fetch the failed CI log tail ("failed_log") to auto-fix CI failures.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list_issues', 'start_issue', 'create_pr', 'watch_ci', 'failed_log'] },
          issueNumber: { type: 'integer' },
          issueTitle: { type: 'string' },
          title: { type: 'string', description: 'PR title (for create_pr).' },
          body: { type: 'string', description: 'PR body markdown (for create_pr).' },
          draft: { type: 'boolean', description: 'Open as draft PR (default true).' },
          base: { type: 'string', description: 'Optional target base branch.' },
          pr: { type: 'string', description: 'Optional PR number or URL for watch_ci.' },
          runId: { type: 'integer', description: 'GitHub Actions run ID for failed_log.' },
          limit: { type: 'integer' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `github_workflow ${String(a.action ?? '')}`,
    run: async (args, ctx) => {
      const action = String(args.action ?? '');
      if (action === 'list_issues') {
        const res = listRepoIssues(ctx.workspaceDir, Number(args.limit) || 15);
        if (!res.ok) throw new ToolError(res.error || 'Could not list GitHub issues.');
        if (!res.issues.length) return 'No open GitHub issues found.';
        return res.issues.map((i) => `- #${i.number}: ${i.title}${i.labels.length ? ` [${i.labels.join(', ')}]` : ''} (${i.url})`).join('\n');
      }
      if (action === 'start_issue') {
        const res = startIssueWorktree(ctx.workspaceDir, Number(args.issueNumber), String(args.issueTitle ?? ''));
        if (!res.ok) throw new ToolError(res.error || 'Could not start issue worktree.');
        return `Created isolated worktree for issue #${args.issueNumber}: branch=${res.branch}, path=${res.path}.\n${res.prompt}`;
      }
      if (action === 'create_pr') {
        const res = createGithubPr(ctx.workspaceDir, {
          title: String(args.title ?? ''),
          body: args.body ? String(args.body) : undefined,
          draft: args.draft !== false,
          base: args.base ? String(args.base) : undefined,
        });
        if (!res.ok) throw new ToolError(res.error || 'Could not create PR.');
        return `Created PR: ${res.url}`;
      }
      if (action === 'watch_ci') {
        const res = inspectGithubCiChecks(ctx.workspaceDir, args.pr ? String(args.pr) : undefined);
        if (!res.ok) throw new ToolError(res.error || 'Could not inspect CI checks.');
        if (!res.checks.length) return 'No CI checks reported yet for this PR/branch.';
        const status = res.allPassed ? 'ALL PASSED' : res.hasFailures ? 'FAILURES DETECTED' : 'IN PROGRESS';
        const rows = res.checks.map((c) => `- [${c.bucket || c.state}] ${c.name}${c.link ? ` (${c.link})` : ''}`).join('\n');
        const hint = res.failedRunIds.length ? `\nFailed run IDs (pass to action="failed_log"): ${res.failedRunIds.join(', ')}` : '';
        return `CI Status: ${status}\n${rows}${hint}`;
      }
      if (action === 'failed_log') {
        const res = fetchFailedCiLog(ctx.workspaceDir, Number(args.runId));
        if (!res.ok) throw new ToolError(res.error || 'Could not read failed CI log.');
        return res.log || '(empty failed log)';
      }
      throw new ToolError(`Unknown github_workflow action: ${action}`);
    },
  };
}
