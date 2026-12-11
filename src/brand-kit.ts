// 5.3.0 Phase A: Company & Project Brand Kits.
// Stores reusable company/business identities (logo, palette, typography, address, contact,
// invoice prefix, legal footer, saved signature, brand voice) in SQLite and automatically
// injects the active Brand Kit into make_document (PDFs, HTML forms, Word, Slides) and image_make.
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './chat.ts';
import { ToolError, type Tool } from './tools/types.ts';

export interface CompanyBrandKit {
  id: number;
  slug: string;
  name: string;
  companyName: string;
  tagline: string;
  voice: string;
  primaryHex: string;
  accentHex: string;
  surfaceHex: string;
  fontHeading: string;
  fontBody: string;
  address: string;
  phone: string;
  email: string;
  website: string;
  invoicePrefix: string;
  footerText: string;
  logoLibraryId: number | null;
  signatureLibraryId: number | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

const initialized = new WeakSet<DatabaseSync>();

export function ensureBrandKitTable(db: DatabaseSync): void {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS company_brand_kits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      company_name TEXT NOT NULL DEFAULT '',
      tagline TEXT NOT NULL DEFAULT '',
      voice TEXT NOT NULL DEFAULT '',
      primary_hex TEXT NOT NULL DEFAULT '#0f172a',
      accent_hex TEXT NOT NULL DEFAULT '#2563eb',
      surface_hex TEXT NOT NULL DEFAULT '#f8fafc',
      font_heading TEXT NOT NULL DEFAULT 'Inter, system-ui, sans-serif',
      font_body TEXT NOT NULL DEFAULT 'Inter, system-ui, sans-serif',
      address TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      website TEXT NOT NULL DEFAULT '',
      invoice_prefix TEXT NOT NULL DEFAULT 'INV-',
      footer_text TEXT NOT NULL DEFAULT '',
      logo_library_id INTEGER,
      signature_library_id INTEGER,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  initialized.add(db);
}

const cleanText = (v: unknown, max = 160): string =>
  String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

const cleanHex = (v: unknown, fallback: string): string => {
  const s = String(v ?? '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toLowerCase();
  if (/^[0-9a-fA-F]{6}$/.test(s)) return `#${s.toLowerCase()}`;
  return fallback;
};

const slugOf = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'brand';

function mapRow(r: Record<string, unknown>): CompanyBrandKit {
  return {
    id: Number(r.id),
    slug: String(r.slug),
    name: String(r.name),
    companyName: String(r.company_name ?? ''),
    tagline: String(r.tagline ?? ''),
    voice: String(r.voice ?? ''),
    primaryHex: String(r.primary_hex ?? '#0f172a'),
    accentHex: String(r.accent_hex ?? '#2563eb'),
    surfaceHex: String(r.surface_hex ?? '#f8fafc'),
    fontHeading: String(r.font_heading ?? 'Inter, system-ui, sans-serif'),
    fontBody: String(r.font_body ?? 'Inter, system-ui, sans-serif'),
    address: String(r.address ?? ''),
    phone: String(r.phone ?? ''),
    email: String(r.email ?? ''),
    website: String(r.website ?? ''),
    invoicePrefix: String(r.invoice_prefix ?? 'INV-'),
    footerText: String(r.footer_text ?? ''),
    logoLibraryId: r.logo_library_id !== null && r.logo_library_id !== undefined ? Number(r.logo_library_id) : null,
    signatureLibraryId: r.signature_library_id !== null && r.signature_library_id !== undefined ? Number(r.signature_library_id) : null,
    isDefault: Number(r.is_default ?? 0) === 1,
    createdAt: String(r.created_at ?? ''),
    updatedAt: String(r.updated_at ?? ''),
  };
}

export function listBrandKits(app: AppContext): CompanyBrandKit[] {
  const db = app.store.db;
  ensureBrandKitTable(db);
  const rows = db.prepare('SELECT * FROM company_brand_kits ORDER BY is_default DESC, updated_at DESC, id DESC').all() as Record<string, unknown>[];
  return rows.map(mapRow);
}

export function getBrandKit(app: AppContext, idOrSlug?: string | number | null): CompanyBrandKit | undefined {
  const db = app.store.db;
  ensureBrandKitTable(db);
  if (idOrSlug === undefined || idOrSlug === null || String(idOrSlug).trim() === '') {
    return getDefaultBrandKit(app);
  }
  const raw = String(idOrSlug).trim();
  if (/^\d+$/.test(raw)) {
    const row = db.prepare('SELECT * FROM company_brand_kits WHERE id = ?').get(Number(raw)) as Record<string, unknown> | undefined;
    if (row) return mapRow(row);
  }
  const bySlug = db.prepare('SELECT * FROM company_brand_kits WHERE slug = ? OR lower(name) = lower(?) LIMIT 1').get(slugOf(raw), raw) as Record<string, unknown> | undefined;
  return bySlug ? mapRow(bySlug) : undefined;
}

export function getDefaultBrandKit(app: AppContext): CompanyBrandKit | undefined {
  const db = app.store.db;
  ensureBrandKitTable(db);
  const row = db.prepare('SELECT * FROM company_brand_kits ORDER BY is_default DESC, updated_at DESC, id DESC LIMIT 1').get() as Record<string, unknown> | undefined;
  return row ? mapRow(row) : undefined;
}

export function saveBrandKit(
  app: AppContext,
  patch: Partial<Omit<CompanyBrandKit, 'id' | 'createdAt' | 'updatedAt'>> & { id?: number; name?: string },
): CompanyBrandKit {
  const db = app.store.db;
  ensureBrandKitTable(db);
  const now = app.now().toISOString();

  const existing = patch.id
    ? getBrandKit(app, patch.id)
    : patch.slug
      ? getBrandKit(app, patch.slug)
      : patch.name
        ? getBrandKit(app, patch.name)
        : undefined;

  const name = cleanText(patch.name ?? existing?.name ?? patch.companyName ?? 'Company Brand', 80) || 'Company Brand';
  const slug = existing?.slug || slugOf(patch.slug || name);
  const countRow = db.prepare('SELECT COUNT(*) AS n FROM company_brand_kits').get() as { n: number };
  const makeDefault = patch.isDefault === true || (!existing && Number(countRow.n) === 0);

  if (makeDefault) {
    db.prepare('UPDATE company_brand_kits SET is_default = 0').run();
  }

  const companyName = cleanText(patch.companyName ?? existing?.companyName ?? name, 120);
  const tagline = cleanText(patch.tagline ?? existing?.tagline ?? '', 180);
  const voice = cleanText(patch.voice ?? existing?.voice ?? '', 200);
  const primaryHex = cleanHex(patch.primaryHex ?? existing?.primaryHex, '#0f172a');
  const accentHex = cleanHex(patch.accentHex ?? existing?.accentHex, '#2563eb');
  const surfaceHex = cleanHex(patch.surfaceHex ?? existing?.surfaceHex, '#f8fafc');
  const fontHeading = cleanText(patch.fontHeading ?? existing?.fontHeading ?? 'Inter, system-ui, sans-serif', 100);
  const fontBody = cleanText(patch.fontBody ?? existing?.fontBody ?? 'Inter, system-ui, sans-serif', 100);
  const address = cleanText(patch.address ?? existing?.address ?? '', 200);
  const phone = cleanText(patch.phone ?? existing?.phone ?? '', 60);
  const email = cleanText(patch.email ?? existing?.email ?? '', 120);
  const website = cleanText(patch.website ?? existing?.website ?? '', 140);
  const invoicePrefix = cleanText(patch.invoicePrefix ?? existing?.invoicePrefix ?? 'INV-', 24) || 'INV-';
  const footerText = cleanText(patch.footerText ?? existing?.footerText ?? '', 240);
  const logoLibraryId = patch.logoLibraryId !== undefined ? (patch.logoLibraryId ? Number(patch.logoLibraryId) : null) : (existing?.logoLibraryId ?? null);
  const signatureLibraryId = patch.signatureLibraryId !== undefined ? (patch.signatureLibraryId ? Number(patch.signatureLibraryId) : null) : (existing?.signatureLibraryId ?? null);
  const isDefaultInt = makeDefault ? 1 : existing?.isDefault ? 1 : 0;

  if (existing) {
    db.prepare(`
      UPDATE company_brand_kits SET
        name = ?, company_name = ?, tagline = ?, voice = ?,
        primary_hex = ?, accent_hex = ?, surface_hex = ?,
        font_heading = ?, font_body = ?, address = ?, phone = ?, email = ?, website = ?,
        invoice_prefix = ?, footer_text = ?, logo_library_id = ?, signature_library_id = ?,
        is_default = ?, updated_at = ?
      WHERE id = ?
    `).run(
      name, companyName, tagline, voice,
      primaryHex, accentHex, surfaceHex,
      fontHeading, fontBody, address, phone, email, website,
      invoicePrefix, footerText, logoLibraryId, signatureLibraryId,
      isDefaultInt, now, existing.id,
    );
    return getBrandKit(app, existing.id)!;
  }

  let finalSlug = slug;
  let suffix = 2;
  while (db.prepare('SELECT 1 FROM company_brand_kits WHERE slug = ?').get(finalSlug)) {
    finalSlug = `${slug.slice(0, 42)}-${suffix++}`;
  }

  const res = db.prepare(`
    INSERT INTO company_brand_kits (
      slug, name, company_name, tagline, voice,
      primary_hex, accent_hex, surface_hex,
      font_heading, font_body, address, phone, email, website,
      invoice_prefix, footer_text, logo_library_id, signature_library_id,
      is_default, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    finalSlug, name, companyName, tagline, voice,
    primaryHex, accentHex, surfaceHex,
    fontHeading, fontBody, address, phone, email, website,
    invoicePrefix, footerText, logoLibraryId, signatureLibraryId,
    isDefaultInt, now, now,
  );
  return getBrandKit(app, Number(res.lastInsertRowid))!;
}

export function setDefaultBrandKit(app: AppContext, idOrSlug: string | number): CompanyBrandKit | undefined {
  const found = getBrandKit(app, idOrSlug);
  if (!found) return undefined;
  const db = app.store.db;
  db.prepare('UPDATE company_brand_kits SET is_default = 0').run();
  db.prepare('UPDATE company_brand_kits SET is_default = 1, updated_at = ? WHERE id = ?').run(app.now().toISOString(), found.id);
  return getBrandKit(app, found.id);
}

export function deleteBrandKit(app: AppContext, idOrSlug: string | number): boolean {
  const found = getBrandKit(app, idOrSlug);
  if (!found) return false;
  const db = app.store.db;
  db.prepare('DELETE FROM company_brand_kits WHERE id = ?').run(found.id);
  if (found.isDefault) {
    const next = db.prepare('SELECT id FROM company_brand_kits ORDER BY updated_at DESC LIMIT 1').get() as { id: number } | undefined;
    if (next) db.prepare('UPDATE company_brand_kits SET is_default = 1 WHERE id = ?').run(next.id);
  }
  return true;
}

/** Concise CSS variables block injected into generated HTML forms and Studio HTML→PDF documents. */
export function brandKitCssBlock(kit: CompanyBrandKit): string {
  return `<style data-noetrel-brand-kit="${kit.slug}">:root{--brand-primary:${kit.primaryHex};--brand-accent:${kit.accentHex};--brand-surface:${kit.surfaceHex};--brand-font-heading:${kit.fontHeading};--brand-font-body:${kit.fontBody};}</style>`;
}

/** Injects Brand Kit CSS tokens cleanly into an HTML page without overriding custom inline rules. */
export function injectBrandKitIntoHtml(html: string, kit: CompanyBrandKit | undefined): string {
  if (!kit || html.includes('data-noetrel-brand-kit=')) return html;
  const css = brandKitCssBlock(kit);
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${css}</head>`);
  return html;
}

/** Concise silent prompt line injected into business/form/PDF/visual turns when a Brand Kit is configured. */
export function brandKitPromptLine(kit: CompanyBrandKit): string {
  const contact = [kit.address, kit.phone, kit.email, kit.website].filter(Boolean).join(' · ');
  const parts = [
    `Brand: ${kit.companyName || kit.name}${kit.tagline ? ` — "${kit.tagline}"` : ''}`,
    `Palette: primary ${kit.primaryHex}, accent ${kit.accentHex}, surface ${kit.surfaceHex}`,
    `Fonts: heading "${kit.fontHeading}", body "${kit.fontBody}"`,
  ];
  if (kit.voice) parts.push(`Voice: ${kit.voice}`);
  if (contact) parts.push(`Contact: ${contact}`);
  if (kit.invoicePrefix) parts.push(`Invoice prefix: ${kit.invoicePrefix}`);
  if (kit.footerText) parts.push(`Footer: ${kit.footerText}`);
  return `[Active Company Brand Kit (apply these exact colors, typography, company details, and voice automatically to documents, forms, PDFs, slides, and branded graphics unless asked otherwise): ${parts.join(' | ')}]`;
}

/** Agent tool allowing natural-language creation, inspection, and switching of Company Brand Kits. */
export function createBrandKitTool(getApp: () => AppContext): Tool {
  return {
    defaultPermission: 'auto',
    spec: {
      name: 'brand_kit',
      description:
        'Manage Company Brand Kits (company name, tagline, primary/accent/surface hex colors, fonts, address, phone, email, website, invoice prefix, legal footer, brand voice, logo/signature library IDs). The active default Brand Kit is automatically applied to generated PDFs, HTML forms, invoices, slides, and branded graphics.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'save', 'set_default', 'delete'] },
          id: { type: 'string', description: 'Brand kit id, slug, or name (for get/set_default/delete/update).' },
          name: { type: 'string', description: 'Short label for this Brand Kit (e.g. "Backstage Coding").' },
          companyName: { type: 'string', description: 'Full legal or display business name.' },
          tagline: { type: 'string' },
          voice: { type: 'string', description: 'Brand tone/voice (e.g. "crisp, confident, modern engineering").' },
          primaryHex: { type: 'string', description: 'Primary hex color, e.g. "#0f172a".' },
          accentHex: { type: 'string', description: 'Accent hex color, e.g. "#06b6d4".' },
          surfaceHex: { type: 'string', description: 'Light surface/background hex color, e.g. "#f8fafc".' },
          fontHeading: { type: 'string' },
          fontBody: { type: 'string' },
          address: { type: 'string' },
          phone: { type: 'string' },
          email: { type: 'string' },
          website: { type: 'string' },
          invoicePrefix: { type: 'string', description: 'Invoice/quote prefix, e.g. "BC-".' },
          footerText: { type: 'string', description: 'Standard legal or payment footer, e.g. "Net 30 · Thank you for your business".' },
          logoLibraryId: { type: 'integer' },
          signatureLibraryId: { type: 'integer' },
          isDefault: { type: 'boolean' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `brand_kit ${String(a.action ?? 'list')}${a.name ? ` (${String(a.name)})` : ''}`,
    run: async (args) => {
      const app = getApp();
      const action = String(args.action ?? 'list');
      if (action === 'list') {
        const kits = listBrandKits(app);
        if (!kits.length) return 'No Company Brand Kits saved yet. Use action "save" with name, colors, and contact details to create one.';
        return kits
          .map((k) => `- [#${k.id} ${k.slug}] ${k.name}${k.isDefault ? ' (DEFAULT)' : ''} · ${k.primaryHex}/${k.accentHex} · ${k.companyName || k.name}${k.email ? ` · ${k.email}` : ''}`)
          .join('\n');
      }
      if (action === 'get') {
        const k = getBrandKit(app, args.id ? String(args.id) : undefined);
        if (!k) return 'No matching Brand Kit found.';
        return JSON.stringify(k, null, 2);
      }
      if (action === 'save') {
        const saved = saveBrandKit(app, {
          ...(args.id && /^\d+$/.test(String(args.id)) ? { id: Number(args.id) } : {}),
          ...(args.id && !/^\d+$/.test(String(args.id)) ? { slug: String(args.id) } : {}),
          ...(args.name !== undefined ? { name: String(args.name) } : {}),
          ...(args.companyName !== undefined ? { companyName: String(args.companyName) } : {}),
          ...(args.tagline !== undefined ? { tagline: String(args.tagline) } : {}),
          ...(args.voice !== undefined ? { voice: String(args.voice) } : {}),
          ...(args.primaryHex !== undefined ? { primaryHex: String(args.primaryHex) } : {}),
          ...(args.accentHex !== undefined ? { accentHex: String(args.accentHex) } : {}),
          ...(args.surfaceHex !== undefined ? { surfaceHex: String(args.surfaceHex) } : {}),
          ...(args.fontHeading !== undefined ? { fontHeading: String(args.fontHeading) } : {}),
          ...(args.fontBody !== undefined ? { fontBody: String(args.fontBody) } : {}),
          ...(args.address !== undefined ? { address: String(args.address) } : {}),
          ...(args.phone !== undefined ? { phone: String(args.phone) } : {}),
          ...(args.email !== undefined ? { email: String(args.email) } : {}),
          ...(args.website !== undefined ? { website: String(args.website) } : {}),
          ...(args.invoicePrefix !== undefined ? { invoicePrefix: String(args.invoicePrefix) } : {}),
          ...(args.footerText !== undefined ? { footerText: String(args.footerText) } : {}),
          ...(args.logoLibraryId !== undefined ? { logoLibraryId: Number(args.logoLibraryId) } : {}),
          ...(args.signatureLibraryId !== undefined ? { signatureLibraryId: Number(args.signatureLibraryId) } : {}),
          ...(args.isDefault !== undefined ? { isDefault: Boolean(args.isDefault) } : {}),
        });
        return `Saved Brand Kit #${saved.id} "${saved.name}" (${saved.slug})${saved.isDefault ? ' [DEFAULT]' : ''} — palette ${saved.primaryHex} / ${saved.accentHex}, invoice prefix ${saved.invoicePrefix}. It will now auto-apply to documents, forms, PDFs, and branded graphics.`;
      }
      if (action === 'set_default') {
        const id = String(args.id ?? args.name ?? '').trim();
        if (!id) throw new ToolError('Pass id or name of the Brand Kit to set as default.');
        const k = setDefaultBrandKit(app, id);
        if (!k) throw new ToolError(`Brand Kit "${id}" not found.`);
        return `Brand Kit "${k.name}" (#${k.id}) is now the default active Brand Kit.`;
      }
      if (action === 'delete') {
        const id = String(args.id ?? args.name ?? '').trim();
        if (!id) throw new ToolError('Pass id or name of the Brand Kit to delete.');
        if (!deleteBrandKit(app, id)) throw new ToolError(`Brand Kit "${id}" not found.`);
        return `Deleted Brand Kit "${id}".`;
      }
      throw new ToolError(`Unknown brand_kit action: ${action}`);
    },
  };
}
