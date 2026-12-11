// make_document (docs/DOCUMENTS.md): makes the file, keeps it, and remembers how it was made.
// Every document she makes is saved in her Library (so it can be found, read and shared like any
// other) and recorded in `made_docs` with the Markdown or sheets it came from, so \"Make changes\"
// makes a new version from it and the old versions stay. Each household member has their own data
// folder, so their documents, Library and versions are theirs alone.
import type { DatabaseSync } from 'node:sqlite';
import { readFileSync, statSync } from 'node:fs';
import type { AppContext } from '../chat.ts';
import { makeDocx } from './docx.ts';
import { makeHtml, previewHtml } from './html.ts';
import { measure } from './images.ts';
import { lettersPdfCantShow, makePdf } from './pdf.ts';
import { buildFillablePdf, renderHtmlToPdf, type FillableFieldSpec } from './studio-pdf.ts';
import { getDefaultBrandKit, injectBrandKitIntoHtml } from '../brand-kit.ts';
import { makePptx } from './pptx.ts';
import { cleanSpec, DocError, type DocFormat, type DocSpec, fileName, type ImageLookup, isHtmlPage, LIMITS, MIME, type Picture } from './spec.ts';
import { makeCsv, makeXlsx } from './xlsx.ts';
import { defineSchema, ensureSchema } from '../db-schema.ts';
import { enf } from '../i18n.ts';
import { brandForConversation, brandTheme } from '../imaging/brand.ts';
import { creationsFor } from '../creating/creations.ts';

export const MAX_PICTURE_BYTES = 8 * 1024 * 1024;

/** The file's bytes for a spec. */
export function renderDocument(spec: DocSpec, image: ImageLookup): Buffer {
  switch (spec.format) {
    case 'docx':
      return makeDocx(spec, image);
    case 'pdf':
      return makePdf(spec, image);
    case 'xlsx':
      return makeXlsx(spec);
    case 'pptx':
      return makePptx(spec, image);
    case 'csv':
      return makeCsv(spec);
    case 'html':
      // T90: a whole page she wrote is kept exactly (it only ever runs in the sandboxed viewer).
      return Buffer.from(spec.rawHtml ? spec.content : makeHtml(spec, image), 'utf8');
    case 'md':
      return Buffer.from(spec.content.endsWith('\n') ? spec.content : `${spec.content}\n`, 'utf8');
  }
}

/** Pictures from this space's own uploads and Library only (never a web address). */
export function imagesOf(app: AppContext): ImageLookup {
  const cache = new Map<string, Picture | undefined>();
  return (ref) => {
    if (cache.has(ref)) return cache.get(ref);
    let p: Picture | undefined;
    try {
      let bytes: Buffer | undefined;
      if (ref.startsWith('upload:')) {
        const u = app.uploads?.get(ref.slice(7));
        if (u && statSync(u.path).size <= MAX_PICTURE_BYTES) bytes = readFileSync(u.path);
      } else if (ref.startsWith('library:')) {
        const doc = app.library?.get(Number(ref.slice(8)));
        if (doc && doc.size <= MAX_PICTURE_BYTES) bytes = app.library!.file(doc);
      }
      p = bytes ? measure(bytes) : undefined;
    } catch {
      p = undefined;
    }
    cache.set(ref, p);
    return p;
  };
}

export interface MadeDoc {
  id: number;
  /** The first version's id (all versions of one document share it). */
  family: number;
  version: number;
  format: DocFormat;
  title: string;
  name: string;
  bytes: number;
  libraryId: number | null;
  conversationId: string | null;
  createdAt: string;
  spec: DocSpec;
}

type Row = Record<string, unknown>;
const toMade = (r: Row): MadeDoc => ({
  id: Number(r.id),
  family: Number(r.family),
  version: Number(r.version),
  format: String(r.format) as DocFormat,
  title: String(r.title),
  name: String(r.name),
  bytes: Number(r.bytes),
  libraryId: r.library_id == null ? null : Number(r.library_id),
  conversationId: r.conversation_id == null ? null : String(r.conversation_id),
  createdAt: String(r.created_at),
  spec: JSON.parse(String(r.spec)) as DocSpec,
});

/** D1: made documents (versioned: src/db-schema.ts). */
export const MADE_DOCS_SCHEMA = defineSchema('documents-make', 1, (db) => {
  db.exec(`CREATE TABLE IF NOT EXISTS made_docs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, family INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1,
      format TEXT NOT NULL, title TEXT NOT NULL, name TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, spec TEXT NOT NULL,
      library_id INTEGER, conversation_id TEXT, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS made_docs_family ON made_docs(family, version);`);
});

export class MadeDocs {
  readonly #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, MADE_DOCS_SCHEMA);
  }
  add(m: Omit<MadeDoc, 'id' | 'family'> & { family?: number }): MadeDoc {
    const r = this.#db
      .prepare('INSERT INTO made_docs (family, version, format, title, name, bytes, spec, library_id, conversation_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(m.family ?? 0, m.version, m.format, m.title, m.name, m.bytes, JSON.stringify(m.spec), m.libraryId, m.conversationId, m.createdAt);
    const id = Number(r.lastInsertRowid);
    if (!m.family) this.#db.prepare('UPDATE made_docs SET family = ? WHERE id = ?').run(id, id);
    return this.get(id)!;
  }
  get(id: number): MadeDoc | undefined {
    if (!Number.isInteger(id) || id <= 0) return undefined;
    const r = this.#db.prepare('SELECT * FROM made_docs WHERE id = ?').get(id) as Row | undefined;
    return r ? toMade(r) : undefined;
  }
  versions(family: number): MadeDoc[] {
    return (this.#db.prepare('SELECT * FROM made_docs WHERE family = ? ORDER BY version').all(family) as Row[]).map(toMade);
  }
  /** U3.19: the newest version of each made document, newest first (Ask about anything). */
  recent(limit = 200): MadeDoc[] {
    return (this.#db.prepare('SELECT * FROM made_docs WHERE id IN (SELECT MAX(id) FROM made_docs GROUP BY family) ORDER BY id DESC LIMIT ?').all(limit) as Row[]).map(toMade);
  }
  /** S7: the made document whose file is this Library document (its newest version). */
  byLibrary(libraryId: number): MadeDoc | undefined {
    const r = this.#db.prepare('SELECT * FROM made_docs WHERE library_id = ? ORDER BY id DESC LIMIT 1').get(libraryId) as Row | undefined;
    return r ? toMade(r) : undefined;
  }
  /** Forget the record of a library document that was deleted (the file itself is the Library's). */
  forgetLibrary(libraryId: number): void {
    this.#db.prepare('UPDATE made_docs SET library_id = NULL WHERE library_id = ?').run(libraryId);
  }
}

const stores = new WeakMap<DatabaseSync, MadeDocs>();
/** This space's record of made documents (in its own database). */
export function madeDocs(app: AppContext): MadeDocs {
  const db = app.store.db;
  let s = stores.get(db);
  if (!s) stores.set(db, (s = new MadeDocs(db)));
  return s;
}

export const FORMAT_LABEL: Record<DocFormat, string> = { docx: 'Word document', pdf: 'PDF', xlsx: 'Excel spreadsheet', pptx: 'PowerPoint presentation', md: 'Markdown file', csv: 'CSV file', html: 'web page' };

/**
 * Makes a document (or a new version of one) and keeps it. Throws a DocError the model can act on.
 * `basedOn`: the document it changes (same format and title unless given).
 */
export function makeDocument(app: AppContext, args: Record<string, unknown>, o: { conversationId?: string; keep?: boolean } = {}): { made: MadeDoc; data: Buffer; mime: string } {
  const store = madeDocs(app);
  const baseId = Number(args.basedOn);
  const base = args.basedOn !== undefined && args.basedOn !== null && args.basedOn !== '' ? store.get(baseId) : undefined;
  if (args.basedOn !== undefined && args.basedOn !== null && args.basedOn !== '' && !base) throw new DocError(enf('There is no document #{basedOn} here.', { basedOn: String(args.basedOn) }));
  if (base?.spec.filled) throw new DocError(enf('Document #{id} is the person\'s own form, filled in with fill_document; remaking it here would lose its layout. To change it, call fill_document again on the original form "{fromName}" with all the values (the corrected ones too).', { id: base.id, fromName: base.spec.filled.fromName }));
  if (base?.spec.edited) throw new DocError(`Document #${base.id} is a Word file kept exactly as it is (${base.spec.edited.kind === 'sign' ? 'made ready to sign' : 'filled from a template or revised with tracked changes'}); remaking it here would lose its own formatting. Change it with doc_revise (tracked changes), or doc_to_sign for the PDF.`);
  // 5.2.0: Native Fillable AcroForm PDF 1.7 when `fields` array is provided with format "pdf".
  const rawFields = Array.isArray(args.fields) ? (args.fields as Record<string, unknown>[]) : [];
  if (args.format === 'pdf' && rawFields.length > 0) {
    const title = String(args.title ?? base?.title ?? 'Fillable Form').trim().slice(0, LIMITS.titleChars) || 'Fillable Form';
    const fields: FillableFieldSpec[] = rawFields
      .slice(0, 80)
      .map((f, idx) => {
        const rawType = String(f?.type ?? 'text').toLowerCase();
        const type: FillableFieldSpec['type'] =
          rawType === 'multiline' || rawType === 'textarea'
            ? 'multiline'
            : rawType === 'checkbox' || rawType === 'check' || rawType === 'boolean'
              ? 'checkbox'
              : rawType === 'date'
                ? 'date'
                : rawType === 'signature' || rawType === 'sign'
                  ? 'signature'
                  : 'text';
        const label = String(f?.label ?? f?.name ?? `Field ${idx + 1}`).trim().slice(0, 120);
        const name = String(f?.name ?? label).trim().slice(0, 60) || `field_${idx + 1}`;
        return {
          name,
          label,
          type,
          ...(typeof f?.section === 'string' && f.section.trim() ? { section: f.section.trim().slice(0, 80) } : {}),
          ...(f?.required === true ? { required: true } : {}),
          ...(f?.defaultValue !== undefined ? { defaultValue: typeof f.defaultValue === 'boolean' ? f.defaultValue : String(f.defaultValue).slice(0, 200) } : {}),
        };
      })
      .filter((f) => Boolean(f.label));
    if (!fields.length) throw new DocError('Provide at least one valid field in fields for a fillable PDF form.');
    const companyKit = getDefaultBrandKit(app);
    const subtitle = typeof args.content === 'string' && args.content.trim()
      ? args.content.replace(/[#*_`>\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 110)
      : companyKit
        ? [companyKit.companyName || companyKit.name, companyKit.tagline].filter(Boolean).join(' — ').slice(0, 110) || undefined
        : undefined;
    const brand = base?.spec.brand ?? brandForConversation(app, o.conversationId, 'sites');
    const accentHex = brand ? ('accent' in brand ? brand.accent : brandTheme(brand).accent) : companyKit?.accentHex;
    const data = buildFillablePdf({ title, ...(subtitle ? { subtitle } : {}), ...(accentHex ? { accentHex } : {}), fields });
    const summaryMd = `# ${title}\n\n${subtitle ? `${subtitle}\n\n` : ''}${fields.map((f) => `- **${f.label}** (${f.type}${f.required ? ', required' : ''})`).join('\n')}`;
    const spec: DocSpec = { format: 'pdf', title, template: 'plain', content: summaryMd };
    const made = keepMade(app, { spec, data, family: base?.family, conversationId: o.conversationId, keep: o.keep });
    return { made, data, mime: MIME.pdf };
  }

  // 5.2.0 / 5.3.0: Studio HTML-to-PDF vector rendering via headless Chromium with automatic Company Brand Kit CSS injection.
  const rawContent = typeof args.content === 'string' ? args.content : '';
  if (args.format === 'pdf' && isHtmlPage(rawContent)) {
    const title = String(args.title ?? base?.title ?? 'Document').trim().slice(0, LIMITS.titleChars) || 'Document';
    const companyKit = getDefaultBrandKit(app);
    const brandedHtml = injectBrandKitIntoHtml(rawContent, companyKit);
    const pdfBuf = renderHtmlToPdf(brandedHtml);
    if (pdfBuf) {
      if (pdfBuf.length > LIMITS.outBytes) throw new DocError(enf('That document came out at {value} MB; documents can be up to {value2} MB. Use fewer or smaller pictures, or split it.', { value: Math.round(pdfBuf.length / 1048576), value2: LIMITS.outBytes / 1048576 }));
      const spec: DocSpec = { format: 'pdf', title, template: 'plain', content: brandedHtml, rawHtml: true };
      const made = keepMade(app, { spec, data: pdfBuf, family: base?.family, conversationId: o.conversationId, keep: o.keep });
      return { made, data: pdfBuf, mime: MIME.pdf };
    }
    // Graceful fallback if Chromium isn't installed: strip tags to clean text so PDF still renders.
    const fallbackText = rawContent
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim() || title;
    args = { ...args, content: `# ${title}\n\n${fallbackText}` };
  }

  const spec = cleanSpec({ ...args, format: args.format ?? base?.format, title: args.title ?? base?.title, template: args.template ?? base?.spec.template });
  // 5.3.0: Auto-inject Company Brand Kit CSS tokens into standalone interactive HTML forms/pages when configured.
  if (spec.format === 'html' && spec.rawHtml) {
    spec.content = injectBrandKitIntoHtml(spec.content, getDefaultBrandKit(app));
  }
  // T212 D (I5): slides and web pages made in a chat of a project with a brand kit take its colours and logo.
  const brand = base?.spec.brand ?? (spec.format === 'pptx' ? brandForConversation(app, o.conversationId, 'slides') : spec.format === 'html' ? brandForConversation(app, o.conversationId, 'sites') : undefined);
  if (brand) spec.brand = 'accent' in brand ? brand : brandTheme(brand);
  // Leftover 8: the PDF writer has Latin fonts only; refuse rather than print "?" for whole words.
  const unshown = spec.format === 'pdf' ? lettersPdfCantShow(`${spec.title}\n${spec.content}`) : [];
  if (unshown.length) throw new DocError(enf('A PDF made here can\'t show {unshown}{value}: its built-in fonts are Latin only, so those letters would print as "?". Make it as a Word document (format "docx") instead; Word shows every language, and Word or LibreOffice can save it as a PDF.', { unshown: unshown.slice(0, 12).map((c) => `"${c}"`).join(' '), value: unshown.length > 12 ? ` and ${unshown.length - 12} more` : '' }));
  const data = renderDocument(spec, imagesOf(app));
  if (data.length > LIMITS.outBytes) throw new DocError(enf('That document came out at {value} MB; documents can be up to {value2} MB. Use fewer or smaller pictures, or split it.', { value: Math.round(data.length / 1048576), value2: LIMITS.outBytes / 1048576 }));
  const made = keepMade(app, { spec, data, family: base?.family, conversationId: o.conversationId, keep: o.keep });
  return { made, data, mime: MIME[spec.format] };
}

/** Saves a finished file in the Library and records it as a made document (a new version when `family` is given). */
export function keepMade(app: AppContext, m: { spec: DocSpec; data: Buffer; family?: number; conversationId?: string; keep?: boolean }): MadeDoc {
  const store = madeDocs(app);
  const { spec, data, family } = m;
  const version = family ? Math.max(...store.versions(family).map((v) => v.version)) + 1 : 1;
  const name = fileName(spec.title, spec.format, version);
  let libraryId: number | null = null;
  if (app.library) {
    try {
      const keep = m.keep !== false;
      libraryId = app.library.add({ name, bytes: data, keep, conversationId: keep ? null : (m.conversationId ?? null), origin: keep ? 'library' : 'chat', learn: false }).id;
      app.libraryNudge?.();
      app.events?.publish({ type: 'library', id: libraryId });
    } catch (err) {
      console.warn(`make_document: saving to the Library failed: ${(err as Error).message}`);
    }
  }
  const made = store.add({ ...(family ? { family } : {}), version, format: spec.format, title: spec.title, name, bytes: data.length, spec, libraryId, conversationId: m.conversationId ?? null, createdAt: app.now().toISOString() });
  // T207: listed in Everything she made (src/creating/creations.ts).
  try {
    creationsFor(app).record({ kind: 'document', source: 'document', engine: 'documents', model: made.format, prompt: made.title, title: made.title, ref: `made:${made.id}`, conversationId: made.conversationId, createdAt: made.createdAt });
  } catch {
    /* the list is a convenience */
  }
  return made;
}

/** A made document's file (from the Library, or made again from its record if the file was removed). */
export function madeFile(app: AppContext, m: MadeDoc): Buffer {
  const doc = m.libraryId ? app.library?.get(m.libraryId) : undefined;
  const bytes = doc ? app.library!.file(doc) : undefined;
  return bytes ?? renderDocument(m.spec, imagesOf(app));
}

/** The Open button's page for a made document. */
export function madePreview(app: AppContext, m: MadeDoc): string {
  return previewHtml(m.spec, imagesOf(app));
}

export { DocError };
