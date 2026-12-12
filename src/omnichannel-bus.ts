// 6.0.0 Phase E: Unified Omnichannel Session Bus & Mobile Camera/Voice-to-Action Intake (`omnichannel`).
// Unifies events started from Web, Desktop, Discord, Telegram, WhatsApp, Email, Voice, and Mobile Camera
// onto one SQLite continuity timeline per Space, and converts mobile receipt photos, whiteboard notes,
// and voice memos directly into structured Noetrel Business Table rows & Durable TaskFlows.
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './chat.ts';
import { createOpsTable, getOpsTable, upsertOpsRow } from './business-tables.ts';
import { createTaskFlow } from './taskflow.ts';
import { ToolError, type Tool } from './tools/types.ts';

export type ChannelOrigin = 'web' | 'desktop' | 'discord' | 'telegram' | 'whatsapp' | 'email' | 'voice' | 'mobile_camera';
export type MobileCaptureKind = 'receipt' | 'whiteboard' | 'voice_memo' | 'error_photo';

export interface OmnichannelEvent {
  id: number;
  channel: ChannelOrigin;
  spaceId: string;
  conversationId: string | null;
  kind: string;
  summary: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface MobileCaptureResult {
  event: OmnichannelEvent;
  extracted: Record<string, unknown>;
  tableName?: string;
  tableRowIds: number[];
  taskFlowId?: number;
}

const VALID_CHANNELS = new Set<ChannelOrigin>(['web', 'desktop', 'discord', 'telegram', 'whatsapp', 'email', 'voice', 'mobile_camera']);
const initialized = new WeakSet<DatabaseSync>();

export function ensureOmnichannelTables(db: DatabaseSync): void {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS omnichannel_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      space_id TEXT NOT NULL DEFAULT 'default',
      conversation_id TEXT,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS omnichannel_events_recent ON omnichannel_events(id DESC);
  `);
  initialized.add(db);
}

function mapEvent(r: Record<string, unknown>): OmnichannelEvent {
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(String(r.payload_json ?? '{}'));
  } catch {
    payload = {};
  }
  return {
    id: Number(r.id),
    channel: String(r.channel) as ChannelOrigin,
    spaceId: String(r.space_id ?? 'default'),
    conversationId: r.conversation_id ? String(r.conversation_id) : null,
    kind: String(r.kind),
    summary: String(r.summary),
    payload,
    createdAt: String(r.created_at ?? ''),
  };
}

export function publishOmnichannelEvent(
  app: AppContext,
  spec: { channel: ChannelOrigin; spaceId?: string; conversationId?: string | null; kind: string; summary: string; payload?: Record<string, unknown> },
): OmnichannelEvent {
  const db = app.store.db;
  ensureOmnichannelTables(db);
  const ch = VALID_CHANNELS.has(spec.channel) ? spec.channel : 'web';
  const now = app.now().toISOString();
  const res = db.prepare(
    'INSERT INTO omnichannel_events (channel, space_id, conversation_id, kind, summary, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(ch, String(spec.spaceId ?? 'default'), spec.conversationId ?? null, String(spec.kind || 'note').slice(0, 60), String(spec.summary || '').slice(0, 300), JSON.stringify(spec.payload ?? {}), now);
  const row = db.prepare('SELECT * FROM omnichannel_events WHERE id = ?').get(Number(res.lastInsertRowid)) as Record<string, unknown>;
  return mapEvent(row);
}

export function listOmnichannelFeed(app: AppContext, opts: { spaceId?: string; limit?: number } = {}): OmnichannelEvent[] {
  const db = app.store.db;
  ensureOmnichannelTables(db);
  const lim = Math.max(1, Math.min(200, Number(opts.limit) || 40));
  const rows = opts.spaceId
    ? (db.prepare('SELECT * FROM omnichannel_events WHERE space_id = ? ORDER BY id DESC LIMIT ?').all(opts.spaceId, lim) as Record<string, unknown>[])
    : (db.prepare('SELECT * FROM omnichannel_events ORDER BY id DESC LIMIT ?').all(lim) as Record<string, unknown>[]);
  return rows.map(mapEvent);
}

/** Parses receipt text ("Home Depot $142.85 for copper fittings") or whiteboard/voice items into structured ops records. */
export function ingestMobileCapture(
  app: AppContext,
  spec: {
    kind: MobileCaptureKind;
    text: string;
    channel?: ChannelOrigin;
    spaceId?: string;
    targetTable?: string;
    createFlow?: boolean;
  },
): MobileCaptureResult {
  const text = String(spec.text ?? '').trim();
  if (!text) throw new ToolError('Capture text (OCR transcript or voice memo) cannot be empty.');
  const spaceId = String(spec.spaceId ?? 'default');
  const channel: ChannelOrigin = spec.channel ?? (spec.kind === 'voice_memo' ? 'voice' : 'mobile_camera');
  const today = app.now().toISOString().slice(0, 10);
  const tableRowIds: number[] = [];
  let tableName: string | undefined;
  let taskFlowId: number | undefined;
  const extracted: Record<string, unknown> = { kind: spec.kind, rawText: text };

  if (spec.kind === 'receipt') {
    const amountMatch = /\$\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/.exec(text) ?? /\b([0-9]+(?:\.[0-9]{2}))\s*(?:USD|dollars?)\b/i.exec(text);
    const amount = amountMatch ? Number(amountMatch[1]!.replace(/,/g, '')) : 0;
    const vendorMatch = /(?:from|at|vendor[:\s]+)\s*([A-Z][A-Za-z0-9 &'.,-]{1,40}?)(?:\s+\$|\s+for\b|\s+on\b|,|$)/i.exec(text);
    const vendor = vendorMatch ? vendorMatch[1]!.trim() : text.split(/[\n,$]/)[0]!.trim().slice(0, 40) || 'Receipt';
    extracted.vendor = vendor;
    extracted.amount = amount;
    extracted.date = today;

    tableName = spec.targetTable || 'Expenses';
    if (!getOpsTable(app, tableName, spaceId)) {
      createOpsTable(app, {
        name: tableName,
        spaceId,
        description: 'Captured mobile & email receipts',
        columns: [
          { name: 'vendor', type: 'text', required: true },
          { name: 'amount', type: 'currency' },
          { name: 'date', type: 'date' },
          { name: 'notes', type: 'text' },
          { name: 'status', type: 'status' },
        ],
      });
    }
    const row = upsertOpsRow(app, tableName, { vendor, amount, date: today, notes: text.slice(0, 220), status: 'logged' });
    tableRowIds.push(row.id);
  } else if (spec.kind === 'whiteboard' || spec.kind === 'voice_memo') {
    const items = text
      .split(/(?:\r?\n|\s+\d+[.)]\s+|;\s+)/)
      .map((s) => s.replace(/^(?:whiteboard[:\s]*|voice[:\s]*|[-*•]\s*|\d+[.)]\s*)/i, '').trim())
      .filter((s) => s.length >= 3)
      .slice(0, 12);
    extracted.items = items;
    tableName = spec.targetTable || 'Priorities';
    if (!getOpsTable(app, tableName, spaceId)) {
      createOpsTable(app, {
        name: tableName,
        spaceId,
        description: 'Action items captured from voice & whiteboard photos',
        columns: [
          { name: 'task', type: 'text', required: true },
          { name: 'source', type: 'text' },
          { name: 'dueDate', type: 'date' },
          { name: 'status', type: 'status' },
        ],
      });
    }
    for (const item of items) {
      const row = upsertOpsRow(app, tableName, { task: item, source: spec.kind, dueDate: today, status: 'open' });
      tableRowIds.push(row.id);
    }
    if (spec.createFlow && items.length) {
      const flow = createTaskFlow(app, {
        title: `Captured ${spec.kind === 'whiteboard' ? 'Whiteboard Plan' : 'Voice Action Plan'}`,
        spaceId,
        steps: items.slice(0, 6).map((item) => ({ title: item.slice(0, 100), kind: 'action', prompt: item })),
      });
      taskFlowId = flow.id;
    }
  } else {
    // error_photo: log diagnostic incident + optional TaskFlow
    extracted.errorSnippet = text.slice(0, 300);
    if (spec.createFlow) {
      const flow = createTaskFlow(app, {
        title: `Diagnose Captured Error`,
        spaceId,
        steps: [
          { title: 'Analyze captured error details', kind: 'action', prompt: text },
          { title: 'Approve remediation step', kind: 'approval', prompt: 'Approve applying the recommended fix?' },
        ],
      });
      taskFlowId = flow.id;
    }
  }

  const event = publishOmnichannelEvent(app, {
    channel,
    spaceId,
    kind: `capture:${spec.kind}`,
    summary: `Captured ${spec.kind}: ${text.slice(0, 120)}`,
    payload: { ...extracted, tableName, tableRowIds, taskFlowId },
  });

  return { event, extracted, ...(tableName ? { tableName } : {}), tableRowIds, ...(taskFlowId ? { taskFlowId } : {}) };
}

/** Agent tool for unified cross-channel continuity feed & mobile camera/voice-to-action capture. */
export function createOmnichannelTool(getApp: () => AppContext): Tool {
  return {
    changes: (args) => ['publish', 'capture'].includes(String(args.action)),
    defaultPermission: 'auto',
    spec: {
      name: 'omnichannel',
      description:
        'Unified Omnichannel Session Bus (Web, Desktop, Discord, Telegram, WhatsApp, Email, Voice, Mobile Camera). Actions: "feed" (view cross-channel continuity timeline), "publish" (log a cross-channel handoff/event), or "capture" (turn a mobile receipt photo, whiteboard photo, voice memo, or error photo directly into structured Business Table rows & TaskFlows).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['feed', 'publish', 'capture'] },
          channel: { type: 'string', enum: ['web', 'desktop', 'discord', 'telegram', 'whatsapp', 'email', 'voice', 'mobile_camera'] },
          spaceId: { type: 'string' },
          kind: { type: 'string', description: 'For capture: "receipt" | "whiteboard" | "voice_memo" | "error_photo".' },
          text: { type: 'string', description: 'Voice memo, OCR text, or event summary.' },
          targetTable: { type: 'string' },
          createFlow: { type: 'boolean' },
          limit: { type: 'integer' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `omnichannel ${String(a.action ?? 'feed')}`,
    run: async (args) => {
      const app = getApp();
      const action = String(args.action ?? 'feed');
      if (action === 'feed') {
        const list = listOmnichannelFeed(app, { spaceId: args.spaceId ? String(args.spaceId) : undefined, limit: Number(args.limit) || 25 });
        if (!list.length) return 'No omnichannel events recorded yet.';
        return list.map((e) => `- [#${e.id} ${e.channel}] (${e.kind}) ${e.summary} · ${e.createdAt}`).join('\n');
      }
      if (action === 'publish') {
        const ev = publishOmnichannelEvent(app, {
          channel: (args.channel as ChannelOrigin) || 'web',
          spaceId: args.spaceId ? String(args.spaceId) : undefined,
          kind: String(args.kind ?? 'handoff'),
          summary: String(args.text ?? ''),
        });
        return `Published omnichannel event #${ev.id} on [${ev.channel}].`;
      }
      if (action === 'capture') {
        const res = ingestMobileCapture(app, {
          kind: (['receipt', 'whiteboard', 'voice_memo', 'error_photo'].includes(String(args.kind)) ? String(args.kind) : 'voice_memo') as MobileCaptureKind,
          text: String(args.text ?? ''),
          channel: args.channel as ChannelOrigin | undefined,
          spaceId: args.spaceId ? String(args.spaceId) : undefined,
          targetTable: args.targetTable ? String(args.targetTable) : undefined,
          createFlow: args.createFlow === true,
        });
        return `Processed ${args.kind || 'voice_memo'} capture -> event #${res.event.id}${res.tableName ? `, saved ${res.tableRowIds.length} row(s) to "${res.tableName}"` : ''}${res.taskFlowId ? `, created TaskFlow #${res.taskFlowId}` : ''}.`;
      }
      throw new ToolError(`Unknown omnichannel action: ${action}`);
    },
  };
}
