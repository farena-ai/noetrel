// 5.5.0 Phase C: Durable Multi-Step TaskFlow Engine (OpenClaw TaskFlow equivalent).
// SQLite-persisted workflow state machine that survives server restarts & updates, supports:
//   - `action` steps (autonomous agent/script step)
//   - `approval` gates (pauses cleanly in `waiting_approval` until owner approves/rejects)
//   - `wait_event` gates (pauses cleanly in `waiting_event` until a webhook, hosted form, or watched folder signals it)
//   - `table_upsert` steps (writes structured data directly into Noetrel Business Tables)
// Publishes live progress into Mission Control (`upsertMissionRun`) so users can watch and approve flows in real time.
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './chat.ts';
import { resolveProvider } from './chat.ts';
import { upsertOpsRow } from './business-tables.ts';
import { upsertMissionRun } from './mission-control.ts';
import { ToolError, type Tool } from './tools/types.ts';

export type TaskFlowStatus = 'pending' | 'running' | 'waiting_approval' | 'waiting_event' | 'done' | 'failed' | 'rejected';
export type TaskFlowStepKind = 'action' | 'approval' | 'wait_event' | 'table_upsert' | 'note';

export interface TaskFlowStepSpec {
  title: string;
  kind: TaskFlowStepKind;
  prompt?: string;
  eventKey?: string;
  table?: string;
  rowData?: Record<string, unknown>;
}

export interface TaskFlowStep {
  id: number;
  flowId: number;
  idx: number;
  title: string;
  kind: TaskFlowStepKind;
  config: Record<string, unknown>;
  status: TaskFlowStatus;
  output: string;
  updatedAt: string;
}

export interface TaskFlow {
  id: number;
  title: string;
  spaceId: string;
  status: TaskFlowStatus;
  context: Record<string, unknown>;
  steps: TaskFlowStep[];
  progressPct: number;
  createdAt: string;
  updatedAt: string;
}

const initialized = new WeakSet<DatabaseSync>();

export function ensureTaskFlowTables(db: DatabaseSync): void {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS taskflows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      space_id TEXT NOT NULL DEFAULT 'default',
      status TEXT NOT NULL DEFAULT 'pending',
      context_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS taskflow_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      flow_id INTEGER NOT NULL,
      idx INTEGER NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'action',
      config_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending',
      output TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      FOREIGN KEY (flow_id) REFERENCES taskflows(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS taskflow_steps_flow ON taskflow_steps(flow_id, idx);
  `);
  initialized.add(db);
}

function parseJsonObj(s: unknown): Record<string, unknown> {
  try {
    const p = JSON.parse(String(s ?? '{}'));
    return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function hydrateFlow(db: DatabaseSync, row: Record<string, unknown>): TaskFlow {
  const id = Number(row.id);
  const stepRows = db.prepare('SELECT * FROM taskflow_steps WHERE flow_id = ? ORDER BY idx ASC').all(id) as Record<string, unknown>[];
  const steps: TaskFlowStep[] = stepRows.map((s) => ({
    id: Number(s.id),
    flowId: id,
    idx: Number(s.idx),
    title: String(s.title),
    kind: String(s.kind) as TaskFlowStepKind,
    config: parseJsonObj(s.config_json),
    status: String(s.status) as TaskFlowStatus,
    output: String(s.output ?? ''),
    updatedAt: String(s.updated_at ?? ''),
  }));
  const doneCount = steps.filter((s) => s.status === 'done').length;
  const progressPct = steps.length ? Math.round((doneCount / steps.length) * 100) : 0;
  return {
    id,
    title: String(row.title),
    spaceId: String(row.space_id ?? 'default'),
    status: String(row.status) as TaskFlowStatus,
    context: parseJsonObj(row.context_json),
    steps,
    progressPct,
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function syncMission(flow: TaskFlow): void {
  const mStatus = flow.status === 'done'
    ? 'done'
    : flow.status === 'failed' || flow.status === 'rejected'
      ? 'failed'
      : flow.status === 'waiting_approval' || flow.status === 'waiting_event'
        ? 'paused'
        : 'running';
  const curStep = flow.steps.find((s) => s.status !== 'done');
  upsertMissionRun({
    id: `taskflow:${flow.id}`,
    role: 'architect',
    title: `TaskFlow #${flow.id}: ${flow.title.slice(0, 56)}`,
    status: mStatus,
    step: flow.steps.filter((s) => s.status === 'done').length + 1,
    currentTool: curStep ? `${curStep.kind}:${curStep.title.slice(0, 32)}` : null,
  });
}

export function createTaskFlow(
  app: AppContext,
  spec: { title: string; spaceId?: string; context?: Record<string, unknown>; steps: TaskFlowStepSpec[] },
): TaskFlow {
  const db = app.store.db;
  ensureTaskFlowTables(db);
  const title = String(spec.title ?? '').trim().slice(0, 120);
  if (!title) throw new ToolError('TaskFlow title is required.');
  if (!Array.isArray(spec.steps) || !spec.steps.length) throw new ToolError('Provide at least one step for the TaskFlow.');

  const now = app.now().toISOString();
  const res = db.prepare(
    'INSERT INTO taskflows (title, space_id, status, context_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(title, String(spec.spaceId ?? 'default'), 'pending', JSON.stringify(spec.context ?? {}), now, now);
  const flowId = Number(res.lastInsertRowid);

  spec.steps.slice(0, 25).forEach((s, idx) => {
    const cfg: Record<string, unknown> = {};
    if (s.prompt) cfg.prompt = String(s.prompt);
    if (s.eventKey) cfg.eventKey = String(s.eventKey);
    if (s.table) cfg.table = String(s.table);
    if (s.rowData) cfg.rowData = s.rowData;
    db.prepare(
      'INSERT INTO taskflow_steps (flow_id, idx, title, kind, config_json, status, output, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(flowId, idx, String(s.title || `Step ${idx + 1}`).slice(0, 120), s.kind || 'action', JSON.stringify(cfg), 'pending', '', now);
  });

  const flow = getTaskFlow(app, flowId)!;
  syncMission(flow);
  return flow;
}

export function getTaskFlow(app: AppContext, flowId: number): TaskFlow | undefined {
  const db = app.store.db;
  ensureTaskFlowTables(db);
  const row = db.prepare('SELECT * FROM taskflows WHERE id = ?').get(Number(flowId)) as Record<string, unknown> | undefined;
  return row ? hydrateFlow(db, row) : undefined;
}

export function listTaskFlows(app: AppContext, limit = 30): TaskFlow[] {
  const db = app.store.db;
  ensureTaskFlowTables(db);
  const rows = db.prepare('SELECT * FROM taskflows ORDER BY updated_at DESC, id DESC LIMIT ?').all(Math.min(100, Math.max(1, limit))) as Record<string, unknown>[];
  return rows.map((r) => hydrateFlow(db, r));
}

/** Recovers any steps left in `running` after an unexpected crash or restart so durable TaskFlows resume cleanly. */
export function recoverInterruptedTaskFlows(app: AppContext): number {
  const db = app.store.db;
  ensureTaskFlowTables(db);
  const now = app.now().toISOString();
  const r = db.prepare("UPDATE taskflow_steps SET status = 'pending', updated_at = ? WHERE status = 'running'").run(now);
  db.prepare("UPDATE taskflows SET status = 'pending', updated_at = ? WHERE status = 'running'").run(now);
  return Number(r.changes ?? 0);
}

/** Advances a TaskFlow step-by-step until it completes, fails, or hits an approval/event wait gate. */
export async function advanceTaskFlow(
  app: AppContext,
  flowId: number,
  opts: {
    actionRunner?: (step: TaskFlowStep, flow: TaskFlow) => Promise<string>;
    signal?: AbortSignal;
  } = {},
): Promise<TaskFlow> {
  const db = app.store.db;
  let flow = getTaskFlow(app, flowId);
  if (!flow) throw new ToolError(`TaskFlow #${flowId} not found.`);
  if (flow.status === 'done' || flow.status === 'rejected') return flow;

  for (const step of flow.steps) {
    if (step.status === 'done') continue;
    const now = app.now().toISOString();

    if (step.kind === 'approval') {
      if (step.status !== 'waiting_approval') {
        db.prepare("UPDATE taskflow_steps SET status = 'waiting_approval', output = ?, updated_at = ? WHERE id = ?").run(
          String(step.config.prompt || `Awaiting owner approval: ${step.title}`),
          now,
          step.id,
        );
        db.prepare("UPDATE taskflows SET status = 'waiting_approval', updated_at = ? WHERE id = ?").run(now, flow.id);
      }
      flow = getTaskFlow(app, flow.id)!;
      syncMission(flow);
      return flow;
    }

    if (step.kind === 'wait_event') {
      if (step.status !== 'waiting_event') {
        db.prepare("UPDATE taskflow_steps SET status = 'waiting_event', output = ?, updated_at = ? WHERE id = ?").run(
          `Waiting for event "${String(step.config.eventKey || 'external')}"`,
          now,
          step.id,
        );
        db.prepare("UPDATE taskflows SET status = 'waiting_event', updated_at = ? WHERE id = ?").run(now, flow.id);
      }
      flow = getTaskFlow(app, flow.id)!;
      syncMission(flow);
      return flow;
    }

    // Mark running durably before executing
    db.prepare("UPDATE taskflow_steps SET status = 'running', updated_at = ? WHERE id = ?").run(now, step.id);
    db.prepare("UPDATE taskflows SET status = 'running', updated_at = ? WHERE id = ?").run(now, flow.id);

    try {
      let out = '';
      if (step.kind === 'table_upsert') {
        const tableName = String(step.config.table ?? '').trim();
        const mergedData = { ...flow.context, ...(step.config.rowData as Record<string, unknown> | undefined) };
        const saved = upsertOpsRow(app, tableName, mergedData);
        out = `Upserted row #${saved.id} in table "${tableName}".`;
      } else if (step.kind === 'note') {
        out = String(step.config.prompt || step.title);
      } else if (opts.actionRunner) {
        out = await opts.actionRunner(step, flow);
      } else {
        const st = app.settings.get();
        const route = st.defaultProviderId ? { providerId: st.defaultProviderId, model: st.defaultModel } : undefined;
        if (route?.providerId) {
          const resolved = resolveProvider(app, route.providerId, route.model ?? null, { purpose: 'taskflow-step' });
          const stream = resolved.provider.stream({
            model: resolved.model,
            maxTokens: 700,
            temperature: 0.2,
            signal: opts.signal ? AbortSignal.any([AbortSignal.timeout(35_000), opts.signal]) : AbortSignal.timeout(35_000),
            messages: [
              { role: 'system', content: `You are executing step "${step.title}" of durable TaskFlow "${flow.title}". Context JSON: ${JSON.stringify(flow.context).slice(0, 1500)}. Return a concise concrete outcome.` },
              { role: 'user', content: String(step.config.prompt || step.title) },
            ],
          });
          for await (const ev of stream) if (ev.type === 'text') out += ev.text;
          out = out.trim() || `Completed: ${step.title}`;
        } else {
          out = `Completed: ${step.title}`;
        }
      }

      const doneAt = app.now().toISOString();
      const nextCtx = { ...flow.context, [`step_${step.idx}`]: out.slice(0, 500) };
      db.prepare("UPDATE taskflow_steps SET status = 'done', output = ?, updated_at = ? WHERE id = ?").run(out.slice(0, 2000), doneAt, step.id);
      db.prepare('UPDATE taskflows SET context_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(nextCtx), doneAt, flow.id);
      flow = getTaskFlow(app, flow.id)!;
    } catch (err) {
      const failAt = app.now().toISOString();
      const msg = (err as Error).message || 'Step failed';
      db.prepare("UPDATE taskflow_steps SET status = 'failed', output = ?, updated_at = ? WHERE id = ?").run(msg.slice(0, 500), failAt, step.id);
      db.prepare("UPDATE taskflows SET status = 'failed', updated_at = ? WHERE id = ?").run(failAt, flow.id);
      flow = getTaskFlow(app, flow.id)!;
      syncMission(flow);
      return flow;
    }
  }

  const finAt = app.now().toISOString();
  db.prepare("UPDATE taskflows SET status = 'done', updated_at = ? WHERE id = ?").run(finAt, flow.id);
  flow = getTaskFlow(app, flow.id)!;
  syncMission(flow);
  return flow;
}

/** Resolves a `waiting_approval` step (approve → advances remaining steps; reject → halts flow cleanly). */
export async function resolveTaskFlowApproval(
  app: AppContext,
  flowId: number,
  approved: boolean,
  note = '',
  opts: { actionRunner?: (step: TaskFlowStep, flow: TaskFlow) => Promise<string> } = {},
): Promise<TaskFlow> {
  const db = app.store.db;
  const flow = getTaskFlow(app, flowId);
  if (!flow) throw new ToolError(`TaskFlow #${flowId} not found.`);
  const waiting = flow.steps.find((s) => s.status === 'waiting_approval');
  if (!waiting) throw new ToolError(`TaskFlow #${flowId} is not waiting for approval.`);

  const now = app.now().toISOString();
  if (!approved) {
    db.prepare("UPDATE taskflow_steps SET status = 'rejected', output = ?, updated_at = ? WHERE id = ?").run(note || 'Rejected by owner.', now, waiting.id);
    db.prepare("UPDATE taskflows SET status = 'rejected', updated_at = ? WHERE id = ?").run(now, flow.id);
    const out = getTaskFlow(app, flow.id)!;
    syncMission(out);
    return out;
  }
  db.prepare("UPDATE taskflow_steps SET status = 'done', output = ?, updated_at = ? WHERE id = ?").run(note || 'Approved by owner.', now, waiting.id);
  return await advanceTaskFlow(app, flow.id, opts);
}

/** Signals all TaskFlows waiting on `eventKey` (e.g. form submission, webhook, watched folder drop) and advances them. */
export async function signalTaskFlowEvent(
  app: AppContext,
  eventKey: string,
  payload: Record<string, unknown> = {},
  opts: { actionRunner?: (step: TaskFlowStep, flow: TaskFlow) => Promise<string> } = {},
): Promise<TaskFlow[]> {
  const db = app.store.db;
  ensureTaskFlowTables(db);
  const key = String(eventKey ?? '').trim();
  if (!key) return [];
  const waitingFlows = listTaskFlows(app, 100).filter((f) => f.status === 'waiting_event');
  const resumed: TaskFlow[] = [];
  for (const flow of waitingFlows) {
    const step = flow.steps.find((s) => s.status === 'waiting_event' && String(s.config.eventKey ?? '') === key);
    if (!step) continue;
    const now = app.now().toISOString();
    const mergedCtx = { ...flow.context, ...payload, lastEvent: key };
    db.prepare("UPDATE taskflow_steps SET status = 'done', output = ?, updated_at = ? WHERE id = ?").run(
      `Event "${key}" received: ${JSON.stringify(payload).slice(0, 600)}`,
      now,
      step.id,
    );
    db.prepare('UPDATE taskflows SET context_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(mergedCtx), now, flow.id);
    resumed.push(await advanceTaskFlow(app, flow.id, opts));
  }
  return resumed;
}

/** Agent tool for creating, inspecting, advancing, and approving durable multi-step TaskFlows. */
export function createTaskFlowTool(getApp: () => AppContext): Tool {
  return {
    changes: (args) => ['create', 'advance', 'approve', 'reject', 'signal_event'].includes(String(args.action)),
    defaultPermission: 'auto',
    spec: {
      name: 'taskflow',
      description:
        'Durable multi-step workflow engine (SQLite-persisted, survives server restarts). Create multi-step business or coding workflows with autonomous action steps, human approval pause gates ("approval"), event wait gates ("wait_event" for forms/webhooks/folder drops), and direct business table writes ("table_upsert").',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create', 'list', 'get', 'advance', 'approve', 'reject', 'signal_event'] },
          flowId: { type: 'integer' },
          title: { type: 'string' },
          spaceId: { type: 'string' },
          autoStart: { type: 'boolean', description: 'Automatically advance immediately after create (default true).' },
          context: { type: 'object' },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                kind: { type: 'string', enum: ['action', 'approval', 'wait_event', 'table_upsert', 'note'] },
                prompt: { type: 'string' },
                eventKey: { type: 'string' },
                table: { type: 'string' },
                rowData: { type: 'object' },
              },
              required: ['title', 'kind'],
              additionalProperties: false,
            },
          },
          eventKey: { type: 'string' },
          payload: { type: 'object' },
          note: { type: 'string' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `taskflow ${String(a.action ?? '')}${a.title ? ` (${String(a.title).slice(0, 40)})` : a.flowId ? ` #${a.flowId}` : ''}`,
    run: async (args, ctx) => {
      const app = getApp();
      const action = String(args.action ?? '');
      if (action === 'list') {
        const list = listTaskFlows(app, 25);
        if (!list.length) return 'No TaskFlows yet.';
        return list.map((f) => `- #${f.id} "${f.title}" [${f.status}, ${f.progressPct}%] (${f.steps.length} steps)`).join('\n');
      }
      if (action === 'get') {
        const f = getTaskFlow(app, Number(args.flowId));
        if (!f) throw new ToolError(`TaskFlow #${args.flowId} not found.`);
        return JSON.stringify(f, null, 2);
      }
      if (action === 'create') {
        let f = createTaskFlow(app, {
          title: String(args.title ?? ''),
          spaceId: args.spaceId ? String(args.spaceId) : undefined,
          context: args.context as Record<string, unknown> | undefined,
          steps: Array.isArray(args.steps) ? (args.steps as TaskFlowStepSpec[]) : [],
        });
        if (args.autoStart !== false) f = await advanceTaskFlow(app, f.id, { signal: ctx.signal });
        return `TaskFlow #${f.id} "${f.title}" is now [${f.status}] (${f.progressPct}%).\n` +
          f.steps.map((s) => `  ${s.idx + 1}. [${s.status}] ${s.title}${s.output ? ` — ${s.output.slice(0, 120)}` : ''}`).join('\n');
      }
      if (action === 'advance') {
        const f = await advanceTaskFlow(app, Number(args.flowId), { signal: ctx.signal });
        return `TaskFlow #${f.id} "${f.title}" -> [${f.status}] (${f.progressPct}%).`;
      }
      if (action === 'approve' || action === 'reject') {
        const f = await resolveTaskFlowApproval(app, Number(args.flowId), action === 'approve', String(args.note ?? ''));
        return `TaskFlow #${f.id} "${f.title}" ${action === 'approve' ? 'approved' : 'rejected'} -> [${f.status}] (${f.progressPct}%).`;
      }
      if (action === 'signal_event') {
        const resumed = await signalTaskFlowEvent(app, String(args.eventKey ?? ''), (args.payload as Record<string, unknown>) ?? {});
        return resumed.length
          ? `Signaled "${args.eventKey}" and resumed ${resumed.length} TaskFlow(s): ${resumed.map((f) => `#${f.id} [${f.status}]`).join(', ')}.`
          : `No TaskFlows were waiting on event "${args.eventKey}".`;
      }
      throw new ToolError(`Unknown taskflow action: ${action}`);
    },
  };
}
