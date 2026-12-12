// 5.1.0: Recursive Self-Improvement Engine —
//   1. Deterministic friction & mistake detection after every owner turn (zero LLM cost on clean turns)
//   2. Recursive lesson verification loop (tracks applied/success/failure counts, auto-promotes winners, auto-retires duds)
//   3. Background & on-demand reflection cycles synthesizing domain-scoped rules, reusable SKILL.md skills, and harness proposals
//   4. Strictly safety-preserving: never modifies src/safety.ts, vault, approvals, or policy limits.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './chat.ts';
import { resolveProvider } from './chat.ts';
import type { Tool } from './tools/types.ts';

export interface SelfImproveConfig {
  enabled: boolean;
  autoSkills: boolean;
  autoPropose: boolean;
}

export interface SelfLesson {
  id: number;
  domain: string;
  rule: string;
  source: string;
  confidence: number;
  appliedCount: number;
  successCount: number;
  failureCount: number;
  skillName: string | null;
  status: 'active' | 'promoted' | 'retired';
  createdAt: string;
  updatedAt: string;
}

export interface SelfProposal {
  id: number;
  title: string;
  symptom: string;
  rootCause: string;
  targetArea: string;
  suggestedAction: string;
  status: 'open' | 'researched' | 'implemented' | 'dismissed';
  createdAt: string;
  updatedAt: string;
}

export interface SelfCycle {
  id: number;
  triggerKind: string;
  summary: string;
  lessonsAdded: number;
  skillsCreated: number;
  proposalsAdded: number;
  createdAt: string;
}

const VALID_DOMAINS = new Set(['visual_design', 'interactive_form', 'pdf_document', 'spreadsheet', 'brand_kit', 'system_inspect', 'research', 'organize_chats', 'coding', 'discord', 'general']);
const initialized = new WeakSet<DatabaseSync>();
const lastCycleByConv = new Map<string, number>();

export function selfImproveConfig(app: AppContext): SelfImproveConfig {
  const raw = (app.settings.get() as { selfImprove?: Partial<SelfImproveConfig> }).selfImprove;
  return {
    enabled: raw?.enabled !== false,
    autoSkills: raw?.autoSkills !== false,
    autoPropose: raw?.autoPropose !== false,
  };
}

export function updateSelfImproveConfig(app: AppContext, patch: Partial<SelfImproveConfig>): SelfImproveConfig {
  const cur = selfImproveConfig(app);
  const next: SelfImproveConfig = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
    autoSkills: patch.autoSkills !== undefined ? Boolean(patch.autoSkills) : cur.autoSkills,
    autoPropose: patch.autoPropose !== undefined ? Boolean(patch.autoPropose) : cur.autoPropose,
  };
  app.settings.update({ selfImprove: next } as never);
  return next;
}

export function ensureSelfImproveTables(db: DatabaseSync): void {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS self_lessons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      domain TEXT NOT NULL DEFAULT 'general',
      rule TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'auto',
      confidence REAL NOT NULL DEFAULT 0.65,
      applied_count INTEGER NOT NULL DEFAULT 0,
      success_count INTEGER NOT NULL DEFAULT 0,
      failure_count INTEGER NOT NULL DEFAULT 0,
      skill_name TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS self_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      symptom TEXT NOT NULL,
      root_cause TEXT NOT NULL,
      target_area TEXT NOT NULL DEFAULT 'harness',
      suggested_action TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS self_cycles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trigger_kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      lessons_added INTEGER NOT NULL DEFAULT 0,
      skills_created INTEGER NOT NULL DEFAULT 0,
      proposals_added INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
  `);
  initialized.add(db);
}

function normDomain(d: string | undefined): string {
  const v = String(d || 'general').trim().toLowerCase();
  return VALID_DOMAINS.has(v) ? v : 'general';
}

const CORRECTION_RE = /\b(that(?:'s| is) wrong|not what i asked|still (?:wrong|broken|not right|doesn'?t work)|what does that have to do|why did you|you missed|that didn'?t work|failed again|not correct|was not correct|wasn'?t right|fix that|try again)\b/i;
const GAP_RE = /\b(i (?:cannot|can't|don't have|do not have) (?:a tool|access|the ability)|not configured|no (?:openai|grok|gpu) key|couldn'?t find a tool)\b/i;

export interface FrictionReport {
  hasFriction: boolean;
  userCorrected: boolean;
  toolErrors: { name: string; output: string }[];
  capabilityGap: boolean;
  reasons: string[];
}

/** Deterministic zero-cost detector for mistakes, user corrections, and capability gaps. */
export function detectFrictionSignals(input: {
  userText: string;
  receipts: { name: string; status: string; output: string }[];
  replyText: string;
}): FrictionReport {
  const reasons: string[] = [];
  const userCorrected = CORRECTION_RE.test(String(input.userText || ''));
  if (userCorrected) reasons.push('owner correction or dissatisfaction signal');
  const toolErrors = (input.receipts ?? [])
    .filter((r) => r.status === 'error')
    .map((r) => ({ name: r.name, output: String(r.output || '').slice(0, 240) }));
  if (toolErrors.length) reasons.push(`${toolErrors.length} tool error(s): ${toolErrors.map((e) => e.name).join(', ')}`);
  const capabilityGap = GAP_RE.test(String(input.replyText || ''));
  if (capabilityGap) reasons.push('capability or setup gap encountered');
  return {
    hasFriction: userCorrected || toolErrors.length > 0 || capabilityGap,
    userCorrected,
    toolErrors,
    capabilityGap,
    reasons,
  };
}

export function addSelfLesson(
  app: AppContext,
  input: { domain?: string; rule: string; source?: string; confidence?: number; skillName?: string | null },
): SelfLesson {
  const db = app.store.db;
  ensureSelfImproveTables(db);
  const domain = normDomain(input.domain);
  const rule = String(input.rule || '').replace(/\s+/g, ' ').trim().slice(0, 360);
  if (!rule) throw new Error('Lesson rule cannot be empty.');
  const now = (app.now?.() ?? new Date()).toISOString();
  // Deduplicate near-identical active/promoted lessons in the same domain.
  const existing = db
    .prepare("SELECT id, confidence FROM self_lessons WHERE domain = ? AND status != 'retired' AND lower(rule) = lower(?) LIMIT 1")
    .get(domain, rule) as { id: number; confidence: number } | undefined;
  if (existing) {
    const nextConf = Math.min(1, Number(existing.confidence) + 0.08);
    db.prepare('UPDATE self_lessons SET confidence = ?, updated_at = ? WHERE id = ?').run(nextConf, now, existing.id);
    return getSelfLesson(db, existing.id)!;
  }
  const conf = Math.max(0.2, Math.min(1, Number(input.confidence ?? 0.65)));
  const r = db
    .prepare('INSERT INTO self_lessons (domain, rule, source, confidence, skill_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(domain, rule, String(input.source || 'auto').slice(0, 60), conf, input.skillName ?? null, 'active', now, now);
  return getSelfLesson(db, Number(r.lastInsertRowid))!;
}

function mapLesson(r: Record<string, unknown>): SelfLesson {
  return {
    id: Number(r.id),
    domain: String(r.domain),
    rule: String(r.rule),
    source: String(r.source),
    confidence: Number(r.confidence),
    appliedCount: Number(r.applied_count),
    successCount: Number(r.success_count),
    failureCount: Number(r.failure_count),
    skillName: r.skill_name ? String(r.skill_name) : null,
    status: String(r.status) as SelfLesson['status'],
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function getSelfLesson(db: DatabaseSync, id: number): SelfLesson | undefined {
  const row = db.prepare('SELECT * FROM self_lessons WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? mapLesson(row) : undefined;
}

export function addSelfProposal(
  app: AppContext,
  input: { title: string; symptom: string; rootCause: string; targetArea?: string; suggestedAction: string },
): SelfProposal {
  const db = app.store.db;
  ensureSelfImproveTables(db);
  const now = (app.now?.() ?? new Date()).toISOString();
  const title = String(input.title || '').trim().slice(0, 140);
  if (!title) throw new Error('Proposal title is required.');
  const dup = db.prepare("SELECT id FROM self_proposals WHERE status = 'open' AND lower(title) = lower(?) LIMIT 1").get(title) as { id: number } | undefined;
  if (dup) {
    db.prepare('UPDATE self_proposals SET updated_at = ? WHERE id = ?').run(now, dup.id);
    const row = db.prepare('SELECT * FROM self_proposals WHERE id = ?').get(dup.id) as Record<string, unknown>;
    return mapProposal(row);
  }
  const r = db
    .prepare('INSERT INTO self_proposals (title, symptom, root_cause, target_area, suggested_action, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(
      title,
      String(input.symptom || '').trim().slice(0, 400),
      String(input.rootCause || '').trim().slice(0, 400),
      String(input.targetArea || 'harness').trim().slice(0, 80),
      String(input.suggestedAction || '').trim().slice(0, 500),
      'open',
      now,
      now,
    );
  const row = db.prepare('SELECT * FROM self_proposals WHERE id = ?').get(Number(r.lastInsertRowid)) as Record<string, unknown>;
  return mapProposal(row);
}

function mapProposal(r: Record<string, unknown>): SelfProposal {
  return {
    id: Number(r.id),
    title: String(r.title),
    symptom: String(r.symptom),
    rootCause: String(r.root_cause),
    targetArea: String(r.target_area),
    suggestedAction: String(r.suggested_action),
    status: String(r.status) as SelfProposal['status'],
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function setProposalStatus(app: AppContext, id: number, status: SelfProposal['status']): boolean {
  const db = app.store.db;
  ensureSelfImproveTables(db);
  const now = (app.now?.() ?? new Date()).toISOString();
  const r = db.prepare('UPDATE self_proposals SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
  return Number(r.changes) > 0;
}

export function retireSelfLesson(app: AppContext, id: number): boolean {
  const db = app.store.db;
  ensureSelfImproveTables(db);
  const now = (app.now?.() ?? new Date()).toISOString();
  const r = db.prepare("UPDATE self_lessons SET status = 'retired', updated_at = ? WHERE id = ?").run(now, id);
  return Number(r.changes) > 0;
}

/** Writes a strictly valid Agent Skill (SKILL.md) under <dataDir>/skills/learned-<slug>/SKILL.md. */
export function synthesizeSkillFile(
  dataDir: string,
  input: { name: string; description: string; instructions: string },
): { slug: string; path: string } {
  const rawSlug = String(input.name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/--+/g, '-')
    .slice(0, 48);
  const slug = rawSlug.startsWith('learned-') ? rawSlug : `learned-${rawSlug || 'capability'}`;
  const desc = String(input.description || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 400);
  const body = String(input.instructions || '').trim().slice(0, 8000);
  if (!desc || !body) throw new Error('Skill description and instructions are required.');
  const dir = join(dataDir, 'skills', slug);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const filePath = join(dir, 'SKILL.md');
  const yamlDesc = JSON.stringify(desc);
  const content = `---\nname: ${slug}\ndescription: ${yamlDesc}\nmetadata:\n  sara-source: self-improve\n---\n\n${body}\n`;
  writeFileSync(filePath, content, 'utf8');
  return { slug, path: filePath };
}

/** Pulls at most 3 high-confidence, domain-matched lessons for the current turn (never injects unrelated noise). */
export function selectLessonsForTurn(app: AppContext, intents: string[]): { ids: number[]; note: string | undefined } {
  if (!selfImproveConfig(app).enabled) return { ids: [], note: undefined };
  const db = app.store.db;
  ensureSelfImproveTables(db);
  const domains = [...new Set(intents.filter((i) => i && i !== 'casual').map(normDomain))];
  if (!domains.length) return { ids: [], note: undefined };
  const placeholders = domains.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT * FROM self_lessons
       WHERE status IN ('promoted', 'active') AND confidence >= 0.45 AND domain IN (${placeholders})
       ORDER BY (CASE WHEN status = 'promoted' THEN 0 ELSE 1 END), confidence DESC, success_count DESC, id DESC
       LIMIT 3`,
    )
    .all(...domains) as Record<string, unknown>[];
  if (!rows.length) return { ids: [], note: undefined };
  const now = (app.now?.() ?? new Date()).toISOString();
  const ids: number[] = [];
  const lines: string[] = [];
  for (const r of rows) {
    const lesson = mapLesson(r);
    ids.push(lesson.id);
    db.prepare('UPDATE self_lessons SET applied_count = applied_count + 1, updated_at = ? WHERE id = ?').run(now, lesson.id);
    lines.push(`- [${lesson.domain}] ${lesson.rule}`);
  }
  return {
    ids,
    note: `[Self-improvement lessons learned from past turns — apply strictly to this ${domains.join('/')} task:\n${lines.join('\n')}]`,
  };
}

/** Recursive verification loop: promotes lessons that prevented errors and demotes/retires ones that did not help. */
export function recordLessonOutcomes(app: AppContext, appliedLessonIds: number[], succeeded: boolean): void {
  if (!appliedLessonIds.length) return;
  const db = app.store.db;
  ensureSelfImproveTables(db);
  const now = (app.now?.() ?? new Date()).toISOString();
  for (const id of appliedLessonIds) {
    const cur = getSelfLesson(db, id);
    if (!cur || cur.status === 'retired') continue;
    if (succeeded) {
      const nextSucc = cur.successCount + 1;
      const nextConf = Math.min(1, Math.round((cur.confidence + 0.08) * 100) / 100);
      const nextStatus: SelfLesson['status'] = nextSucc >= 2 && nextConf >= 0.8 ? 'promoted' : cur.status;
      db.prepare('UPDATE self_lessons SET success_count = ?, confidence = ?, status = ?, updated_at = ? WHERE id = ?').run(nextSucc, nextConf, nextStatus, now, id);
    } else {
      const nextFail = cur.failureCount + 1;
      const nextConf = Math.max(0.1, Math.round((cur.confidence - 0.18) * 100) / 100);
      const nextStatus: SelfLesson['status'] = nextFail >= 3 || nextConf < 0.3 ? 'retired' : 'active';
      db.prepare('UPDATE self_lessons SET failure_count = ?, confidence = ?, status = ?, updated_at = ? WHERE id = ?').run(nextFail, nextConf, nextStatus, now, id);
    }
  }
}

/** Runs one real reflection & synthesis cycle (model-assisted when a provider is ready, deterministic fallback otherwise). */
export async function runSelfImproveCycle(
  app: AppContext,
  opts: {
    triggerKind?: string;
    domain?: string;
    userText?: string;
    replyText?: string;
    toolErrors?: { name: string; output: string }[];
    focus?: string;
  } = {},
): Promise<{ cycle: SelfCycle; lessonsAdded: SelfLesson[]; skillsCreated: string[]; proposalsAdded: SelfProposal[] }> {
  const db = app.store.db;
  ensureSelfImproveTables(db);
  const cfg = selfImproveConfig(app);
  const now = (app.now?.() ?? new Date()).toISOString();
  const domain = normDomain(opts.domain);
  const lessonsAdded: SelfLesson[] = [];
  const skillsCreated: string[] = [];
  const proposalsAdded: SelfProposal[] = [];

  const existing = db
    .prepare("SELECT domain, rule, status, confidence FROM self_lessons WHERE status != 'retired' ORDER BY id DESC LIMIT 12")
    .all() as { domain: string; rule: string; status: string; confidence: number }[];

  let summary = '';
  let usedModel = false;
  try {
    const s = app.settings.get();
    const route = s.routes?.quick ?? (s.defaultProviderId ? { providerId: s.defaultProviderId, model: s.defaultModel } : undefined);
    if (route?.providerId) {
      const resolved = resolveProvider(app, route.providerId, route.model ?? null, { purpose: 'self-improve' });
      const context = [
        opts.focus ? `Focus: ${opts.focus}` : '',
        opts.userText ? `User request: ${opts.userText.slice(0, 600)}` : '',
        opts.toolErrors?.length ? `Tool errors:\n${opts.toolErrors.map((e) => `- ${e.name}: ${e.output}`).join('\n')}` : '',
        opts.replyText ? `Assistant reply excerpt: ${opts.replyText.slice(0, 500)}` : '',
        existing.length ? `Existing lessons:\n${existing.map((e) => `- [${e.domain}] ${e.rule}`).join('\n')}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');

      let raw = '';
      const stream = resolved.provider.stream({
        model: resolved.model,
        maxTokens: 700,
        temperature: 0.2,
        reasoning: 'none',
        signal: AbortSignal.timeout(30_000),
        messages: [
          {
            role: 'system',
            content:
              'You are Noetrel’s Recursive Self-Improvement synthesizer. Diagnose mistakes, tool errors, or capability gaps and emit compact JSON ONLY: {"summary":"1 sentence","lessons":[{"domain":"visual_design|interactive_form|system_inspect|research|organize_chats|coding|discord|general","rule":"short actionable rule to prevent recurrence"}],"skill":null or {"name":"slug","description":"when to use","instructions":"markdown steps"},"proposal":null or {"title":"short title","symptom":"what went wrong","rootCause":"why","targetArea":"module/area","suggestedAction":"concrete harness improvement"}}. Never propose weakening safety, approvals, or vault security. Emit at most 2 concise, high-signal lessons and only emit skill/proposal when genuinely valuable.',
          },
          {
            role: 'user',
            content: context || 'Review current harness performance and suggest one high-leverage operational improvement.',
          },
        ],
      });
      for await (const ev of stream) {
        if (ev.type === 'text') raw += ev.text;
      }
      const a = raw.indexOf('{');
      const z = raw.lastIndexOf('}');
      if (a >= 0 && z > a) {
        usedModel = true;
        const parsed = JSON.parse(raw.slice(a, z + 1)) as {
          summary?: string;
          lessons?: { domain?: string; rule?: string }[];
          skill?: { name?: string; description?: string; instructions?: string } | null;
          proposal?: { title?: string; symptom?: string; rootCause?: string; targetArea?: string; suggestedAction?: string } | null;
        };
        summary = String(parsed.summary || '').trim().slice(0, 300);
        for (const l of (parsed.lessons ?? []).slice(0, 2)) {
          if (l?.rule && String(l.rule).trim().length >= 12) {
            lessonsAdded.push(addSelfLesson(app, { domain: l.domain || domain, rule: String(l.rule), source: opts.triggerKind || 'reflection' }));
          }
        }
        if (cfg.autoSkills && parsed.skill?.name && parsed.skill?.description && parsed.skill?.instructions) {
          const sk = synthesizeSkillFile(app.dataDir, {
            name: String(parsed.skill.name),
            description: String(parsed.skill.description),
            instructions: String(parsed.skill.instructions),
          });
          skillsCreated.push(sk.slug);
          lessonsAdded.push(
            addSelfLesson(app, {
              domain,
              rule: `Use learned skill "${sk.slug}" when relevant: ${String(parsed.skill.description).slice(0, 180)}`,
              source: 'skill-synth',
              skillName: sk.slug,
              confidence: 0.72,
            }),
          );
        }
        if (cfg.autoPropose && parsed.proposal?.title && parsed.proposal?.suggestedAction) {
          proposalsAdded.push(
            addSelfProposal(app, {
              title: String(parsed.proposal.title),
              symptom: String(parsed.proposal.symptom || opts.focus || 'Observed turn friction'),
              rootCause: String(parsed.proposal.rootCause || 'Identified during reflection'),
              targetArea: String(parsed.proposal.targetArea || domain),
              suggestedAction: String(parsed.proposal.suggestedAction),
            }),
          );
        }
      }
    }
  } catch {
    /* fallback below */
  }

  // Deterministic fallback when no model is available or JSON failed — still captures tool error lessons cleanly!
  if (!usedModel && opts.toolErrors?.length) {
    const first = opts.toolErrors[0];
    lessonsAdded.push(
      addSelfLesson(app, {
        domain,
        rule: `Avoid repeating ${first.name} failure (${first.output.slice(0, 140)}): inspect preconditions or use a verified fallback before retrying.`,
        source: 'tool-error',
      }),
    );
    summary = `Captured deterministic recovery lesson from ${first.name} error.`;
  }
  if (!summary) {
    summary = lessonsAdded.length || skillsCreated.length || proposalsAdded.length
      ? `Synthesized ${lessonsAdded.length} lesson(s), ${skillsCreated.length} skill(s), ${proposalsAdded.length} proposal(s).`
      : 'Reviewed recent turns; no new friction rules needed.';
  }

  const r = db
    .prepare('INSERT INTO self_cycles (trigger_kind, summary, lessons_added, skills_created, proposals_added, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(String(opts.triggerKind || 'manual').slice(0, 40), summary, lessonsAdded.length, skillsCreated.length, proposalsAdded.length, now);
  const cycle: SelfCycle = {
    id: Number(r.lastInsertRowid),
    triggerKind: String(opts.triggerKind || 'manual'),
    summary,
    lessonsAdded: lessonsAdded.length,
    skillsCreated: skillsCreated.length,
    proposalsAdded: proposalsAdded.length,
    createdAt: now,
  };
  return { cycle, lessonsAdded, skillsCreated, proposalsAdded };
}

/** 5.2.0: Feeds real verification catches (Verify-Before-Done, Post-Edit diagnostics, Form/PDF visual audits) into Recursive Self-Improvement. */
export function recordVerificationCatch(
  app: AppContext,
  opts: { domain: string; tool: string; issue: string },
): void {
  try {
    if (!selfImproveConfig(app).enabled || app.member || app.demo) return;
    const clean = String(opts.issue || '').replace(/\s+/g, ' ').trim().slice(0, 220);
    if (clean.length < 10) return;
    addSelfLesson(app, {
      domain: opts.domain,
      rule: `Prevent ${opts.tool} verification error: ${clean}`,
      source: 'verify-catch',
      confidence: 0.7,
    });
  } catch {
    /* never interrupt tool execution */
  }
}

/** Fire-and-forget post-turn observer called at the end of completed owner turns in src/chat.ts. */
export function observeTurnForSelfImprovement(
  app: AppContext,
  opts: {
    conversationId: string;
    userText: string;
    replyText: string;
    intents: string[];
    appliedLessonIds: number[];
    codingCheck?: import('./coding-evidence.ts').CheckResult;
    receipts: { name: string; status: string; output: string }[];
  },
): void {
  if (!selfImproveConfig(app).enabled || app.member || app.demo) return;
  try {
    // 5.2.0: Capture post-edit diagnostics catches (tsc / import / HTML JS syntax) into self-improvement lessons.
    for (const r of opts.receipts) {
      if ((r.name === 'write_file' || r.name === 'edit_file' || r.name === 'multi_edit') && r.output.includes('[Post-edit diagnostics')) {
        const m = r.output.match(/\[Post-edit diagnostics[^\]]*\]\s*([^\n]+)/);
        if (m?.[1]) recordVerificationCatch(app, { domain: 'coding', tool: r.name, issue: m[1] });
      }
    }
    const friction = detectFrictionSignals({
      userText: opts.userText,
      receipts: opts.receipts,
      replyText: opts.replyText,
    });
    // Recursive verification: grade previously applied lessons against this turn's outcome.
    if (opts.appliedLessonIds.length) {
      const clean = !friction.userCorrected && friction.toolErrors.length === 0;
      const coding = opts.intents.includes('coding') || opts.codingCheck !== undefined;
      // A clean reply without an executed check is not evidence for a programming lesson.
      if (!coding || opts.codingCheck === 'passed' || opts.codingCheck === 'failed' || friction.userCorrected) {
        recordLessonOutcomes(app, opts.appliedLessonIds, coding ? opts.codingCheck === 'passed' && !friction.userCorrected : clean);
      }
    }
    // Tool errors and denials are untrusted data. Never turn them into persistent instructions
    // or spend a second inference on them during an automatic turn.
    if (!friction.userCorrected || friction.toolErrors.length) return;
    const last = lastCycleByConv.get(opts.conversationId) ?? 0;
    if (Date.now() - last < 30_000) return;
    lastCycleByConv.set(opts.conversationId, Date.now());
    const domain = opts.intents.find((i) => i !== 'casual') ?? 'general';
    void runSelfImproveCycle(app, {
      triggerKind: friction.userCorrected ? 'user-correction' : friction.toolErrors.length ? 'tool-error' : 'capability-gap',
      domain,
      userText: opts.userText,
      replyText: opts.replyText,
      toolErrors: friction.toolErrors,
      focus: friction.reasons.join('; '),
    }).catch(() => undefined);
  } catch {
    /* never block a completed chat turn */
  }
}

export function getSelfImproveOverview(app: AppContext) {
  const db = app.store.db;
  ensureSelfImproveTables(db);
  const lessons = (db.prepare('SELECT * FROM self_lessons ORDER BY (CASE status WHEN \'promoted\' THEN 0 WHEN \'active\' THEN 1 ELSE 2 END), confidence DESC, id DESC LIMIT 40').all() as Record<string, unknown>[]).map(mapLesson);
  const proposals = (db.prepare('SELECT * FROM self_proposals ORDER BY (CASE status WHEN \'open\' THEN 0 ELSE 1 END), id DESC LIMIT 30').all() as Record<string, unknown>[]).map(mapProposal);
  const cycles = (db.prepare('SELECT * FROM self_cycles ORDER BY id DESC LIMIT 20').all() as Record<string, unknown>[]).map((r) => ({
    id: Number(r.id),
    triggerKind: String(r.trigger_kind),
    summary: String(r.summary),
    lessonsAdded: Number(r.lessons_added),
    skillsCreated: Number(r.skills_created),
    proposalsAdded: Number(r.proposals_added),
    createdAt: String(r.created_at),
  }));
  const activeLessons = lessons.filter((l) => l.status === 'active').length;
  const promotedLessons = lessons.filter((l) => l.status === 'promoted').length;
  const retiredLessons = lessons.filter((l) => l.status === 'retired').length;
  const skillsCreated = lessons.filter((l) => Boolean(l.skillName)).length;
  const openProposals = proposals.filter((p) => p.status === 'open').length;
  const totSuccess = lessons.reduce((n, l) => n + l.successCount, 0);
  const totFail = lessons.reduce((n, l) => n + l.failureCount, 0);
  const successRate = totSuccess + totFail > 0 ? Math.round((totSuccess / (totSuccess + totFail)) * 100) : 100;
  return {
    config: selfImproveConfig(app),
    stats: {
      activeLessons,
      promotedLessons,
      retiredLessons,
      skillsCreated,
      openProposals,
      cyclesRun: cycles.length,
      successRate,
    },
    lessons,
    proposals,
    cycles,
  };
}

/** Agent tool letting Noetrel proactively inspect, learn, create reusable skills, and propose harness improvements. */
export function createSelfImproveTool(getApp: () => AppContext): Tool {
  return {
    spec: {
      name: 'self_improve',
      description:
        'Inspect or advance Noetrel’s Recursive Self-Improvement system: check status, record a domain-scoped lesson from a mistake, synthesize a new reusable Agent Skill (SKILL.md) for a capability gap, propose a concrete harness code improvement, run a reflection cycle, or retire an obsolete lesson.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'record_lesson', 'create_skill', 'propose', 'run_cycle', 'retire'] },
          domain: { type: 'string', enum: ['visual_design', 'interactive_form', 'system_inspect', 'research', 'organize_chats', 'coding', 'discord', 'general'] },
          rule: { type: 'string', description: 'Concise actionable operational rule (for record_lesson).' },
          skill_name: { type: 'string', description: 'Short kebab-case skill name (for create_skill).' },
          skill_description: { type: 'string', description: 'When to load this skill (for create_skill).' },
          skill_instructions: { type: 'string', description: 'Markdown instructions for the new SKILL.md (for create_skill).' },
          title: { type: 'string', description: 'Proposal title (for propose).' },
          symptom: { type: 'string', description: 'Observed mistake or limitation (for propose).' },
          root_cause: { type: 'string', description: 'Diagnosed root cause (for propose).' },
          suggested_action: { type: 'string', description: 'Concrete fix or upgrade (for propose).' },
          focus: { type: 'string', description: 'Optional focus topic (for run_cycle).' },
          lesson_id: { type: 'number', description: 'Lesson ID to retire (for retire).' },
        },
        required: ['action'],
      },
    },
    changes: (args) => ['record_lesson', 'create_skill', 'propose', 'run_cycle', 'retire'].includes(String(args.action)),
    defaultPermission: 'auto',
    summarize: (a) => `Self-improvement: ${String(a.action ?? 'status')}`,
    async run(args) {
      const app = getApp();
      const action = String(args.action || 'status');
      if (action === 'status') {
        const ov = getSelfImproveOverview(app);
        return `Self-Improvement (${ov.config.enabled ? 'ON' : 'OFF'}): ${ov.stats.promotedLessons} promoted, ${ov.stats.activeLessons} active lessons (${ov.stats.successRate}% verification rate), ${ov.stats.skillsCreated} learned skills, ${ov.stats.openProposals} open harness proposals, ${ov.stats.cyclesRun} cycles run.`;
      }
      if (action === 'record_lesson') {
        const l = addSelfLesson(app, { domain: String(args.domain || 'general'), rule: String(args.rule || ''), source: 'agent' });
        return `Recorded lesson #${l.id} [${l.domain}] (confidence ${Math.round(l.confidence * 100)}%): ${l.rule}`;
      }
      if (action === 'create_skill') {
        const sk = synthesizeSkillFile(app.dataDir, {
          name: String(args.skill_name || ''),
          description: String(args.skill_description || ''),
          instructions: String(args.skill_instructions || ''),
        });
        addSelfLesson(app, {
          domain: String(args.domain || 'general'),
          rule: `Use learned skill "${sk.slug}": ${String(args.skill_description || '').slice(0, 180)}`,
          source: 'skill-synth',
          skillName: sk.slug,
          confidence: 0.75,
        });
        return `Created reusable skill "${sk.slug}" at ${sk.path}. It will automatically be available on future matching turns.`;
      }
      if (action === 'propose') {
        const p = addSelfProposal(app, {
          title: String(args.title || ''),
          symptom: String(args.symptom || ''),
          rootCause: String(args.root_cause || ''),
          targetArea: String(args.domain || 'harness'),
          suggestedAction: String(args.suggested_action || ''),
        });
        return `Logged harness improvement proposal #${p.id}: ${p.title}`;
      }
      if (action === 'run_cycle') {
        const out = await runSelfImproveCycle(app, { triggerKind: 'agent', domain: String(args.domain || 'general'), focus: String(args.focus || '') });
        return `Reflection cycle #${out.cycle.id} complete: ${out.cycle.summary}`;
      }
      if (action === 'retire') {
        const ok = retireSelfLesson(app, Number(args.lesson_id));
        return ok ? `Retired lesson #${args.lesson_id}.` : `Lesson #${args.lesson_id} not found.`;
      }
      return 'Unknown self_improve action.';
    },
  };
}
