// 5.6.0 Phase D: Vertical Blueprint Packs, Natural-Language Blueprint Architect & Strict Per-Space Isolation.
// Lets anyone transform Noetrel into a specialized vertical agent in 1 click (or 1 English sentence):
// scaffolds Space profile (autonomy, isolated memory scope, model matrix, SOP PLAYBOOK.md),
// Company Brand Kit, Noetrel Business Tables, Live Hosted Forms, Watched Folder Triggers, and TaskFlows.
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './chat.ts';
import { getBrandKit, saveBrandKit, type CompanyBrandKit } from './brand-kit.ts';
import { createOpsTable, type OpsColumnDef } from './business-tables.ts';
import { addFolderWatch } from './folder-watch.ts';
import { publishHostedForm } from './form-host.ts';
import { createTaskFlow, type TaskFlowStepSpec } from './taskflow.ts';
import { scanContentForRisks } from './skill-scanner.ts';
import { spaceProfilePromptLine, type SpaceAutonomy, type SpaceMemoryScope, type SpaceProfile } from './spaces.ts';
import { ToolError, type Tool } from './tools/types.ts';

export { spaceProfilePromptLine, type SpaceAutonomy, type SpaceMemoryScope, type SpaceProfile };

export interface BlueprintPack {
  id: string;
  name: string;
  category: string;
  description: string;
  accent: string;
  tone: 'engineering' | 'companion';
  autonomy: SpaceAutonomy;
  memoryScope: SpaceMemoryScope;
  playbook: string;
  brandKit?: {
    name: string;
    tagline: string;
    voice: string;
    primaryHex: string;
    accentHex: string;
    invoicePrefix: string;
    footerText: string;
  };
  tables: { name: string; description: string; columns: OpsColumnDef[] }[];
  hostedForm?: { title: string; slug: string; targetTable: string; eventKey?: string; html: string };
  folderWatch?: { name: string; folder: string; extensions: string[]; targetTable: string; eventKey?: string };
  starterTaskFlow?: { title: string; steps: TaskFlowStepSpec[] };
}

export interface BlueprintInstallResult {
  space: SpaceProfile;
  brandKit?: CompanyBrandKit;
  tablesCreated: string[];
  formUrl?: string;
  folderWatchId?: number;
  taskFlowId?: number;
  playbookPath: string;
}

const INTAKE_FORM_HTML = (title: string, accent: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{font-family:var(--brand-font-body,system-ui,sans-serif);background:#f8fafc;color:#0f172a;margin:0;padding:32px}.card{max-width:560px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px;box-shadow:0 12px 30px rgba(15,23,42,.08)}h1{margin:0 0 8px;font-size:22px;color:var(--brand-primary,#0f172a)}label{display:block;font-size:13px;font-weight:600;margin:14px 0 6px}input,textarea{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font:inherit}button{margin-top:18px;width:100%;padding:12px;border:0;border-radius:10px;background:var(--brand-accent,${accent});color:#fff;font-weight:700;cursor:pointer}</style></head><body><main class="card"><h1>${title}</h1><form><label>Full Name<input name="name" required></label><label>Email<input name="email" type="email" required></label><label>Phone<input name="phone"></label><label>Details<textarea name="details" rows="4" required></textarea></label><button type="submit">Submit Request</button></form></body></html>`;

export const BUILTIN_BLUEPRINTS: readonly BlueprintPack[] = [
  {
    id: 'software-agency',
    name: 'Software Agency / Dev Shop',
    category: 'Engineering',
    description: 'Client sprints, isolated Git worktrees, PR CI-Watch, change requests, and verified coding.',
    accent: '#6366f1',
    tone: 'engineering',
    autonomy: 'autonomous',
    memoryScope: 'isolated',
    playbook: '# Software Agency SOP\n- Always ground repository symbols and git status before editing.\n- Run Verify-Before-Done and Full-Stack Browser QA before marking client work complete.\n- Track client milestones and scope changes in the Projects & Change Requests tables.',
    brandKit: { name: 'Dev Shop Brand', tagline: 'Shipped right the first time', voice: 'sharp, technical, reliable', primaryHex: '#0f172a', accentHex: '#6366f1', invoicePrefix: 'DEV-', footerText: 'Net 15 · Code delivered with automated tests' },
    tables: [
      { name: 'Clients', description: 'Active agency clients', columns: [{ name: 'name', type: 'text', required: true }, { name: 'email', type: 'email' }, { name: 'retainer', type: 'currency' }, { name: 'status', type: 'status' }] },
      { name: 'Sprints', description: 'Active sprint deliverables', columns: [{ name: 'client', type: 'text' }, { name: 'deliverable', type: 'text', required: true }, { name: 'dueDate', type: 'date' }, { name: 'status', type: 'status' }] },
    ],
  },
  {
    id: 'consulting-ops',
    name: 'Consulting & Freelance Ops',
    category: 'Business',
    description: 'Client CRM, lead intake form, branded PDF quotes & invoices, and follow-up TaskFlows.',
    accent: '#0ea5e9',
    tone: 'companion',
    autonomy: 'ask-external',
    memoryScope: 'isolated',
    playbook: '# Consulting Ops SOP\n- Apply the active Company Brand Kit to every quote, proposal, and invoice PDF.\n- Log every new inquiry into Leads and move approved engagements into Clients & Invoices.\n- Always ask before sending external client emails or finalized contracts.',
    brandKit: { name: 'Consulting Practice', tagline: 'Practical advisory & execution', voice: 'clear, executive, trustworthy', primaryHex: '#0f172a', accentHex: '#0ea5e9', invoicePrefix: 'CON-', footerText: 'Net 30 · Thank you for your business' },
    tables: [
      { name: 'Leads', description: 'Incoming prospects', columns: [{ name: 'name', type: 'text', required: true }, { name: 'email', type: 'email' }, { name: 'details', type: 'text' }, { name: 'status', type: 'status' }] },
      { name: 'Invoices', description: 'Client billing tracker', columns: [{ name: 'invoiceNo', type: 'text', required: true }, { name: 'client', type: 'text' }, { name: 'amount', type: 'currency' }, { name: 'dueDate', type: 'date' }, { name: 'status', type: 'status' }] },
    ],
    hostedForm: { title: 'Client Consultation Intake', slug: 'consulting-intake', targetTable: 'leads', eventKey: 'consulting:new-lead', html: INTAKE_FORM_HTML('Client Consultation Intake', '#0ea5e9') },
    starterTaskFlow: {
      title: 'New Consulting Lead Onboarding',
      steps: [
        { title: 'Wait for intake form submission', kind: 'wait_event', eventKey: 'consulting:new-lead' },
        { title: 'Owner approves discovery call & quote', kind: 'approval', prompt: 'Approve sending discovery call invite and starter quote?' },
        { title: 'Record approved status', kind: 'note', prompt: 'Lead approved for discovery call' },
      ],
    },
  },
  {
    id: 'ecommerce-ops',
    name: 'E-Commerce Operations',
    category: 'Commerce',
    description: 'Inventory tracking, supplier restock alerts, campaign graphics, and order issue triage.',
    accent: '#10b981',
    tone: 'companion',
    autonomy: 'ask-external',
    memoryScope: 'isolated',
    playbook: '# E-Commerce Ops SOP\n- Track low-stock SKUs in Inventory and flag restocks before stockout.\n- Keep promotional banners, product sheets, and flyers aligned with the Store Brand Kit.',
    brandKit: { name: 'Storefront Brand', tagline: 'Curated goods delivered fast', voice: 'energetic, crisp, customer-first', primaryHex: '#064e3b', accentHex: '#10b981', invoicePrefix: 'ORD-', footerText: '30-day hassle-free returns' },
    tables: [
      { name: 'Inventory', description: 'SKU stock & reorder levels', columns: [{ name: 'sku', type: 'text', required: true }, { name: 'product', type: 'text' }, { name: 'stock', type: 'number' }, { name: 'price', type: 'currency' }, { name: 'status', type: 'status' }] },
      { name: 'Suppliers', description: 'Vendor contacts & lead times', columns: [{ name: 'vendor', type: 'text', required: true }, { name: 'email', type: 'email' }, { name: 'leadDays', type: 'number' }] },
    ],
  },
  {
    id: 'real-estate',
    name: 'Real Estate & Property Mgmt',
    category: 'Operations',
    description: 'Property roster, tenant maintenance intake form, lease tracking, and vendor dispatch.',
    accent: '#d97706',
    tone: 'companion',
    autonomy: 'ask-external',
    memoryScope: 'isolated',
    playbook: '# Property Management SOP\n- Log every maintenance request with property address, urgency, and assigned vendor.\n- Generate fillable PDF leases and inspection checklists using the active Brand Kit.',
    brandKit: { name: 'Property Management', tagline: 'Responsive care for every unit', voice: 'warm, organized, dependable', primaryHex: '#1e293b', accentHex: '#d97706', invoicePrefix: 'PM-', footerText: '24/7 Emergency Maintenance Line' },
    tables: [
      { name: 'Properties', description: 'Managed units & rent roll', columns: [{ name: 'unit', type: 'text', required: true }, { name: 'tenant', type: 'text' }, { name: 'rent', type: 'currency' }, { name: 'status', type: 'status' }] },
      { name: 'Maintenance', description: 'Repair & work orders', columns: [{ name: 'name', type: 'text' }, { name: 'details', type: 'text', required: true }, { name: 'status', type: 'status' }] },
    ],
    hostedForm: { title: 'Tenant Maintenance Request', slug: 'maintenance-request', targetTable: 'maintenance', eventKey: 'property:maintenance', html: INTAKE_FORM_HTML('Tenant Maintenance Request', '#d97706') },
  },
  {
    id: 'homelab-sre',
    name: 'Homelab & DevOps SRE',
    category: 'Infrastructure',
    description: 'Server inventory, incident log, backup drills, container sandboxes, and log tailing.',
    accent: '#06b6d4',
    tone: 'engineering',
    autonomy: 'autonomous',
    memoryScope: 'isolated',
    playbook: '# Homelab SRE SOP\n- Inspect real host metrics and logs before diagnosing slowness or outages.\n- Record every incident root cause and remediation in the Incidents table.\n- Prefer zero-downtime restarts and keep verified backups.',
    tables: [
      { name: 'Nodes', description: 'Servers, VMs, and containers', columns: [{ name: 'host', type: 'text', required: true }, { name: 'role', type: 'text' }, { name: 'ip', type: 'text' }, { name: 'status', type: 'status' }] },
      { name: 'Incidents', description: 'Outages & postmortems', columns: [{ name: 'title', type: 'text', required: true }, { name: 'node', type: 'text' }, { name: 'date', type: 'date' }, { name: 'status', type: 'status' }] },
    ],
  },
  {
    id: 'creative-studio',
    name: 'Creative & Marketing Studio',
    category: 'Creative',
    description: 'Brand-locked graphics, multi-asset campaign packs, editorial calendar, and studio PDFs.',
    accent: '#ec4899',
    tone: 'companion',
    autonomy: 'copilot',
    memoryScope: 'isolated',
    playbook: '# Creative Studio SOP\n- Deliver one cohesive, art-directed hero visual or print-grade PDF per request.\n- Maintain consistent color palette, typography, and brand voice across campaigns.',
    brandKit: { name: 'Creative Studio', tagline: 'Distinctive visual storytelling', voice: 'bold, editorial, imaginative', primaryHex: '#18181b', accentHex: '#ec4899', invoicePrefix: 'CRT-', footerText: 'All artwork delivered print-ready' },
    tables: [
      { name: 'Campaigns', description: 'Active creative campaigns', columns: [{ name: 'campaign', type: 'text', required: true }, { name: 'channel', type: 'text' }, { name: 'launchDate', type: 'date' }, { name: 'status', type: 'status' }] },
    ],
  },
  {
    id: 'executive-ops',
    name: 'Personal Executive Assistant',
    category: 'Productivity',
    description: 'Daily priorities, follow-up tracker, receipt drop folder automation, and meeting prep.',
    accent: '#8b5cf6',
    tone: 'companion',
    autonomy: 'ask-external',
    memoryScope: 'shared',
    playbook: '# Executive Assistant SOP\n- Lead every morning brief with top 3 priorities, overdue follow-ups, and upcoming deadlines.\n- Log dropped receipts from inbox/receipts automatically into Expenses.',
    tables: [
      { name: 'Priorities', description: 'High-leverage daily actions', columns: [{ name: 'task', type: 'text', required: true }, { name: 'dueDate', type: 'date' }, { name: 'status', type: 'status' }] },
      { name: 'Expenses', description: 'Tracked business & personal receipts', columns: [{ name: 'file', type: 'text' }, { name: 'vendor', type: 'text' }, { name: 'amount', type: 'currency' }, { name: 'status', type: 'status' }] },
    ],
    folderWatch: { name: 'Receipt Drop Inbox', folder: 'inbox/receipts', extensions: ['.pdf', '.png', '.jpg'], targetTable: 'expenses', eventKey: 'exec:receipt-dropped' },
  },
];

const initialized = new WeakSet<DatabaseSync>();

export function ensureSpaceProfilesTable(db: DatabaseSync): void {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS space_profiles (
      space_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      accent TEXT NOT NULL DEFAULT '#7c5cfc',
      tone TEXT NOT NULL DEFAULT 'engineering',
      autonomy TEXT NOT NULL DEFAULT 'ask-external',
      memory_scope TEXT NOT NULL DEFAULT 'isolated',
      brand_kit_slug TEXT NOT NULL DEFAULT '',
      playbook TEXT NOT NULL DEFAULT '',
      model_matrix_json TEXT NOT NULL DEFAULT '{}',
      blueprint_id TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
  `);
  initialized.add(db);
}

function mapProfile(r: Record<string, unknown>): SpaceProfile {
  let matrix: SpaceProfile['modelMatrix'] = {};
  try {
    matrix = JSON.parse(String(r.model_matrix_json ?? '{}'));
  } catch {
    matrix = {};
  }
  return {
    spaceId: String(r.space_id),
    name: String(r.name),
    accent: String(r.accent ?? '#7c5cfc'),
    tone: String(r.tone) === 'companion' ? 'companion' : 'engineering',
    autonomy: (['copilot', 'ask-external', 'autonomous'].includes(String(r.autonomy)) ? String(r.autonomy) : 'ask-external') as SpaceAutonomy,
    memoryScope: String(r.memory_scope) === 'shared' ? 'shared' : 'isolated',
    brandKitSlug: String(r.brand_kit_slug ?? ''),
    playbook: String(r.playbook ?? ''),
    modelMatrix: matrix,
    blueprintId: String(r.blueprint_id ?? ''),
    updatedAt: String(r.updated_at ?? ''),
  };
}

const slugOf = (s: string) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'custom-space';

export function listSpaceProfiles(app: AppContext): SpaceProfile[] {
  const db = app.store.db;
  ensureSpaceProfilesTable(db);
  return (db.prepare('SELECT * FROM space_profiles ORDER BY updated_at DESC').all() as Record<string, unknown>[]).map(mapProfile);
}

export function getSpaceProfile(app: AppContext, spaceId: string): SpaceProfile | undefined {
  const db = app.store.db;
  ensureSpaceProfilesTable(db);
  const row = db.prepare('SELECT * FROM space_profiles WHERE space_id = ?').get(slugOf(spaceId)) as Record<string, unknown> | undefined;
  return row ? mapProfile(row) : undefined;
}

/**
 * 9.0.3: Full teardown of a Space Blueprint — removes space_profiles, ops_tables/ops_rows,
 * associated brand kit, playbook markdown file, and resets activeSpace if it pointed here.
 */
export function deleteSpaceProfile(app: AppContext, spaceId: string): { deleted: boolean; spaceId: string; removedTables: number; removedBrandKit: boolean; removedPlaybook: boolean; resetActiveSpace: boolean } {
  const db = app.store.db;
  ensureSpaceProfilesTable(db);
  const sid = slugOf(spaceId);
  const cur = getSpaceProfile(app, sid);
  let removedTables = 0;
  try {
    const tbls = db.prepare('SELECT id FROM ops_tables WHERE space_id = ?').all(sid) as { id: number }[];
    for (const t of tbls) {
      try { db.prepare('DELETE FROM ops_rows WHERE table_id = ?').run(t.id); } catch { /* table may not exist */ }
    }
    removedTables = Number(db.prepare('DELETE FROM ops_tables WHERE space_id = ?').run(sid).changes ?? 0);
  } catch { /* ops_tables may not exist */ }
  let removedBrandKit = false;
  if (cur?.brandKitSlug) {
    try {
      removedBrandKit = Number(db.prepare('DELETE FROM company_brand_kits WHERE slug = ?').run(cur.brandKitSlug).changes ?? 0) > 0;
    } catch { /* company_brand_kits may not exist */ }
  }
  const deleted = Number(db.prepare('DELETE FROM space_profiles WHERE space_id = ?').run(sid).changes ?? 0) > 0;
  let removedPlaybook = false;
  try {
    const pb = join(app.dataDir ?? process.cwd(), 'playbooks', `${sid}.md`);
    if (existsSync(pb)) {
      unlinkSync(pb);
      removedPlaybook = true;
    }
  } catch { /* ignore fs errors */ }
  let resetActiveSpace = false;
  const curActive = (app.settings.get() as { activeSpace?: string }).activeSpace;
  if (curActive === sid) {
    app.settings.update({ activeSpace: 'personal' } as never);
    resetActiveSpace = true;
  }
  return { deleted, spaceId: sid, removedTables, removedBrandKit, removedPlaybook, resetActiveSpace };
}

export function saveSpaceProfile(app: AppContext, profile: Partial<SpaceProfile> & { spaceId: string }): SpaceProfile {
  const db = app.store.db;
  ensureSpaceProfilesTable(db);
  const sid = slugOf(profile.spaceId);
  const cur = getSpaceProfile(app, sid);
  const now = app.now().toISOString();
  const next: SpaceProfile = {
    spaceId: sid,
    name: String(profile.name ?? cur?.name ?? sid).trim().slice(0, 80) || sid,
    accent: String(profile.accent ?? cur?.accent ?? '#7c5cfc'),
    tone: profile.tone ?? cur?.tone ?? 'engineering',
    autonomy: profile.autonomy ?? cur?.autonomy ?? 'ask-external',
    memoryScope: profile.memoryScope ?? cur?.memoryScope ?? 'isolated',
    brandKitSlug: String(profile.brandKitSlug ?? cur?.brandKitSlug ?? ''),
    playbook: String(profile.playbook ?? cur?.playbook ?? '').slice(0, 8000),
    modelMatrix: profile.modelMatrix ?? cur?.modelMatrix ?? {},
    blueprintId: String(profile.blueprintId ?? cur?.blueprintId ?? ''),
    updatedAt: now,
  };
  db.prepare(`
    INSERT INTO space_profiles (space_id, name, accent, tone, autonomy, memory_scope, brand_kit_slug, playbook, model_matrix_json, blueprint_id, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(space_id) DO UPDATE SET
      name = excluded.name, accent = excluded.accent, tone = excluded.tone,
      autonomy = excluded.autonomy, memory_scope = excluded.memory_scope,
      brand_kit_slug = excluded.brand_kit_slug, playbook = excluded.playbook,
      model_matrix_json = excluded.model_matrix_json, blueprint_id = excluded.blueprint_id,
      updated_at = excluded.updated_at
  `).run(
    next.spaceId, next.name, next.accent, next.tone, next.autonomy, next.memoryScope,
    next.brandKitSlug, next.playbook, JSON.stringify(next.modelMatrix), next.blueprintId, next.updatedAt,
  );
  return next;
}

/** Active Space Profile based on settings.activeSpace (if one has been installed/configured). */
export function getActiveSpaceProfile(app: AppContext): SpaceProfile | undefined {
  const activeId = String((app.settings.get() as { activeSpace?: string }).activeSpace ?? '').trim();
  return activeId ? getSpaceProfile(app, activeId) : undefined;
}

/** Installs a built-in or custom BlueprintPack atomically into a dedicated Space. */
export function installBlueprint(
  app: AppContext,
  packOrId: string | BlueprintPack,
  opts: { activate?: boolean; allowUnsafe?: boolean } = {},
): BlueprintInstallResult {
  const pack: BlueprintPack | undefined =
    typeof packOrId === 'string'
      ? BUILTIN_BLUEPRINTS.find((b) => b.id === slugOf(packOrId) || b.name.toLowerCase() === packOrId.toLowerCase())
      : packOrId;
  if (!pack) throw new ToolError(`Blueprint "${String(packOrId)}" not found.`);

  // Run static security scan on untrusted/imported blueprint playbooks & HTML before installing
  if (typeof packOrId !== 'string' && !opts.allowUnsafe) {
    const scan = scanContentForRisks(`${pack.playbook}\n${pack.hostedForm?.html ?? ''}`);
    if (scan.risk === 'critical') {
      throw new ToolError(`Blueprint blocked by security scanner (${scan.risk}): ${scan.findings.map((f) => f.reason).join('; ')}`);
    }
  }

  const spaceId = slugOf(pack.id || pack.name);
  let brandKit: CompanyBrandKit | undefined;
  if (pack.brandKit) {
    brandKit = saveBrandKit(app, {
      slug: `${spaceId}-brand`,
      name: pack.brandKit.name,
      companyName: pack.brandKit.name,
      tagline: pack.brandKit.tagline,
      voice: pack.brandKit.voice,
      primaryHex: pack.brandKit.primaryHex,
      accentHex: pack.brandKit.accentHex,
      invoicePrefix: pack.brandKit.invoicePrefix,
      footerText: pack.brandKit.footerText,
      isDefault: opts.activate !== false,
    });
  }

  const tablesCreated: string[] = [];
  for (const t of pack.tables ?? []) {
    const created = createOpsTable(app, {
      name: t.name,
      spaceId,
      description: t.description,
      columns: t.columns,
    });
    tablesCreated.push(created.name);
  }

  let formUrl: string | undefined;
  if (pack.hostedForm) {
    const f = publishHostedForm(app, {
      title: pack.hostedForm.title,
      slug: pack.hostedForm.slug,
      html: pack.hostedForm.html,
      targetTable: pack.hostedForm.targetTable,
      eventKey: pack.hostedForm.eventKey,
    });
    formUrl = f.urlPath;
  }

  let folderWatchId: number | undefined;
  if (pack.folderWatch) {
    const fw = addFolderWatch(app, pack.folderWatch);
    folderWatchId = fw.id;
  }

  let taskFlowId: number | undefined;
  if (pack.starterTaskFlow) {
    const tf = createTaskFlow(app, {
      title: pack.starterTaskFlow.title,
      spaceId,
      steps: pack.starterTaskFlow.steps,
    });
    taskFlowId = tf.id;
  }

  const playbooksDir = join(app.dataDir, 'playbooks');
  mkdirSync(playbooksDir, { recursive: true });
  const playbookPath = join(playbooksDir, `${spaceId}.md`);
  writeFileSync(playbookPath, `${pack.playbook.trim()}\n`, 'utf8');

  const space = saveSpaceProfile(app, {
    spaceId,
    name: pack.name,
    accent: pack.accent || '#7c5cfc',
    tone: pack.tone || 'companion',
    autonomy: pack.autonomy || 'ask-external',
    memoryScope: pack.memoryScope || 'isolated',
    brandKitSlug: brandKit?.slug ?? '',
    playbook: pack.playbook,
    blueprintId: pack.id,
  });

  if (opts.activate !== false) {
    app.settings.update({ activeSpace: space.spaceId } as never);
  }

  return {
    space,
    ...(brandKit ? { brandKit } : {}),
    tablesCreated,
    ...(formUrl ? { formUrl } : {}),
    ...(folderWatchId !== undefined ? { folderWatchId } : {}),
    ...(taskFlowId !== undefined ? { taskFlowId } : {}),
    playbookPath,
  };
}

/**
 * Natural-Language Blueprint Architect:
 * Turns a plain-English business or workflow description into a complete, ready-to-run Space,
 * Brand Kit, typed Business Tables, optional Hosted Intake Form, Folder Watch, and SOP Playbook.
 */
export function architectBlueprintFromDescription(
  app: AppContext,
  description: string,
  opts: { name?: string; activate?: boolean } = {},
): BlueprintInstallResult {
  const text = String(description ?? '').trim();
  if (text.length < 8) throw new ToolError('Describe the business or workflow you want to build (at least a sentence).');

  const nameMatch = opts.name?.trim()
    || /(?:run my|for my|manage my|build a)\s+([a-z0-9 &/-]{3,38}?)(?:\s+(?:business|company|shop|agency|practice|studio|ops|workflow)|:|,|\.|$)/i.exec(text)?.[1]?.trim()
    || 'Custom Operations';
  const cleanName = nameMatch.replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 60);
  const id = slugOf(cleanName);

  const tables: BlueprintPack['tables'] = [];
  if (/client|customer|tenant|patient|contact|lead|prospect|crm/i.test(text)) {
    tables.push({
      name: 'Clients',
      description: `Clients and contacts for ${cleanName}`,
      columns: [
        { name: 'name', type: 'text', required: true },
        { name: 'email', type: 'email' },
        { name: 'phone', type: 'text' },
        { name: 'status', type: 'status' },
      ],
    });
  }
  if (/invoice|quote|estimate|billing|payment|unpaid|revenue/i.test(text)) {
    tables.push({
      name: 'Invoices',
      description: `Quotes and invoices for ${cleanName}`,
      columns: [
        { name: 'invoiceNo', type: 'text', required: true },
        { name: 'client', type: 'text' },
        { name: 'amount', type: 'currency' },
        { name: 'dueDate', type: 'date' },
        { name: 'status', type: 'status' },
      ],
    });
  }
  if (/ticket|job|dispatch|service call|repair|order|project|request|task/i.test(text)) {
    tables.push({
      name: 'Jobs',
      description: `Active jobs and service tickets for ${cleanName}`,
      columns: [
        { name: 'title', type: 'text', required: true },
        { name: 'client', type: 'text' },
        { name: 'scheduledDate', type: 'date' },
        { name: 'status', type: 'status' },
      ],
    });
  }
  if (!tables.length) {
    tables.push({
      name: 'Operations',
      description: `Core operational records for ${cleanName}`,
      columns: [
        { name: 'item', type: 'text', required: true },
        { name: 'owner', type: 'text' },
        { name: 'dueDate', type: 'date' },
        { name: 'status', type: 'status' },
      ],
    });
  }

  const wantsForm = /form|intake|booking|request|quote|lead/i.test(text);
  const wantsReceipts = /receipt|inbox|drop folder|pdf drop|expense/i.test(text);
  const isTech = /devops|server|code|software|engineering|homelab|it /i.test(text);
  const accent = isTech ? '#06b6d4' : '#2563eb';
  const prefix = `${cleanName.replace(/[^A-Z]/gi, '').slice(0, 3).toUpperCase() || 'OPS'}-`;

  const pack: BlueprintPack = {
    id,
    name: cleanName,
    category: 'Custom',
    description: text.slice(0, 220),
    accent,
    tone: isTech ? 'engineering' : 'companion',
    autonomy: 'ask-external',
    memoryScope: 'isolated',
    playbook: `# ${cleanName} Operations Playbook\n- Mission: ${text}\n- Always keep client and operational records updated in the Space Business Tables (${tables.map((t) => t.name).join(', ')}).\n- Apply the ${cleanName} Brand Kit automatically to every generated PDF, quote, invoice, and graphic.\n- Keep this Space's memory strictly isolated from personal chats.`,
    brandKit: {
      name: cleanName,
      tagline: `${cleanName} — powered by Noetrel`,
      voice: isTech ? 'crisp, technical, reliable' : 'professional, warm, proactive',
      primaryHex: '#0f172a',
      accentHex: accent,
      invoicePrefix: prefix,
      footerText: 'Net 30 · Thank you for your business',
    },
    tables,
    ...(wantsForm
      ? {
          hostedForm: {
            title: `${cleanName} Request Form`,
            slug: `${id}-intake`,
            targetTable: tables[0]!.name.toLowerCase(),
            eventKey: `${id}:intake`,
            html: INTAKE_FORM_HTML(`${cleanName} Request Form`, accent),
          },
        }
      : {}),
    ...(wantsReceipts
      ? {
          folderWatch: {
            name: `${cleanName} Document Drop`,
            folder: `inbox/${id}`,
            extensions: ['.pdf', '.csv', '.png', '.jpg'],
            targetTable: tables[tables.length - 1]!.name.toLowerCase(),
            eventKey: `${id}:file-dropped`,
          },
        }
      : {}),
  };

  return installBlueprint(app, pack, { activate: opts.activate !== false, allowUnsafe: true });
}

/** Exports an installed Space Profile + Brand Kit as a portable `.noetrel-pack.json` object. */
export function exportBlueprintPack(app: AppContext, spaceId: string): Record<string, unknown> {
  const profile = getSpaceProfile(app, spaceId);
  if (!profile) throw new ToolError(`Space profile "${spaceId}" not found.`);
  const kit = profile.brandKitSlug ? getBrandKit(app, profile.brandKitSlug) : undefined;
  return {
    format: 'noetrel-pack-v1',
    id: profile.spaceId,
    name: profile.name,
    accent: profile.accent,
    tone: profile.tone,
    autonomy: profile.autonomy,
    memoryScope: profile.memoryScope,
    playbook: profile.playbook,
    ...(kit
      ? {
          brandKit: {
            name: kit.name,
            tagline: kit.tagline,
            voice: kit.voice,
            primaryHex: kit.primaryHex,
            accentHex: kit.accentHex,
            invoicePrefix: kit.invoicePrefix,
            footerText: kit.footerText,
          },
        }
      : {}),
  };
}

/** Agent tool to list/install vertical Blueprint Packs, architect custom workspaces from English, or tune/delete Space isolation. */
export function createBlueprintTool(getApp: () => AppContext): Tool {
  return {
    changes: (args) => ['install', 'architect', 'set_space_policy', 'delete'].includes(String(args.action)),
    // 9.0.3: Always require owner approval before creating, modifying, or deleting a Space Blueprint
    // so casual Discord/chat remarks never silently hijack activeSpace or scaffold an unwanted agent.
    defaultPermission: 'ask',
    spec: {
      name: 'blueprint',
      description:
        'Transform Noetrel into any specialized vertical use case in 1 click or 1 sentence. List built-in Blueprint Packs ("list"), install a pack ("install"), scaffold a complete custom workspace/tables/Brand Kit/form from a plain-English business description ("architect"), update per-Space isolation/autonomy ("set_space_policy"), cleanly tear down a Space Blueprint and all its tables/Brand Kit/playbook ("delete"), or export a portable pack ("export").',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'install', 'architect', 'set_space_policy', 'delete', 'export'] },
          blueprintId: { type: 'string', description: 'Built-in Blueprint ID (e.g. "consulting-ops", "software-agency", "real-estate", "homelab-sre").' },
          description: { type: 'string', description: 'Plain-English business/workflow description for action="architect".' },
          name: { type: 'string' },
          spaceId: { type: 'string' },
          autonomy: { type: 'string', enum: ['copilot', 'ask-external', 'autonomous'] },
          memoryScope: { type: 'string', enum: ['isolated', 'shared'] },
          playbook: { type: 'string' },
          activate: { type: 'boolean' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `blueprint ${String(a.action ?? '')}${a.blueprintId || a.name || a.spaceId ? ` (${String(a.blueprintId ?? a.name ?? a.spaceId)})` : ''}`,
    run: async (args) => {
      const app = getApp();
      const action = String(args.action ?? '');
      if (action === 'list') {
        const installed = listSpaceProfiles(app);
        const built = BUILTIN_BLUEPRINTS.map((b) => `- [${b.id}] ${b.name} (${b.category}) — ${b.description}`).join('\n');
        const instStr = installed.length
          ? `\n\nInstalled Space Profiles:\n${installed.map((s) => `- ${s.spaceId}: ${s.name} (autonomy=${s.autonomy}, memory=${s.memoryScope})`).join('\n')}`
          : '';
        return `Built-in Vertical Blueprint Packs:\n${built}${instStr}`;
      }
      if (action === 'install') {
        const res = installBlueprint(app, String(args.blueprintId ?? ''), { activate: args.activate !== false });
        return `Installed Blueprint "${res.space.name}" (space=${res.space.spaceId}, memory=${res.space.memoryScope}, autonomy=${res.space.autonomy}). Tables: ${res.tablesCreated.join(', ') || 'none'}.${res.formUrl ? ` Live Form: ${res.formUrl}.` : ''} Playbook saved to ${res.playbookPath}.`;
      }
      if (action === 'architect') {
        const res = architectBlueprintFromDescription(app, String(args.description ?? ''), {
          name: args.name ? String(args.name) : undefined,
          activate: args.activate !== false,
        });
        return `Architected & installed custom Space "${res.space.name}" (${res.space.spaceId}) with Brand Kit, ${res.tablesCreated.length} table(s) (${res.tablesCreated.join(', ')}), SOP playbook${res.formUrl ? `, and Live Form at ${res.formUrl}` : ''}.`;
      }
      if (action === 'set_space_policy') {
        const sid = String(args.spaceId ?? '').trim();
        if (!sid) throw new ToolError('Provide `spaceId`.');
        const p = saveSpaceProfile(app, {
          spaceId: sid,
          ...(args.name ? { name: String(args.name) } : {}),
          ...(args.autonomy ? { autonomy: args.autonomy as SpaceAutonomy } : {}),
          ...(args.memoryScope ? { memoryScope: args.memoryScope as SpaceMemoryScope } : {}),
          ...(args.playbook !== undefined ? { playbook: String(args.playbook) } : {}),
        });
        return `Updated Space "${p.name}" (${p.spaceId}): autonomy=${p.autonomy}, memoryScope=${p.memoryScope}.`;
      }
      if (action === 'delete') {
        const sid = String(args.spaceId ?? args.name ?? '').trim();
        if (!sid) throw new ToolError('Provide `spaceId` to delete.');
        const res = deleteSpaceProfile(app, sid);
        if (!res.deleted && !res.removedTables && !res.removedPlaybook && !res.resetActiveSpace) {
          return `No Space Blueprint found for "${res.spaceId}".`;
        }
        return `Deleted Space Blueprint "${res.spaceId}" (tables removed: ${res.removedTables}, brand kit removed: ${res.removedBrandKit}, playbook removed: ${res.removedPlaybook}, activeSpace reset: ${res.resetActiveSpace}).`;
      }
      if (action === 'export') {
        return JSON.stringify(exportBlueprintPack(app, String(args.spaceId ?? '')), null, 2);
      }
      throw new ToolError(`Unknown blueprint action: ${action}`);
    },
  };
}
