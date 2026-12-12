// 5.5.0 Phase C: Watched Local Folder Drop Triggers (`folder_watch`).
// Watches workspace folders (e.g. `inbox/invoices/`) for newly dropped files (PDFs, CSVs,
// receipts, spreadsheets), tracks processed files in SQLite so each file fires once,
// auto-logs dropped files into a linked Noetrel Business Table, and signals waiting TaskFlows.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './chat.ts';
import { upsertOpsRow } from './business-tables.ts';
import { signalTaskFlowEvent } from './taskflow.ts';
import { ToolError, type Tool } from './tools/types.ts';

export interface FolderWatchRule {
  id: number;
  name: string;
  folder: string;
  extensions: string[];
  targetTable: string;
  eventKey: string;
  enabled: boolean;
  seenCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface FolderDropHit {
  ruleId: number;
  ruleName: string;
  fileName: string;
  filePath: string;
  size: number;
  tableRowId?: number;
  taskFlowsResumed: number;
}

const initialized = new WeakSet<DatabaseSync>();

export function ensureFolderWatchTables(db: DatabaseSync): void {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS folder_watches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      folder TEXT NOT NULL,
      extensions_json TEXT NOT NULL DEFAULT '[]',
      target_table TEXT NOT NULL DEFAULT '',
      event_key TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      seen_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  initialized.add(db);
}

function parseArr(s: unknown): string[] {
  try {
    const p = JSON.parse(String(s ?? '[]'));
    return Array.isArray(p) ? p.map(String) : [];
  } catch {
    return [];
  }
}

function mapRule(r: Record<string, unknown>): FolderWatchRule {
  return {
    id: Number(r.id),
    name: String(r.name),
    folder: String(r.folder),
    extensions: parseArr(r.extensions_json),
    targetTable: String(r.target_table ?? ''),
    eventKey: String(r.event_key ?? ''),
    enabled: Number(r.enabled ?? 1) === 1,
    seenCount: parseArr(r.seen_json).length,
    createdAt: String(r.created_at ?? ''),
    updatedAt: String(r.updated_at ?? ''),
  };
}

export function addFolderWatch(
  app: AppContext,
  spec: { name: string; folder: string; extensions?: string[]; targetTable?: string; eventKey?: string },
): FolderWatchRule {
  const db = app.store.db;
  ensureFolderWatchTables(db);
  const name = String(spec.name ?? '').trim().slice(0, 80);
  const folder = String(spec.folder ?? '').trim();
  if (!name || !folder) throw new ToolError('Both `name` and `folder` are required.');
  const exts = (Array.isArray(spec.extensions) ? spec.extensions : [])
    .map((e) => {
      const c = String(e).trim().toLowerCase();
      return c.startsWith('.') ? c : `.${c}`;
    })
    .filter((e) => e.length > 1);
  const now = app.now().toISOString();
  const res = db.prepare(
    'INSERT INTO folder_watches (name, folder, extensions_json, target_table, event_key, enabled, seen_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, \'[]\', ?, ?)',
  ).run(name, folder, JSON.stringify(exts), String(spec.targetTable ?? '').trim(), String(spec.eventKey ?? '').trim(), now, now);
  const row = db.prepare('SELECT * FROM folder_watches WHERE id = ?').get(Number(res.lastInsertRowid)) as Record<string, unknown>;
  return mapRule(row);
}

export function listFolderWatches(app: AppContext): FolderWatchRule[] {
  const db = app.store.db;
  ensureFolderWatchTables(db);
  const rows = db.prepare('SELECT * FROM folder_watches ORDER BY id DESC').all() as Record<string, unknown>[];
  return rows.map(mapRule);
}

export function removeFolderWatch(app: AppContext, id: number): boolean {
  const db = app.store.db;
  ensureFolderWatchTables(db);
  const res = db.prepare('DELETE FROM folder_watches WHERE id = ?').run(Number(id));
  return Number(res.changes ?? 0) > 0;
}

function resolveWatchFolder(workspaceDir: string, folder: string): string | null {
  if (!workspaceDir) return null;
  const root = resolve(workspaceDir);
  const target = resolve(root, folder);
  if (!target.startsWith(root)) return null;
  return target;
}

/** Scans all enabled watched folders inside `workspaceDir` and triggers table inserts / TaskFlows for newly dropped files. */
export async function scanWatchedFolders(app: AppContext, workspaceDir: string): Promise<FolderDropHit[]> {
  const db = app.store.db;
  ensureFolderWatchTables(db);
  const rows = db.prepare('SELECT * FROM folder_watches WHERE enabled = 1 ORDER BY id ASC').all() as Record<string, unknown>[];
  const hits: FolderDropHit[] = [];

  for (const r of rows) {
    const id = Number(r.id);
    const name = String(r.name);
    const folder = String(r.folder);
    const exts = parseArr(r.extensions_json);
    const targetTable = String(r.target_table ?? '');
    const eventKey = String(r.event_key ?? '');
    const seen = new Set(parseArr(r.seen_json));

    const absDir = resolveWatchFolder(workspaceDir, folder);
    if (!absDir || !existsSync(absDir)) continue;

    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    let changed = false;
    for (const e of entries) {
      if (!e.isFile()) continue;
      const ext = extname(e.name).toLowerCase();
      if (exts.length && !exts.includes(ext)) continue;
      const fullPath = join(absDir, e.name);
      let size = 0;
      let mtime = 0;
      try {
        const st = statSync(fullPath);
        size = st.size;
        mtime = Math.floor(st.mtimeMs);
      } catch {
        continue;
      }
      const sig = `${e.name}:${size}:${mtime}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      changed = true;

      let tableRowId: number | undefined;
      const now = app.now().toISOString();
      if (targetTable) {
        try {
          const saved = upsertOpsRow(app, targetTable, {
            file: e.name,
            folder,
            size,
            status: 'new',
            receivedAt: now,
          });
          tableRowId = saved.id;
        } catch {
          /* ignore missing table */
        }
      }
      let taskFlowsResumed = 0;
      if (eventKey) {
        try {
          const resumed = await signalTaskFlowEvent(app, eventKey, { fileName: e.name, folder, filePath: fullPath, size });
          taskFlowsResumed = resumed.length;
        } catch {
          /* best effort */
        }
      }
      hits.push({
        ruleId: id,
        ruleName: name,
        fileName: e.name,
        filePath: fullPath,
        size,
        ...(tableRowId !== undefined ? { tableRowId } : {}),
        taskFlowsResumed,
      });
    }

    if (changed) {
      const trimmed = [...seen].slice(-500);
      db.prepare('UPDATE folder_watches SET seen_json = ?, updated_at = ? WHERE id = ?').run(
        JSON.stringify(trimmed),
        app.now().toISOString(),
        id,
      );
    }
  }
  return hits;
}

/** Agent tool to configure and scan watched local drop folders (e.g., incoming invoices/receipts). */
export function createFolderWatchTool(getApp: () => AppContext): Tool {
  return {
    changes: (args) => ['add', 'scan', 'remove'].includes(String(args.action)),
    defaultPermission: 'auto',
    spec: {
      name: 'folder_watch',
      description:
        'Watch a workspace folder for newly dropped files (e.g. "inbox/invoices" for .pdf/.csv receipts). Automatically logs new files into a Noetrel Business Table (`targetTable`) and signals waiting TaskFlows (`eventKey`).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'list', 'scan', 'remove'] },
          id: { type: 'integer' },
          name: { type: 'string' },
          folder: { type: 'string', description: 'Relative folder path inside workspace (e.g. "inbox/invoices").' },
          extensions: { type: 'array', items: { type: 'string' }, description: 'Optional file extensions filter (e.g. [".pdf", ".csv"]).' },
          targetTable: { type: 'string', description: 'Optional Noetrel Business Table to log dropped files into.' },
          eventKey: { type: 'string', description: 'Optional TaskFlow eventKey to signal when a new file arrives.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `folder_watch ${String(a.action ?? '')}${a.folder ? ` (${String(a.folder)})` : ''}`,
    run: async (args, ctx) => {
      const app = getApp();
      const action = String(args.action ?? '');
      if (action === 'add') {
        const rule = addFolderWatch(app, {
          name: String(args.name ?? ''),
          folder: String(args.folder ?? ''),
          extensions: Array.isArray(args.extensions) ? args.extensions.map(String) : undefined,
          targetTable: args.targetTable ? String(args.targetTable) : undefined,
          eventKey: args.eventKey ? String(args.eventKey) : undefined,
        });
        return `Added folder watch #${rule.id} "${rule.name}" on "${rule.folder}"${rule.extensions.length ? ` (${rule.extensions.join(', ')})` : ''}.`;
      }
      if (action === 'list') {
        const list = listFolderWatches(app);
        if (!list.length) return 'No watched folders configured.';
        return list.map((r) => `- #${r.id} "${r.name}" -> ${r.folder} (${r.extensions.join(', ') || 'all files'}, ${r.seenCount} processed)`).join('\n');
      }
      if (action === 'scan') {
        const hits = await scanWatchedFolders(app, ctx.workspaceDir);
        if (!hits.length) return 'No new files found in watched folders.';
        return `Processed ${hits.length} newly dropped file(s):\n` + hits.map((h) => `- ${h.fileName} (${h.size} bytes, rule "${h.ruleName}")${h.tableRowId ? ` -> table row #${h.tableRowId}` : ''}${h.taskFlowsResumed ? ` -> resumed ${h.taskFlowsResumed} TaskFlow(s)` : ''}`).join('\n');
      }
      if (action === 'remove') {
        const ok = removeFolderWatch(app, Number(args.id));
        return ok ? `Removed folder watch #${args.id}.` : `Folder watch #${args.id} not found.`;
      }
      throw new ToolError(`Unknown folder_watch action: ${action}`);
    },
  };
}
