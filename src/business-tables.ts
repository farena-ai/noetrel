// 5.5.0 Phase C: Noetrel Tables — Built-In Local Airtable / Business Ops Database per Space.
// Gives every Space real queryable SQLite tables (Clients, Leads, Invoices, Jobs, Inventory,
// Content Calendar, or custom schemas) with typed columns, filtering, aggregations, CSV export,
// Workbench UI, and direct agent tools (`ops_table`).
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './chat.ts';
import { ToolError, type Tool } from './tools/types.ts';

export type OpsColumnType = 'text' | 'number' | 'currency' | 'date' | 'status' | 'email' | 'boolean';

export interface OpsColumnDef {
  name: string;
  type: OpsColumnType;
  required?: boolean;
}

export interface OpsTable {
  id: number;
  slug: string;
  name: string;
  spaceId: string;
  description: string;
  columns: OpsColumnDef[];
  rowCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface OpsRow {
  id: number;
  tableId: number;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface OpsTableSummary {
  table: string;
  rowCount: number;
  numeric: Record<string, { count: number; sum: number; avg: number; min: number; max: number }>;
  statusCounts: Record<string, Record<string, number>>;
}

const VALID_COL_TYPES = new Set<OpsColumnType>(['text', 'number', 'currency', 'date', 'status', 'email', 'boolean']);
const initialized = new WeakSet<DatabaseSync>();

export function ensureOpsTables(db: DatabaseSync): void {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS ops_tables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      space_id TEXT NOT NULL DEFAULT 'default',
      description TEXT NOT NULL DEFAULT '',
      columns_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(space_id, slug)
    );
    CREATE TABLE IF NOT EXISTS ops_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_id INTEGER NOT NULL,
      data_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (table_id) REFERENCES ops_tables(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS ops_rows_table ON ops_rows(table_id, id DESC);
  `);
  initialized.add(db);
}

const slugOf = (s: string): string =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'table';

const cleanSpace = (s?: string): string =>
  String(s ?? 'default')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '')
    .slice(0, 32) || 'default';

function mapTable(db: DatabaseSync, r: Record<string, unknown>): OpsTable {
  const id = Number(r.id);
  const cnt = db.prepare('SELECT COUNT(*) AS n FROM ops_rows WHERE table_id = ?').get(id) as { n: number };
  let columns: OpsColumnDef[] = [];
  try {
    const parsed = JSON.parse(String(r.columns_json ?? '[]'));
    if (Array.isArray(parsed)) columns = parsed;
  } catch {
    columns = [];
  }
  return {
    id,
    slug: String(r.slug),
    name: String(r.name),
    spaceId: String(r.space_id ?? 'default'),
    description: String(r.description ?? ''),
    columns,
    rowCount: Number(cnt?.n ?? 0),
    createdAt: String(r.created_at ?? ''),
    updatedAt: String(r.updated_at ?? ''),
  };
}

function mapRow(r: Record<string, unknown>): OpsRow {
  let data: Record<string, unknown> = {};
  try {
    const p = JSON.parse(String(r.data_json ?? '{}'));
    if (p && typeof p === 'object' && !Array.isArray(p)) data = p as Record<string, unknown>;
  } catch {
    data = {};
  }
  return {
    id: Number(r.id),
    tableId: Number(r.table_id),
    data,
    createdAt: String(r.created_at ?? ''),
    updatedAt: String(r.updated_at ?? ''),
  };
}

export function createOpsTable(
  app: AppContext,
  spec: { name: string; spaceId?: string; description?: string; columns: OpsColumnDef[] },
): OpsTable {
  const db = app.store.db;
  ensureOpsTables(db);
  const name = String(spec.name ?? '').trim().slice(0, 80);
  if (!name) throw new ToolError('Table name is required.');
  const spaceId = cleanSpace(spec.spaceId);
  const slug = slugOf(name);
  const cols: OpsColumnDef[] = (Array.isArray(spec.columns) ? spec.columns : [])
    .slice(0, 40)
    .map((c) => ({
      name: String(c?.name ?? '').trim().slice(0, 60),
      type: VALID_COL_TYPES.has(c?.type) ? c.type : 'text',
      ...(c?.required ? { required: true } : {}),
    }))
    .filter((c) => Boolean(c.name));
  if (!cols.length) throw new ToolError('Provide at least one column definition.');

  const now = app.now().toISOString();
  const existing = db.prepare('SELECT * FROM ops_tables WHERE space_id = ? AND slug = ?').get(spaceId, slug) as Record<string, unknown> | undefined;
  if (existing) {
    db.prepare('UPDATE ops_tables SET name = ?, description = ?, columns_json = ?, updated_at = ? WHERE id = ?').run(
      name,
      String(spec.description ?? '').trim().slice(0, 240),
      JSON.stringify(cols),
      now,
      Number(existing.id),
    );
    return getOpsTable(app, Number(existing.id))!;
  }
  const res = db.prepare(
    'INSERT INTO ops_tables (slug, name, space_id, description, columns_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(slug, name, spaceId, String(spec.description ?? '').trim().slice(0, 240), JSON.stringify(cols), now, now);
  return getOpsTable(app, Number(res.lastInsertRowid))!;
}

export function listOpsTables(app: AppContext, spaceId?: string): OpsTable[] {
  const db = app.store.db;
  ensureOpsTables(db);
  const rows = spaceId
    ? (db.prepare('SELECT * FROM ops_tables WHERE space_id = ? ORDER BY updated_at DESC, id DESC').all(cleanSpace(spaceId)) as Record<string, unknown>[])
    : (db.prepare('SELECT * FROM ops_tables ORDER BY updated_at DESC, id DESC').all() as Record<string, unknown>[]);
  return rows.map((r) => mapTable(db, r));
}

export function getOpsTable(app: AppContext, idOrSlug: string | number, spaceId?: string): OpsTable | undefined {
  const db = app.store.db;
  ensureOpsTables(db);
  const raw = String(idOrSlug ?? '').trim();
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) {
    const r = db.prepare('SELECT * FROM ops_tables WHERE id = ?').get(Number(raw)) as Record<string, unknown> | undefined;
    if (r) return mapTable(db, r);
  }
  const slug = slugOf(raw);
  const r = spaceId
    ? (db.prepare('SELECT * FROM ops_tables WHERE space_id = ? AND (slug = ? OR lower(name) = lower(?)) LIMIT 1').get(cleanSpace(spaceId), slug, raw) as Record<string, unknown> | undefined)
    : (db.prepare('SELECT * FROM ops_tables WHERE slug = ? OR lower(name) = lower(?) ORDER BY updated_at DESC LIMIT 1').get(slug, raw) as Record<string, unknown> | undefined);
  return r ? mapTable(db, r) : undefined;
}

export function deleteOpsTable(app: AppContext, idOrSlug: string | number): boolean {
  const tbl = getOpsTable(app, idOrSlug);
  if (!tbl) return false;
  const db = app.store.db;
  db.prepare('DELETE FROM ops_rows WHERE table_id = ?').run(tbl.id);
  db.prepare('DELETE FROM ops_tables WHERE id = ?').run(tbl.id);
  return true;
}

function coerceValue(val: unknown, type: OpsColumnType): unknown {
  if (val === null || val === undefined || val === '') return null;
  if (type === 'number' || type === 'currency') {
    const cleaned = typeof val === 'number' ? val : Number(String(val).replace(/[$,\s]/g, ''));
    return Number.isFinite(cleaned) ? cleaned : val;
  }
  if (type === 'boolean') {
    if (typeof val === 'boolean') return val;
    const s = String(val).trim().toLowerCase();
    return s === 'true' || s === 'yes' || s === '1';
  }
  return String(val).trim();
}

export function upsertOpsRow(
  app: AppContext,
  tableRef: string | number,
  data: Record<string, unknown>,
  opts: { rowId?: number; matchKey?: string } = {},
): OpsRow {
  const db = app.store.db;
  const tbl = getOpsTable(app, tableRef);
  if (!tbl) throw new ToolError(`Business table "${tableRef}" not found.`);
  const colMap = new Map(tbl.columns.map((c) => [c.name.toLowerCase(), c]));
  const normalized: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data ?? {})) {
    const def = colMap.get(k.toLowerCase());
    normalized[def ? def.name : k] = def ? coerceValue(v, def.type) : v;
  }

  let targetId = opts.rowId;
  if (!targetId && opts.matchKey) {
    const mk = opts.matchKey;
    const targetVal = String(normalized[mk] ?? data[mk] ?? '').trim().toLowerCase();
    if (targetVal) {
      const existingRows = queryOpsRows(app, tbl.id, { limit: 1000 });
      const hit = existingRows.find((r) => String(r.data[mk] ?? '').trim().toLowerCase() === targetVal);
      if (hit) targetId = hit.id;
    }
  }

  const now = app.now().toISOString();
  if (targetId) {
    const prev = db.prepare('SELECT * FROM ops_rows WHERE id = ? AND table_id = ?').get(targetId, tbl.id) as Record<string, unknown> | undefined;
    if (prev) {
      const merged = { ...mapRow(prev).data, ...normalized };
      db.prepare('UPDATE ops_rows SET data_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(merged), now, targetId);
      db.prepare('UPDATE ops_tables SET updated_at = ? WHERE id = ?').run(now, tbl.id);
      return mapRow(db.prepare('SELECT * FROM ops_rows WHERE id = ?').get(targetId) as Record<string, unknown>);
    }
  }

  const res = db.prepare('INSERT INTO ops_rows (table_id, data_json, created_at, updated_at) VALUES (?, ?, ?, ?)').run(
    tbl.id,
    JSON.stringify(normalized),
    now,
    now,
  );
  db.prepare('UPDATE ops_tables SET updated_at = ? WHERE id = ?').run(now, tbl.id);
  return mapRow(db.prepare('SELECT * FROM ops_rows WHERE id = ?').get(Number(res.lastInsertRowid)) as Record<string, unknown>);
}

export function queryOpsRows(
  app: AppContext,
  tableRef: string | number,
  opts: {
    where?: Record<string, unknown>;
    contains?: string;
    sortBy?: string;
    sortDir?: 'asc' | 'desc';
    limit?: number;
  } = {},
): OpsRow[] {
  const db = app.store.db;
  const tbl = getOpsTable(app, tableRef);
  if (!tbl) throw new ToolError(`Business table "${tableRef}" not found.`);
  const all = (db.prepare('SELECT * FROM ops_rows WHERE table_id = ? ORDER BY id DESC LIMIT 2000').all(tbl.id) as Record<string, unknown>[]).map(mapRow);
  let filtered = all;

  if (opts.where && typeof opts.where === 'object') {
    for (const [k, expected] of Object.entries(opts.where)) {
      const expStr = String(expected ?? '').trim().toLowerCase();
      filtered = filtered.filter((row) => {
        const entry = Object.entries(row.data).find(([rk]) => rk.toLowerCase() === k.toLowerCase());
        return String(entry?.[1] ?? '').trim().toLowerCase() === expStr;
      });
    }
  }
  if (opts.contains && opts.contains.trim()) {
    const q = opts.contains.trim().toLowerCase();
    filtered = filtered.filter((row) => JSON.stringify(row.data).toLowerCase().includes(q));
  }
  if (opts.sortBy) {
    const sb = opts.sortBy.toLowerCase();
    const dir = opts.sortDir === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      const av = Object.entries(a.data).find(([k]) => k.toLowerCase() === sb)?.[1];
      const bv = Object.entries(b.data).find(([k]) => k.toLowerCase() === sb)?.[1];
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return String(av ?? '').localeCompare(String(bv ?? '')) * dir;
    });
  }
  const lim = Math.max(1, Math.min(500, Number(opts.limit) || 100));
  return filtered.slice(0, lim);
}

export function deleteOpsRow(app: AppContext, tableRef: string | number, rowId: number): boolean {
  const tbl = getOpsTable(app, tableRef);
  if (!tbl) return false;
  const res = app.store.db.prepare('DELETE FROM ops_rows WHERE table_id = ? AND id = ?').run(tbl.id, Number(rowId));
  return Number(res.changes ?? 0) > 0;
}

export function summarizeOpsTable(app: AppContext, tableRef: string | number): OpsTableSummary {
  const tbl = getOpsTable(app, tableRef);
  if (!tbl) throw new ToolError(`Business table "${tableRef}" not found.`);
  const rows = queryOpsRows(app, tbl.id, { limit: 2000 });
  const numeric: OpsTableSummary['numeric'] = {};
  const statusCounts: OpsTableSummary['statusCounts'] = {};

  for (const col of tbl.columns) {
    if (col.type === 'number' || col.type === 'currency') {
      const nums = rows
        .map((r) => r.data[col.name])
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      if (nums.length) {
        const sum = nums.reduce((a, b) => a + b, 0);
        numeric[col.name] = {
          count: nums.length,
          sum: Math.round(sum * 100) / 100,
          avg: Math.round((sum / nums.length) * 100) / 100,
          min: Math.min(...nums),
          max: Math.max(...nums),
        };
      }
    } else if (col.type === 'status') {
      const counts: Record<string, number> = {};
      for (const r of rows) {
        const key = String(r.data[col.name] ?? '(blank)');
        counts[key] = (counts[key] ?? 0) + 1;
      }
      statusCounts[col.name] = counts;
    }
  }
  return { table: tbl.name, rowCount: rows.length, numeric, statusCounts };
}

export function exportOpsTableCsv(app: AppContext, tableRef: string | number): string {
  const tbl = getOpsTable(app, tableRef);
  if (!tbl) throw new ToolError(`Business table "${tableRef}" not found.`);
  const rows = queryOpsRows(app, tbl.id, { limit: 2000 });
  const cols = tbl.columns.map((c) => c.name);
  const esc = (v: unknown) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [cols.map(esc).join(',')];
  for (const r of rows) {
    lines.push(cols.map((c) => esc(r.data[c])).join(','));
  }
  return lines.join('\n');
}

/** Agent tool for managing structured business operations tables (Clients, Leads, Invoices, Jobs, Inventory). */
export function createOpsTableTool(getApp: () => AppContext): Tool {
  return {
    changes: (args) => ['create_table', 'upsert_row', 'delete_row'].includes(String(args.action)),
    defaultPermission: 'auto',
    spec: {
      name: 'ops_table',
      description:
        'Built-in local Airtable / Business Ops Database (SQLite). Create and manage structured operational tables per Space (Clients, Leads, Invoices, Jobs, Inventory, Content Calendar), upsert rows, filter/sort queries, compute totals/status summaries, and export CSV.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list_tables', 'create_table', 'upsert_row', 'query_rows', 'delete_row', 'summarize', 'export_csv'] },
          table: { type: 'string', description: 'Table id, slug, or name.' },
          name: { type: 'string', description: 'Table name (for create_table).' },
          spaceId: { type: 'string', description: 'Space ID (default "default").' },
          description: { type: 'string' },
          columns: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                type: { type: 'string', enum: ['text', 'number', 'currency', 'date', 'status', 'email', 'boolean'] },
                required: { type: 'boolean' },
              },
              required: ['name', 'type'],
              additionalProperties: false,
            },
          },
          data: { type: 'object', description: 'Row fields key/value object (for upsert_row).' },
          rowId: { type: 'integer' },
          matchKey: { type: 'string', description: 'Optional unique column name to match & update an existing row on upsert.' },
          where: { type: 'object', description: 'Exact-match column filters for query_rows.' },
          contains: { type: 'string', description: 'Substring search across row values.' },
          sortBy: { type: 'string' },
          sortDir: { type: 'string', enum: ['asc', 'desc'] },
          limit: { type: 'integer' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `ops_table ${String(a.action ?? '')}${a.table || a.name ? ` (${String(a.table ?? a.name)})` : ''}`,
    run: async (args) => {
      const app = getApp();
      const action = String(args.action ?? '');
      if (action === 'list_tables') {
        const list = listOpsTables(app, args.spaceId ? String(args.spaceId) : undefined);
        if (!list.length) return 'No business tables created yet. Use action="create_table" to create one (e.g. Clients, Invoices, Leads, Jobs).';
        return list.map((t) => `- [#${t.id} ${t.slug}] ${t.name} (${t.rowCount} rows, space=${t.spaceId}) · cols: ${t.columns.map((c) => `${c.name}:${c.type}`).join(', ')}`).join('\n');
      }
      if (action === 'create_table') {
        const tbl = createOpsTable(app, {
          name: String(args.name ?? args.table ?? ''),
          spaceId: args.spaceId ? String(args.spaceId) : undefined,
          description: args.description ? String(args.description) : undefined,
          columns: Array.isArray(args.columns) ? (args.columns as OpsColumnDef[]) : [],
        });
        return `Created table "${tbl.name}" (#${tbl.id}, slug=${tbl.slug}) with ${tbl.columns.length} column(s): ${tbl.columns.map((c) => `${c.name} (${c.type})`).join(', ')}.`;
      }
      if (action === 'upsert_row') {
        const row = upsertOpsRow(app, String(args.table ?? ''), (args.data as Record<string, unknown>) ?? {}, {
          rowId: args.rowId ? Number(args.rowId) : undefined,
          matchKey: args.matchKey ? String(args.matchKey) : undefined,
        });
        return `Saved row #${row.id} in "${args.table}": ${JSON.stringify(row.data)}`;
      }
      if (action === 'query_rows') {
        const rows = queryOpsRows(app, String(args.table ?? ''), {
          where: args.where as Record<string, unknown> | undefined,
          contains: args.contains ? String(args.contains) : undefined,
          sortBy: args.sortBy ? String(args.sortBy) : undefined,
          sortDir: args.sortDir === 'asc' ? 'asc' : 'desc',
          limit: Number(args.limit) || 50,
        });
        if (!rows.length) return `No matching rows in "${args.table}".`;
        return `Found ${rows.length} row(s) in "${args.table}":\n` + rows.map((r) => `- #${r.id}: ${JSON.stringify(r.data)}`).join('\n');
      }
      if (action === 'delete_row') {
        const ok = deleteOpsRow(app, String(args.table ?? ''), Number(args.rowId));
        return ok ? `Deleted row #${args.rowId}.` : `Row #${args.rowId} not found.`;
      }
      if (action === 'summarize') {
        return JSON.stringify(summarizeOpsTable(app, String(args.table ?? '')), null, 2);
      }
      if (action === 'export_csv') {
        return exportOpsTableCsv(app, String(args.table ?? ''));
      }
      throw new ToolError(`Unknown ops_table action: ${action}`);
    },
  };
}
