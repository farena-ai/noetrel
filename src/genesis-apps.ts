/**
 * 9.0.0 Pillar 2: "Genesis" — Self-Forging Live Personal Apps.
 *
 * Lets companions forge real, persistent, interactive micro-apps right inside Noetrel (`genesis_os`
 * schema v1 in `sara.db`):
 * - Every forged or mutated app passes `scanGenesisHtml` (combining `scanContentForRisks` + iframe
 *   escape, cookie-theft, and unapproved external network exfiltration checks).
 * - Apps render strictly inside a sandboxed iframe (`sandbox="allow-scripts"`) wrapped with a hard
 *   Content-Security-Policy (`connect-src 'none'`) and an injected `window.NoetrelApp` postMessage
 *   bridge SDK for persistent per-app KV storage (`genesis_app_data`) and read-only owner telemetry.
 * - Requires explicit owner approval (`approved = 1`) before mounting/pinning to the Dock, and
 *   supports live conversational app mutation with full version history.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';
import { detectMinorSexualContent, MINOR_BLOCK_REPLY } from './safety.ts';
import { scanContentForRisks, type SecurityFinding } from './skill-scanner.ts';

export const GENESIS_OS_SCHEMA = defineSchema('genesis_os', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS genesis_apps (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      icon TEXT NOT NULL DEFAULT 'spark',
      html_source TEXT NOT NULL,
      approved INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      risk_score INTEGER NOT NULL DEFAULT 100,
      findings_json TEXT NOT NULL DEFAULT '[]',
      version INTEGER NOT NULL DEFAULT 1,
      mutation_log_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS genesis_app_data (
      app_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (app_id, key)
    );
  `);
});

export interface GenesisAppRecord {
  id: string;
  slug: string;
  title: string;
  description: string;
  icon: string;
  htmlSource: string;
  approved: boolean;
  pinned: boolean;
  riskScore: number;
  findings: SecurityFinding[];
  version: number;
  mutationLog: Array<{ version: number; note: string; at: string }>;
  createdAt: string;
  updatedAt: string;
}

const GENESIS_EXTRA_RULES: readonly { severity: SecurityFinding['severity']; category: SecurityFinding['category']; re: RegExp; reason: string }[] = [
  {
    severity: 'critical',
    category: 'safety-bypass',
    re: /\b(?:window\.top|top\.document|parent\.document|parent\.localStorage|document\.cookie)\b/i,
    reason: 'Attempt to access parent host DOM, storage, or cookies from sandboxed app',
  },
  {
    severity: 'high',
    category: 'exfiltration',
    re: /<script[^>]+src\s*=\s*['"]https?:\/\//i,
    reason: 'External remote script tag blocked inside Genesis sandbox',
  },
  {
    severity: 'high',
    category: 'exfiltration',
    re: /\b(?:fetch|XMLHttpRequest|WebSocket|navigator\.sendBeacon)\s*\(\s*['"`]https?:\/\//i,
    reason: 'Direct outbound network call blocked inside Genesis sandbox (use window.NoetrelApp bridge)',
  },
];

export function scanGenesisHtml(html: string): { safe: boolean; score: number; findings: SecurityFinding[] } {
  const base = scanContentForRisks(html);
  const findings: SecurityFinding[] = [...base.findings];
  let penalty = 100 - base.score;
  for (const r of GENESIS_EXTRA_RULES) {
    const m = r.re.exec(html);
    if (m) {
      findings.push({
        severity: r.severity,
        category: r.category,
        reason: r.reason,
        sample: m[0].slice(0, 80),
      });
      penalty += r.severity === 'critical' ? 80 : 45;
    }
  }
  const score = Math.max(0, 100 - penalty);
  const hasSevere = findings.some((f) => f.severity === 'critical' || f.severity === 'high');
  return { safe: !hasSevere, score, findings };
}

const slugifyTitle = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'app';

/** Generate clean, self-contained HTML for a Genesis micro-app (zero external deps, bridge-ready). */
export function buildDefaultGenesisHtml(title: string, prompt: string): string {
  const safeTitle = title.replace(/[<>&"]/g, '');
  const safePrompt = prompt.replace(/[<>&"]/g, '').slice(0, 260);
  return `<main class="g-wrap">
  <header class="g-head">
    <h1>${safeTitle}</h1>
    <p class="g-sub">${safePrompt || 'Personal live micro-app forged by Noetrel Genesis.'}</p>
  </header>
  <section class="g-card">
    <form id="g-form" class="g-row">
      <input id="g-input" type="text" placeholder="Add an entry, metric, or note..." autocomplete="off" />
      <button type="submit">Add</button>
    </form>
    <ul id="g-list" class="g-list"></ul>
  </section>
</main>
<style>
  :root { color-scheme: dark light; font-family: system-ui, -apple-system, sans-serif; }
  body { margin: 0; padding: 14px; background: #10131a; color: #eef2ff; }
  .g-wrap { max-width: 680px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
  .g-head h1 { margin: 0; font-size: 1.15rem; }
  .g-sub { margin: 4px 0 0; opacity: 0.72; font-size: 0.86rem; }
  .g-card { border: 1px solid rgba(255,255,255,0.12); border-radius: 12px; padding: 12px; background: rgba(255,255,255,0.03); }
  .g-row { display: flex; gap: 8px; }
  input { flex: 1; padding: 8px 10px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.18); background: rgba(0,0,0,0.28); color: inherit; }
  button { padding: 8px 14px; border-radius: 8px; border: 0; background: #6366f1; color: #fff; font-weight: 600; cursor: pointer; }
  .g-list { list-style: none; padding: 0; margin: 12px 0 0; display: flex; flex-direction: column; gap: 6px; }
  .g-list li { display: flex; justify-content: space-between; align-items: center; padding: 8px 10px; border-radius: 8px; background: rgba(255,255,255,0.05); font-size: 0.9rem; }
</style>
<script>
  (async function () {
    const form = document.getElementById('g-form');
    const input = document.getElementById('g-input');
    const list = document.getElementById('g-list');
    let items = (await window.NoetrelApp.getData('items')) || [];
    function draw() {
      list.textContent = '';
      for (let i = 0; i < items.length; i++) {
        const li = document.createElement('li');
        const span = document.createElement('span');
        span.textContent = items[i].text;
        const del = document.createElement('button');
        del.type = 'button';
        del.textContent = 'Done';
        del.onclick = async () => {
          items = items.filter((_, idx) => idx !== i);
          await window.NoetrelApp.setData('items', items);
          draw();
        };
        li.append(span, del);
        list.append(li);
      }
    }
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const t = input.value.trim();
      if (!t) return;
      items.unshift({ text: t, at: new Date().toISOString() });
      input.value = '';
      await window.NoetrelApp.setData('items', items);
      draw();
    });
    draw();
  })();
</script>`;
}

/** Wrap approved Genesis HTML in a locked CSP + `window.NoetrelApp` postMessage bridge for iframe `srcdoc`. */
export function buildSandboxedSrcdoc(app: Pick<GenesisAppRecord, 'id' | 'title' | 'htmlSource'>): string {
  const safeId = JSON.stringify(app.id);
  const bridge = `<script>
(function(){
  const APP_ID = ${safeId};
  let seq = 0;
  const pending = new Map();
  window.addEventListener('message', (ev) => {
    const m = ev.data;
    if (!m || m.channel !== 'noetrel-genesis-reply' || !pending.has(m.reqId)) return;
    const p = pending.get(m.reqId);
    pending.delete(m.reqId);
    if (m.error) p.reject(new Error(m.error));
    else p.resolve(m.value);
  });
  function call(op, payload) {
    return new Promise((resolve, reject) => {
      const reqId = ++seq;
      pending.set(reqId, { resolve, reject });
      window.parent.postMessage({ channel: 'noetrel-genesis-req', appId: APP_ID, reqId, op, payload }, '*');
      setTimeout(() => { if (pending.has(reqId)) { pending.delete(reqId); resolve(null); } }, 4000);
    });
  }
  window.NoetrelApp = Object.freeze({
    getData: (key) => call('kv.get', { key }),
    setData: (key, value) => call('kv.set', { key, value }),
    getFeed: (name) => call('feed.get', { name }),
  });
})();
</script>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; connect-src 'none';"><title>${app.title.replace(/[<>&"]/g, '')}</title>${bridge}</head><body>${app.htmlSource}</body></html>`;
}

export class GenesisAppStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, GENESIS_OS_SCHEMA);
  }

  listApps(): GenesisAppRecord[] {
    const rows = this.#db.prepare('SELECT * FROM genesis_apps ORDER BY pinned DESC, updated_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => this.#map(r));
  }

  getApp(id: string): GenesisAppRecord | undefined {
    const r = this.#db.prepare('SELECT * FROM genesis_apps WHERE id = ? OR slug = ?').get(id, id) as Record<string, unknown> | undefined;
    return r ? this.#map(r) : undefined;
  }

  forgeApp(input: { title: string; description?: string; icon?: string; htmlSource?: string; nowIso?: string }): GenesisAppRecord {
    const title = String(input.title || '').trim().slice(0, 80) || 'Custom Personal App';
    const description = String(input.description || '').trim().slice(0, 300);
    if (detectMinorSexualContent(`${title}\n${description}\n${input.htmlSource ?? ''}`, { owner: true })) {
      throw new Error(MINOR_BLOCK_REPLY);
    }
    const htmlSource = (input.htmlSource && input.htmlSource.trim()) || buildDefaultGenesisHtml(title, description);
    if (htmlSource.length > 120_000) throw new Error('Genesis app HTML exceeds 120 KB cap.');
    const scan = scanGenesisHtml(htmlSource);
    const id = `gen_${randomUUID().slice(0, 10)}`;
    const slug = `${slugifyTitle(title)}-${id.slice(-4)}`;
    const nowIso = input.nowIso ?? new Date().toISOString();
    const log = [{ version: 1, note: description || 'Initial forge', at: nowIso }];
    this.#db
      .prepare(
        `INSERT INTO genesis_apps (id, slug, title, description, icon, html_source, approved, pinned, risk_score, findings_json, version, mutation_log_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 1, ?, ?, ?)`,
      )
      .run(
        id,
        slug,
        title,
        description,
        String(input.icon || 'spark').slice(0, 24),
        htmlSource,
        scan.score,
        JSON.stringify(scan.findings),
        JSON.stringify(log),
        nowIso,
        nowIso,
      );
    return this.getApp(id)!;
  }

  approveApp(id: string, opts: { pinned?: boolean; nowIso?: string } = {}): GenesisAppRecord {
    const app = this.getApp(id);
    if (!app) throw new Error('Genesis app not found.');
    const scan = scanGenesisHtml(app.htmlSource);
    if (!scan.safe) {
      throw new Error(`Security gate blocked approval: ${scan.findings[0]?.reason ?? 'high-risk code detected'}`);
    }
    const nowIso = opts.nowIso ?? new Date().toISOString();
    const pinned = opts.pinned === undefined ? app.pinned : opts.pinned;
    this.#db
      .prepare('UPDATE genesis_apps SET approved = 1, pinned = ?, updated_at = ? WHERE id = ?')
      .run(pinned ? 1 : 0, nowIso, app.id);
    return this.getApp(app.id)!;
  }

  mutateApp(id: string, instruction: string, opts: { htmlSource?: string; nowIso?: string } = {}): GenesisAppRecord {
    const app = this.getApp(id);
    if (!app) throw new Error('Genesis app not found.');
    const note = String(instruction || '').trim().slice(0, 240);
    if (!note) throw new Error('Describe how to reshape this app.');
    if (detectMinorSexualContent(`${note}\n${opts.htmlSource ?? ''}`, { owner: true })) {
      throw new Error(MINOR_BLOCK_REPLY);
    }
    const nextHtml =
      opts.htmlSource?.trim() ||
      app.htmlSource.replace(
        '</header>',
        `<div class="g-sub">v${app.version + 1} update: ${note.replace(/[<>&"]/g, '')}</div></header>`,
      );
    const scan = scanGenesisHtml(nextHtml);
    const nowIso = opts.nowIso ?? new Date().toISOString();
    const nextVer = app.version + 1;
    const nextLog = [...app.mutationLog, { version: nextVer, note, at: nowIso }].slice(-20);
    const keepApproved = app.approved && scan.safe ? 1 : 0;
    this.#db
      .prepare(
        `UPDATE genesis_apps
         SET html_source = ?, approved = ?, risk_score = ?, findings_json = ?, version = ?, mutation_log_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextHtml, keepApproved, scan.score, JSON.stringify(scan.findings), nextVer, JSON.stringify(nextLog), nowIso, app.id);
    return this.getApp(app.id)!;
  }

  deleteApp(id: string): boolean {
    const app = this.getApp(id);
    if (!app) return false;
    this.#db.prepare('DELETE FROM genesis_app_data WHERE app_id = ?').run(app.id);
    const r = this.#db.prepare('DELETE FROM genesis_apps WHERE id = ?').run(app.id);
    return Number(r.changes) > 0;
  }

  getKv(appId: string, key: string): unknown {
    const r = this.#db
      .prepare('SELECT value_json FROM genesis_app_data WHERE app_id = ? AND key = ?')
      .get(appId, key.slice(0, 80)) as { value_json?: string } | undefined;
    if (!r?.value_json) return null;
    try {
      return JSON.parse(r.value_json);
    } catch {
      return null;
    }
  }

  setKv(appId: string, key: string, value: unknown, nowIso = new Date().toISOString()): void {
    const encoded = JSON.stringify(value ?? null);
    if (encoded.length > 64_000) throw new Error('Genesis KV value exceeds 64 KB limit.');
    this.#db
      .prepare(
        `INSERT INTO genesis_app_data (app_id, key, value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(app_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(appId, key.slice(0, 80), encoded, nowIso);
  }

  #map(r: Record<string, unknown>): GenesisAppRecord {
    return {
      id: String(r.id),
      slug: String(r.slug),
      title: String(r.title),
      description: String(r.description ?? ''),
      icon: String(r.icon ?? 'spark'),
      htmlSource: String(r.html_source),
      approved: Number(r.approved ?? 0) === 1,
      pinned: Number(r.pinned ?? 0) === 1,
      riskScore: Number(r.risk_score ?? 100),
      findings: JSON.parse(String(r.findings_json || '[]')) as SecurityFinding[],
      version: Number(r.version ?? 1),
      mutationLog: JSON.parse(String(r.mutation_log_json || '[]')) as GenesisAppRecord['mutationLog'],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }
}
