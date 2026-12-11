// 6.0.0 Phase E: Step-by-Step Time-Travel Replay & Action Rollback Ledger (`time_travel`).
// Records structured before/after snapshots for mutating actions (workspace file edits,
// Business Table rows, Brand Kits, Blueprints), enabling step-by-step audit replay,
// 1-click verified rollback of files or database rows, and clean run forking from any snapshot.
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './chat.ts';
import { deleteOpsRow, upsertOpsRow } from './business-tables.ts';
import { createTaskFlow } from './taskflow.ts';
import { ToolError, type Tool } from './tools/types.ts';

export type ActionSnapshotKind = 'file_edit' | 'ops_table' | 'brand_kit' | 'blueprint' | 'taskflow' | 'custom';

export interface ActionSnapshot {
  id: number;
  spaceId: string;
  kind: ActionSnapshotKind;
  label: string;
  target: string;
  beforeState: Record<string, unknown> | null;
  afterState: Record<string, unknown> | null;
  status: 'applied' | 'rolled_back';
  createdAt: string;
  rolledBackAt: string | null;
}

const initialized = new WeakSet<DatabaseSync>();

export function ensureTimeTravelTables(db: DatabaseSync): void {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS action_timeline (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      space_id TEXT NOT NULL DEFAULT 'default',
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      before_json TEXT,
      after_json TEXT,
      status TEXT NOT NULL DEFAULT 'applied',
      created_at TEXT NOT NULL,
      rolled_back_at TEXT
    );
    CREATE INDEX IF NOT EXISTS action_timeline_recent ON action_timeline(id DESC);
  `);
  initialized.add(db);
}

function parseMaybe(s: unknown): Record<string, unknown> | null {
  if (!s) return null;
  try {
    const p = JSON.parse(String(s));
    return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function mapSnap(r: Record<string, unknown>): ActionSnapshot {
  return {
    id: Number(r.id),
    spaceId: String(r.space_id ?? 'default'),
    kind: String(r.kind) as ActionSnapshotKind,
    label: String(r.label),
    target: String(r.target ?? ''),
    beforeState: parseMaybe(r.before_json),
    afterState: parseMaybe(r.after_json),
    status: String(r.status) === 'rolled_back' ? 'rolled_back' : 'applied',
    createdAt: String(r.created_at ?? ''),
    rolledBackAt: r.rolled_back_at ? String(r.rolled_back_at) : null,
  };
}

export function recordActionSnapshot(
  app: AppContext,
  spec: {
    spaceId?: string;
    kind: ActionSnapshotKind;
    label: string;
    target?: string;
    beforeState?: Record<string, unknown> | null;
    afterState?: Record<string, unknown> | null;
  },
): ActionSnapshot {
  const db = app.store.db;
  ensureTimeTravelTables(db);
  const now = app.now().toISOString();
  const res = db.prepare(
    'INSERT INTO action_timeline (space_id, kind, label, target, before_json, after_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, \'applied\', ?)',
  ).run(
    String(spec.spaceId ?? 'default'),
    spec.kind,
    String(spec.label || spec.kind).slice(0, 160),
    String(spec.target ?? '').slice(0, 260),
    spec.beforeState ? JSON.stringify(spec.beforeState) : null,
    spec.afterState ? JSON.stringify(spec.afterState) : null,
    now,
  );
  const row = db.prepare('SELECT * FROM action_timeline WHERE id = ?').get(Number(res.lastInsertRowid)) as Record<string, unknown>;
  return mapSnap(row);
}

export function listActionTimeline(app: AppContext, opts: { spaceId?: string; limit?: number } = {}): ActionSnapshot[] {
  const db = app.store.db;
  ensureTimeTravelTables(db);
  const lim = Math.max(1, Math.min(200, Number(opts.limit) || 40));
  const rows = opts.spaceId
    ? (db.prepare('SELECT * FROM action_timeline WHERE space_id = ? ORDER BY id DESC LIMIT ?').all(opts.spaceId, lim) as Record<string, unknown>[])
    : (db.prepare('SELECT * FROM action_timeline ORDER BY id DESC LIMIT ?').all(lim) as Record<string, unknown>[]);
  return rows.map(mapSnap);
}

export function getActionSnapshot(app: AppContext, id: number): ActionSnapshot | undefined {
  const db = app.store.db;
  ensureTimeTravelTables(db);
  const row = db.prepare('SELECT * FROM action_timeline WHERE id = ?').get(Number(id)) as Record<string, unknown> | undefined;
  return row ? mapSnap(row) : undefined;
}

/** Performs verified 1-click rollback of a recorded snapshot (restores workspace file or Business Table row). */
export function rollbackActionSnapshot(
  app: AppContext,
  snapshotId: number,
  opts: { workspaceDir?: string } = {},
): { ok: boolean; snapshot: ActionSnapshot; detail: string } {
  const snap = getActionSnapshot(app, snapshotId);
  if (!snap) throw new ToolError(`Snapshot #${snapshotId} not found.`);
  if (snap.status === 'rolled_back') return { ok: true, snapshot: snap, detail: `Snapshot #${snap.id} was already rolled back.` };

  let detail = '';
  if (snap.kind === 'file_edit') {
    const ws = opts.workspaceDir ? resolve(opts.workspaceDir) : '';
    if (!ws || !snap.target) throw new ToolError('Workspace directory and file target are required to roll back a file_edit snapshot.');
    const full = resolve(ws, snap.target);
    if (!full.startsWith(ws)) throw new ToolError('Refused file rollback outside workspace root.');
    if (snap.beforeState && typeof snap.beforeState.content === 'string') {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, snap.beforeState.content, 'utf8');
      detail = `Restored previous contents of "${snap.target}".`;
    } else if (snap.beforeState?.existed === false) {
      if (existsSync(full)) rmSync(full, { force: true });
      detail = `Removed newly created file "${snap.target}".`;
    } else {
      throw new ToolError('Snapshot has no restorable beforeState for this file.');
    }
  } else if (snap.kind === 'ops_table') {
    const tableName = snap.target;
    const rowId = Number(snap.afterState?.rowId ?? snap.beforeState?.rowId ?? 0);
    if (snap.beforeState && snap.beforeState.data && typeof snap.beforeState.data === 'object') {
      upsertOpsRow(app, tableName, snap.beforeState.data as Record<string, unknown>, { rowId: rowId || undefined });
      detail = `Restored row #${rowId} in table "${tableName}".`;
    } else if (rowId > 0) {
      deleteOpsRow(app, tableName, rowId);
      detail = `Deleted inserted row #${rowId} from table "${tableName}".`;
    } else {
      throw new ToolError('Snapshot lacks rowId/data for ops_table rollback.');
    }
  } else {
    detail = `Marked snapshot #${snap.id} (${snap.kind}) rolled back in audit ledger.`;
  }

  const now = app.now().toISOString();
  app.store.db.prepare("UPDATE action_timeline SET status = 'rolled_back', rolled_back_at = ? WHERE id = ?").run(now, snap.id);
  return { ok: true, snapshot: getActionSnapshot(app, snap.id)!, detail };
}

/** Branches a fresh TaskFlow cleanly from a historical snapshot point with a new instruction. */
export function forkFromSnapshot(app: AppContext, snapshotId: number, instruction: string): { flowId: number; snapshot: ActionSnapshot } {
  const snap = getActionSnapshot(app, snapshotId);
  if (!snap) throw new ToolError(`Snapshot #${snapshotId} not found.`);
  const instr = String(instruction ?? '').trim();
  if (!instr) throw new ToolError('Provide a new instruction to fork from this snapshot.');
  const flow = createTaskFlow(app, {
    title: `Fork from #${snap.id}: ${instr.slice(0, 64)}`,
    spaceId: snap.spaceId,
    context: { forkedFromSnapshotId: snap.id, target: snap.target, beforeState: snap.beforeState },
    steps: [{ title: instr.slice(0, 100), kind: 'action', prompt: instr }],
  });
  return { flowId: flow.id, snapshot: snap };
}

/** Agent tool for step-by-step Time-Travel Replay, Snapshot Recording, 1-Click Rollback, and Run Forking. */
export function createTimeTravelTool(getApp: () => AppContext): Tool {
  return {
    defaultPermission: 'auto',
    spec: {
      name: 'time_travel',
      description:
        'Step-by-Step Time-Travel Replay & Action Rollback Ledger. List recent recorded action snapshots ("timeline"), record a checkpoint snapshot ("record"), roll back a file edit or Business Table change cleanly ("rollback"), or fork a fresh TaskFlow from any historical snapshot ("fork").',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['timeline', 'record', 'rollback', 'fork'] },
          snapshotId: { type: 'integer' },
          spaceId: { type: 'string' },
          kind: { type: 'string', enum: ['file_edit', 'ops_table', 'brand_kit', 'blueprint', 'taskflow', 'custom'] },
          label: { type: 'string' },
          target: { type: 'string' },
          beforeState: { type: 'object' },
          afterState: { type: 'object' },
          instruction: { type: 'string', description: 'New instruction when action="fork".' },
          limit: { type: 'integer' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `time_travel ${String(a.action ?? 'timeline')}${a.snapshotId ? ` #${a.snapshotId}` : ''}`,
    run: async (args, ctx) => {
      const app = getApp();
      const action = String(args.action ?? 'timeline');
      if (action === 'timeline') {
        const list = listActionTimeline(app, { spaceId: args.spaceId ? String(args.spaceId) : undefined, limit: Number(args.limit) || 25 });
        if (!list.length) return 'No action snapshots recorded yet.';
        return list.map((s) => `- #${s.id} [${s.status}] (${s.kind}) ${s.label}${s.target ? ` -> ${s.target}` : ''} · ${s.createdAt}`).join('\n');
      }
      if (action === 'record') {
        const snap = recordActionSnapshot(app, {
          spaceId: args.spaceId ? String(args.spaceId) : undefined,
          kind: (args.kind as ActionSnapshotKind) || 'custom',
          label: String(args.label ?? 'Checkpoint'),
          target: args.target ? String(args.target) : undefined,
          beforeState: (args.beforeState as Record<string, unknown> | undefined) ?? null,
          afterState: (args.afterState as Record<string, unknown> | undefined) ?? null,
        });
        return `Recorded Time-Travel snapshot #${snap.id} (${snap.kind}: ${snap.label}).`;
      }
      if (action === 'rollback') {
        const res = rollbackActionSnapshot(app, Number(args.snapshotId), { workspaceDir: ctx.workspaceDir });
        return `Rollback complete for #${res.snapshot.id}: ${res.detail}`;
      }
      if (action === 'fork') {
        const res = forkFromSnapshot(app, Number(args.snapshotId), String(args.instruction ?? ''));
        return `Forked new TaskFlow #${res.flowId} from snapshot #${res.snapshot.id}.`;
      }
      throw new ToolError(`Unknown time_travel action: ${action}`);
    },
  };
}
