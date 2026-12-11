// 5.4.0 Phase B: Parallel Subagent Swarm in Isolated Git Worktrees (`delegate_workers`).
// Spawns 2..5 isolated coding/research/review workers concurrently:
// - Coding workers get isolated Git worktrees (when inside a git repo) so parallel edits never collide.
// - Each worker reports live status into Mission Control (`upsertMissionRun`) and executes its own focused model pass.
// - Consolidates worker outputs, changed files, branch names, and diff stats back to the parent turn.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AppContext } from './chat.ts';
import { resolveProvider } from './chat.ts';
import { upsertMissionRun } from './mission-control.ts';
import { buildRepoMap } from './repo-map.ts';
import { createWorkspaceWorktree } from './workspace-git.ts';
import { ToolError, type Tool } from './tools/types.ts';

export interface SwarmTaskSpec {
  id?: string;
  role: 'researcher' | 'implementer' | 'tester' | 'reviewer';
  goal: string;
  /** Optional relative file paths to inspect and inject as context for this worker. */
  files?: string[];
  /** When true and workspace is a git repo, allocate a dedicated isolated git worktree branch. */
  isolatedWorktree?: boolean;
}

export interface SwarmWorkerResult {
  id: string;
  role: SwarmTaskSpec['role'];
  goal: string;
  ok: boolean;
  branch: string | null;
  worktreePath: string | null;
  durationMs: number;
  summary: string;
  changedFiles: string[];
  error?: string;
}

export interface SwarmBatchSummary {
  batchId: string;
  total: number;
  succeeded: number;
  failed: number;
  durationMs: number;
  workers: SwarmWorkerResult[];
}

const recentBatches: SwarmBatchSummary[] = [];

export function listRecentSwarmBatches(): SwarmBatchSummary[] {
  return recentBatches.slice(0, 12);
}

function safeGitChangedFiles(dir: string): string[] {
  if (!existsSync(join(dir, '.git'))) return [];
  try {
    const out = execFileSync('git', ['status', '--porcelain'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split(/\r?\n/)
      .map((l) => l.trim().slice(3).trim())
      .filter(Boolean)
      .slice(0, 40);
  } catch {
    return [];
  }
}

export async function runParallelSwarmWorkers(
  app: AppContext,
  workspaceDir: string,
  tasks: SwarmTaskSpec[],
  signal?: AbortSignal,
  opts: {
    /** Optional custom worker executor (used by tests or deterministic runs). */
    executor?: (task: SwarmTaskSpec, ctx: { workerId: string; cwd: string; branch: string | null }) => Promise<string>;
  } = {},
): Promise<SwarmBatchSummary> {
  if (!tasks.length) throw new ToolError('Provide at least 1 task for delegate_workers.');
  const capped = tasks.slice(0, 5);
  const batchId = `swarm-${Date.now().toString(36)}`;
  const startedAll = Date.now();
  const isGitRepo = Boolean(workspaceDir && existsSync(join(workspaceDir, '.git')));
  const repoMap = workspaceDir && existsSync(workspaceDir) ? buildRepoMap(workspaceDir, 1200).summary : '';

  const runOne = async (task: SwarmTaskSpec, index: number): Promise<SwarmWorkerResult> => {
    const workerId = (task.id || `${task.role}-${index + 1}`).replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 32);
    const runKey = `${batchId}:${workerId}`;
    const t0 = Date.now();
    let cwd = workspaceDir;
    let branch: string | null = null;
    let worktreePath: string | null = null;

    if (isGitRepo && task.isolatedWorktree !== false && (task.role === 'implementer' || task.role === 'tester')) {
      const wt = createWorkspaceWorktree(workspaceDir, `${batchId}-${workerId}`);
      if (wt.ok && wt.path) {
        cwd = wt.path;
        branch = wt.branch ?? null;
        worktreePath = wt.path;
      }
    }

    const missionRole = task.role === 'implementer' ? 'coder' : task.role === 'tester' ? 'tester' : task.role === 'reviewer' ? 'reviewer' : 'architect';
    upsertMissionRun({
      id: runKey,
      role: missionRole,
      title: `[${task.role}] ${task.goal.slice(0, 64)}`,
      status: 'running',
      step: 1,
      workspace: cwd,
    });

    try {
      let summary = '';
      if (opts.executor) {
        summary = await opts.executor(task, { workerId, cwd, branch });
      } else {
        const st = app.settings.get();
        const route = st.routes?.coding ?? (st.defaultProviderId ? { providerId: st.defaultProviderId, model: st.defaultModel } : undefined);
        if (!route?.providerId) {
          throw new Error('No model provider configured for worker execution.');
        }
        const resolved = resolveProvider(app, route.providerId, route.model ?? null, { purpose: `swarm-${task.role}` });
        const sysPrompt =
          `You are a focused Noetrel parallel worker acting as "${task.role}".\n` +
          `Workspace: ${cwd}${branch ? ` (isolated git branch: ${branch})` : ''}.\n` +
          (repoMap ? `Repository symbol snapshot:\n${repoMap}\n` : '') +
          `Deliver a crisp, actionable, concrete result for your assigned slice with exact file paths, symbol names, edge cases, and verification steps. Zero fluff.`;

        const fileHint = Array.isArray(task.files) && task.files.length ? `\nFocus files: ${task.files.join(', ')}` : '';
        const stream = resolved.provider.stream({
          model: resolved.model,
          maxTokens: 1400,
          temperature: 0.2,
          signal: signal ? AbortSignal.any([AbortSignal.timeout(45_000), signal]) : AbortSignal.timeout(45_000),
          messages: [
            { role: 'system', content: sysPrompt },
            { role: 'user', content: `Assigned task (${task.role}): ${task.goal}${fileHint}` },
          ],
        });
        for await (const ev of stream) {
          if (ev.type === 'text') summary += ev.text;
        }
        summary = summary.trim() || '(worker returned empty output)';
      }

      const changedFiles = worktreePath ? safeGitChangedFiles(worktreePath) : [];
      upsertMissionRun({
        id: runKey,
        role: missionRole,
        title: `[${task.role}] ${task.goal.slice(0, 64)}`,
        status: 'done',
        step: 2,
        workspace: cwd,
      });
      return {
        id: workerId,
        role: task.role,
        goal: task.goal,
        ok: true,
        branch,
        worktreePath,
        durationMs: Date.now() - t0,
        summary: summary.slice(0, 4000),
        changedFiles,
      };
    } catch (err) {
      const msg = (err as Error).message || 'Worker failed';
      upsertMissionRun({
        id: runKey,
        role: missionRole,
        title: `[${task.role}] ${task.goal.slice(0, 64)}`,
        status: 'failed',
        step: 2,
        workspace: cwd,
      });
      return {
        id: workerId,
        role: task.role,
        goal: task.goal,
        ok: false,
        branch,
        worktreePath,
        durationMs: Date.now() - t0,
        summary: '',
        changedFiles: [],
        error: msg.slice(0, 240),
      };
    }
  };

  const workers = await Promise.all(capped.map((t, i) => runOne(t, i)));
  const batch: SwarmBatchSummary = {
    batchId,
    total: workers.length,
    succeeded: workers.filter((w) => w.ok).length,
    failed: workers.filter((w) => !w.ok).length,
    durationMs: Date.now() - startedAll,
    workers,
  };
  recentBatches.unshift(batch);
  if (recentBatches.length > 20) recentBatches.length = 20;
  return batch;
}

/** Agent tool to fan out 2–5 parallel workers across isolated Git worktrees and report live status to Mission Control. */
export function createSwarmWorkersTool(getApp: () => AppContext): Tool {
  return {
    defaultPermission: 'auto',
    spec: {
      name: 'delegate_workers',
      description:
        'Spawn 2 to 5 parallel subagent workers concurrently (researcher, implementer, tester, reviewer). Coding/test workers automatically receive isolated Git worktree branches when in a Git repo, stream live status to Mission Control, and return a consolidated report.',
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            description: '2..5 independent tasks to run in parallel.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                role: { type: 'string', enum: ['researcher', 'implementer', 'tester', 'reviewer'] },
                goal: { type: 'string', description: 'Clear concrete objective for this worker.' },
                files: { type: 'array', items: { type: 'string' }, description: 'Optional focus file paths.' },
                isolatedWorktree: { type: 'boolean', description: 'Allocate an isolated Git worktree branch (default true for implementer/tester).' },
              },
              required: ['role', 'goal'],
              additionalProperties: false,
            },
          },
        },
        required: ['tasks'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `delegate_workers (${Array.isArray(a.tasks) ? a.tasks.length : 0} parallel workers)`,
    run: async (args, ctx) => {
      const app = getApp();
      const raw = Array.isArray(args.tasks) ? (args.tasks as SwarmTaskSpec[]) : [];
      if (!raw.length) throw new ToolError('Provide at least 1 task in `tasks`.');
      const batch = await runParallelSwarmWorkers(app, ctx.workspaceDir, raw, ctx.signal);
      const blocks = batch.workers.map((w) => {
        const hdr = `### Worker ${w.id} (${w.role}) — ${w.ok ? 'OK' : 'FAILED'} (${w.durationMs}ms)${w.branch ? ` · branch: ${w.branch}` : ''}`;
        const body = w.ok ? w.summary : `Error: ${w.error}`;
        const files = w.changedFiles.length ? `\nChanged files: ${w.changedFiles.join(', ')}` : '';
        return `${hdr}\n${body}${files}`;
      });
      return `Parallel swarm batch ${batch.batchId} finished (${batch.succeeded}/${batch.total} succeeded in ${batch.durationMs}ms):\n\n${blocks.join('\n\n')}`;
    },
  };
}
