// 5.2.0: Studio PDF & Interactive Form Engine —
//   1. Headless Chromium HTML→PDF Studio Renderer (print-CSS, grids, flexbox, Unicode, logos, @page)
//   2. Native Fillable AcroForm PDF 1.7 Builder (text, multiline, checkbox, date, signature widgets)
//   3. Fast HTML/Form Runtime Syntax + Structural + Headless Chromium Screenshot Verifier
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { validateVisualArtifact } from '../proactive-engine.ts';

export interface FillableFieldSpec {
  name: string;
  label: string;
  type: 'text' | 'multiline' | 'checkbox' | 'date' | 'signature';
  section?: string;
  required?: boolean;
  defaultValue?: string | boolean;
}

export interface HtmlFormAudit {
  ok: boolean;
  errors: string[];
  warnings: string[];
  screenshot?: Buffer;
}

let cachedChrome: string | null | undefined;

/** Auto-detects an installed Chrome / Chromium / Edge binary (including Playwright caches) for Studio PDF & visual checks. */
export function findChromiumBinary(force = false): string | null {
  if (process.env.NOETREL_SKIP_CHROMIUM === '1') return null;
  if (!force && cachedChrome !== undefined) return cachedChrome;

  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
    const pfx = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pfx, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pfx, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    candidates.push(
      '/opt/google/chrome/chrome',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    );
    // Also check Playwright browser caches in HOME or /var/lib/*/cache/browsers
    const cacheRoots = [
      process.env.HOME ? join(process.env.HOME, '.cache', 'ms-playwright') : '',
      process.env.SARA_DATA_DIR ? join(process.env.SARA_DATA_DIR, 'cache', 'browsers') : '',
    ].filter(Boolean);
    for (const root of cacheRoots) {
      try {
        for (const entry of readdirSync(root)) {
          if (/^chromium/i.test(entry)) {
            candidates.push(
              join(root, entry, 'chrome-linux', 'chrome'),
              join(root, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
            );
          }
        }
      } catch {
        /* ignore */
      }
    }
  }

  for (const c of candidates) {
    if (c && existsSync(c)) {
      cachedChrome = c;
      return c;
    }
  }
  cachedChrome = null;
  return null;
}

/** Wraps HTML with clean print-CSS defaults so Chromium produces crisp, full-color vector PDFs with proper margins. */
function ensurePrintCss(html: string): string {
  const printRule = `<style data-noetrel-print>@page{size:letter;margin:0.55in}@media print{body{-webkit-print-color-adjust:exact;print-color-adjust:exact;background:#fff!important}.page{box-shadow:none!important;margin:0!important;padding:0!important;max-width:none!important}.page-break{break-before:page;page-break-before:always}}</style>`;
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${printRule}</head>`);
  return `<!doctype html><html><head><meta charset="utf-8">${printRule}</head><body>${html}</body></html>`;
}

/**
 * Renders full HTML/CSS/SVG into a crisp vector PDF via headless Chromium.
 * Returns null if Chromium is unavailable or fails (caller falls back to built-in JS PDF writer).
 */
export function renderHtmlToPdf(html: string, timeoutMs = 20_000): Buffer | null {
  const bin = findChromiumBinary();
  if (!bin) return null;
  const dir = mkdtempSync(join(tmpdir(), 'noetrel-pdf-'));
  try {
    const inHtml = join(dir, 'doc.html');
    const outPdf = join(dir, 'doc.pdf');
    writeFileSync(inHtml, ensurePrintCss(html), 'utf8');
    const fileUrl = process.platform === 'win32' ? `file:///${inHtml.replace(/\\/g, '/')}` : `file://${inHtml}`;
    execFileSync(
      bin,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-extensions',
        '--no-pdf-header-footer',
        `--print-to-pdf=${outPdf}`,
        fileUrl,
      ],
      { timeout: timeoutMs, windowsHide: true, stdio: 'ignore' },
    );
    if (!existsSync(outPdf)) return null;
    const buf = readFileSync(outPdf);
    return buf.length > 200 && buf.subarray(0, 5).toString('ascii') === '%PDF-' ? buf : null;
  } catch {
    return null;
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/** Validates inline <script> blocks inside an HTML page with Node's vm.Script (syntax-only, zero execution). */
export function validateInlineHtmlScripts(html: string): string[] {
  const issues: string[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = re.exec(html)) !== null) {
    idx++;
    const attrs = m[1] ?? '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    if (/\btype\s*=\s*["']?(?:application\/json|application\/ld\+json|text\/template)/i.test(attrs)) continue;
    const code = (m[2] ?? '').trim();
    if (!code) continue;
    try {
      new vm.Script(code, { filename: `inline-script-${idx}.js` });
    } catch (err) {
      const msg = (err as Error).message.split(/\r?\n/)[0] ?? 'Syntax error';
      issues.push(`Inline <script> #${idx} syntax error: ${msg}`);
    }
  }
  return issues;
}

/**
 * Closed-loop verification for HTML forms/pages:
 * 1. Structural & placeholder check (validateVisualArtifact)
 * 2. Inline JavaScript syntax check (vm.Script — catches broken interactive form handlers instantly!)
 * 3. Form usability check (inputs/controls have labels or aria-labels, print/export support)
 * 4. Optional headless Chromium screenshot capture for Vision Self-Critique.
 */
export function auditHtmlFormArtifact(html: string, opts: { captureScreenshot?: boolean; isForm?: boolean } = {}): HtmlFormAudit {
  const base = validateVisualArtifact(html, '.html');
  const errors = [...base.issues, ...validateInlineHtmlScripts(html)];
  const warnings: string[] = [];

  if (opts.isForm) {
    const hasControls = /<(?:input|select|textarea)\b/i.test(html);
    if (!hasControls) errors.push('Interactive form has no <input>, <select>, or <textarea> controls.');
    const hasPrintOrExport = /window\.print|@media\s+print|download/i.test(html);
    if (!hasPrintOrExport) warnings.push('Consider adding @media print styling or a Print / Save PDF button.');
  }

  let screenshot: Buffer | undefined;
  if (opts.captureScreenshot && errors.length === 0) {
    const bin = findChromiumBinary();
    if (bin) {
      const dir = mkdtempSync(join(tmpdir(), 'noetrel-shot-'));
      try {
        const inHtml = join(dir, 'page.html');
        const outPng = join(dir, 'page.png');
        writeFileSync(inHtml, html, 'utf8');
        const fileUrl = process.platform === 'win32' ? `file:///${inHtml.replace(/\\/g, '/')}` : `file://${inHtml}`;
        execFileSync(
          bin,
          [
            '--headless=new',
            '--disable-gpu',
            '--no-sandbox',
            '--disable-dev-shm-usage',
            '--window-size=1200,900',
            `--screenshot=${outPng}`,
            fileUrl,
          ],
          { timeout: 15_000, windowsHide: true, stdio: 'ignore' },
        );
        if (existsSync(outPng)) {
          const buf = readFileSync(outPng);
          if (buf.length > 500) screenshot = buf;
        }
      } catch {
        /* screenshot is best-effort */
      } finally {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, ...(screenshot ? { screenshot } : {}) };
}

// ---------------------------------------------------------------------------
// Native Fillable AcroForm PDF 1.7 Builder (zero dependencies)
// ---------------------------------------------------------------------------

function pdfEsc(s: string): string {
  // Strip non-Latin-1 cleanly for core Helvetica PDF strings while preserving ASCII/Latin-1 punctuation.
  const clean = String(s || '')
    .replace(/[—–]/g, '-')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[^\x20-\x7e\xa0-\xff]/g, '');
  return clean.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function sanitizeFieldName(name: string, idx: number): string {
  const s = String(name || `field_${idx}`)
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return s || `field_${idx}`;
}

/**
 * Generates a genuine, interactive AcroForm PDF 1.7 with clickable checkboxes, editable text fields,
 * multi-line notes boxes, date boxes, and signature fields — opens fillable in Adobe, Chrome, Edge, and Preview.
 */
export function buildFillablePdf(input: {
  title: string;
  subtitle?: string;
  accentHex?: string;
  fields: FillableFieldSpec[];
}): Buffer {
  const W = 612; // US Letter width (pt)
  const H = 792; // US Letter height (pt)
  const M = 48; // Margin
  const CW = W - M * 2;

  const hex = (input.accentHex || '2563EB').replace(/^#/, '');
  const r = parseInt(hex.slice(0, 2), 16) / 255 || 0.145;
  const g = parseInt(hex.slice(2, 4), 16) / 255 || 0.388;
  const b = parseInt(hex.slice(4, 6), 16) / 255 || 0.922;
  const rgb = `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)}`;

  interface PageBucket {
    ops: string[];
    widgets: { objId: number; dict: string }[];
  }
  const pages: PageBucket[] = [];
  let curPage: PageBucket = { ops: [], widgets: [] };
  let y = H - M;

  const startPage = (first: boolean) => {
    curPage = { ops: [], widgets: [] };
    pages.push(curPage);
    if (first) {
      // Modern top accent header band
      curPage.ops.push(`${rgb} rg 0 ${H - 86} ${W} 86 re f`);
      curPage.ops.push(`1 1 1 rg BT /F2 20 Tf ${M} ${H - 46} Td (${pdfEsc(input.title.slice(0, 72))}) Tj ET`);
      if (input.subtitle) {
        curPage.ops.push(`0.92 0.95 1 rg BT /F1 10 Tf ${M} ${H - 66} Td (${pdfEsc(input.subtitle.slice(0, 105))}) Tj ET`);
      }
      y = H - 110;
    } else {
      curPage.ops.push(`0.45 0.48 0.54 rg BT /F1 9 Tf ${M} ${H - 32} Td (${pdfEsc(input.title.slice(0, 72))} - Continued) Tj ET`);
      curPage.ops.push(`0.85 0.87 0.91 RG 0.5 w ${M} ${H - 38} m ${W - M} ${H - 38} l S`);
      y = H - 62;
    }
  };

  startPage(true);

  const usedNames = new Set<string>();
  const uniqName = (raw: string, idx: number) => {
    let base = sanitizeFieldName(raw, idx);
    let n = base;
    let k = 2;
    while (usedNames.has(n)) n = `${base}_${k++}`;
    usedNames.add(n);
    return n;
  };

  let lastSection = '';
  const allWidgetObjs: { pageIdx: number; dict: string }[] = [];

  for (let i = 0; i < input.fields.length; i++) {
    const f = input.fields[i]!;
    const sec = (f.section || '').trim();
    const fieldH = f.type === 'multiline' ? 68 : f.type === 'signature' ? 42 : f.type === 'checkbox' ? 20 : 24;
    const needed = (sec && sec !== lastSection ? 32 : 0) + (f.type === 'checkbox' ? fieldH + 12 : fieldH + 26);

    if (y - needed < M + 20) {
      startPage(false);
    }

    if (sec && sec !== lastSection) {
      lastSection = sec;
      y -= 6;
      curPage.ops.push(`${rgb} rg BT /F2 12 Tf ${M} ${y} Td (${pdfEsc(sec.slice(0, 80))}) Tj ET`);
      y -= 6;
      curPage.ops.push(`${rgb} RG 1 w ${M} ${y} m ${W - M} ${y} l S`);
      y -= 18;
    }

    const fname = uniqName(f.name, i + 1);
    const labelTxt = `${f.label}${f.required ? ' *' : ''}`;

    if (f.type === 'checkbox') {
      const box = 14;
      const x1 = M;
      const y1 = y - box + 2;
      const x2 = x1 + box;
      const y2 = y + 2;
      const checked = f.defaultValue === true || String(f.defaultValue).toLowerCase() === 'true' || String(f.defaultValue).toLowerCase() === 'yes';
      curPage.ops.push(`0.96 0.97 0.99 rg 0.55 0.60 0.68 RG 0.8 w ${x1} ${y1} ${box} ${box} re B`);
      curPage.ops.push(`0.12 0.16 0.22 rg BT /F1 10.5 Tf ${x2 + 8} ${y1 + 3} Td (${pdfEsc(labelTxt.slice(0, 95))}) Tj ET`);
      allWidgetObjs.push({
        pageIdx: pages.length - 1,
        dict: `/Type /Annot /Subtype /Widget /FT /Btn /T (${pdfEsc(fname)}) /Rect [${x1} ${y1} ${x2} ${y2}] /F 4 /V ${checked ? '/Yes' : '/Off'} /AS ${checked ? '/Yes' : '/Off'} /MK << /CA (4) /BC [0.45 0.52 0.62] /BG [0.97 0.98 1] >>`,
      });
      y -= box + 14;
    } else {
      // Label above input box
      curPage.ops.push(`0.18 0.22 0.28 rg BT /F2 9.5 Tf ${M} ${y} Td (${pdfEsc(labelTxt.slice(0, 95))}) Tj ET`);
      y -= 6;
      const boxW = f.type === 'date' ? 180 : CW;
      const x1 = M;
      const y2 = y;
      const y1 = y - fieldH;
      const x2 = x1 + boxW;
      // Subtle form field box visual border + fill
      curPage.ops.push(`0.97 0.98 0.99 rg 0.72 0.76 0.82 RG 0.75 w ${x1} ${y1} ${boxW} ${fieldH} re B`);
      if (f.type === 'signature') {
        curPage.ops.push(`0.60 0.65 0.72 RG 0.5 w ${x1 + 10} ${y1 + 12} m ${x2 - 10} ${y1 + 12} l S`);
        curPage.ops.push(`0.50 0.55 0.62 rg BT /F1 8 Tf ${x1 + 10} ${y1 + 3} Td (X  Sign above) Tj ET`);
      }
      const defStr = typeof f.defaultValue === 'string' && f.defaultValue.trim() ? f.defaultValue.trim() : f.type === 'date' ? 'YYYY-MM-DD' : '';
      const ff = f.type === 'multiline' ? 4096 : 0; // bit 13 = Multiline
      allWidgetObjs.push({
        pageIdx: pages.length - 1,
        dict: `/Type /Annot /Subtype /Widget /FT /Tx /T (${pdfEsc(fname)}) /Rect [${x1 + 2} ${y1 + 2} ${x2 - 2} ${y2 - 2}] /F 4 ${ff ? `/Ff ${ff} ` : ''}${defStr ? `/V (${pdfEsc(defStr)}) ` : ''}/DA (/F1 10 Tf 0.1 0.12 0.18 rg) /MK << /BC [0.72 0.76 0.82] /BG [0.97 0.98 0.99] >>`,
      });
      y -= fieldH + 18;
    }
  }

  // Footer page numbers
  pages.forEach((pg, idx) => {
    pg.ops.push(`0.52 0.56 0.62 rg BT /F1 8.5 Tf ${M} 24 Td (Page ${idx + 1} of ${pages.length}  |  Fillable PDF Form) Tj ET`);
  });

  // Assemble clean PDF 1.7 objects
  // 1: Catalog, 2: Pages, 3: Font F1 (Helvetica), 4: Font F2 (Helvetica-Bold), 5: Font ZaDb (ZapfDingbats)
  const objs: string[] = [];
  const addObj = (body: string): number => {
    objs.push(body);
    return objs.length;
  };
  addObj(''); // 1: Catalog placeholder
  addObj(''); // 2: Pages placeholder
  const f1 = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const f2 = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  const fZapf = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /ZapfDingbats >>');

  const pageObjIds: number[] = [];
  const allFieldIds: number[] = [];

  for (let pIdx = 0; pIdx < pages.length; pIdx++) {
    const pg = pages[pIdx]!;
    const stream = pg.ops.join('\n');
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
    const pageId = addObj(''); // placeholder
    pageObjIds.push(pageId);

    const widgetIds: number[] = [];
    for (const w of allWidgetObjs.filter((x) => x.pageIdx === pIdx)) {
      const wid = addObj(`<< ${w.dict} /P ${pageId} 0 R >>`);
      widgetIds.push(wid);
      allFieldIds.push(wid);
    }

    objs[pageId - 1] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R /ZaDb ${fZapf} 0 R >> >> /Contents ${contentId} 0 R ${widgetIds.length ? `/Annots [${widgetIds.map((id) => `${id} 0 R`).join(' ')}]` : ''} >>`;
  }

  objs[1] = `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>`;
  objs[0] = `<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [${allFieldIds.map((id) => `${id} 0 R`).join(' ')}] /NeedAppearances true /DA (/F1 10 Tf 0 g) /DR << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R /ZaDb ${fZapf} 0 R >> >> >> >>`;

  // Write binary PDF with accurate xref offsets
  const chunks: Buffer[] = [Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets: number[] = [0];
  let pos = chunks[0]!.length;

  for (let i = 0; i < objs.length; i++) {
    offsets.push(pos);
    const part = Buffer.from(`${i + 1} 0 obj\n${objs[i]}\nendobj\n`, 'latin1');
    chunks.push(part);
    pos += part.length;
  }

  const xrefPos = pos;
  const xrefLines = [`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i <= objs.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  xrefLines.push(`trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
  chunks.push(Buffer.from(xrefLines.join(''), 'latin1'));
  return Buffer.concat(chunks);
}
