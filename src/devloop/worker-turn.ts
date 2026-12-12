import { isForgotten } from '../memory-worker.ts';
import { waitWhilePaused } from '../mission-control.ts';
import { budgetCheck } from '../budget.ts';
import type { ChatEvent } from '../chat.ts';
import type { ToolCall } from '../providers/types.ts';
import { runParallelSwarmWorkers, swarmReport, swarmTasks } from '../swarm-workers.ts';
import { runToolCall, type ToolCallEnv } from '../tool-call.ts';
import { ToolError } from '../tools/types.ts';
import type { WorkerScope } from './worker-agent.ts';

interface Pending {
  missionId?: string;
  cwd: string;
  call: ToolCall;
  signal: AbortSignal;
  resolve: (output: string) => void;
  reject: (error: unknown) => void;
}

/** Model steps may overlap. Effects and approval cards use the owning turn's ordered stream. */
export async function* runWorkerTurn(env: ToolCallEnv, parent: ToolCall, signal: AbortSignal, admit: () => void): AsyncGenerator<ChatEvent, { output: string; ok: boolean }> {
  if (env.opts.editor || env.opts.replay || env.opts.outside || env.opts.externalApp || env.conv.mode !== 'coding' || env.external || env.opts.group || env.app.member || env.app.demo) {
    throw new ToolError('Worker execution requires a local owner coding turn.');
  }
  const tasks = swarmTasks(parent.arguments.tasks);
  const closing = new AbortController();
  const minutes = env.meter?.budget.minutes;
  const remaining = minutes ? Math.max(1, Math.ceil(minutes * 60_000 - (env.meter?.spent().ms ?? 0))) : 300_000;
  const stop = AbortSignal.any([signal, closing.signal, env.cut.signal, AbortSignal.timeout(Math.min(300_000, remaining))]);
  const pending: Pending[] = [];
  let wake: (() => void) | undefined;
  let done = false;
  let seq = 0;
  const scope: WorkerScope = {
    current() {
      stop.throwIfAborted();
      admit();
      const message = env.store.messageById(env.userMsg.id);
      if (!message || isForgotten(message) || message.content !== env.userMsg.content || env.worktreeFolder() !== env.wsDir) {
        throw new ToolError('The task or workspace changed. Start a new worker on the current request.');
      }
      const config = env.app.settings.get().providers.find(p => p.id === env.provider.config.id);
      if (!config || config.baseUrl !== env.provider.config.baseUrl || config.kind !== env.provider.config.kind || Boolean(config.local) !== Boolean(env.provider.config.local)) {
        throw new ToolError('Parent provider changed during worker execution.');
      }
      if (env.meter && budgetCheck(env.meter.budget, env.meter.spent()).reached) throw new ToolError('Parent budget reached.');
    },
    allowed(name) {
      const tool = env.app.tools.get(name);
      return Boolean(tool && env.tools.includes(tool) && tool.isAvailable?.() !== false && env.app.tools.permission(name, env.app.settings.get().toolPermissions) !== 'never');
    },
    reserve: (tokens, usd) => env.meter?.reserveWorker(tokens, usd),
    wrap: (provider, purpose) => env.rec.wrap(provider, purpose),
    providerId: env.provider.config.id,
    model: env.model,
    conversationId: env.conv.id,
    private: Boolean(env.conv.private || env.app.offRecord),
    invoke(cwd, call, signal, missionId) {
      signal.throwIfAborted();
      return new Promise((resolve, reject) => {
        pending.push({ cwd, call, signal, missionId, resolve, reject });
        wake?.();
      });
    },
  };
  const batch = runParallelSwarmWorkers(env.app, env.wsDir, tasks, stop, { scope });
  const finish = () => { done = true; wake?.(); };
  void batch.then(finish, finish);
  let active: Pending | undefined;
  try {
    while (!done) {
      active = pending.shift();
      if (!active) {
        await new Promise<void>(resolve => { wake = resolve; });
        wake = undefined;
        continue;
      }
      const { cwd, signal: childSignal, call, missionId } = active;
      try {
        await waitWhilePaused(env.conv.id, childSignal, Infinity, missionId);
        childSignal.throwIfAborted();
        scope.current();
        if (!scope.allowed(call.name)) throw new ToolError('Worker tool no longer available.');
        const child: ToolCallEnv = {
          ...env, wsDir: cwd, worker: true, workerMission: missionId, signal: childSignal, sandbox: { ...env.sandbox, network: false },
          // A detached edit must not count as a mutation of the owner's checkout.
          checks: undefined, docsFirst: undefined, projectHooks: undefined, receipts: [], stopCmd: undefined,
          askCard: () => env.app.approvals.request(env.conv.id, childSignal),
          currentScope: () => { childSignal.throwIfAborted(); scope.current(); },
        };
        const result = yield* runToolCall(child, { ...call, id: parent.id + '~worker-' + (++seq) }, -1, parent.id);
        if (result === 'end') throw new ToolError('Worker stopped.');
        if (result.status !== 'ok') throw new ToolError(result.output.slice(0, 400));
        active.resolve(result.output);
      } catch (err) { active.reject(err); }
      active = undefined;
    }
    const result = await batch;
    return { output: swarmReport(result), ok: !result.failed && !result.error };
  } finally {
    closing.abort();
    active?.reject(closing.signal.reason);
    for (const item of pending) item.reject(closing.signal.reason);
    await batch;
  }
}
