// make_document (docs/DOCUMENTS.md): she makes real files. Word, PDF, Excel, PowerPoint, Markdown,
// CSV or a web page, from Markdown (the one thing every model needs to write) or, for spreadsheets
// and slides, from sheets or slides directly. The file is saved in her Library and arrives in the
// chat as a card with Download, Open and Make changes; chat apps (Telegram, Discord) get the file
// itself. Built in, for the owner and every household member (each in their own space), and it
// works in private local mode: nothing is fetched and nothing leaves the server.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppContext } from '../chat.ts';
import { resolveProvider } from '../chat.ts';
import { seesPictures } from '../providers/types.ts';
import { fileQuotaHit, recordShared, sha256, sharedDir } from '../bridges/media.ts';
import { DocError, FORMAT_LABEL, madeDocs, makeDocument } from '../documents/make.ts';
import { auditHtmlFormArtifact } from '../documents/studio-pdf.ts';
import { auditSpreadsheetSpec } from '../documents/spreadsheet-audit.ts';
import { renderPdfPagesToPng } from '../documents/pdf-stamp.ts';
import { FORMATS, isHtmlPage, TEMPLATES } from '../documents/spec.ts';
import { recordVerificationCatch } from '../self-improve.ts';
import { humanize, isAssignment, isChild, proseWords, writingFor, type WritingStyle } from '../humanize.ts';
import { minorSexualMatch } from '../safety.ts';
import { humanSize } from './send-file.ts';
import { ToolError, type Tool, type ToolContext } from './types.ts';
import type { MadeDoc } from '../documents/make.ts';
import type { Conversation } from '../store.ts';

export const MAKE_DOCUMENT = 'make_document';

export function createMakeDocumentTool(getApp: () => AppContext): Tool {
  return {
    spec: {
      name: MAKE_DOCUMENT,
      description:
        'Make a real file the owner can download and open: a Word document (docx), Studio PDF (pdf), Excel spreadsheet (xlsx), PowerPoint presentation (pptx), Markdown (md), CSV or interactive web page/form (html). Use it whenever they ask for a document, form, report, letter, resume/CV, invoice, table, spreadsheet, slides or any file: you CAN make these, so never say you can\'t. THREE STUDIO MODES: (1) Fillable PDF form: pass format "pdf" + fields array ([{name, label, type:"text"|"multiline"|"checkbox"|"date"|"signature", section?, required?, defaultValue?}]) to create a genuine interactive AcroForm PDF with clickable checkboxes, text boxes, and signature fields. (2) Studio Styled PDF: pass format "pdf" + full print-styled <!doctype html> in content (with CSS grid/flexbox, typography, tables, brand colors, @page rules) to render a crisp agency-grade vector PDF via Chromium (or Markdown for simple documents). (3) Interactive HTML Form / App / Visual: pass format "html" + a complete self-contained <!doctype html> page in content (inline CSS & JS, validation, live calculations, @media print + Print/Save PDF button). HTML forms are automatically verified for JS syntax and layout before delivery. For spreadsheets: each Markdown table becomes a sheet (cells starting with = are formulas). For slides: each # or ## heading starts a slide. To change a document, call it with basedOn (its number) and the whole new content; call with only basedOn to read its current content first.',
      parameters: {
        type: 'object',
        properties: {
          format: { type: 'string', enum: [...FORMATS], description: 'docx (Word), pdf (Studio HTML→PDF, Fillable AcroForm PDF via fields, or Markdown PDF), xlsx (Excel), pptx (PowerPoint), md, csv or html.' },
          title: { type: 'string', description: 'The document title (also its file name).' },
          content: { type: 'string', description: 'Document content: Markdown, OR full self-contained <!doctype html> (for interactive html pages OR Studio Styled PDFs with format "pdf"), OR optional subtitle when using fillable PDF fields.' },
          fields: {
            type: 'array',
            description: 'Optional for format "pdf": creates a genuine interactive Fillable AcroForm PDF with editable text boxes, checkboxes, date boxes, and signature fields. Each item: {name, label, type: "text"|"multiline"|"checkbox"|"date"|"signature", section?, required?, defaultValue?}.',
            items: { type: 'object' },
          },
          template: { type: 'string', enum: [...TEMPLATES], description: 'Optional look: report, letter, resume or plain. Picked from the request when left out.' },
          basedOn: { type: 'number', description: 'Optional: the number of a document you made, to make a new version of it.' },
          style: { type: 'string', enum: ['natural', 'as-written'], description: 'Optional (S11): natural rewrites the prose in plain, human words first (facts kept exactly); as-written keeps your words. Left out: the person\'s default in Settings.' },
          sheets: { type: 'array', description: 'Optional for xlsx: [{"name":"Budget","rows":[["Item","Cost"],["Rent",1200],["Total","=SUM(B2:B2)"]]}].', items: { type: 'object' } },
          slides: { type: 'array', description: 'Optional for pptx: [{"title":"…","bullets":["…"],"notes":"…","image":"upload:ID"}].', items: { type: 'object' } },
        },
        required: ['format'],
      },
    },
    defaultPermission: 'auto',
    summarize: (a) => `Make ${String(a.title ?? 'a document').slice(0, 100)} (${String(a.format ?? '?')})`,
    run: async (args, ctx) => {
      const app = getApp();
      const conv = ctx.conversationId ? app.store.getConversation(ctx.conversationId) : undefined;
      if (conv?.partner) throw new ToolError("Documents can't be made in this chat (a chat with another companion or person): ask the owner to ask for it in their own chat with you.");
      const has = (k: string) => args[k] !== undefined && args[k] !== null && args[k] !== '' && !(Array.isArray(args[k]) && !(args[k] as unknown[]).length);
      // Read a document's content first (to change it).
      if (has('basedOn') && !has('content') && !has('sheets') && !has('slides') && !has('fields')) {
        const m = madeDocs(app).get(Number(args.basedOn));
        if (!m) throw new ToolError(`There is no document #${String(args.basedOn)} here.`);
        const extra = m.spec.sheets ? `\nSheets (JSON): ${JSON.stringify(m.spec.sheets).slice(0, 20_000)}` : m.spec.slides ? `\nSlides (JSON): ${JSON.stringify(m.spec.slides).slice(0, 20_000)}` : '';
        if (m.spec.filled) return `Document #${m.id} “${m.title}” is the person's own form “${m.spec.filled.fromName}”, filled in with fill_document (${m.spec.filled.filled} of ${m.spec.filled.fields} fields). It reads:\n\n${m.spec.content.slice(0, 60_000)}\n\nTo change it, call fill_document again on the original form “${m.spec.filled.fromName}” with all the values (the corrected ones too); don't remake it with make_document (that would lose its layout).`;
        return `Document #${m.id} “${m.title}” (${FORMAT_LABEL[m.format]}, version ${m.version}). Its content now:\n\n${m.spec.content.slice(0, 60_000)}${extra}\n\nTo change it, call make_document with basedOn: ${m.id} and the whole changed content.`;
      }
      const text = `${String(args.title ?? '')}\n${String(args.content ?? '').slice(0, 200_000)}`;
      if (minorSexualMatch(text, { fromHer: true })) throw new ToolError("I won't make that.");
      // S11 kid mode (docs/WRITING_STYLE.md): she coaches a child's school assignment instead of writing it.
      if (isChild(app) && isAssignment(`${String(args.title ?? '')}\n${String(args.content ?? '').slice(0, 400)}`) && proseWords(String(args.content ?? '')) > 80) {
        throw new ToolError("This looks like a school assignment, so don't write it for them. Coach instead: make an outline (headings, bullet points and guiding questions), or read their own draft and give suggestions. The report has to be in their own words.");
      }
      // S11: "Make it sound human" as a style option (prose formats; the person's default when left out).
      let styled = '';
      const style: WritingStyle = args.style === 'natural' || args.style === 'as-written' ? args.style : writingFor(app).get().style;
      if (style === 'natural' && !isChild(app) && ['docx', 'pdf', 'md', 'html'].includes(String(args.format ?? '')) && String(args.content ?? '').split(/\s+/).length >= 12 && !has('sheets') && !has('slides') && !has('fields') && !isHtmlPage(String(args.content ?? ''))) {
        try {
          const r = await humanize(app, String(args.content), { voice: Boolean(writingFor(app).get().card), ...(conv ? { conv } : {}), ...(ctx.signal ? { signal: ctx.signal } : {}) });
          if (r.kept !== 'original') {
            args = { ...args, content: r.after };
            styled = ` It was made to sound human first (reads natural ${r.check.after.score}/100, was ${r.check.before.score}; every number, name, quote and citation kept).`;
          }
        } catch {
          // As written when the rewrite can't run (no model, too long).
        }
      }
      let out;
      try {
        out = makeDocument(app, args, { ...(conv ? { conversationId: conv.id } : {}), keep: !conv?.private });
      } catch (err) {
        if (err instanceof DocError) throw new ToolError(err.message);
        throw err;
      }
      const { made, data, mime } = out;
      // 5.2.0: Closed-loop HTML/Form Runtime Syntax + Chromium Screenshot + Vision Self-Critique.
      let verifyNote = '';
      if (made.format === 'html' && made.spec.rawHtml && typeof args.content === 'string') {
        const isForm = /<form\b|<input\b|<select\b|<textarea\b/i.test(args.content);
        const audit = auditHtmlFormArtifact(args.content, { isForm, captureScreenshot: !conv?.private && !app.member && !app.demo });
        if (!audit.ok) {
          recordVerificationCatch(app, { domain: isForm ? 'interactive_form' : 'visual_design', tool: 'make_document', issue: audit.errors.join('; ') });
          verifyNote = ` [Form/HTML verification FAILED — call make_document with basedOn: ${made.id} to fix immediately before finishing: ${audit.errors.join(' | ')}]`;
        } else if (audit.screenshot && !ctx.signal.aborted) {
          try {
            const st = app.settings.get();
            const route = st.routes?.vision ?? (st.defaultProviderId ? { providerId: st.defaultProviderId, model: st.defaultModel } : undefined);
            if (route?.providerId) {
              const resolved = resolveProvider(app, route.providerId, route.model ?? null, { purpose: 'form-vision-audit' });
              if (seesPictures(resolved.provider.config)) {
                let raw = '';
                const stream = resolved.provider.stream({
                  model: resolved.model,
                  maxTokens: 220,
                  temperature: 0,
                  reasoning: 'none',
                  signal: AbortSignal.any([AbortSignal.timeout(20_000), ctx.signal]),
                  messages: [
                    {
                      role: 'system',
                      content:
                        'You audit a rendered HTML form/document screenshot. Reply ONLY with compact JSON: {"score":1-10,"ok":true|false,"issues":"brief concrete layout/contrast/clipping bugs or none"}. Mark ok:false only if layout is visibly broken, unreadable, blank, or missing requested fields.',
                    },
                    {
                      role: 'user',
                      content: `Audit rendered "${made.title}" (${isForm ? 'interactive form' : 'HTML visual'}).`,
                      images: [{ mime: 'image/png', data: audit.screenshot.toString('base64') }],
                    },
                  ],
                });
                for await (const ev of stream) if (ev.type === 'text') raw += ev.text;
                const a = raw.indexOf('{');
                const z = raw.lastIndexOf('}');
                if (a >= 0 && z > a) {
                  const p = JSON.parse(raw.slice(a, z + 1)) as { score?: number; ok?: boolean; issues?: string };
                  const score = Math.max(1, Math.min(10, Number(p.score) || 8));
                  if (p.ok === false || score < 7) {
                    const issues = String(p.issues || 'layout needs polish').slice(0, 220);
                    recordVerificationCatch(app, { domain: isForm ? 'interactive_form' : 'visual_design', tool: 'make_document', issue: `Visual audit ${score}/10: ${issues}` });
                    verifyNote = ` [Visual layout audit flagged (${score}/10): ${issues} — call make_document with basedOn: ${made.id} to fix this cleanly before answering.]`;
                  } else {
                    verifyNote = ` (Runtime & visual layout verified ${score}/10.)`;
                  }
                }
              }
            }
          } catch {
            /* best-effort vision audit */
          }
        }
      }
      // 5.3.0: Formula-Audited Business Spreadsheets (catches #REF!/#DIV/0!/circular sums before delivery).
      if (made.format === 'xlsx' || made.format === 'csv') {
        const sheetAudit = auditSpreadsheetSpec(made.spec);
        if (!sheetAudit.ok) {
          recordVerificationCatch(app, {
            domain: 'spreadsheet',
            tool: 'make_document',
            issue: sheetAudit.errors.join(' | '),
          });
          verifyNote = ` [SPREADSHEET AUDIT FAILED — fix before finishing via make_document(basedOn: ${made.id}): ${sheetAudit.errors.join('; ')}]`;
        } else if (sheetAudit.formulasChecked > 0) {
          verifyNote = ` (Formula audit passed: ${sheetAudit.formulasChecked} formula(s) verified across ${sheetAudit.sheetsChecked} sheet(s).${sheetAudit.warnings.length ? ` Note: ${sheetAudit.warnings[0]}` : ''})`;
        }
      }
      // 5.3.0: Page-by-Page Visual QA for generated PDFs when pdftoppm + Vision are available.
      if (made.format === 'pdf' && !verifyNote && process.env.NOETREL_SKIP_VISION_CRITIQUE !== '1' && !ctx.signal.aborted) {
        const pagePngs = renderPdfPagesToPng(data, { maxPages: 2, dpi: 120 });
        if (pagePngs.length) {
          try {
            const st = app.settings.get();
            const route = st.routes?.vision ?? (st.defaultProviderId ? { providerId: st.defaultProviderId, model: st.defaultModel } : undefined);
            if (route?.providerId) {
              const resolved = resolveProvider(app, route.providerId, route.model ?? null, { purpose: 'pdf-vision-audit' });
              if (seesPictures(resolved.provider.config)) {
                let out = '';
                const stream = resolved.provider.stream({
                  model: resolved.model,
                  maxTokens: 180,
                  temperature: 0,
                  reasoning: 'none',
                  signal: AbortSignal.any([AbortSignal.timeout(20_000), ctx.signal]),
                  messages: [
                    {
                      role: 'system',
                      content: 'You are a strict PDF print/layout QA reviewer. Inspect the rendered PDF page(s) and return JSON ONLY: {"score":1-10,"issues":["..."]}. Flag clipped text, overlapping columns, broken margins, or blank pages.',
                    },
                    {
                      role: 'user',
                      content: `Audit generated PDF "${made.title}" (${pagePngs.length} preview page(s)).`,
                      images: pagePngs.map((p) => ({ mime: 'image/png', data: p.toString('base64') })),
                    },
                  ],
                });
                for await (const ev of stream) if (ev.type === 'text') out += ev.text;
                const m = out.match(/\{[\s\S]*\}/);
                if (m) {
                  const parsed = JSON.parse(m[0]) as { score?: number; issues?: string[] };
                  const score = Math.max(1, Math.min(10, Number(parsed.score ?? 8)));
                  const issues = Array.isArray(parsed.issues) ? parsed.issues.map(String).filter(Boolean) : [];
                  if (score < 7 && issues.length) {
                    recordVerificationCatch(app, { domain: 'pdf_document', tool: 'make_document', issue: `PDF visual QA (${score}/10): ${issues.join(' | ')}` });
                    verifyNote = ` [PDF Visual QA flagged issues (${score}/10): ${issues.join('; ')} — refine via make_document(basedOn: ${made.id}) before replying.]`;
                  } else {
                    verifyNote = ` (PDF layout visual QA passed ${score}/10.)`;
                  }
                }
              }
            }
          } catch {
            /* best-effort PDF visual QA */
          }
        }
      }
      const shared = shareMade(app, ctx, conv, made, data, mime);
      const where = [shared ? (made.spec.rawHtml ? 'it is in the chat and opens beside it, running in a sandbox (no internet unless the owner allows it)' : 'it is in the chat with Download, Open and Make changes buttons') : '', made.libraryId ? `it is saved in the Library (document ${made.libraryId})` : ''].filter(Boolean).join(', and ');
      return `Made “${made.title}” as a ${FORMAT_LABEL[made.format]} (${made.name}, ${humanSize(data.length)}), document #${made.id}${made.version > 1 ? `, version ${made.version}` : ''}.${where ? ` ${where[0].toUpperCase()}${where.slice(1)}.` : ''}${styled}${verifyNote} Tell the owner in a sentence; don't paste the content again. To change it later, call make_document with basedOn: ${made.id}.`;
    },
  };
}

/** The chat card for a made document (and the real file in Telegram, Discord and plugin chats). */
export function shareMade(app: AppContext, ctx: ToolContext, conv: Conversation | undefined, made: MadeDoc, data: Buffer, mime: string): boolean {
  if (!conv || !ctx.attachFile || fileQuotaHit(app, data.length)) return false;
  const hash = sha256(data);
  const copy = join(sharedDir(app), hash);
  if (!existsSync(copy)) writeFileSync(copy, data, { mode: 0o600 });
  const keep = (app.settings.get() as { chats?: { media?: { sentKeepDays?: number } } }).chats?.media?.sentKeepDays;
  const days = [7, 30, 90].includes(Number(keep)) ? Number(keep) : 30;
  const ch = conv.channel;
  const id = recordShared(app, { conversationId: conv.id, direction: 'out', bridge: ch.startsWith('telegram') ? 'telegram' : ch.startsWith('discord') ? 'discord' : ch.startsWith('plugin-') ? ch : 'web', chatKey: conv.channelKey ?? conv.id, sender: 'her', kind: 'file', name: made.name, mime, bytes: data.length, path: copy, status: 'ok', expiresAt: new Date(app.now().getTime() + days * 86_400_000).toISOString() });
  ctx.attachFile({ id, name: made.name, mime, bytes: data.length, made: { id: made.id, format: made.format, version: made.version, title: made.title, ...(made.spec.edited && made.spec.edited.kind !== 'draft' ? { kept: true } : {}), ...(made.spec.rawHtml ? { live: true } : {}) } });
  return true;
}
