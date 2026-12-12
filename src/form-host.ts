// 5.5.0 Phase C: 1-Click Live Hosted Forms & Submission Collector (`form_host`).
// Publishes any generated HTML form (from make_document or raw HTML) at `/forms/<slug>`.
// Submissions (`POST /forms/<slug>/submit`) are stored in SQLite, optionally written straight
// into a linked Noetrel Business Table (`ops_table`), and optionally trigger waiting TaskFlows.
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './chat.ts';
import { getDefaultBrandKit, injectBrandKitIntoHtml } from './brand-kit.ts';
import { upsertOpsRow } from './business-tables.ts';
import { madeDocs } from './documents/make.ts';
import { signalTaskFlowEvent } from './taskflow.ts';
import { ToolError, type Tool } from './tools/types.ts';

export interface HostedForm {
  id: number;
  slug: string;
  title: string;
  html: string;
  targetTable: string;
  eventKey: string;
  thankYouMessage: string;
  submissionCount: number;
  urlPath: string;
  createdAt: string;
  updatedAt: string;
}

export interface FormSubmission {
  id: number;
  formId: number;
  data: Record<string, unknown>;
  createdAt: string;
}

const initialized = new WeakSet<DatabaseSync>();

export function ensureHostedFormTables(db: DatabaseSync): void {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS hosted_forms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      html TEXT NOT NULL,
      target_table TEXT NOT NULL DEFAULT '',
      event_key TEXT NOT NULL DEFAULT '',
      thank_you TEXT NOT NULL DEFAULT 'Thank you — your submission has been received.',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS form_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      form_id INTEGER NOT NULL,
      data_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY (form_id) REFERENCES hosted_forms(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS form_submissions_form ON form_submissions(form_id, id DESC);
  `);
  initialized.add(db);
}

const slugOf = (s: string): string =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'form';

function mapForm(db: DatabaseSync, r: Record<string, unknown>): HostedForm {
  const id = Number(r.id);
  const cnt = db.prepare('SELECT COUNT(*) AS n FROM form_submissions WHERE form_id = ?').get(id) as { n: number };
  const slug = String(r.slug);
  return {
    id,
    slug,
    title: String(r.title),
    html: String(r.html),
    targetTable: String(r.target_table ?? ''),
    eventKey: String(r.event_key ?? ''),
    thankYouMessage: String(r.thank_you ?? ''),
    submissionCount: Number(cnt?.n ?? 0),
    urlPath: `/forms/${slug}`,
    createdAt: String(r.created_at ?? ''),
    updatedAt: String(r.updated_at ?? ''),
  };
}

/** Wires any <form> in the published HTML to POST cleanly to `/forms/<slug>/submit`. */
function wireSubmissionAction(html: string, slug: string): string {
  const actionUrl = `/forms/${slug}/submit`;
  if (html.includes(actionUrl)) return html;
  const injected = html.replace(/<form\b([^>]*)>/i, (_m, attrs: string) => {
    const cleaned = String(attrs || '').replace(/\b(?:action|method)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '').trim();
    return `<form${cleaned ? ` ${cleaned}` : ''} method="POST" action="${actionUrl}">`;
  });
  return injected;
}

export function publishHostedForm(
  app: AppContext,
  spec: {
    title?: string;
    slug?: string;
    docId?: number;
    html?: string;
    targetTable?: string;
    eventKey?: string;
    thankYouMessage?: string;
  },
): HostedForm {
  const db = app.store.db;
  ensureHostedFormTables(db);

  let html = String(spec.html ?? '').trim();
  let title = String(spec.title ?? '').trim();
  if (!html && spec.docId) {
    const doc = madeDocs(app).get(Number(spec.docId));
    if (!doc) throw new ToolError(`Document #${spec.docId} not found.`);
    if (doc.format !== 'html' || !doc.spec.content) throw new ToolError(`Document #${spec.docId} is not an HTML form.`);
    html = doc.spec.content;
    if (!title) title = doc.title;
  }
  if (!html) throw new ToolError('Provide either `docId` (an HTML form made with make_document) or `html`.');
  if (!title) title = 'Hosted Form';

  const baseSlug = slugOf(spec.slug || title);
  const branded = injectBrandKitIntoHtml(html, getDefaultBrandKit(app));
  const wired = wireSubmissionAction(branded, baseSlug);
  const now = app.now().toISOString();
  const thankYou = String(spec.thankYouMessage ?? 'Thank you — your submission has been received.').trim().slice(0, 300);

  const existing = db.prepare('SELECT id FROM hosted_forms WHERE slug = ?').get(baseSlug) as { id: number } | undefined;
  if (existing) {
    db.prepare(
      'UPDATE hosted_forms SET title = ?, html = ?, target_table = ?, event_key = ?, thank_you = ?, updated_at = ? WHERE id = ?',
    ).run(title.slice(0, 120), wired, String(spec.targetTable ?? '').trim(), String(spec.eventKey ?? '').trim(), thankYou, now, existing.id);
    return getHostedForm(app, baseSlug)!;
  }

  db.prepare(
    'INSERT INTO hosted_forms (slug, title, html, target_table, event_key, thank_you, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(baseSlug, title.slice(0, 120), wired, String(spec.targetTable ?? '').trim(), String(spec.eventKey ?? '').trim(), thankYou, now, now);
  return getHostedForm(app, baseSlug)!;
}

export function getHostedForm(app: AppContext, slugOrId: string | number): HostedForm | undefined {
  const db = app.store.db;
  ensureHostedFormTables(db);
  const raw = String(slugOrId ?? '').trim();
  if (!raw) return undefined;
  const row = /^\d+$/.test(raw)
    ? (db.prepare('SELECT * FROM hosted_forms WHERE id = ?').get(Number(raw)) as Record<string, unknown> | undefined)
    : (db.prepare('SELECT * FROM hosted_forms WHERE slug = ?').get(slugOf(raw)) as Record<string, unknown> | undefined);
  return row ? mapForm(db, row) : undefined;
}

export function listHostedForms(app: AppContext): HostedForm[] {
  const db = app.store.db;
  ensureHostedFormTables(db);
  const rows = db.prepare('SELECT * FROM hosted_forms ORDER BY updated_at DESC, id DESC').all() as Record<string, unknown>[];
  return rows.map((r) => mapForm(db, r));
}

export function unpublishHostedForm(app: AppContext, slugOrId: string | number): boolean {
  const form = getHostedForm(app, slugOrId);
  if (!form) return false;
  const db = app.store.db;
  db.prepare('DELETE FROM form_submissions WHERE form_id = ?').run(form.id);
  db.prepare('DELETE FROM hosted_forms WHERE id = ?').run(form.id);
  return true;
}

export function listFormSubmissions(app: AppContext, slugOrId: string | number, limit = 100): FormSubmission[] {
  const form = getHostedForm(app, slugOrId);
  if (!form) throw new ToolError(`Hosted form "${slugOrId}" not found.`);
  const rows = app.store.db
    .prepare('SELECT * FROM form_submissions WHERE form_id = ? ORDER BY id DESC LIMIT ?')
    .all(form.id, Math.max(1, Math.min(500, limit))) as Record<string, unknown>[];
  return rows.map((r) => {
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(String(r.data_json ?? '{}'));
    } catch {
      data = {};
    }
    return { id: Number(r.id), formId: form.id, data, createdAt: String(r.created_at ?? '') };
  });
}

/** Records a live form submission, mirrors into linked Noetrel Table, and signals any waiting TaskFlow. */
export async function recordFormSubmission(
  app: AppContext,
  slug: string,
  rawPayload: Record<string, unknown>,
): Promise<{ form: HostedForm; submission: FormSubmission; tableRowId?: number; taskFlowsResumed: number }> {
  const form = getHostedForm(app, slug);
  if (!form) throw new ToolError(`Hosted form "${slug}" not found.`);
  const cleanData: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawPayload ?? {}).slice(0, 60)) {
    const key = String(k).trim().slice(0, 80);
    if (!key) continue;
    cleanData[key] = typeof v === 'string' ? v.slice(0, 4000) : v;
  }
  const now = app.now().toISOString();
  const res = app.store.db
    .prepare('INSERT INTO form_submissions (form_id, data_json, created_at) VALUES (?, ?, ?)')
    .run(form.id, JSON.stringify(cleanData), now);
  const subId = Number(res.lastInsertRowid);

  let tableRowId: number | undefined;
  if (form.targetTable) {
    try {
      const row = upsertOpsRow(app, form.targetTable, { ...cleanData, _form: form.slug, _submittedAt: now });
      tableRowId = row.id;
    } catch {
      /* don't fail public form submission if linked table was deleted */
    }
  }

  let taskFlowsResumed = 0;
  if (form.eventKey) {
    try {
      const resumed = await signalTaskFlowEvent(app, form.eventKey, { formSlug: form.slug, submissionId: subId, ...cleanData });
      taskFlowsResumed = resumed.length;
    } catch {
      /* best effort */
    }
  }

  return {
    form: getHostedForm(app, form.id)!,
    submission: { id: subId, formId: form.id, data: cleanData, createdAt: now },
    ...(tableRowId !== undefined ? { tableRowId } : {}),
    taskFlowsResumed,
  };
}

export function renderThankYouHtml(form: HostedForm): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(form.title)}</title><style>body{font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}.card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:32px;max-width:480px;width:100%;box-shadow:0 10px 30px rgba(15,23,42,.08);text-align:center}h1{margin:0 0 12px;font-size:22px}p{margin:0;color:#475569;line-height:1.5}</style></head><body><main class="card"><h1>${esc(form.title)}</h1><p>${esc(form.thankYouMessage)}</p></main></body></html>`;
}

/** Agent tool to publish generated HTML forms live, inspect submissions, and pipe leads into Business Tables & TaskFlows. */
export function createFormHostTool(getApp: () => AppContext): Tool {
  return {
    changes: (args) => ['publish', 'unpublish'].includes(String(args.action)),
    defaultPermission: 'auto',
    spec: {
      name: 'form_host',
      description:
        'Publish any generated HTML form live at `/forms/<slug>` so clients can submit it directly. Submissions are stored in SQLite, can automatically insert into a Noetrel Business Table (`targetTable`), and can automatically wake up a waiting TaskFlow (`eventKey`).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['publish', 'list', 'submissions', 'unpublish'] },
          docId: { type: 'integer', description: 'Document #id of an HTML form created with make_document.' },
          html: { type: 'string', description: 'Optional raw HTML form if not publishing from docId.' },
          title: { type: 'string' },
          slug: { type: 'string', description: 'URL slug (published at /forms/<slug>).' },
          targetTable: { type: 'string', description: 'Optional Noetrel Table name/slug to auto-insert submissions into.' },
          eventKey: { type: 'string', description: 'Optional TaskFlow eventKey to signal on each submission.' },
          thankYouMessage: { type: 'string' },
          limit: { type: 'integer' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `form_host ${String(a.action ?? '')}${a.slug || a.title ? ` (${String(a.slug ?? a.title)})` : ''}`,
    run: async (args) => {
      const app = getApp();
      const action = String(args.action ?? '');
      if (action === 'publish') {
        const f = publishHostedForm(app, {
          docId: args.docId ? Number(args.docId) : undefined,
          html: args.html ? String(args.html) : undefined,
          title: args.title ? String(args.title) : undefined,
          slug: args.slug ? String(args.slug) : undefined,
          targetTable: args.targetTable ? String(args.targetTable) : undefined,
          eventKey: args.eventKey ? String(args.eventKey) : undefined,
          thankYouMessage: args.thankYouMessage ? String(args.thankYouMessage) : undefined,
        });
        return `Published live form "${f.title}" at ${f.urlPath} (submit endpoint: POST ${f.urlPath}/submit)${f.targetTable ? ` · linked to table "${f.targetTable}"` : ''}${f.eventKey ? ` · signals TaskFlow event "${f.eventKey}"` : ''}.`;
      }
      if (action === 'list') {
        const list = listHostedForms(app);
        if (!list.length) return 'No hosted forms published yet.';
        return list.map((f) => `- [${f.slug}] ${f.title} (${f.urlPath}) · ${f.submissionCount} submission(s)${f.targetTable ? ` -> table:${f.targetTable}` : ''}`).join('\n');
      }
      if (action === 'submissions') {
        const subs = listFormSubmissions(app, String(args.slug ?? ''), Number(args.limit) || 50);
        if (!subs.length) return `No submissions yet for "${args.slug}".`;
        return subs.map((s) => `- #${s.id} (${s.createdAt}): ${JSON.stringify(s.data)}`).join('\n');
      }
      if (action === 'unpublish') {
        const ok = unpublishHostedForm(app, String(args.slug ?? ''));
        return ok ? `Unpublished form "${args.slug}".` : `Form "${args.slug}" not found.`;
      }
      throw new ToolError(`Unknown form_host action: ${action}`);
    },
  };
}
