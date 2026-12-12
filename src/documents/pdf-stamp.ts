// 5.3.0 Phase A: External PDF Inspector + Flat/Scanned PDF Text, Checkmark & Signature Overlay Stamper.
// Extends Noetrel's existing AcroForm filler (src/documents/pdf-form.ts) so ANY PDF — including
// flat scanned W-9s, NDAs, vendor packets, and permits without AcroForm widgets — can be inspected,
// rendered to PNG for Vision coordinate placement, and cleanly stamped with text, dates, checkmarks,
// and signature lines via a zero-dependency incremental PDF update (preserving original bytes intact).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppContext } from '../chat.ts';
import { PdfBook, PdfName, PdfRef, isPdfDict, type PdfDict, type PdfValue } from '../library/pdf.ts';
import { BufferSource } from '../library/source.ts';
import { readPdfForm } from './pdf-form.ts';
import { DocError } from './spec.ts';
import { keepMade } from './make.ts';
import { findForm } from '../tools/fill-document.ts';
import { shareMade } from '../tools/make-document.ts';
import { humanSize } from '../tools/send-file.ts';
import { ToolError, type Tool } from '../tools/types.ts';

export interface PdfPageInfo {
  page: number;
  width: number;
  height: number;
}

export interface PdfInspection {
  pages: PdfPageInfo[];
  hasAcroForm: boolean;
  acroFields: { name: string; kind: string; value: string }[];
  encrypted: boolean;
}

export interface PdfStampPlacement {
  /** 1-based page number. */
  page: number;
  /** X coordinate in PDF points from left edge (e.g. 0..612 for US Letter). */
  x: number;
  /** Y coordinate in PDF points from BOTTOM edge (standard PDF coordinates; 0..792 for US Letter). */
  y?: number;
  /** Optional top-down Y coordinate (from top edge); if provided, overrides y using pageHeight - yFromTop. */
  yFromTop?: number;
  text: string;
  fontSize?: number;
  /** Hex color like "#111827" or "#1d4ed8". Default dark ink "#0f172a". */
  color?: string;
  /** 'text' | 'check' | 'date' | 'signature' */
  kind?: 'text' | 'check' | 'date' | 'signature';
}

function pdfEsc(s: string): string {
  return String(s ?? '')
    .replace(/[^\x20-\x7e]/g, (c) => {
      if (c === '—' || c === '–') return '-';
      if (c === '“' || c === '”') return '"';
      if (c === '‘' || c === '’') return "'";
      if (c === '✓' || c === '✔') return 'X';
      return ' ';
    })
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function hexToRgbPdf(hex?: string): string {
  const m = /^#?([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(String(hex ?? '').trim());
  if (!m) return '0.06 0.09 0.16';
  const r = (parseInt(m[1], 16) / 255).toFixed(3);
  const g = (parseInt(m[2], 16) / 255).toFixed(3);
  const b = (parseInt(m[3], 16) / 255).toFixed(3);
  return `${r} ${g} ${b}`;
}

function pageBox(doc: PdfBook['doc'], pageDict: PdfDict): [number, number] {
  const raw = doc.get(pageDict.get('MediaBox')) ?? doc.get(pageDict.get('CropBox'));
  if (Array.isArray(raw) && raw.length >= 4) {
    const nums = raw.map((x: PdfValue) => {
      const v = doc.get(x);
      return typeof v === 'number' ? v : 0;
    });
    const w = Math.abs(nums[2] - nums[0]) || 612;
    const h = Math.abs(nums[3] - nums[1]) || 792;
    return [Math.round(w), Math.round(h)];
  }
  return [612, 792];
}

function collectPageRefs(book: PdfBook): { ref: PdfRef; dict: PdfDict; width: number; height: number }[] {
  const doc = book.doc;
  const root = doc.get(doc.trailer.get('Root'));
  if (!isPdfDict(root)) throw new DocError('PDF catalog is missing.');
  const pagesRoot = doc.get(root.get('Pages'));
  if (!isPdfDict(pagesRoot)) throw new DocError('PDF page tree is missing.');

  const out: { ref: PdfRef; dict: PdfDict; width: number; height: number }[] = [];
  const walk = (node: PdfDict, ref?: PdfRef, inheritedBox?: [number, number]): void => {
    const typeVal = doc.get(node.get('Type'));
    const typeName = typeVal instanceof PdfName ? typeVal.name : '';
    const ownBox = node.has('MediaBox') ? pageBox(doc, node) : inheritedBox;
    if (typeName === 'Page' && ref) {
      const [w, h] = ownBox ?? [612, 792];
      out.push({ ref, dict: node, width: w, height: h });
      return;
    }
    const kids = doc.get(node.get('Kids'));
    if (Array.isArray(kids)) {
      for (const item of kids) {
        if (item instanceof PdfRef) {
          const child = doc.get(item);
          if (isPdfDict(child)) walk(child, item, ownBox);
        }
      }
    }
  };
  walk(pagesRoot);
  return out;
}

/** Inspects any PDF's page dimensions and AcroForm fields without mutating it. */
export function inspectPdfForStamping(bytes: Buffer): PdfInspection {
  let book: PdfBook;
  try {
    book = new PdfBook(new BufferSource(bytes));
  } catch (err) {
    throw new DocError(`Could not open PDF: ${(err as Error).message}`);
  }
  if (book.doc.trailer.has('Encrypt')) {
    return { pages: [], hasAcroForm: false, acroFields: [], encrypted: true };
  }
  const pageRefs = collectPageRefs(book);
  const pages: PdfPageInfo[] = pageRefs.map((p, i) => ({ page: i + 1, width: p.width, height: p.height }));

  let acroFields: { name: string; kind: string; value: string }[] = [];
  try {
    const form = readPdfForm(bytes);
    acroFields = form.fields.map((f) => ({ name: f.name, kind: f.kind, value: f.value }));
  } catch {
    /* ignore if no AcroForm */
  }
  return { pages, hasAcroForm: acroFields.length > 0, acroFields, encrypted: false };
}

/** Best-effort PDF page PNG renderer (uses pdftoppm when installed) for Vision visual verification or coordinate mapping. */
export function renderPdfPagesToPng(pdfBytes: Buffer, opts: { maxPages?: number; dpi?: number } = {}): Buffer[] {
  if (process.env.NOETREL_SKIP_PDF_RENDER === '1') return [];
  const maxPages = Math.max(1, Math.min(4, opts.maxPages ?? 2));
  const dpi = Math.max(72, Math.min(200, opts.dpi ?? 130));
  const dir = mkdtempSync(join(tmpdir(), 'noetrel-pdfpng-'));
  try {
    const inPdf = join(dir, 'in.pdf');
    const prefix = join(dir, 'page');
    writeFileSync(inPdf, pdfBytes);
    execFileSync('pdftoppm', ['-png', '-r', String(dpi), '-f', '1', '-l', String(maxPages), inPdf, prefix], {
      timeout: 15_000,
      windowsHide: true,
      stdio: 'ignore',
    });
    const pngs = readdirSync(dir)
      .filter((f) => f.endsWith('.png'))
      .sort()
      .map((f) => readFileSync(join(dir, f)))
      .filter((b) => b.length > 200);
    return pngs;
  } catch {
    return [];
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/** Serializes a PdfValue back into valid PDF syntax for incremental updates. */
function serializePdfValue(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(4).replace(/\.?0+$/, '');
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v instanceof PdfName) return `/${v.name}`;
  if (v instanceof PdfRef) return `${v.num} ${v.gen} R`;
  if (Array.isArray(v)) return `[${v.map(serializePdfValue).join(' ')}]`;
  if (isPdfDict(v)) {
    const entries: string[] = [];
    for (const [k, val] of v.entries()) {
      entries.push(`/${k} ${serializePdfValue(val)}`);
    }
    return `<< ${entries.join(' ')} >>`;
  }
  if (typeof v === 'object' && v && 'bytes' in (v as Record<string, unknown>)) {
    const bytes = (v as { bytes: Uint8Array }).bytes;
    return `<${Buffer.from(bytes).toString('hex')}>`;
  }
  return 'null';
}

function findLastStartXref(bytes: Buffer): number {
  const tail = bytes.subarray(Math.max(0, bytes.length - 2048)).toString('latin1');
  const m = /startxref\s+(\d+)\s+%%EOF/g;
  let last = -1;
  let hit: RegExpExecArray | null;
  while ((hit = m.exec(tail)) !== null) {
    last = Number(hit[1]);
  }
  return last;
}

/**
 * Stamps text, checkmarks, dates, and signature overlays onto ANY existing PDF (including flat/scanned PDFs)
 * via a standards-compliant incremental PDF update that preserves original bytes intact.
 */
export function stampFlatPdf(bytes: Buffer, placements: PdfStampPlacement[]): Buffer {
  if (!placements.length) throw new DocError('At least one stamp placement is required.');
  const book = new PdfBook(new BufferSource(bytes));
  if (book.doc.trailer.has('Encrypt')) {
    throw new DocError('This PDF is encrypted/protected and cannot be stamped.');
  }
  const pageRefs = collectPageRefs(book);
  if (!pageRefs.length) throw new DocError('This PDF has no pages.');

  const prevXref = findLastStartXref(bytes);
  if (prevXref < 0) throw new DocError('Could not locate PDF xref offset for incremental update.');

  const sizeVal = book.doc.trailer.get('Size');
  let nextObjNum = typeof sizeVal === 'number' && sizeVal > 1 ? sizeVal : 100;
  for (const p of pageRefs) {
    if (p.ref.num >= nextObjNum) nextObjNum = p.ref.num + 1;
  }

  // Group placements by 1-based page
  const byPage = new Map<number, PdfStampPlacement[]>();
  for (const pl of placements) {
    const pNum = Math.max(1, Math.min(pageRefs.length, Math.floor(Number(pl.page) || 1)));
    const list = byPage.get(pNum) ?? [];
    list.push(pl);
    byPage.set(pNum, list);
  }

  // Allocate clean Helv & Italic font objects for the overlay
  const fontHelvNum = nextObjNum++;
  const fontItalicNum = nextObjNum++;
  const newObjects: { num: number; body: string }[] = [
    { num: fontHelvNum, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>' },
    { num: fontItalicNum, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Italic /Encoding /WinAnsiEncoding >>' },
  ];

  for (const [pageNum, items] of byPage.entries()) {
    const pg = pageRefs[pageNum - 1];
    const ops: string[] = ['q'];
    for (const item of items) {
      const x = Math.max(4, Math.min(pg.width - 12, Number(item.x) || 72));
      const y = item.yFromTop !== undefined
        ? Math.max(10, Math.min(pg.height - 10, pg.height - Number(item.yFromTop)))
        : Math.max(10, Math.min(pg.height - 10, Number(item.y) || 700));
      const kind = item.kind ?? 'text';
      const color = hexToRgbPdf(item.color ?? (kind === 'signature' ? '#1e3a8a' : '#0f172a'));
      const size = Math.max(6, Math.min(48, Number(item.fontSize) || (kind === 'signature' ? 16 : 10.5)));

      if (kind === 'check') {
        ops.push(`${color} RG 1.6 w`);
        ops.push(`${x.toFixed(1)} ${(y + 3).toFixed(1)} m ${(x + 3.5).toFixed(1)} ${y.toFixed(1)} l ${(x + 9.5).toFixed(1)} ${(y + 8).toFixed(1)} l S`);
      } else {
        const fontKey = kind === 'signature' ? '/NoetrelSig' : '/NoetrelSans';
        const lines = String(item.text ?? '').split(/\r?\n/);
        ops.push(`${color} rg`);
        lines.forEach((line, idx) => {
          const ly = y - idx * (size + 3);
          ops.push(`BT ${fontKey} ${size.toFixed(1)} Tf ${x.toFixed(1)} ${ly.toFixed(1)} Td (${pdfEsc(line)}) Tj ET`);
        });
        if (kind === 'signature') {
          const lineW = Math.min(200, Math.max(90, String(item.text ?? '').length * (size * 0.48)));
          ops.push(`${color} RG 0.7 w ${x.toFixed(1)} ${(y - 3).toFixed(1)} m ${(x + lineW).toFixed(1)} ${(y - 3).toFixed(1)} l S`);
        }
      }
    }
    ops.push('Q');
    const streamStr = ops.join('\n') + '\n';
    const streamObjNum = nextObjNum++;
    newObjects.push({
      num: streamObjNum,
      body: `<< /Length ${Buffer.byteLength(streamStr, 'latin1')} >>\nstream\n${streamStr}endstream`,
    });

    // Clone and update Page dictionary: append streamObjNum to /Contents and add overlay fonts to /Resources
    const existingContents = pg.dict.get('Contents');
    let newContentsVal: string;
    if (Array.isArray(existingContents)) {
      newContentsVal = `[${existingContents.map(serializePdfValue).join(' ')} ${streamObjNum} 0 R]`;
    } else if (existingContents instanceof PdfRef) {
      newContentsVal = `[${existingContents.num} ${existingContents.gen} R ${streamObjNum} 0 R]`;
    } else {
      newContentsVal = `[${streamObjNum} 0 R]`;
    }

    // Merge /Resources -> /Font cleanly
    const resRaw = book.doc.get(pg.dict.get('Resources'));
    const resEntries: string[] = [];
    let fontEntries: string[] = [];
    if (isPdfDict(resRaw)) {
      for (const [k, val] of resRaw.entries()) {
        if (k === 'Font') {
          const fDict = book.doc.get(val);
          if (isPdfDict(fDict)) {
            for (const [fk, fv] of fDict.entries()) {
              fontEntries.push(`/${fk} ${serializePdfValue(fv)}`);
            }
          }
        } else {
          resEntries.push(`/${k} ${serializePdfValue(val)}`);
        }
      }
    }
    fontEntries.push(`/NoetrelSans ${fontHelvNum} 0 R`, `/NoetrelSig ${fontItalicNum} 0 R`);
    resEntries.push(`/Font << ${fontEntries.join(' ')} >>`);
    const newResourcesStr = `<< ${resEntries.join(' ')} >>`;

    const pageEntries: string[] = [];
    for (const [k, val] of pg.dict.entries()) {
      if (k === 'Contents' || k === 'Resources') continue;
      pageEntries.push(`/${k} ${serializePdfValue(val)}`);
    }
    pageEntries.push(`/Contents ${newContentsVal}`);
    pageEntries.push(`/Resources ${newResourcesStr}`);

    newObjects.push({
      num: pg.ref.num,
      body: `<< ${pageEntries.join(' ')} >>`,
    });
  }

  // Build incremental update trailer
  const prefix = bytes[bytes.length - 1] === 0x0a ? '' : '\n';
  let appendStr = prefix;
  const baseOffset = bytes.length + Buffer.byteLength(prefix, 'latin1');
  const offsets: { num: number; offset: number }[] = [];

  for (const obj of newObjects) {
    const off = baseOffset + Buffer.byteLength(appendStr, 'latin1') - Buffer.byteLength(prefix, 'latin1');
    offsets.push({ num: obj.num, offset: off });
    appendStr += `${obj.num} 0 obj\n${obj.body}\nendobj\n`;
  }

  offsets.sort((a, b) => a.num - b.num);
  const xrefOffset = bytes.length + Buffer.byteLength(appendStr, 'latin1');
  appendStr += 'xref\n';
  for (const entry of offsets) {
    appendStr += `${entry.num} 1\n${String(entry.offset).padStart(10, '0')} 00000 n \n`;
  }

  const trailerParts: string[] = [`/Size ${nextObjNum}`, `/Prev ${prevXref}`];
  for (const key of ['Root', 'Info', 'ID'] as const) {
    const val = book.doc.trailer.get(key);
    if (val !== undefined) trailerParts.push(`/${key} ${serializePdfValue(val)}`);
  }
  appendStr += `trailer\n<< ${trailerParts.join(' ')} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.concat([bytes, Buffer.from(appendStr, 'latin1')]);
}

/** Agent tool for inspecting and stamping ANY external PDF (including flat/scanned W-9s, NDAs, and vendor forms). */
export function createPdfStampTool(getApp: () => AppContext): Tool {
  return {
    changes: true,
    defaultPermission: 'auto',
    spec: {
      name: 'pdf_stamp',
      description:
        'Inspect any uploaded or library PDF (page dimensions, AcroForm fields) OR stamp text, checkmarks, dates, and signature lines directly onto ANY PDF — including flat or scanned PDFs that fill_document cannot fill. Preserves the original PDF untouched and saves a new stamped copy in the Library.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['inspect', 'stamp'] },
          document: { type: 'string', description: 'PDF name or library #id (defaults to newest PDF in this chat).' },
          title: { type: 'string', description: 'Output title for the stamped PDF copy.' },
          placements: {
            type: 'array',
            description: 'Overlay placements (required for action="stamp"). Use yFromTop (points from top, 0..792 for Letter) or y (from bottom).',
            items: {
              type: 'object',
              properties: {
                page: { type: 'integer', description: '1-based page number.' },
                x: { type: 'number', description: 'X points from left edge.' },
                y: { type: 'number', description: 'Y points from bottom edge.' },
                yFromTop: { type: 'number', description: 'Y points from top edge (easier for visual forms).' },
                text: { type: 'string', description: 'Text, date, or signer name to stamp.' },
                fontSize: { type: 'number' },
                color: { type: 'string', description: 'Optional hex ink color (default #0f172a).' },
                kind: { type: 'string', enum: ['text', 'check', 'date', 'signature'] },
              },
              required: ['page', 'x', 'text'],
              additionalProperties: false,
            },
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `pdf_stamp ${String(a.action ?? 'inspect')} ${String(a.document ?? '').slice(0, 60)}`,
    run: async (args, ctx) => {
      const app = getApp();
      const conv = ctx.conversationId ? app.store.getConversation(ctx.conversationId) : undefined;
      if (conv?.partner) throw new ToolError('PDF stamping is only available in owner chats.');
      const lib = app.library;
      if (!lib) throw new ToolError('Library is not available.');
      const docs = [...(conv ? lib.list({ conversationId: conv.id }) : []), ...lib.list()];
      const pdfDocs = docs.filter((d) => /\.pdf$/i.test(d.name));
      const doc = findForm(pdfDocs.length ? pdfDocs : docs, String(args.document ?? ''));
      if (!/\.pdf$/i.test(doc.name)) throw new ToolError(`"${doc.name}" is not a PDF.`);
      const bytes = lib.file(doc);
      if (!bytes) throw new ToolError(`File bytes for "${doc.name}" are no longer available.`);

      const action = String(args.action ?? 'inspect');
      if (action === 'inspect') {
        const info = inspectPdfForStamping(bytes);
        if (info.encrypted) return `"${doc.name}" (#${doc.id}) is password-protected/encrypted and cannot be modified.`;
        const pageStr = info.pages.map((p) => `Page ${p.page}: ${p.width}×${p.height} pt`).join(', ');
        const fieldStr = info.hasAcroForm
          ? `AcroForm fields (${info.acroFields.length}) — prefer fill_document for these:\n${info.acroFields.slice(0, 30).map((f) => `- ${f.name} (${f.kind})${f.value ? ` = "${f.value}"` : ''}`).join('\n')}`
          : 'Flat PDF (no AcroForm fields) — use pdf_stamp with action="stamp" and placements (x, yFromTop) to fill and sign it cleanly.';
        return `PDF "${doc.name}" (#${doc.id}) — ${pageStr}\n${fieldStr}`;
      }

      if (action === 'stamp') {
        const rawPlacements = Array.isArray(args.placements) ? (args.placements as PdfStampPlacement[]) : [];
        if (!rawPlacements.length) throw new ToolError('Provide at least one placement in `placements`.');
        const stamped = stampFlatPdf(bytes, rawPlacements);
        const outTitle = String(args.title ?? `${doc.title || doc.name.replace(/\.pdf$/i, '')} (Completed)`).trim();
        const summaryText = `Stamped ${rawPlacements.length} field(s) onto ${doc.name}:\n` + rawPlacements.map((p) => `- Page ${p.page}: ${p.kind || 'text'} "${p.text}"`).join('\n');
        const made = keepMade(app, {
          spec: { format: 'pdf', title: outTitle, content: summaryText, template: 'plain' },
          data: stamped,
          conversationId: ctx.conversationId,
        });
        shareMade(app, ctx, conv, made, stamped, 'application/pdf');
        return `Stamped ${rawPlacements.length} item(s) onto "${doc.name}" and saved "${made.name}" (#${made.id}, ${humanSize(made.bytes)}). Attached as a document card in chat — do not call send_file.`;
      }
      throw new ToolError(`Unknown pdf_stamp action: ${action}`);
    },
  };
}
