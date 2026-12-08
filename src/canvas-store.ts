// 4.8.0: Interactive Live Canvas ("Noetrel Canvas") persistence.
// Stores editable HTML, SVG, Markdown, or Code canvas artifacts per conversation in SQLite
// so users and Noetrel can co-edit interactive prototypes, diagrams, and documents side-by-side.
import type { DatabaseSync } from 'node:sqlite';

export type CanvasKind = 'html' | 'markdown' | 'svg' | 'code';

export interface CanvasDoc {
  id: string;
  conversationId: string;
  title: string;
  kind: CanvasKind;
  content: string;
  updatedAt: string;
}

function ensureCanvasTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS canvas_docs (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      content TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
}

export function saveCanvasDoc(
  db: DatabaseSync,
  doc: { id: string; conversationId: string; title: string; kind?: CanvasKind; content: string },
): CanvasDoc {
  ensureCanvasTable(db);
  const kind: CanvasKind = doc.kind === 'markdown' || doc.kind === 'svg' || doc.kind === 'code' ? doc.kind : 'html';
  const updatedAt = new Date().toISOString();
  const title = doc.title.trim().slice(0, 120) || 'Untitled Canvas';
  const content = String(doc.content ?? '').slice(0, 200_000);
  db.prepare(
    `INSERT INTO canvas_docs (id, conversation_id, title, kind, content, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET title=excluded.title, kind=excluded.kind, content=excluded.content, updated_at=excluded.updated_at`,
  ).run(doc.id, doc.conversationId, title, kind, content, updatedAt);
  return { id: doc.id, conversationId: doc.conversationId, title, kind, content, updatedAt };
}

export function listCanvasDocs(db: DatabaseSync, conversationId?: string): CanvasDoc[] {
  ensureCanvasTable(db);
  const rows = conversationId
    ? db.prepare('SELECT id, conversation_id, title, kind, content, updated_at FROM canvas_docs WHERE conversation_id = ? ORDER BY updated_at DESC LIMIT 20').all(conversationId)
    : db.prepare('SELECT id, conversation_id, title, kind, content, updated_at FROM canvas_docs ORDER BY updated_at DESC LIMIT 20').all();
  return (rows as Record<string, unknown>[]).map((r) => ({
    id: String(r.id),
    conversationId: String(r.conversation_id),
    title: String(r.title),
    kind: (String(r.kind) as CanvasKind) || 'html',
    content: String(r.content),
    updatedAt: String(r.updated_at),
  }));
}
