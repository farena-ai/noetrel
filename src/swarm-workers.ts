import { randomUUID } from 'node:crypto';
import type { AppContext } from './chat.ts';
import { upsertMissionRun } from './mission-control.ts';
import { ToolError, type Tool } from './tools/types.ts';
import { workerBase, withWorkerTree } from './devloop/worker-tree.ts';
import { runWorkerChecks, workerCheckPlan, workerAgent, type WorkerCheck, type WorkerScope } from './devloop/worker-agent.ts';
import { checksPassed } from './devloop/red-green.ts';
import { hostFor } from './workspace-host.ts';

const roles = ['advice', 'researcher', 'implementer', 'tester', 'reviewer'] as const;
export interface SwarmTaskSpec {
  id?: string;
  role: typeof roles[number];
  goal: string;
  files?: string[];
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
  patch?: string;
  checks: WorkerCheck[];
  error?: string;
}

export interface SwarmBatchSummary {
  batchId: string;
  total: number;
  succeeded: number;
  failed: number;
  durationMs: number;
  workers: SwarmWorkerResult[];
  base?: string;
  verified: boolean;
  checks: WorkerCheck[];
  error?: string;
}

const recentBatches = new WeakMap<AppContext, SwarmBatchSummary[]>();
export function listRecentSwarmBatches(app?: AppContext): SwarmBatchSummary[] {
  return app ? (recentBatches.get(app) ?? []).slice(0, 12) : [];
}

export interface WorkerOptions {
  executor?: (task: SwarmTaskSpec, ctx: { workerId: string; cwd: string; branch: string | null }) => Promise<string>;
  scope?: WorkerScope;
}

// Standalone runs (e.g. local qualification) have no approval broker. Only automatically
// permitted operations are eligible. Chat always supplies its stricter originating turn.
function standalone(app: AppContext): WorkerScope {
  return {
    current() {},
    reserve: () => undefined,
    allowed: name => app.tools.permission(name, app.settings.get().toolPermissions) === 'auto',
    async invoke(cwd, call, signal) {
      const tool = app.tools.get(call.name);
      if (!tool || !this.allowed(call.name) || tool.asksFirst?.(call.arguments) || tool.isAvailable?.() === false) throw new Error('Worker permission denied.');
      return app.redactor.redact(await tool.run(call.arguments, { workspaceDir: cwd, sandbox: { ...app.sandbox, network: false }, signal }));
    },
  };
}

export function swarmTasks(value: unknown): SwarmTaskSpec[] {
  if (!Array.isArray(value) || !value.length || value.length > 5) throw new ToolError('Provide 1 to 5 worker tasks.');
  for (const task of value) {
    if (!task || !roles.includes(task.role) || typeof task.goal !== 'string' || !task.goal.trim() || task.goal.length > 4000 ||
        (task.id !== undefined && (typeof task.id !== 'string' || !/^[\w-]{1,32}$/.test(task.id))) ||
        (task.files !== undefined && (!Array.isArray(task.files) || task.files.length > 32 || task.files.some((s: unknown) => typeof s !== 'string' || s.length > 512)))) {
      throw new ToolError('Invalid worker role, goal, id or file hints.');
    }
  }
  return value;
}

export async function runParallelSwarmWorkers(
  app: AppContext, workspaceDir: string, tasks: SwarmTaskSpec[], signal?: AbortSignal, opts: WorkerOptions = {},
): Promise<SwarmBatchSummary> {
  swarmTasks(tasks);
  const batchId = 'swarm-' + randomUUID();
  const started = Date.now();
  const stop = AbortSignal.any([AbortSignal.timeout(300_000), ...(signal ? [signal] : [])]);
  const scope = opts.scope ?? standalone(app);
  const workers: SwarmWorkerResult[] = tasks.map((task, i) => ({
    id: task.id ?? task.role + '-' + (i + 1), goal: task.goal, role: task.role, ok: false, durationMs: 0,
    branch: null, worktreePath: null, changedFiles: [], summary: '', checks: [],
  }));
  if (new Set(workers.map(w => w.id)).size !== tasks.length) throw new ToolError('Worker IDs must be unique.');
  const batch: SwarmBatchSummary = { batchId, workers, total: tasks.length, succeeded: 0, failed: 0, durationMs: 0, verified: false, checks: [] };
  const describe = (err: unknown) => {
    const message = err instanceof Error ? err.message : 'Worker failed';
    return (app.redactor?.redact(message) ?? message).slice(0, 400);
  };
  const candidates = workers.filter(w => w.role === 'implementer');
  const needsTree = candidates.length || workers.some(w => w.role === 'tester' || w.role === 'reviewer');
  const run = async (w: SwarmWorkerResult) => {
    const task = tasks[workers.indexOf(w)];
    const key = batchId + ':' + w.id;
    const t0 = Date.now();
    const role = ({ implementer: 'coder', tester: 'tester', reviewer: 'reviewer', researcher: 'architect', advice: 'helper' } as const)[w.role];
    const mission = { id: key, role, title: '[' + w.role + '] ' + w.id, workspace: workspaceDir };
    if (!scope.private) upsertMissionRun({ ...mission, status: 'running', step: 1 });
    try {
      stop.throwIfAborted();
      scope.current();
      const invoke = async (cwd: string) => {
        const summary = opts.executor ? await opts.executor(task, { workerId: w.id, cwd, branch: w.branch }) :
          await workerAgent(app, task, cwd, stop, key, scope, candidates.flatMap(c => c.changedFiles));
        if (!summary.trim()) throw new Error('Empty worker response.');
        w.summary = (app.redactor?.redact(summary) ?? summary).slice(0, 4000);
      };
      if (w.role === 'implementer' || w.role === 'tester' || w.role === 'reviewer') {
        if (task.isolatedWorktree === false || !batch.base) throw new Error('Isolated worktree required.');
        if (opts.executor && w.role === 'implementer') w.branch = batchId + '-' + w.id;
        await withWorkerTree(workspaceDir, batch.base, stop, async tree => {
          if (w.role === 'implementer') {
            await invoke(tree.cwd);
            const snapshot = await tree.snapshot();
            if (app.redactor && app.redactor.redact(snapshot.patch) !== snapshot.patch) throw new Error('Sensitive patch withheld.');
            Object.assign(w, snapshot);
          } else {
            const required = workerCheckPlan(tree.cwd);
            await tree.apply(candidates.map(c => c.patch!));
            if (w.role === 'tester') {
              await runWorkerChecks(scope, tree.cwd, stop, w.checks, required, key);
              w.summary = 'Candidate checks passed.';
            } else await invoke(tree.cwd);
            await tree.assertUnchanged();
          }
        }, w.branch ?? undefined);
      } else await invoke(workspaceDir);
      stop.throwIfAborted();
      scope.current();
      w.ok = true;
    } catch (e) {
      w.error = describe(e);
      delete w.patch;
    } finally {
      w.durationMs = Date.now() - t0;
      if (!scope.private) upsertMissionRun({ ...mission, status: w.ok ? 'done' : 'failed', step: 2 });
    }
  };
  try {
    stop.throwIfAborted();
    scope.current();
    if (hostFor(workspaceDir)) throw new Error('Remote workers are unavailable.');
    if (needsTree) batch.base = await workerBase(workspaceDir);
    await Promise.all(workers.filter(w => w.role !== 'tester' && w.role !== 'reviewer').map(run));
    if (candidates.some(c => !c.ok)) throw new Error('Implementation incomplete. No combined checks ran.');
    const patches = candidates.map(c => c.patch!);
    if (Buffer.byteLength(patches.join('')) > 20000) throw new Error('Combined patch exceeds 20 KB. Split the batch.');
    const follow = workers.filter(w => w.role === 'tester' || w.role === 'reviewer');
    await Promise.all(follow.map(run));
    const conflict = follow.find(w => w.error?.includes('Patch conflict'));
    if (conflict) throw new Error(conflict.error);
    if (batch.base && (candidates.length || workers.some(w => w.role === 'tester')) && workers.every(w => w.ok)) {
      await withWorkerTree(workspaceDir, batch.base, stop, async tree => {
        const required = workerCheckPlan(tree.cwd);
        await tree.apply(patches);
        await runWorkerChecks(scope, tree.cwd, stop, batch.checks, required);
        await tree.assertUnchanged();
      });
      if (await workerBase(workspaceDir) !== batch.base) throw new Error('Base changed during worker execution.');
      stop.throwIfAborted();
      scope.current();
      batch.verified = !opts.executor && candidates.length > 0 && checksPassed(batch.checks);
    }
  } catch (e) {
    batch.error = describe(e);
    for (const worker of workers) if (!worker.ok && !worker.error) worker.error = batch.error;
  }
  batch.durationMs = Date.now() - started;
  batch.succeeded = workers.filter(w => w.ok).length;
  batch.failed = workers.length - batch.succeeded;
  if (!scope.private) {
    // Only the owner turn receives raw patch text and command output.
    const prior = recentBatches.get(app) ?? [];
    const status = (c: WorkerCheck) => ({ ...c, output: '' });
    const recent = { ...batch, checks: batch.checks.map(status), workers: batch.workers.map(w => ({
      ...w, goal: '', summary: '', patch: undefined, checks: w.checks.map(status), error: w.error ? 'Worker failed' : undefined,
    })), error: batch.error ? 'Batch incomplete' : undefined };
    recentBatches.set(app, [recent, ...prior.slice(0, 11)]);
  }
  return batch;
}

export function swarmReport(batch: SwarmBatchSummary): string {
  const header = `Worker batch ${batch.batchId} · ${batch.succeeded}/${batch.total} completed · ${batch.verified ? 'project checks passed' : 'UNVERIFIED'}`;
  const location = batch.base ? `Detached candidate against ${batch.base}. Excludes local edits. No changes applied to the original workspace.` : 'Read-only.';
  const checks = (items: WorkerCheck[]) => items.map(c => `${c.command} · exit ${c.exitCode ?? 'unknown'} · ${c.ok ? 'passed' : 'unverified'}\n${c.output.slice(-600)}`).join('\n');
  return [header, location, batch.error, checks(batch.checks), ...batch.workers.map(w => [
    `### ${w.id} (${w.role}) · ${w.ok ? 'completed' : 'failed'}`, w.error, w.summary.slice(0, 1200), checks(w.checks), w.patch,
  ].filter(Boolean).join('\n'))].filter(Boolean).join('\n');
}

export function createSwarmWorkersTool(getApp: () => AppContext): Tool {
  return {
    defaultPermission: 'auto',
    changes: false,
    interruptible: true,
    spec: {
      name: 'delegate_workers',
      description: 'Delegate 1–5 independent tasks. Advice is text only. Research and review require file citations. Implementers return isolated patches against committed HEAD, excluding local changes. Testers run project checks on combined patches. Parent reruns checks before reporting success. Nothing is applied.',
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array', minItems: 1, maxItems: 5,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                role: { type: 'string', enum: [...roles] },
                goal: { type: 'string' },
                files: { type: 'array', items: { type: 'string' } },
                isolatedWorktree: { type: 'boolean', description: 'Required for implementation, testing and review.' },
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
    summarize: a => 'delegate_workers (' + (Array.isArray(a.tasks) ? a.tasks.length : 0) + ' workers)',
    run: async (args, ctx) => {
      const tasks = swarmTasks(args.tasks);
      if (tasks.some(t => t.role !== 'advice')) throw new ToolError('Worker execution needs an active parent turn.');
      return swarmReport(await runParallelSwarmWorkers(getApp(), ctx.workspaceDir, tasks, ctx.signal));
    },
  };
}
