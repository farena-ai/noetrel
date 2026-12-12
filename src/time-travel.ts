// Time-Travel Replay and Action Rollback Ledger.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fchmodSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { unifiedDiff } from './run-diff.ts';
import { hostFor } from './workspace-host.ts';
import { assertWritable, isSecretPath, resolveInside, WORKSPACE_NAME_RE, workspacesBase } from './tools/workspace.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './chat.ts';
import { deleteOpsRow, upsertOpsRow } from './business-tables.ts';
import { createTaskFlow } from './taskflow.ts';
import { ToolError, type Tool } from './tools/types.ts';

export type ActionSnapshotKind = 'file_edit' | 'ops_table' | 'brand_kit' | 'blueprint' | 'taskflow' | 'custom';

export interface ActionSnapshot {
  binding?: FileBinding;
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
  if (!db.prepare('PRAGMA table_info(action_timeline)').all().some((col) => col.name === 'binding_json')) {
    db.exec('ALTER TABLE action_timeline ADD COLUMN binding_json TEXT');
  }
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
    binding: (parseMaybe(r.binding_json) ?? undefined) as FileBinding | undefined,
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
  return insertSnapshot(app, spec);
}

function insertSnapshot(app: AppContext, spec: Parameters<typeof recordActionSnapshot>[1], binding?: FileBinding): ActionSnapshot {
  const db = app.store.db;
  ensureTimeTravelTables(db);
  const now = app.now().toISOString();
  const res = db.prepare(
    'INSERT INTO action_timeline (space_id, kind, label, target, before_json, after_json, binding_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, \'applied\', ?)',
  ).run(
    String(spec.spaceId ?? 'default'),
    spec.kind,
    String(spec.label || spec.kind).slice(0, 160),
    String(spec.target ?? '').slice(0, 260),
    spec.beforeState ? JSON.stringify(spec.beforeState) : null,
    spec.afterState ? JSON.stringify(spec.afterState) : null,
    binding ? JSON.stringify(binding) : null,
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

interface FileBinding {
  workspace: string;
  rootId: string;
  target: string;
  worktreeId?: number;
  revision: string;
  runId?: number;
  beforeHash: string;
  afterHash: string;
}
type FileState = { existed: false } | { existed: true; content: string; mode: number };
type RollbackOptions = { workspace?: string; conversationId?: string; confirmation?: string };
type Preview = { diff: string; detail: string; confirmation?: string; conflictDiff?: string };
const MAX_TEXT = 256 * 1024;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function checkedRoot(app: AppContext, workspace?: string, worktreeId?: number) {
  if (!workspace || !WORKSPACE_NAME_RE.test(workspace) || app.demo || app.member || app.offRecord) {
    throw new ToolError('An authorized local workspace is required.');
  }
  const base = join(realpathSync(workspacesBase(app)), 'workspaces');
  const ws = join(base, workspace);
  let root = ws;
  if (worktreeId !== undefined) {
    const tree = app.worktrees?.get(worktreeId);
    if (!tree || tree.state !== 'active' || tree.workspace !== workspace) throw new ToolError('The original worktree is no longer active.');
    root = app.worktrees!.dirOf(tree, ws);
  }
  const st = lstatSync(root, { bigint: true });
  if (!st.isDirectory() || realpathSync.native(root) !== root || hostFor(ws)) {
    throw new ToolError('Only the original local workspace is supported.');
  }
  return { root, rootId: hash([root, String(st.dev), String(st.ino), String(st.birthtimeNs)]) };
}

const git = promisify(execFile);
async function revision(root: string): Promise<string> {
  const marker = lstatSync(join(root, '.git'), { throwIfNoEntry: false });
  if (!marker) return 'no-git';
  if (marker.isSymbolicLink()) throw new ToolError('Cannot verify the Git worktree.');
  const read = async (args: string[]) => {
    try {
      return (await git('git', args, { cwd: root, timeout: 2500, windowsHide: true, maxBuffer: 8192 })).stdout.trim();
    } catch (err) {
      // Git returns 1 for an unborn HEAD or a detached symbolic ref.
      if ((err as { code?: number }).code === 1) return '';
      throw new ToolError('Could not verify the Git revision.');
    }
  };
  const [branch, commit] = await Promise.all([read(['symbolic-ref', '-q', 'HEAD']), read(['rev-parse', '--verify', '--quiet', 'HEAD'])]);
  if (!branch && !commit) throw new ToolError('Unknown Git revision.');
  return hash([root, branch, commit]);
}

function checkedPath(root: string, target: string) {
  if (!target || target.length > 260 || /[\\:\x00-\x1f]/.test(target) || isSecretPath(target)
      || target.split('/').some((p) => !p || p.toLowerCase() === '.sara-worktrees' || /[. ]$/.test(p))) throw new ToolError('Unsupported snapshot path.');
  const file = resolveInside(root, target);
  assertWritable(root, file);
  if (realpathSync.native(dirname(file)) !== dirname(file)) throw new ToolError('Snapshot directory changed.');
  return file;
}

/** The project may be a folder containing several independent repositories. */
function repository(root: string, target: string): string {
  let dir = dirname(checkedPath(root, target));
  while (dir !== root && !lstatSync(join(dir, '.git'), { throwIfNoEntry: false })) dir = dirname(dir);
  return dir;
}

function fileState(app: AppContext, root: string, target: string): FileState {
  const file = checkedPath(root, target);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return { existed: false };
  if (!st.isFile() || st.nlink !== 1 || st.size > MAX_TEXT || realpathSync.native(file) !== file) {
    throw new ToolError('Only small, regular local files can be restored.');
  }
  const bytes = readFileSync(file);
  const content = bytes.toString('utf8');
  if (bytes.length > MAX_TEXT || bytes.includes(0) || !Buffer.from(content).equals(bytes) || app.redactor.redact(content) !== content) {
    throw new ToolError('Sensitive or binary files cannot be restored.');
  }
  return { existed: true, content, mode: st.mode & 0o777 };
}

/** Only a successful host write can issue a restore binding. Manual records remain audit notes. */
export function captureFileEdit(app: AppContext, workspaceDir: string, runId?: number, conversationId?: string) {
  // Multi-file edits share in-flight Git reads, never completed results.
  const checking = new Map<string, Promise<string>>();
  const check = (repo: string) => {
    const running = checking.get(repo);
    if (running) return running;
    const next = revision(repo).finally(() => checking.delete(repo));
    checking.set(repo, next);
    return next;
  };
  const skip = async () => {};
  return async (target: string, content: string) => {
    try {
      const tree = conversationId ? app.worktrees?.active(conversationId) : undefined;
      const workspace = tree?.workspace ?? basename(workspaceDir);
      const { root, rootId } = checkedRoot(app, workspace, tree?.id);
      if (root !== workspaceDir || Buffer.byteLength(content) > MAX_TEXT) return skip;
      const before = fileState(app, root, target);
      if (before.existed && before.content === content) return skip;
      const rev = await check(repository(root, target));
      return async () => {
        try {
          if (rev !== await check(repository(root, target)) || checkedRoot(app, workspace, tree?.id).rootId !== rootId) return;
          const after = fileState(app, root, target);
          if (!after.existed || after.content !== content) return;
          insertSnapshot(app, { kind: 'file_edit', label: target, target, beforeState: before, afterState: after },
            { workspace, rootId, runId, worktreeId: tree?.id, target, revision: rev, beforeHash: hash(before), afterHash: hash(after) });
        } catch {
          // An unavailable ledger must not turn an already completed write into a retry.
        }
      };
    } catch {
      return skip;
    }
  };
}

function reverseDiff(snap: ActionSnapshot) {
  return unifiedDiff(snap.target, String(snap.afterState?.content ?? ''), String(snap.beforeState?.content ?? ''), { maxChars: 32000 });
}

async function verifyFile(app: AppContext, snap: ActionSnapshot, opts: RollbackOptions) {
  const binding = snap.binding;
  if (!binding) throw new ToolError('Unverified snapshot. Preview only.');
  if (opts.workspace !== binding.workspace) throw new ToolError('Switch to the original workspace to restore this file.');
  const tree = opts.conversationId ? app.worktrees?.active(opts.conversationId) : undefined;
  if (binding.worktreeId !== tree?.id) throw new ToolError('Switch to the original task worktree to restore this file.');
  const { root } = checkedRoot(app, binding.workspace, binding.worktreeId);
  if (await revision(repository(root, snap.target)) !== binding.revision || checkedRoot(app, binding.workspace, binding.worktreeId).rootId !== binding.rootId) {
    throw new ToolError('Workspace or Git revision changed. Restore cancelled.');
  }
  if (binding.target !== snap.target || !snap.beforeState || !snap.afterState || hash(snap.beforeState) !== binding.beforeHash || hash(snap.afterState) !== binding.afterHash) {
    throw new ToolError('Snapshot integrity check failed.');
  }
  const current = fileState(app, root, snap.target);
  const confirmation = hash([snap.id, snap.target, binding]);
  return { root, binding, current, confirmation, matches: hash(current) === binding.afterHash };
}

export async function previewActionSnapshot(app: AppContext, id: number, opts: RollbackOptions): Promise<Preview> {
  const snap = getActionSnapshot(app, id);
  if (!snap || snap.status !== 'applied') throw new ToolError('Snapshot is unavailable or already rolled back.');
  if (snap.kind !== 'file_edit') return { diff: '', detail: snap.label };
  if (!snap.binding) return { diff: app.redactor.redact(reverseDiff(snap)), detail: 'Unverified snapshot. Preview only.' };
  const { current, matches, confirmation } = await verifyFile(app, snap, opts);
  const diff = reverseDiff(snap);
  if (!matches) {
    const conflictDiff = unifiedDiff(snap.target, String(snap.afterState?.content ?? ''), current.existed ? current.content : '', { maxChars: 32000 });
    return { diff, conflictDiff, detail: 'File changed. Restore blocked. Compare the reverse patch with your later edits below.' };
  }
  const action = !snap.beforeState?.existed ? 'Remove' : !current.existed ? 'Recreate' : 'Restore';
  const tree = snap.binding.worktreeId ? ` (worktree #${snap.binding.worktreeId})` : '';
  return { diff, confirmation, detail: `${action} ${snap.binding.workspace}/${snap.target}${tree}` };
}

/** Stage data on the same volume. Never truncate the live file or overwrite a newly created one. */
function replaceChecked(app: AppContext, root: string, target: string, binding: FileBinding, desired: FileState) {
  const file = join(root, target);
  const temp = join(dirname(file), '.sara-task-' + randomUUID());
  let staged = false;
  try {
    if (desired.existed) {
      const fd = openSync(temp, 'wx', 0o600);
      staged = true;
      try {
        writeFileSync(fd, desired.content);
        fchmodSync(fd, desired.mode);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    if (checkedRoot(app, binding.workspace, binding.worktreeId).rootId !== binding.rootId || hash(fileState(app, root, target)) !== binding.afterHash) {
      throw new ToolError('File changed during restore. Nothing was overwritten.');
    }
    if (!desired.existed) unlinkSync(file);
    else if (binding.afterHash === hash({ existed: false })) linkSync(temp, file);
    else {
      renameSync(temp, file);
      staged = false;
    }
  } finally {
    if (staged) unlinkSync(temp);
  }
}

async function restoreFile(app: AppContext, snap: ActionSnapshot, opts: RollbackOptions) {
  const { root, binding, current, matches, confirmation } = await verifyFile(app, snap, opts);
  if (!matches) throw new ToolError('File changed. Preview the conflict before continuing.');
  if (opts.confirmation !== confirmation) throw new ToolError('Preview this snapshot before confirming rollback.');
  const db = app.store.db;
  const inverse = { ...binding, beforeHash: binding.afterHash, afterHash: binding.beforeHash };
  const desired = snap.beforeState as FileState;
  let written = false;
  db.exec('SAVEPOINT file_restore');
  try {
    const result = db.prepare("UPDATE action_timeline SET status = 'rolled_back', rolled_back_at = ? WHERE id = ? AND status = 'applied'").run(app.now().toISOString(), snap.id);
    if (!result.changes) throw new ToolError('This snapshot has already been rolled back.');
    const redo = insertSnapshot(app, {
      kind: 'file_edit', spaceId: snap.spaceId, label: `Undo #${snap.id} · ${snap.target}`, target: snap.target,
      beforeState: current, afterState: desired,
    }, inverse);
    replaceChecked(app, root, snap.target, binding, desired);
    written = true;
    const snapshot = getActionSnapshot(app, snap.id)!;
    db.exec('RELEASE file_restore');
    return { ok: true, snapshot, detail: `Restored ${snap.target}. Reverse this change with #${redo.id}.` };
  } catch (err) {
    db.exec('ROLLBACK TO file_restore; RELEASE file_restore');
    if (written) replaceChecked(app, root, snap.target, inverse, current);
    throw err;
  }
}

export async function rollbackActionSnapshot(
  app: AppContext,
  snapshotId: number,
  opts: RollbackOptions = {},
): Promise<{ ok: boolean; snapshot: ActionSnapshot; detail: string }> {
  const snap = getActionSnapshot(app, snapshotId);
  if (!snap) throw new ToolError(`Snapshot #${snapshotId} not found.`);
  if (snap.status === 'rolled_back') return { ok: true, snapshot: snap, detail: `Snapshot #${snap.id} was already rolled back.` };
  if (snap.kind === 'file_edit') return restoreFile(app, snap, opts);
  let detail = '';
  if (snap.kind === 'ops_table') {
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
    changes: (args) => ['record', 'rollback', 'fork'].includes(String(args.action)),
    defaultPermission: 'auto',
    spec: {
      name: 'time_travel',
      description:
        'Step-by-Step Time-Travel Replay & Action Rollback Ledger. List recent recorded action snapshots ("timeline"), record a checkpoint snapshot ("record"), preview a file undo ("preview"), then use its confirmation to roll back a file edit or Business Table change cleanly ("rollback"), or fork a fresh TaskFlow from any historical snapshot ("fork").',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['timeline', 'record', 'preview', 'rollback', 'fork'] },
          confirmation: { type: 'string', description: 'Confirmation returned by preview for a file rollback.' },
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
    asksFirst: (a) => a.action === 'rollback',
    summarize: (a) => `time_travel ${String(a.action ?? 'timeline')}${a.snapshotId ? ` #${a.snapshotId}` : ''}`,
    run: async (args, ctx) => {
      const app = getApp();
      if (app.demo || app.member || app.offRecord) throw new ToolError('Time travel requires the owner.');
      const action = String(args.action ?? 'timeline');
      if (action === 'timeline') {
        const list = listActionTimeline(app, { spaceId: args.spaceId ? String(args.spaceId) : undefined, limit: Number(args.limit) || 25 });
        if (!list.length) return 'No action snapshots recorded yet.';
        return list.map((s) => `- #${s.id} [${s.status}] (${s.kind}) ${s.label}${s.target ? ` -> ${s.target}` : ''} Â· ${s.createdAt}`).join('\n');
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
      if (action === 'preview' || action === 'rollback') {
        const conversationId = ctx.conversationId;
        const tree = conversationId ? app.worktrees?.active(conversationId) : undefined;
        const workspace = tree?.workspace ?? basename(ctx.workspaceDir);
        const snap = getActionSnapshot(app, Number(args.snapshotId));
        if (snap?.binding && checkedRoot(app, workspace, tree?.id).root !== ctx.workspaceDir) throw new ToolError('Workspace mismatch.');
        if (action === 'preview') {
          const p = await previewActionSnapshot(app, Number(args.snapshotId), { workspace, conversationId });
          return p.confirmation ? `${p.detail}. Confirmation: ${p.confirmation}` : p.detail;
        }
        if (snap?.kind === 'file_edit' && app.tools.permission('write_file', app.settings.get().toolPermissions) === 'never') {
          throw new ToolError('File writes are disabled. The owner can review this snapshot in the Workbench.');
        }
        const res = await rollbackActionSnapshot(app, Number(args.snapshotId), { workspace, conversationId, confirmation: String(args.confirmation ?? '') });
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
