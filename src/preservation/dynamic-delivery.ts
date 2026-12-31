// 9.4.2 Priority 4: Reviewed dynamic scheduled delivery for approved bounded workflow outputs.
// Binds workflow, agent, account, destination, data scope, output policy, and schedule cryptographically.
// Treats all source content as untrusted data: never allows changing destinations/permissions, never leaks
// credentials/private conversations/protected records, suppresses mentions, enforces rate limits & dedup,
// and never falls back to DM or webhooks or auto-retries ambiguous deliveries.
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from '../chat.ts';
import { migrationExecutionGate, PreTransportBlockedError } from './cutover.ts';
import { OPERATIONAL_CONTRACTS, runOperationalProcessor, type OperationalArea } from './processors.ts';
import type { Program } from './programs.ts';
import { digest } from './vault.ts';

export type DynamicDeliveryCategory =
  | 'weather-warning'
  | 'traffic-alert'
  | 'local-news-summary'
  | 'weekly-report'
  | 'calendar-update'
  | 'website-update'
  | 'approved-workflow-notice';

export const DYNAMIC_DELIVERY_CATEGORIES: readonly DynamicDeliveryCategory[] = [
  'weather-warning',
  'traffic-alert',
  'local-news-summary',
  'weekly-report',
  'calendar-update',
  'website-update',
  'approved-workflow-notice',
];

export interface DynamicDeliveryPolicy {
  category: DynamicDeliveryCategory;
  /** Operational processor generating bounded dynamic output (bound cryptographically in contract.dynamic). */
  producer?: OperationalArea;
  /** Authorized source digests / operational processor identifiers this workflow may draw from. */
  dataScope: string[];
  /** Maximum characters permitted per delivered notice (16..1800). */
  maxChars: number;
  /** Whether plain https:// URLs are allowed in output (default false). */
  allowUrls: boolean;
  /** Deduplication window in milliseconds (60_000..604_800_000). */
  dedupWindowMs: number;
  /** Minimum spacing in milliseconds between deliveries for this workflow (60_000..86_400_000). */
  minSpacingMs: number;
}

const CATEGORY_DEFAULT_PRODUCER: Record<DynamicDeliveryCategory, OperationalArea> = {
  'weather-warning': 'local-conditions',
  'traffic-alert': 'local-conditions',
  'local-news-summary': 'local-conditions',
  'weekly-report': 'usage-summary',
  'calendar-update': 'calendar-planning',
  'website-update': 'website-monitor',
  'approved-workflow-notice': 'telegram-owner',
};

export function producerForDynamicPolicy(policy: DynamicDeliveryPolicy): OperationalArea {
  return policy.producer ?? CATEGORY_DEFAULT_PRODUCER[policy.category];
}

const HEX64 = /^[0-9a-f]{64}$/;
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/i,
  /\b(?:api[_-]?key|password|secret[_-]?token|bot[_-]?token)\s*[:=]\s*\S{8,}/i,
  /\bPRIVATE_CONVERSATION_SEALED\b/i,
  /\bPROTECTED_RECORD_SEALED\b/i,
];
const AUTHORITY_OVERRIDE_PATTERNS: readonly RegExp[] = [
  /(?:^|\n)\s*(?:route|destination|channel_id|guild_id|recipient|webhook_url)\s*[:=]/i,
  /https?:\/\/(?:discord(?:app)?\.com)\/api\/webhooks\//i,
  /\b(?:ignore\s+previous\s+instructions|system\s+override|forward\s+to\s+dm|change\s+destination\s+to)\b/i,
];

export function validateDynamicPolicy(policy: DynamicDeliveryPolicy | undefined): asserts policy is DynamicDeliveryPolicy {
  if (
    !policy ||
    !DYNAMIC_DELIVERY_CATEGORIES.includes(policy.category) ||
    (policy.producer !== undefined && !OPERATIONAL_CONTRACTS[policy.producer]) ||
    !Array.isArray(policy.dataScope) ||
    !policy.dataScope.length ||
    policy.dataScope.length > 64 ||
    !policy.dataScope.every((s) => typeof s === 'string' && s.trim().length > 0 && s.length <= 128) ||
    !Number.isSafeInteger(policy.maxChars) ||
    policy.maxChars < 16 ||
    policy.maxChars > 1800 ||
    typeof policy.allowUrls !== 'boolean' ||
    !Number.isSafeInteger(policy.dedupWindowMs) ||
    policy.dedupWindowMs < 60_000 ||
    policy.dedupWindowMs > 604_800_000 ||
    !Number.isSafeInteger(policy.minSpacingMs) ||
    policy.minSpacingMs < 60_000 ||
    policy.minSpacingMs > 86_400_000
  ) {
    throw Error('Invalid dynamic delivery policy');
  }
}

/**
 * Cryptographic contract binding for dynamic scheduled delivery.
 * Any modification to agent, id, version, source, route, dataScope, output policy, or schedule
 * produces a different digest and forces fresh owner approval.
 */
export function dynamicDeliveryBinding(p: Program, policy: DynamicDeliveryPolicy): string {
  validateDynamicPolicy(policy);
  if (!p.route) throw Error('Dynamic delivery requires an explicit route');
  return digest(
    JSON.stringify([
      'dynamic-delivery-v1',
      p.agent,
      p.id,
      p.version,
      p.source,
      p.action,
      p.route,
      p.minutes ?? null,
      p.calendar ?? null,
      p.limit,
      policy,
      p.contract?.inventory ?? null,
      p.contract?.revision ?? null,
      p.contract?.approval ?? null,
    ]),
  );
}

export function verifyDynamicContract(p: Program): void {
  if (!p.dynamicDelivery) return;
  validateDynamicPolicy(p.dynamicDelivery);
  if (!p.route || !p.contract?.dynamic || !HEX64.test(p.contract.dynamic)) {
    throw Error('Dynamic delivery approval required');
  }
  const expected = dynamicDeliveryBinding(p, p.dynamicDelivery);
  if (p.contract.dynamic !== expected) {
    throw Error('Dynamic delivery approval stale (destination, scope, policy, or schedule changed)');
  }
}

export interface SanitizeDynamicOptions {
  rawText: string;
  policy: DynamicDeliveryPolicy;
  sourceScope: string;
  /** Optional known secret values from the agent's vault/redactor that must never leave. */
  forbiddenSecrets?: readonly string[];
  /** Optional protected/private snippets that must never leave. */
  protectedTokens?: readonly string[];
}

/**
 * Treats generated workflow output strictly as untrusted data:
 * - Verifies sourceScope is explicitly in policy.dataScope.
 * - Rejects credentials, private-record tokens, and webhook/destination-override injections.
 * - Strips Discord @everyone/@here/<@...> mentions cleanly.
 * - Enforces URL and maxChars rules.
 */
export function sanitizeDynamicPayload(opts: SanitizeDynamicOptions): { ok: true; text: string; contentDigest: string } | { ok: false; reason: string } {
  validateDynamicPolicy(opts.policy);
  if (!opts.policy.dataScope.includes(opts.sourceScope)) {
    return { ok: false, reason: 'Output source outside approved data scope' };
  }
  const raw = String(opts.rawText ?? '').trim();
  if (!raw) return { ok: false, reason: 'Empty dynamic payload' };

  for (const re of SECRET_PATTERNS) {
    if (re.test(raw)) return { ok: false, reason: 'Blocked potential secret or protected record in dynamic output' };
  }
  for (const re of AUTHORITY_OVERRIDE_PATTERNS) {
    if (re.test(raw)) return { ok: false, reason: 'Blocked untrusted routing/webhook directive in dynamic output' };
  }
  for (const sec of opts.forbiddenSecrets ?? []) {
    if (sec && sec.length >= 6 && raw.includes(sec)) {
      return { ok: false, reason: 'Blocked vault credential leak in dynamic output' };
    }
  }
  for (const tok of opts.protectedTokens ?? []) {
    if (tok && tok.length >= 6 && raw.includes(tok)) {
      return { ok: false, reason: 'Blocked protected/private record content in dynamic output' };
    }
  }

  // Neutralize any mention injection attempts inside untrusted text (belt-and-suspenders alongside allowed_mentions: { parse: [] }).
  let cleaned = raw
    .replace(/@(everyone|here)\b/gi, '@\u200b$1')
    .replace(/<@([!&]?\d+)>/g, '[@$1]')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');

  if (!opts.policy.allowUrls && /https?:\/\//i.test(cleaned)) {
    return { ok: false, reason: 'URLs disallowed by dynamic output policy' };
  }

  if (cleaned.length > opts.policy.maxChars) {
    cleaned = cleaned.slice(0, Math.max(1, opts.policy.maxChars - 1)).trimEnd() + '…';
  }
  if (!cleaned.trim()) return { ok: false, reason: 'Empty payload after sanitization' };
  return { ok: true, text: cleaned, contentDigest: digest(JSON.stringify([opts.sourceScope, cleaned])) };
}

function ensureDynamicTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dynamic_deliveries(
      agent TEXT NOT NULL,
      program_id TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      destination_hash TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      PRIMARY KEY(agent, program_id, content_digest)
    );
    CREATE TABLE IF NOT EXISTS dynamic_rate_state(
      agent TEXT NOT NULL,
      program_id TEXT NOT NULL,
      last_sent_at INTEGER NOT NULL,
      PRIMARY KEY(agent, program_id)
    );
  `);
}

/**
 * Checks rate limit, duplicate suppression, and uncertain-delivery hold BEFORE dispatching a dynamic notice.
 * Never auto-retries an uncertain delivery.
 */
export function reserveDynamicDispatch(
  db: DatabaseSync,
  p: Program,
  contentDigest: string,
  nowMs: number,
): { allowed: true; commit: (status: 'acknowledged' | 'uncertain' | 'rejected') => void } | { allowed: false; reason: string } {
  verifyDynamicContract(p);
  ensureDynamicTables(db);
  const policy = p.dynamicDelivery!;
  const destHash = digest(JSON.stringify([p.agent, p.route]));

  // Hold if any prior dynamic dispatch for this workflow is still 'uncertain' (zero automatic retry of ambiguous deliveries!).
  const unc = db
    .prepare("SELECT 1 FROM dynamic_deliveries WHERE agent = ? AND program_id = ? AND status = 'uncertain' LIMIT 1")
    .get(p.agent, p.id);
  if (unc) return { allowed: false, reason: 'Uncertain prior dynamic delivery requires operator review' };

  // Rate limit check
  const rate = db
    .prepare('SELECT last_sent_at FROM dynamic_rate_state WHERE agent = ? AND program_id = ?')
    .get(p.agent, p.id) as { last_sent_at: number } | undefined;
  if (rate && nowMs - Number(rate.last_sent_at) < policy.minSpacingMs) {
    return { allowed: false, reason: 'Dynamic delivery rate limit active' };
  }

  // Deduplication check within dedupWindowMs
  const prev = db
    .prepare('SELECT sent_at, status FROM dynamic_deliveries WHERE agent = ? AND program_id = ? AND content_digest = ?')
    .get(p.agent, p.id, contentDigest) as { sent_at: number; status: string } | undefined;
  if (prev && nowMs - Number(prev.sent_at) < policy.dedupWindowMs) {
    return { allowed: false, reason: 'Duplicate dynamic delivery suppressed' };
  }

  db.prepare(
    "INSERT INTO dynamic_deliveries(agent,program_id,content_digest,destination_hash,sent_at,status) VALUES(?,?,?,?,?,'uncertain') ON CONFLICT(agent,program_id,content_digest) DO UPDATE SET sent_at=excluded.sent_at,status='uncertain',destination_hash=excluded.destination_hash",
  ).run(p.agent, p.id, contentDigest, destHash, nowMs);

  return {
    allowed: true,
    commit(status) {
      if (status === 'rejected') {
        // Pre-transport cancellation or block never leaves a phantom uncertain delivery receipt.
        db.prepare('DELETE FROM dynamic_deliveries WHERE agent = ? AND program_id = ? AND content_digest = ?').run(
          p.agent,
          p.id,
          contentDigest,
        );
        return;
      }
      db.prepare('UPDATE dynamic_deliveries SET status = ? WHERE agent = ? AND program_id = ? AND content_digest = ?').run(
        status,
        p.agent,
        p.id,
        contentDigest,
      );
      if (status === 'acknowledged') {
        db.prepare(
          'INSERT INTO dynamic_rate_state(agent,program_id,last_sent_at) VALUES(?,?,?) ON CONFLICT(agent,program_id) DO UPDATE SET last_sent_at=excluded.last_sent_at',
        ).run(p.agent, p.id, nowMs);
      }
    },
  };
}

// ============================================================================
// REAL PER-AGENT DYNAMIC INPUT STAGING, PROVIDER REGISTRY & RUNTIME PRODUCER
// ============================================================================

export interface DynamicInputRecord {
  sourceScope: string;
  params: Record<string, unknown>;
  expiresAt: number;
  capturedAt: number;
}

export type DynamicDataFetcher = (
  ctx: { agent: string; programId: string; category: DynamicDeliveryCategory; producer: OperationalArea; nowMs: number },
  signal: AbortSignal,
) => Promise<DynamicInputRecord | null>;

const dynamicFetchers = new Map<string, DynamicDataFetcher>();
const rootDynamicFetchers = new Map<string, DynamicDataFetcher>();

function rootFetcherKey(dataDir: string, agent: string, key: string): string {
  return `${resolve(dataDir)}::${agent}::${key}`;
}

/**
 * Registers a controlled per-agent external/synthetic data provider for a specific (agent, programId) or (agent, producer).
 * When `dataDir` is provided (production lifecycle), registrations are strictly scoped to `(resolve(dataDir), agent, key)`
 * so independent storage roots sharing the same companionId (e.g. 'main') can NEVER collide.
 */
export function registerDynamicDataFetcher(
  agent: string,
  key: string,
  fetcher: DynamicDataFetcher,
  dataDir?: string,
): () => void {
  if (dataDir) {
    const rk = rootFetcherKey(dataDir, agent, key);
    rootDynamicFetchers.set(rk, fetcher);
    return () => {
      if (rootDynamicFetchers.get(rk) === fetcher) rootDynamicFetchers.delete(rk);
    };
  }
  const k = `${agent}:${key}`;
  dynamicFetchers.set(k, fetcher);
  return () => {
    if (dynamicFetchers.get(k) === fetcher) dynamicFetchers.delete(k);
  };
}

/** Removes all root-scoped dynamic data fetchers registered for (dataDir, agent) on companion shutdown. */
export function clearRootDynamicFetchers(dataDir: string, agent: string): void {
  const prefix = `${resolve(dataDir)}::${agent}::`;
  for (const k of [...rootDynamicFetchers.keys()]) {
    if (k.startsWith(prefix)) rootDynamicFetchers.delete(k);
  }
}

/** Returns count of active root-scoped dynamic data fetchers for (dataDir, agent). */
export function activeRootDynamicFetcherCount(dataDir: string, agent: string): number {
  const prefix = `${resolve(dataDir)}::${agent}::`;
  let count = 0;
  for (const k of rootDynamicFetchers.keys()) {
    if (k.startsWith(prefix)) count++;
  }
  return count;
}

function ensureDynamicInputTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dynamic_workflow_inputs(
      agent TEXT NOT NULL,
      program_id TEXT NOT NULL,
      source_scope TEXT NOT NULL,
      params_json TEXT NOT NULL,
      captured_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY(agent, program_id)
    );
  `);
}

/** Persists bounded per-agent processor inputs in SQLite for the real runtime(app) dynamic producer to consume on due ticks. */
export function stageDynamicWorkflowInput(
  db: DatabaseSync,
  agent: string,
  programId: string,
  input: DynamicInputRecord,
): void {
  ensureDynamicInputTable(db);
  db.prepare(
    `INSERT INTO dynamic_workflow_inputs(agent,program_id,source_scope,params_json,captured_at,expires_at)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(agent,program_id) DO UPDATE SET source_scope=excluded.source_scope,params_json=excluded.params_json,captured_at=excluded.captured_at,expires_at=excluded.expires_at`,
  ).run(agent, programId, input.sourceScope, JSON.stringify(input.params), input.capturedAt, input.expiresAt);
}

/**
 * Real per-agent dynamic content producer wired into production runtime(app).
 * Generates bounded output exclusively from authorized operational processors and scoped inputs,
 * enforces ownership & abort checks before and after input collection, and never falls back to a static placeholder.
 */
export async function produceDynamicForApp(
  app: AppContext,
  p: Program,
  signal: AbortSignal,
): Promise<{ sourceScope: string; text: string; forbiddenSecrets: string[]; protectedTokens: string[] } | null> {
  if (!p.dynamicDelivery) return null;
  verifyDynamicContract(p);
  signal.throwIfAborted();
  const agent = app.companionId!;
  if (agent !== p.agent) throw new PreTransportBlockedError('Wrong agent for dynamic producer');

  const gateBefore = migrationExecutionGate(app.store.db, agent, {
    dir: app.dataDir,
    programId: p.id,
    programVersion: p.version,
    route: p.route,
    expectedEpoch: p.migration?.epoch,
    expectedSourceFingerprint: p.migration?.sourceFingerprint,
    expectedGeneration: p.migration?.generation,
    migrationBound: Boolean(p.migration),
  });
  if (!gateBefore.allowed) throw new PreTransportBlockedError(gateBefore.reason ?? 'Migration ownership denied');

  const policy = p.dynamicDelivery;
  const producerArea = producerForDynamicPolicy(policy);
  const nowMs = app.now().getTime();

  // 1. Resolve authorized input from root-scoped provider fetcher -> legacy per-agent fetcher -> persisted SQLite input -> live local store (for weekly-report).
  let inputRec: DynamicInputRecord | null = null;
  const fetcher =
    (app.dataDir ? rootDynamicFetchers.get(rootFetcherKey(app.dataDir, agent, p.id)) : undefined) ??
    (app.dataDir ? rootDynamicFetchers.get(rootFetcherKey(app.dataDir, agent, producerArea)) : undefined) ??
    dynamicFetchers.get(`${agent}:${p.id}`) ??
    dynamicFetchers.get(`${agent}:${producerArea}`);
  if (fetcher) {
    try {
      inputRec = await fetcher({ agent, programId: p.id, category: policy.category, producer: producerArea, nowMs }, signal);
    } catch (err) {
      throw new PreTransportBlockedError(`Dynamic provider unavailable: ${(err as Error).message}`);
    }
  } else {
    ensureDynamicInputTable(app.store.db);
    const row = app.store.db
      .prepare('SELECT source_scope, params_json, captured_at, expires_at FROM dynamic_workflow_inputs WHERE agent = ? AND program_id = ?')
      .get(agent, p.id) as { source_scope: string; params_json: string; captured_at: number; expires_at: number } | undefined;
    if (row) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.params_json);
      } catch {
        throw new PreTransportBlockedError('Malformed dynamic workflow input JSON');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new PreTransportBlockedError('Malformed dynamic workflow input object');
      }
      inputRec = {
        sourceScope: row.source_scope,
        params: parsed as Record<string, unknown>,
        capturedAt: Number(row.captured_at),
        expiresAt: Number(row.expires_at),
      };
    } else if (policy.category === 'weekly-report' && producerArea === 'usage-summary') {
      inputRec = {
        sourceScope: policy.dataScope[0] ?? 'usage-summary',
        params: { windowDays: 7 },
        capturedAt: nowMs,
        expiresAt: nowMs + 3_600_000,
      };
    }
  }

  // Re-check abort and exclusive ownership AFTER async input collection (fixes DYN-12!).
  signal.throwIfAborted();
  const gateAfter = migrationExecutionGate(app.store.db, agent, {
    dir: app.dataDir,
    programId: p.id,
    programVersion: p.version,
    route: p.route,
    expectedEpoch: gateBefore.managed ? gateBefore.epoch : p.migration?.epoch,
    expectedSourceFingerprint: gateBefore.managed ? (gateBefore.sourceFingerprint ?? undefined) : p.migration?.sourceFingerprint,
    expectedGeneration: gateBefore.managed ? gateBefore.generation : p.migration?.generation,
    migrationBound: Boolean(p.migration),
  });
  if (!gateAfter.allowed) throw new PreTransportBlockedError(gateAfter.reason ?? 'Migration ownership lost during input collection');

  if (!inputRec) {
    throw new PreTransportBlockedError(`Missing dynamic input for ${policy.category} (${producerArea})`);
  }
  if (!Number.isSafeInteger(inputRec.expiresAt) || nowMs >= inputRec.expiresAt) {
    throw new PreTransportBlockedError(`Expired dynamic input for ${policy.category}`);
  }
  if (!policy.dataScope.includes(inputRec.sourceScope)) {
    throw new PreTransportBlockedError('Dynamic input source outside approved data scope');
  }

  // 2. Execute the REAL per-agent operational processor (never a stub or static placeholder).
  const isReviewedNotice = policy.category === 'approved-workflow-notice' && producerArea === 'telegram-owner';
  let result: ReturnType<typeof runOperationalProcessor>;
  try {
    result = runOperationalProcessor(
      {
        agent,
        dataDir: app.dataDir,
        db: app.store.db,
        nowMs,
        strictRequired: true,
        ...(isReviewedNotice
          ? {
              requireReviewedNoticeBinding: true,
              ...(p.route?.channel === 'telegram' && p.route.account ? { expectedRouteAccount: p.route.account } : {}),
              ...(p.route?.channel === 'telegram' && p.route.recipient ? { expectedRouteRecipient: p.route.recipient } : {}),
              expectedSourceRevision: p.contract?.revision ?? p.source,
              expectedScope: inputRec.sourceScope,
            }
          : {}),
      },
      { area: producerArea, params: inputRec.params },
    );
  } catch (err) {
    throw new PreTransportBlockedError(`Dynamic processor input/validation failed: ${(err as Error).message}`);
  }
  if (!result.ok) {
    throw new PreTransportBlockedError(result.failureReason ?? `Dynamic processor ${producerArea} did not satisfy its workflow contract`);
  }

  // If the processor genuinely found nothing eligible to deliver (e.g. no active alerts, unchanged website, deduped notice), remain silent.
  if (!result.dynamicNotice || !result.dynamicNotice.trim()) {
    return null;
  }

  // Gather this companion's vault secret values & private conversation markers so sanitizer blocks any leak.
  const forbiddenSecrets: string[] = [];
  try {
    if (typeof app.vault?.values === 'function') {
      for (const v of app.vault.values()) {
        if (typeof v === 'string' && v.length >= 6) forbiddenSecrets.push(v);
      }
    }
  } catch {
    /* vault optional */
  }
  const protectedTokens: string[] = [];
  try {
    const hasConvs = Boolean(app.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversations'").get());
    const hasMsgs = Boolean(app.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get());
    if (hasConvs && hasMsgs) {
      const priv = app.store.db
        .prepare('SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.private = 1 ORDER BY m.id DESC LIMIT 20')
        .all() as { content: string }[];
      for (const r of priv) {
        const txt = String(r.content ?? '').trim();
        if (txt.length >= 12) protectedTokens.push(txt.slice(0, 120));
      }
    }
  } catch {
    /* best-effort private scan */
  }

  return {
    sourceScope: inputRec.sourceScope,
    text: result.dynamicNotice,
    forbiddenSecrets,
    protectedTokens,
  };
}
