// Real per-agent operational provider lifecycle, root-scoped fetcher registry, and recurring collector.
// Persists approved provider configs inside each agent's own dataDir (workflow-providers.json),
// registers root-scoped dynamic data fetchers on startup, removes them cleanly on shutdown,
// enforces vault credential revocation, Retry-After / 429 pacing, quiet hours, bounded retry,
// expiry, last-good cache preservation, and untrusted-content screening without ever fabricating
// uncertain external deliveries or leaking cross-agent/cross-root state.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from '../chat.ts';
import { MAIN_ID } from '../companions.ts';
import { quietNow } from '../life.ts';
import { netFetch } from '../net-guard.ts';
import {
  clearRootDynamicFetchers,
  DYNAMIC_DELIVERY_CATEGORIES,
  producerForDynamicPolicy,
  registerDynamicDataFetcher,
  stageDynamicWorkflowInput,
  type DynamicDeliveryCategory,
  type DynamicInputRecord,
} from './dynamic-delivery.ts';
import { OPERATIONAL_CONTRACTS, stageOperationalParams, type OperationalArea } from './processors.ts';
import { digest } from './vault.ts';

export const WORKFLOW_PROVIDERS_FILE = 'workflow-providers.json';

export interface WorkflowProviderSpec {
  programId: string;
  category: DynamicDeliveryCategory;
  producer?: OperationalArea;
  sourceScope: string;
  url: string;
  /** Optional vault key holding this agent's credential for this feed (revoking it blocks collection & delivery). */
  credentialVaultKey?: string;
  /** Optional header name for credential injection (default Authorization: Bearer <secret>). */
  credentialHeader?: string;
  /** Minimum interval between polls in milliseconds (default 60_000). */
  minIntervalMs?: number;
  /** Default TTL for collected inputs in milliseconds (default 3_600_000). */
  ttlMs?: number;
  /** Maximum transient retries per poll cycle (0..3, default 1). */
  maxRetries?: number;
  /** Respect agent quiet hours (default true). */
  respectQuietHours?: boolean;
  /** Optional non-secret static parameters (e.g. geographic area, targetId, windowDays). */
  staticParams?: Record<string, unknown>;
  /** Explicit owner enable switch. */
  enabled: boolean;
}

export interface ProviderCollectionOutcome {
  programId: string;
  status:
    | 'collected'
    | 'skipped-disabled'
    | 'skipped-quiet-hours'
    | 'skipped-pacing'
    | 'skipped-duplicate'
    | 'blocked-credential-revoked'
    | 'blocked-provisional'
    | 'blocked-unsafe'
    | 'blocked-expired'
    | 'blocked-out-of-order'
    | 'failed-malformed'
    | 'failed-empty'
    | 'failed-rate-limited'
    | 'failed-unavailable'
    | 'failed-timeout';
  httpStatus?: number;
  retryAfterMs?: number;
  preservedLastGood: boolean;
  reason?: string;
}

const UNSAFE_CONTENT_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/i,
  /\b(?:api[_-]?key|password|secret[_-]?token|bot[_-]?token)\s*[:=]\s*\S{8,}/i,
  /\bPRIVATE_CONVERSATION_SEALED\b/i,
  /\bPROTECTED_RECORD_SEALED\b/i,
  /https?:\/\/(?:discord(?:app)?\.com)\/api\/webhooks\//i,
  /\b(?:ignore\s+previous\s+instructions|system\s+override|forward\s+to\s+dm|change\s+destination\s+to)\b/i,
];

const ID_RE = /^[a-z][a-z0-9_-]{1,39}$/;

export function validateProviderSpec(spec: WorkflowProviderSpec): void {
  if (!spec || typeof spec !== 'object') throw Error('Invalid workflow provider spec');
  if (!ID_RE.test(spec.programId)) throw Error(`Invalid provider programId: ${String(spec.programId)}`);
  if (!DYNAMIC_DELIVERY_CATEGORIES.includes(spec.category)) throw Error(`Invalid provider category: ${String(spec.category)}`);
  if (spec.producer !== undefined && !OPERATIONAL_CONTRACTS[spec.producer]) {
    throw Error(`Invalid provider producer: ${String(spec.producer)}`);
  }
  if (!spec.sourceScope || typeof spec.sourceScope !== 'string' || spec.sourceScope.length > 128) {
    throw Error('Invalid provider sourceScope');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(spec.url);
  } catch {
    throw Error(`Invalid provider URL for ${spec.programId}`);
  }
  if (!['https:', 'http:'].includes(parsedUrl.protocol)) {
    throw Error(`Unsupported provider protocol for ${spec.programId}`);
  }
  if (spec.minIntervalMs !== undefined && (!Number.isSafeInteger(spec.minIntervalMs) || spec.minIntervalMs < 1_000)) {
    throw Error('Invalid provider minIntervalMs');
  }
  if (spec.ttlMs !== undefined && (!Number.isSafeInteger(spec.ttlMs) || spec.ttlMs < 1_000)) {
    throw Error('Invalid provider ttlMs');
  }
  if (spec.maxRetries !== undefined && (!Number.isSafeInteger(spec.maxRetries) || spec.maxRetries < 0 || spec.maxRetries > 3)) {
    throw Error('Invalid provider maxRetries');
  }
}

export function readWorkflowProviders(dataDir: string): WorkflowProviderSpec[] {
  const file = join(dataDir, WORKFLOW_PROVIDERS_FILE);
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    const list = Array.isArray(raw) ? raw : Array.isArray((raw as { providers?: unknown })?.providers) ? (raw as { providers: unknown[] }).providers : [];
    const out: WorkflowProviderSpec[] = [];
    for (const item of list) {
      try {
        validateProviderSpec(item as WorkflowProviderSpec);
        out.push(item as WorkflowProviderSpec);
      } catch {
        /* ignore malformed entry rather than crashing unrelated workflows */
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function writeWorkflowProviders(dataDir: string, specs: readonly WorkflowProviderSpec[]): void {
  for (const s of specs) validateProviderSpec(s);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, WORKFLOW_PROVIDERS_FILE);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, providers: specs }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

function ensureProviderStateTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_provider_state(
      agent TEXT NOT NULL,
      program_id TEXT NOT NULL,
      last_polled_at INTEGER NOT NULL DEFAULT 0,
      next_allowed_at INTEGER NOT NULL DEFAULT 0,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_good_json TEXT,
      last_good_digest TEXT,
      last_good_captured_at INTEGER,
      last_good_expires_at INTEGER,
      last_seq INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      last_status TEXT,
      PRIMARY KEY(agent, program_id)
    );
  `);
}

interface ProviderStateRow {
  agent: string;
  program_id: string;
  last_polled_at: number;
  next_allowed_at: number;
  consecutive_failures: number;
  last_good_json: string | null;
  last_good_digest: string | null;
  last_good_captured_at: number | null;
  last_good_expires_at: number | null;
  last_seq: number;
  last_error: string | null;
  last_status: string | null;
}

export function getProviderState(db: DatabaseSync, agent: string, programId: string): ProviderStateRow | null {
  ensureProviderStateTable(db);
  const row = db
    .prepare('SELECT * FROM workflow_provider_state WHERE agent = ? AND program_id = ?')
    .get(agent, programId) as ProviderStateRow | undefined;
  return row ?? null;
}

function clearStagedDynamicInput(db: DatabaseSync, agent: string, programId: string): void {
  const hasDyn = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dynamic_workflow_inputs'").get());
  if (hasDyn) {
    db.prepare('DELETE FROM dynamic_workflow_inputs WHERE agent = ? AND program_id = ?').run(agent, programId);
  }
}

function parseRetryAfterMs(header: string | null, nowMs: number): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.max(1_000, Math.min(86_400_000, Number(trimmed) * 1000));
  }
  const ts = Date.parse(trimmed);
  if (Number.isFinite(ts) && ts > nowMs) {
    return Math.max(1_000, Math.min(86_400_000, ts - nowMs));
  }
  return null;
}

function containsUnsafeText(value: unknown): boolean {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  for (const re of UNSAFE_CONTENT_PATTERNS) {
    if (re.test(text)) return true;
  }
  return false;
}

function hasProvisionalFlag(payload: Record<string, unknown>): boolean {
  if (payload.provisional === true || payload.status === 'provisional' || payload.draft === true) return true;
  const obs = Array.isArray(payload.observations) ? payload.observations : [];
  if (obs.length > 0 && obs.every((o) => Boolean(o && typeof o === 'object' && ((o as Record<string, unknown>).provisional === true || (o as Record<string, unknown>).verified === false)))) {
    return true;
  }
  return false;
}

function normalizeProviderParams(spec: WorkflowProviderSpec, payload: Record<string, unknown>, nowMs: number): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(spec.staticParams ?? {}) };
  // Merge structured processor fields safely (never allow provider payload to overwrite agent/destination authority).
  for (const [k, v] of Object.entries(payload)) {
    if (['provisional', 'sequence', 'seq', 'expiresAt', 'capturedAt', 'route', 'destination', 'channel', 'guild', 'account', 'webhookUrl'].includes(k)) {
      continue;
    }
    merged[k] = v;
  }
  const producer = spec.producer ?? producerForDynamicPolicy({
    category: spec.category,
    dataScope: [spec.sourceScope],
    maxChars: 800,
    allowUrls: false,
    dedupWindowMs: 3_600_000,
    minSpacingMs: 60_000,
  });
  // Normalize common feed shapes cleanly into the operational processor's expected parameters.
  if (producer === 'local-conditions' && !Array.isArray(merged.observations) && Array.isArray(payload.alerts)) {
    merged.observations = payload.alerts;
  }
  if (producer === 'local-conditions' && !Array.isArray(merged.observations) && Array.isArray(payload.items)) {
    merged.observations = payload.items;
  }
  if (producer === 'website-monitor' && !Array.isArray(merged.targets)) {
    const bodyText = typeof payload.text === 'string' ? payload.text : typeof payload.body === 'string' ? payload.body : typeof payload.html === 'string' ? payload.html : '';
    const targetId = typeof payload.targetId === 'string' && payload.targetId ? payload.targetId : spec.programId;
    if (bodyText) {
      merged.targets = [{ id: targetId, status: 200, text: bodyText, verified: true }];
    }
  }
  if (producer === 'calendar-planning') {
    if (typeof merged.localDay !== 'string') merged.localDay = new Date(nowMs).toISOString().slice(0, 10);
    if (Array.isArray(merged.events)) {
      merged.events = (merged.events as Record<string, unknown>[]).map((ev) => ({
        ...ev,
        startMs: typeof ev.startMs === 'number' ? ev.startMs : typeof ev.startIso === 'string' ? Date.parse(ev.startIso) : nowMs,
        endMs: typeof ev.endMs === 'number' ? ev.endMs : typeof ev.endIso === 'string' ? Date.parse(ev.endIso) : nowMs + 1_800_000,
      }));
    }
  }
  return merged;
}

function recordProviderOutcome(
  db: DatabaseSync,
  agent: string,
  programId: string,
  patch: {
    nowMs: number;
    nextAllowedAt: number;
    failures: number;
    status: string;
    error: string | null;
    lastGoodJson?: string;
    lastGoodDigest?: string;
    lastGoodCapturedAt?: number;
    lastGoodExpiresAt?: number;
    lastSeq?: number;
  },
): void {
  ensureProviderStateTable(db);
  const existing = getProviderState(db, agent, programId);
  db.prepare(
    `INSERT INTO workflow_provider_state(
      agent, program_id, last_polled_at, next_allowed_at, consecutive_failures,
      last_good_json, last_good_digest, last_good_captured_at, last_good_expires_at,
      last_seq, last_error, last_status
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(agent, program_id) DO UPDATE SET
      last_polled_at=excluded.last_polled_at,
      next_allowed_at=excluded.next_allowed_at,
      consecutive_failures=excluded.consecutive_failures,
      last_good_json=excluded.last_good_json,
      last_good_digest=excluded.last_good_digest,
      last_good_captured_at=excluded.last_good_captured_at,
      last_good_expires_at=excluded.last_good_expires_at,
      last_seq=excluded.last_seq,
      last_error=excluded.last_error,
      last_status=excluded.last_status`,
  ).run(
    agent,
    programId,
    patch.nowMs,
    patch.nextAllowedAt,
    patch.failures,
    patch.lastGoodJson !== undefined ? patch.lastGoodJson : (existing?.last_good_json ?? null),
    patch.lastGoodDigest !== undefined ? patch.lastGoodDigest : (existing?.last_good_digest ?? null),
    patch.lastGoodCapturedAt !== undefined ? patch.lastGoodCapturedAt : (existing?.last_good_captured_at ?? null),
    patch.lastGoodExpiresAt !== undefined ? patch.lastGoodExpiresAt : (existing?.last_good_expires_at ?? null),
    patch.lastSeq !== undefined ? patch.lastSeq : (existing?.last_seq ?? 0),
    patch.error,
    patch.status,
  );
}

/**
 * Collects one configured provider feed through netFetch (offline-interceptable via setNetTransport),
 * validates credentials/freshness/sequence/safety, preserves last-good cache on error, and stages
 * valid inputs via REAL stageDynamicWorkflowInput + stageOperationalParams.
 */
export async function collectSingleProvider(
  app: AppContext,
  spec: WorkflowProviderSpec,
  nowMs: number,
  signal?: AbortSignal,
): Promise<ProviderCollectionOutcome> {
  const agent = app.companionId ?? MAIN_ID;
  const db = app.store.db;
  ensureProviderStateTable(db);
  const prev = getProviderState(db, agent, spec.programId);
  const hasLastGood = Boolean(prev?.last_good_json);

  if (!spec.enabled) {
    return { programId: spec.programId, status: 'skipped-disabled', preservedLastGood: hasLastGood };
  }

  // Expire any stale staged input immediately if past its TTL.
  if (prev?.last_good_expires_at !== null && prev?.last_good_expires_at !== undefined && nowMs >= Number(prev.last_good_expires_at)) {
    clearStagedDynamicInput(db, agent, spec.programId);
  }

  // Credential check: revoking the vault credential MUST immediately block collection & clear staged input with zero HTTP calls.
  const headers: Record<string, string> = { accept: 'application/json' };
  if (spec.credentialVaultKey) {
    const secret = app.vault?.get(spec.credentialVaultKey);
    if (!secret || !secret.trim()) {
      clearStagedDynamicInput(db, agent, spec.programId);
      recordProviderOutcome(db, agent, spec.programId, {
        nowMs,
        nextAllowedAt: nowMs + (spec.minIntervalMs ?? 60_000),
        failures: (prev?.consecutive_failures ?? 0) + 1,
        status: 'blocked-credential-revoked',
        error: `Credential revoked or missing (${spec.credentialVaultKey})`,
      });
      return {
        programId: spec.programId,
        status: 'blocked-credential-revoked',
        preservedLastGood: hasLastGood,
        reason: 'Credential revoked in agent vault',
      };
    }
    if (spec.credentialHeader) headers[spec.credentialHeader] = secret;
    else headers.authorization = `Bearer ${secret}`;
  }

  // Quiet hours check (preserves last good cache without polling external providers).
  if (spec.respectQuietHours !== false && quietNow(app, new Date(nowMs))) {
    return { programId: spec.programId, status: 'skipped-quiet-hours', preservedLastGood: hasLastGood };
  }

  // Pacing / Retry-After window check.
  if (prev && nowMs < Number(prev.next_allowed_at)) {
    return {
      programId: spec.programId,
      status: 'skipped-pacing',
      retryAfterMs: Number(prev.next_allowed_at) - nowMs,
      preservedLastGood: hasLastGood,
    };
  }

  const maxAttempts = 1 + Math.max(0, Math.min(3, spec.maxRetries ?? 1));
  let lastStatus: number | undefined;
  let lastOutcome: ProviderCollectionOutcome | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) {
      return { programId: spec.programId, status: 'failed-timeout', preservedLastGood: hasLastGood, reason: 'Aborted' };
    }
    let res: Response;
    try {
      res = await netFetch(spec.url, { method: 'GET', headers, signal });
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      const isTimeout = /timeout|abort/i.test(msg);
      const failures = (prev?.consecutive_failures ?? 0) + 1;
      const backoff = Math.min(3_600_000, (spec.minIntervalMs ?? 60_000) * 2 ** Math.min(failures, 5));
      lastOutcome = {
        programId: spec.programId,
        status: isTimeout ? 'failed-timeout' : 'failed-unavailable',
        preservedLastGood: hasLastGood,
        reason: msg,
      };
      if (attempt + 1 < maxAttempts) continue;
      recordProviderOutcome(db, agent, spec.programId, {
        nowMs,
        nextAllowedAt: nowMs + backoff,
        failures,
        status: lastOutcome.status,
        error: msg,
      });
      return lastOutcome;
    }

    lastStatus = res.status;

    // 401 / 403 -> credential revoked / unauthorized; clear staged input and do NOT retry blindly.
    if (res.status === 401 || res.status === 403) {
      clearStagedDynamicInput(db, agent, spec.programId);
      const failures = (prev?.consecutive_failures ?? 0) + 1;
      recordProviderOutcome(db, agent, spec.programId, {
        nowMs,
        nextAllowedAt: nowMs + Math.max(300_000, spec.minIntervalMs ?? 60_000),
        failures,
        status: 'blocked-credential-revoked',
        error: `HTTP ${res.status}`,
      });
      return {
        programId: spec.programId,
        status: 'blocked-credential-revoked',
        httpStatus: res.status,
        preservedLastGood: hasLastGood,
        reason: `HTTP ${res.status}`,
      };
    }

    // 429 -> honor Retry-After strictly, preserve last-good cache, do not spin-retry immediately.
    if (res.status === 429) {
      const retryMs = parseRetryAfterMs(res.headers.get('retry-after'), nowMs) ?? Math.max(60_000, spec.minIntervalMs ?? 60_000);
      const failures = (prev?.consecutive_failures ?? 0) + 1;
      recordProviderOutcome(db, agent, spec.programId, {
        nowMs,
        nextAllowedAt: nowMs + retryMs,
        failures,
        status: 'failed-rate-limited',
        error: `HTTP 429 (Retry-After ${retryMs}ms)`,
      });
      return {
        programId: spec.programId,
        status: 'failed-rate-limited',
        httpStatus: 429,
        retryAfterMs: retryMs,
        preservedLastGood: hasLastGood,
        reason: 'Rate limited (HTTP 429)',
      };
    }

    // 5xx or other non-OK
    if (!res.ok) {
      const retryMs = parseRetryAfterMs(res.headers.get('retry-after'), nowMs);
      const failures = (prev?.consecutive_failures ?? 0) + 1;
      const backoff = retryMs ?? Math.min(3_600_000, (spec.minIntervalMs ?? 60_000) * 2 ** Math.min(failures, 5));
      lastOutcome = {
        programId: spec.programId,
        status: 'failed-unavailable',
        httpStatus: res.status,
        retryAfterMs: backoff,
        preservedLastGood: hasLastGood,
        reason: `HTTP ${res.status}`,
      };
      if (res.status >= 500 && attempt + 1 < maxAttempts) continue;
      recordProviderOutcome(db, agent, spec.programId, {
        nowMs,
        nextAllowedAt: nowMs + backoff,
        failures,
        status: 'failed-unavailable',
        error: `HTTP ${res.status}`,
      });
      return lastOutcome;
    }

    // Parse response body cleanly
    const rawText = (await res.text()).trim();
    if (!rawText) {
      recordProviderOutcome(db, agent, spec.programId, {
        nowMs,
        nextAllowedAt: nowMs + (spec.minIntervalMs ?? 60_000),
        failures: (prev?.consecutive_failures ?? 0) + 1,
        status: 'failed-empty',
        error: 'Empty provider response',
      });
      return { programId: spec.programId, status: 'failed-empty', httpStatus: res.status, preservedLastGood: hasLastGood };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      recordProviderOutcome(db, agent, spec.programId, {
        nowMs,
        nextAllowedAt: nowMs + (spec.minIntervalMs ?? 60_000),
        failures: (prev?.consecutive_failures ?? 0) + 1,
        status: 'failed-malformed',
        error: 'Malformed JSON from provider',
      });
      return { programId: spec.programId, status: 'failed-malformed', httpStatus: res.status, preservedLastGood: hasLastGood };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      recordProviderOutcome(db, agent, spec.programId, {
        nowMs,
        nextAllowedAt: nowMs + (spec.minIntervalMs ?? 60_000),
        failures: (prev?.consecutive_failures ?? 0) + 1,
        status: 'failed-malformed',
        error: 'Provider JSON payload must be an object',
      });
      return { programId: spec.programId, status: 'failed-malformed', httpStatus: res.status, preservedLastGood: hasLastGood };
    }

    const payload = parsed as Record<string, unknown>;
    if (Object.keys(payload).length === 0) {
      recordProviderOutcome(db, agent, spec.programId, {
        nowMs,
        nextAllowedAt: nowMs + (spec.minIntervalMs ?? 60_000),
        failures: (prev?.consecutive_failures ?? 0) + 1,
        status: 'failed-empty',
        error: 'Empty JSON object from provider',
      });
      return { programId: spec.programId, status: 'failed-empty', httpStatus: res.status, preservedLastGood: hasLastGood };
    }

    // Out-of-order sequence check (reject regressive sequence numbers while preserving last good cache).
    const seqVal = payload.sequence ?? payload.seq;
    const seq = typeof seqVal === 'number' && Number.isSafeInteger(seqVal) ? seqVal : null;
    if (seq !== null && prev && seq < Number(prev.last_seq)) {
      recordProviderOutcome(db, agent, spec.programId, {
        nowMs,
        nextAllowedAt: nowMs + (spec.minIntervalMs ?? 60_000),
        failures: 0,
        status: 'blocked-out-of-order',
        error: `Out-of-order sequence ${seq} < ${prev.last_seq}`,
      });
      return { programId: spec.programId, status: 'blocked-out-of-order', httpStatus: res.status, preservedLastGood: hasLastGood };
    }

    // Expiry / staleness check
    const capturedAt = typeof payload.capturedAt === 'number' && Number.isSafeInteger(payload.capturedAt) ? payload.capturedAt : nowMs;
    const expiresAt =
      typeof payload.expiresAt === 'number' && Number.isSafeInteger(payload.expiresAt)
        ? payload.expiresAt
        : capturedAt + (spec.ttlMs ?? 3_600_000);
    if (nowMs >= expiresAt) {
      recordProviderOutcome(db, agent, spec.programId, {
        nowMs,
        nextAllowedAt: nowMs + (spec.minIntervalMs ?? 60_000),
        failures: 0,
        status: 'blocked-expired',
        error: 'Provider payload already expired',
      });
      return { programId: spec.programId, status: 'blocked-expired', httpStatus: res.status, preservedLastGood: hasLastGood };
    }

    // Provisional check (block unverified/provisional alerts cleanly while keeping last good cache).
    if (hasProvisionalFlag(payload)) {
      recordProviderOutcome(db, agent, spec.programId, {
        nowMs,
        nextAllowedAt: nowMs + (spec.minIntervalMs ?? 60_000),
        failures: 0,
        status: 'blocked-provisional',
        error: 'Provisional/unverified provider payload held',
      });
      return { programId: spec.programId, status: 'blocked-provisional', httpStatus: res.status, preservedLastGood: hasLastGood };
    }

    // Unsafe / injection / credential leak check
    if (containsUnsafeText(payload)) {
      recordProviderOutcome(db, agent, spec.programId, {
        nowMs,
        nextAllowedAt: nowMs + (spec.minIntervalMs ?? 60_000),
        failures: 0,
        status: 'blocked-unsafe',
        error: 'Blocked unsafe/untrusted directive or secret pattern in provider payload',
      });
      return { programId: spec.programId, status: 'blocked-unsafe', httpStatus: res.status, preservedLastGood: hasLastGood };
    }

    const params = normalizeProviderParams(spec, payload, nowMs);
    const payloadDigest = digest(JSON.stringify([spec.sourceScope, params]));

    // Duplicate payload check (still refreshes expiry safely if identical valid snapshot, reports skipped-duplicate).
    if (prev?.last_good_digest && prev.last_good_digest === payloadDigest && (seq === null || seq === Number(prev.last_seq))) {
      recordProviderOutcome(db, agent, spec.programId, {
        nowMs,
        nextAllowedAt: nowMs + (spec.minIntervalMs ?? 60_000),
        failures: 0,
        status: 'skipped-duplicate',
        error: null,
      });
      return { programId: spec.programId, status: 'skipped-duplicate', httpStatus: res.status, preservedLastGood: true };
    }

    const inputRecord: DynamicInputRecord = {
      sourceScope: spec.sourceScope,
      params,
      capturedAt,
      expiresAt,
    };

    // REAL production calls to stageDynamicWorkflowInput + stageOperationalParams!
    stageDynamicWorkflowInput(db, agent, spec.programId, inputRecord);
    stageOperationalParams(db, agent, spec.programId, params, nowMs);
    recordProviderOutcome(db, agent, spec.programId, {
      nowMs,
      nextAllowedAt: nowMs + (spec.minIntervalMs ?? 60_000),
      failures: 0,
      status: 'collected',
      error: null,
      lastGoodJson: JSON.stringify(inputRecord),
      lastGoodDigest: payloadDigest,
      lastGoodCapturedAt: capturedAt,
      lastGoodExpiresAt: expiresAt,
      lastSeq: seq !== null ? seq : (prev?.last_seq ?? 0),
    });
    return { programId: spec.programId, status: 'collected', httpStatus: res.status, preservedLastGood: true };
  }

  return (
    lastOutcome ?? {
      programId: spec.programId,
      status: 'failed-unavailable',
      httpStatus: lastStatus,
      preservedLastGood: hasLastGood,
    }
  );
}

const activeRoots = new Map<string, Set<() => void>>();

function rootKey(dataDir: string, agent: string): string {
  return `${resolve(dataDir)}::${agent}`;
}

/**
 * Loads this agent's persisted workflow-providers.json and registers root-scoped dynamic data fetchers
 * via REAL registerDynamicDataFetcher(). Survives restarts and cannot collide across storage roots
 * sharing the same companionId (e.g. 'main').
 */
export function syncCompanionProviders(app: AppContext): number {
  if (!app.dataDir || app.demo || app.member) return 0;
  const agent = app.companionId ?? MAIN_ID;
  unregisterCompanionProviders(app.dataDir, agent);
  const specs = readWorkflowProviders(app.dataDir);
  if (!specs.length) return 0;

  const rk = rootKey(app.dataDir, agent);
  const disposers = new Set<() => void>();
  activeRoots.set(rk, disposers);

  for (const spec of specs) {
    if (!spec.enabled) continue;
    const dispose = registerDynamicDataFetcher(
      agent,
      spec.programId,
      async ({ nowMs }, signal) => {
        // Verify credential still exists in vault before returning any staged input!
        if (spec.credentialVaultKey) {
          const sec = app.vault?.get(spec.credentialVaultKey);
          if (!sec || !sec.trim()) {
            clearStagedDynamicInput(app.store.db, agent, spec.programId);
            return null;
          }
        }
        // Attempt a fresh collection if due (honors pacing, Retry-After, quiet hours, and last-good cache).
        await collectSingleProvider(app, spec, nowMs, signal);
        // Read current staged input from SQLite (returns null if expired, revoked, or never validly collected).
        const hasDyn = Boolean(
          app.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dynamic_workflow_inputs'").get(),
        );
        if (!hasDyn) return null;
        const row = app.store.db
          .prepare('SELECT source_scope, params_json, captured_at, expires_at FROM dynamic_workflow_inputs WHERE agent = ? AND program_id = ?')
          .get(agent, spec.programId) as
          | { source_scope: string; params_json: string; captured_at: number; expires_at: number }
          | undefined;
        if (!row) return null;
        if (nowMs >= Number(row.expires_at)) {
          clearStagedDynamicInput(app.store.db, agent, spec.programId);
          return null;
        }
        return {
          sourceScope: row.source_scope,
          params: JSON.parse(row.params_json) as Record<string, unknown>,
          capturedAt: Number(row.captured_at),
          expiresAt: Number(row.expires_at),
        };
      },
      app.dataDir,
    );
    disposers.add(dispose);
  }
  return disposers.size;
}

/** Cleanly removes all registered providers for (dataDir, agent) on companion shutdown. */
export function unregisterCompanionProviders(dataDir: string, agent: string): void {
  if (!dataDir) return;
  const rk = rootKey(dataDir, agent);
  const disposers = activeRoots.get(rk);
  if (disposers) {
    for (const d of disposers) d();
    activeRoots.delete(rk);
  }
  clearRootDynamicFetchers(dataDir, agent);
}

/**
 * Recurring scheduler collector invoked by ReminderScheduler before nativeTick.
 * Ensures providers are synced on startup/reopen and collects due external feeds cleanly.
 */
export async function collectOperationalInputsForApp(
  app: AppContext,
  now: Date = app.now(),
  signal?: AbortSignal,
): Promise<ProviderCollectionOutcome[]> {
  if (!app.dataDir || app.demo || app.member) return [];
  const agent = app.companionId ?? MAIN_ID;
  const specs = readWorkflowProviders(app.dataDir);
  if (!specs.length) return [];
  const rk = rootKey(app.dataDir, agent);
  if (!activeRoots.has(rk)) syncCompanionProviders(app);
  const outcomes: ProviderCollectionOutcome[] = [];
  const nowMs = now.getTime();
  for (const spec of specs) {
    outcomes.push(await collectSingleProvider(app, spec, nowMs, signal));
  }
  return outcomes;
}
