// 5.0.6: Invisible Intelligence Engine —
//   1. Silent Intent & Tool Pre-Warming (surface the exact right tools on turn 1 without find_tools friction)
//   2. Automatic Ambient Grounding (inject compact host system_info snapshot when the user references the machine/server)
//   3. Visual Artifact Self-Critique (catch broken HTML/SVG structure or unfinished TODO/placeholder stubs before delivery)
//   4. Adaptive Effort Classification (casual | creative | engineering)
import os from 'node:os';

export type ProactiveIntent =
  | 'visual_design'
  | 'interactive_form'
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
  if (/\b(this computer|this server|(?:computer|server|machine)(?: or (?:computer|server|machine))? (?:you|it|she|sara|noetrel) (?:lives?|runs?) on|hostname|uptime|cpu|ram|memory usage|disk space|server slow|machine specs|system info)\b/i.test(s)) {
    intents.push('system_inspect');
  }
  if (/\b(research|deep dive|find out everything|compare options|investigate thoroughly)\b/i.test(s)) {
    intents.push('research');
  }
  if (/\b(organize (?:my )?chats|clean up (?:my )?chats|group (?:my )?chats|archive old chats|tidy (?:my )?chats)\b/i.test(s)) {
    intents.push('organize_chats');
  }
  if (/\b(refactor|fix (?:the |this )?bug|unit test|pull request|typescript|eslint|compile error|stack trace|git diff|commit)\b/i.test(s)) {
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

export function buildProactiveTurnPlan(text: string, opts: { partner?: boolean; outside?: boolean; recentUserText?: string } = {}): ProactiveTurnPlan {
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
      '[Silent studio direction: this is an interactive form/tool request. Deliver a complete, responsive, self-contained HTML deliverable (make_document with format "html") with polished visual hierarchy, client-side validation, live calculated previews/totals, smart defaults, and print/export support on the very first try.]',
    );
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

  if (intents.includes('coding')) {
    for (const t of ['read_file', 'edit_file', 'write_file', 'search', 'shell']) prewarm.add(t);
  }

  const effort: AdaptiveEffort = intents.includes('coding') || intents.includes('research')
    ? 'engineering'
    : intents.includes('visual_design') || intents.includes('interactive_form')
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
