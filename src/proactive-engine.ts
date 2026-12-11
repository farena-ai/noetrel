// 5.0.6: Invisible Intelligence Engine —
//   1. Silent Intent & Tool Pre-Warming (surface the exact right tools on turn 1 without find_tools friction)
//   2. Automatic Ambient Grounding (inject compact host system_info snapshot when the user references the machine/server)
//   3. Visual Artifact Self-Critique (catch broken HTML/SVG structure or unfinished TODO/placeholder stubs before delivery)
//   4. Adaptive Effort Classification (casual | creative | engineering)
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { buildRepoMap } from './repo-map.ts';
import { detectVerifyCommand } from './verify-gate.ts';
import { brandKitPromptLine, type CompanyBrandKit } from './brand-kit.ts';
import { spaceProfilePromptLine, type SpaceProfile } from './spaces.ts';

export type ProactiveIntent =
  | 'visual_design'
  | 'interactive_form'
  | 'pdf_document'
  | 'spreadsheet'
  | 'brand_kit'
  | 'business_ops'
  | 'blueprint'
  | 'system_inspect'
  | 'research'
  | 'organize_chats'
  | 'coding'
  | 'casual';

export type AdaptiveEffort = 'casual' | 'creative' | 'engineering';

export interface ProactiveTurnPlan {
  intents: ProactiveIntent[];
  effort: AdaptiveEffort;
  prewarmTools: string[];
  notes: string[];
}

export function detectTurnIntents(text: string): ProactiveIntent[] {
  const s = String(text || '').trim();
  if (!s) return ['casual'];
  const intents: ProactiveIntent[] = [];

  if (/\b(postcard|poster|logo|artwork|illustrat\w*|paint|draw|banner|greeting card|vintage|visual design|(?:make|create|generate|render|produce) (?:me )?(?:a |an )?(?:high[- ]?res(?:olution)? |detailed |custom |vintage |new )?(?:image|picture|photo|graphic|artwork|visual|illustration))\b/i.test(s)) {
    intents.push('visual_design');
  }
  if (/\b(form|intake|survey|calculator|tracker|dashboard|checklist|interactive (?:page|widget|app|tool)|mini[- ]?app)\b/i.test(s) && /\b(design|build|make|create|generate)\b/i.test(s)) {
    intents.push('interactive_form');
  }
  if (/\b(pdf|fillable (?:pdf|form)|invoice|proposal pdf|contract pdf|application form|intake form|resume pdf|certificate pdf|printable form|fill (?:out|in) (?:this |the )?pdf|stamp (?:this |the )?pdf|sign (?:this |the )?pdf|w-?9|nda pdf)\b/i.test(s) && /\b(design|build|make|create|generate|draft|write|export|fill|stamp|sign|complete)\b/i.test(s)) {
    intents.push('pdf_document');
  }
  if (/\b(spreadsheet|excel|xlsx|csv|budget sheet|expense sheet|profit and loss|p&l|financial model|reconcile|pivot|chart from csv|analyze (?:this |the )?(?:csv|excel|data|spreadsheet))\b/i.test(s)) {
    intents.push('spreadsheet');
  }
  if (/\b(brand kit|company brand|brand colors|brand palette|promo kit|launch kit|marketing kit|campaign kit|company profile)\b/i.test(s)) {
    intents.push('brand_kit');
  }
  if (/\b(taskflow|workflow|track (?:clients|leads|invoices|jobs|inventory|orders)|ops table|business table|crm|publish (?:this |the )?form|host (?:this |the )?form|live form link|watch (?:this |the )?folder|drop folder)\b/i.test(s)) {
    intents.push('business_ops');
  }
  if (/\b(blueprint|set up a (?:space|workspace) to run|vertical pack|industry pack|memory\.md|sync memory|scan (?:this |the )?skill|space isolation)\b/i.test(s)) {
    intents.push('blueprint');
  }
  if (/\b(this computer|this server|(?:computer|server|machine)(?: or (?:computer|server|machine))? (?:you|it|she|sara|noetrel) (?:lives?|runs?) on|hostname|uptime|cpu|ram|memory usage|disk space|server slow|machine specs|system info)\b/i.test(s)) {
    intents.push('system_inspect');
  }
  if (/\b(research|deep dive|find out everything|compare options|investigate thoroughly)\b/i.test(s)) {
    intents.push('research');
  }
  if (/\b(organize (?:my )?chats|clean up (?:my )?chats|group (?:my )?chats|archive old chats|tidy (?:my )?chats)\b/i.test(s)) {
    intents.push('organize_chats');
  }
  if (/\b(refactor|fix (?:the |this )?(?:bug|error|crash|issue)|unit test|pull request|typescript|eslint|compile error|stack trace|git diff|commit|implement (?:a |the )?(?:feature|endpoint|function|class|component)|debug (?:this|the)|patch (?:this|the))\b/i.test(s)) {
    intents.push('coding');
  }

  return intents.length ? intents : ['casual'];
}

export function buildHostGroundingLine(): string {
  const cpus = os.cpus();
  const totalGb = (os.totalmem() / 1024 ** 3).toFixed(1);
  const freeGb = (os.freemem() / 1024 ** 3).toFixed(1);
  const upHrs = (os.uptime() / 3600).toFixed(1);
  return `[Ambient host info (verified live facts from this machine right now — use these real values directly and NEVER invent placeholder hostnames like SARA-SERVER-01): hostname=${os.hostname()}, os=${os.platform()} ${os.release()} (${os.arch()}), cpu=${cpus[0]?.model ?? 'unknown'} (${cpus.length} cores), ram=${freeGb}/${totalGb} GB free, uptime=${upHrs}h, node=${process.version}]`;
}

/** 5.0.7: True when the turn is an active creative, engineering, or system-action task (suppress unrelated follow-up noise). */
export function isTaskFocused(plan: ProactiveTurnPlan): boolean {
  return plan.effort !== 'casual' || plan.intents.some((i) => i !== 'casual');
}

/** 5.2.0: Turn-1 Codebase Grounding — injects compact Symbol Repo Map, git status, and verify command so coding starts accurately on step 1. */
export function buildCodingGroundingNote(workspaceDir: string | undefined): string | undefined {
  if (!workspaceDir || !existsSync(workspaceDir)) return undefined;
  const parts: string[] = [];
  const verifyCmd = detectVerifyCommand(workspaceDir);
  if (verifyCmd) parts.push(`verify_cmd: ${verifyCmd}`);
  if (existsSync(join(workspaceDir, '.git'))) {
    try {
      const status = execFileSync('git', ['status', '-sb'], {
        cwd: workspaceDir,
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true,
      })
        .trim()
        .split(/\r?\n/)
        .slice(0, 12)
        .join(' | ');
      if (status) parts.push(`git: ${status}`);
    } catch {
      /* ignore */
    }
  }
  const map = buildRepoMap(workspaceDir, 1800);
  if (map.summary) parts.push(`symbols (${map.filesScanned} files):\n${map.summary}`);
  if (!parts.length) return undefined;
  return `[Turn-1 workspace codebase grounding (read-only live snapshot — edit accurately and verify with ${verifyCmd || 'tests/typecheck'} before finishing):\n${parts.join('\n')}]`;
}

export function buildProactiveTurnPlan(
  text: string,
  opts: { partner?: boolean; outside?: boolean; recentUserText?: string; workspaceDir?: string; codingMode?: boolean; activeBrandKit?: CompanyBrandKit; activeSpaceProfile?: SpaceProfile } = {},
): ProactiveTurnPlan {
  let intents = detectTurnIntents(text);
  const prewarm = new Set<string>();
  const notes: string[] = [];

  if (opts.partner || opts.outside) {
    return { intents: ['casual'], effort: 'casual', prewarmTools: [], notes: [] };
  }

  // 5.0.7: Carry active task context across short follow-ups ("Yes, go ahead", "Can you create a high res image", "Make it darker").
  const trimmed = String(text || '').trim();
  if (opts.recentUserText && trimmed.length > 0 && trimmed.length < 140) {
    const prev = detectTurnIntents(opts.recentUserText).filter((i) => i !== 'casual');
    if (prev.length) {
      const merged = new Set<ProactiveIntent>(intents.filter((i) => i !== 'casual'));
      if (merged.size === 0 || (merged.has('visual_design') && prev.includes('system_inspect'))) {
        for (const p of prev) merged.add(p);
        intents = [...merged];
      }
    }
  }

  if (intents.includes('visual_design')) {
    for (const t of ['image_make', 'make_document', 'system_info', 'write_file']) prewarm.add(t);
    notes.push(
      '[Silent studio direction: this is a visual design request. Pick ONE medium only (never generate both an HTML document and images in the same turn) and deliver ONE single best finished piece (count: 1 unless the user explicitly asks for multiple variations). Prefer image_make for illustrations, postcards, posters, logos, and artwork; use make_document (format "html") only for interactive layouts/forms or if no image generator is configured. Once image_make says "Image attached to your reply", present it briefly without calling image_make again or calling send_file. Never output a plain text PDF unless explicitly asked, and do not stall with questions.]',
    );
  }

  if (intents.includes('interactive_form')) {
    for (const t of ['make_document', 'write_file', 'system_info']) prewarm.add(t);
    notes.push(
      '[Silent studio direction: this is an interactive form/tool request. Deliver ONE complete, responsive, self-contained HTML deliverable via make_document (format "html") with polished visual hierarchy, client-side validation, live calculated previews/totals, smart defaults, and @media print + a Print/Save PDF button. It will be automatically audited for JS syntax and visual layout—if verification flags an issue, fix it with basedOn before finishing.]',
    );
  }

  if (intents.includes('pdf_document')) {
    for (const t of ['make_document', 'fill_document', 'pdf_stamp', 'brand_kit', 'system_info']) prewarm.add(t);
    notes.push(
      '[Silent studio direction: this is a PDF / printable form request. Pick the strongest PDF mode: (1) To fill an existing uploaded AcroForm PDF use fill_document, or for flat/scanned PDFs use pdf_stamp (action="inspect" then action="stamp"); (2) To create a new fillable PDF form with clickable checkboxes, text boxes, date boxes, or signature lines, call make_document(format="pdf", fields=[...]); (3) For styled invoices, proposals, reports, certificates, or resumes, pass full print-styled <!doctype html> with clean CSS typography, color bands, tables, and @page rules to make_document(format="pdf") so Chromium renders a studio-grade vector PDF. Deliver ONE single finished file.]',
    );
  }

  if (intents.includes('spreadsheet')) {
    for (const t of ['make_document', 'data_run', 'fill_document']) prewarm.add(t);
    notes.push(
      '[Silent studio direction: this is a spreadsheet/data task. Use make_document(format="xlsx") for clean formula-audited workbooks (never leave #REF!/#DIV/0! or self-referential circular sums), or use data_run (Python/Node) for heavy CSV analysis, charting, or multi-file batch transforms.]',
    );
  }

  if (intents.includes('brand_kit')) {
    for (const t of ['brand_kit', 'make_document', 'image_make']) prewarm.add(t);
  }

  if (intents.includes('blueprint')) {
    for (const t of ['blueprint', 'memory_markdown', 'skill_scan', 'ops_table', 'brand_kit', 'compile_skill', 'time_travel']) prewarm.add(t);
  }
  if (intents.includes('business_ops')) {
    for (const t of ['taskflow', 'ops_table', 'form_host', 'folder_watch', 'make_document', 'omnichannel', 'browser_operator', 'compile_skill', 'time_travel']) prewarm.add(t);
  }

  if (opts.activeSpaceProfile) {
    notes.push(spaceProfilePromptLine(opts.activeSpaceProfile));
  }

  if (
    opts.activeBrandKit &&
    (intents.includes('visual_design') || intents.includes('interactive_form') || intents.includes('pdf_document') || intents.includes('brand_kit'))
  ) {
    notes.push(brandKitPromptLine(opts.activeBrandKit));
  }

  if (intents.includes('system_inspect')) {
    prewarm.add('system_info');
    notes.push(buildHostGroundingLine());
  }

  if (intents.includes('research')) {
    for (const t of ['research_start', 'research_read', 'web_search', 'web_fetch']) prewarm.add(t);
  }

  if (intents.includes('organize_chats')) {
    for (const t of ['organize_chats', 'archive_conversations']) prewarm.add(t);
  }

  if (intents.includes('coding') || opts.codingMode) {
    for (const t of [
      'read_file',
      'edit_file',
      'write_file',
      'search',
      'shell',
      'shell_session',
      'code_diagnostics',
      'code_definition',
      'code_references',
      'code_rename',
      'delegate_workers',
      'visual_qa',
      'sandbox_exec',
      'github_workflow',
    ]) prewarm.add(t);
    const ground = buildCodingGroundingNote(opts.workspaceDir);
    if (ground) notes.push(ground);
  }

  const effort: AdaptiveEffort = intents.includes('coding') || intents.includes('research') || opts.codingMode
    ? 'engineering'
    : intents.includes('visual_design') || intents.includes('interactive_form') || intents.includes('pdf_document')
      ? 'creative'
      : 'casual';

  return {
    intents,
    effort,
    prewarmTools: [...prewarm],
    notes,
  };
}

/** Layer 3: Fast invisible self-critique for HTML/SVG visual artifacts & interactive forms. */
export function validateVisualArtifact(content: string, ext: string): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  const raw = String(content || '');
  const trimmed = raw.trim();
  if (trimmed.length < 40) {
    issues.push('Visual artifact is suspiciously empty or truncated.');
    return { ok: false, issues };
  }
  if (/\b(TODO|FIXME|Lorem ipsum|\[insert [^\]]+\])\b/i.test(trimmed)) {
    issues.push('Contains unfinished placeholder text (TODO / Lorem ipsum / [insert ...]) — replace with real polished content before delivering.');
  }
  const lower = ext.toLowerCase();
  if (lower === '.svg') {
    if (!/<svg\b/i.test(trimmed) || !/<\/svg>/i.test(trimmed)) {
      issues.push('SVG file is missing a balanced <svg>...</svg> root element.');
    }
  } else if (lower === '.html' || lower === '.htm') {
    const openSvg = (trimmed.match(/<svg\b/gi) ?? []).length;
    const closeSvg = (trimmed.match(/<\/svg>/gi) ?? []).length;
    if (openSvg !== closeSvg) {
      issues.push(`Unbalanced <svg> tags (${openSvg} open vs ${closeSvg} closed).`);
    }
    const openScript = (trimmed.match(/<script\b/gi) ?? []).length;
    const closeScript = (trimmed.match(/<\/script>/gi) ?? []).length;
    if (openScript !== closeScript) {
      issues.push(`Unbalanced <script> tags (${openScript} open vs ${closeScript} closed).`);
    }
  }
  return { ok: issues.length === 0, issues };
}
