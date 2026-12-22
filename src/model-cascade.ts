/**
 * 7.16.0: Smart Model Routing Cascade & Per-Provider Circuit-Breaker Failover.
 *
 * Tracks consecutive provider failures per server scope (never leaking across separate server
 * instances or test directories). 1-2 failures mark the provider `degraded` (while individual
 * turns still fail over normally along their fallback chain); 3+ consecutive failures open the
 * circuit breaker (`cooling_down`) with exponential backoff (30s -> 60s -> 120s -> 300s),
 * automatically demoting the unhealthy provider behind healthy fallbacks until it recovers.
 */

export type ProviderHealthState = 'healthy' | 'degraded' | 'cooling_down';

export interface ProviderHealthSnapshot {
  providerId: string;
  state: ProviderHealthState;
  consecutiveFailures: number;
  cooldownUntil: number;
  cooldownRemainingMs: number;
  lastError: string | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  avgLatencyMs: number | null;
}

interface CircuitEntry {
  consecutiveFailures: number;
  cooldownUntil: number;
  lastError: string | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  avgLatencyMs: number | null;
}

export const CIRCUIT_OPEN_THRESHOLD = 3;
const COOLDOWN_STEPS_MS = [30_000, 60_000, 120_000, 300_000] as const;
const DEFAULT_SCOPE = '__default__';

const TRANSIENT_RE =
  /\b(?:429|500|502|503|504|529|rate[\s-]?limit|too many requests|overloaded|temporarily unavailable|service unavailable|bad gateway|gateway timeout|fetch failed|econnrefused|econnreset|etimedout|enotfound|socket hang up|no answer within|reply stopped arriving|terminated|network error)\b/i;

const NON_TRANSIENT_RE =
  /\b(?:context[_ ]?length|maximum context|too many tokens|does not support tools|tool use is not supported|invalid api key|incorrect api key|authentication failed|unauthorized|401|403)\b/i;

const scopes = new Map<string, Map<string, CircuitEntry>>();

function mapFor(scope?: string): Map<string, CircuitEntry> {
  const key = scope || DEFAULT_SCOPE;
  let m = scopes.get(key);
  if (!m) scopes.set(key, (m = new Map()));
  return m;
}

/** True when an error reflects transient provider distress rather than a prompt/config error. */
export function isTransientProviderError(err: unknown): boolean {
  if (!err) return false;
  const name = err instanceof Error ? err.name : '';
  if (name === 'AbortError') return false;
  if (name === 'SlowModelError' || name === 'StalledModelError') return true;
  const msg = err instanceof Error ? err.message : String(err);
  if (NON_TRANSIENT_RE.test(msg)) return false;
  return TRANSIENT_RE.test(msg);
}

/** Records a successful response from a provider and closes its circuit breaker immediately. */
export function recordProviderSuccess(providerId: string, latencyMs?: number, nowMs = Date.now(), scope?: string): void {
  if (!providerId) return;
  const circuits = mapFor(scope);
  const prev = circuits.get(providerId);
  const nextAvg =
    typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0
      ? prev?.avgLatencyMs != null
        ? Math.round(prev.avgLatencyMs * 0.7 + latencyMs * 0.3)
        : Math.round(latencyMs)
      : (prev?.avgLatencyMs ?? null);
  circuits.set(providerId, {
    consecutiveFailures: 0,
    cooldownUntil: 0,
    lastError: null,
    lastSuccessAt: nowMs,
    lastFailureAt: prev?.lastFailureAt ?? null,
    avgLatencyMs: nextAvg,
  });
}

/** Records a provider failure; opens an exponential cooldown circuit after CIRCUIT_OPEN_THRESHOLD consecutive failures. */
export function recordProviderFailure(providerId: string, err: unknown, nowMs = Date.now(), scope?: string): boolean {
  if (!providerId) return false;
  const circuits = mapFor(scope);
  const msg = (err instanceof Error ? err.message : String(err ?? 'Unknown error')).replace(/\s+/g, ' ').trim().slice(0, 180);
  const prev = circuits.get(providerId);
  const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
  const openCircuit = consecutiveFailures >= CIRCUIT_OPEN_THRESHOLD;
  const stepIdx = Math.min(COOLDOWN_STEPS_MS.length - 1, Math.max(0, consecutiveFailures - CIRCUIT_OPEN_THRESHOLD));
  const cooldownUntil = openCircuit ? nowMs + COOLDOWN_STEPS_MS[stepIdx]! : (prev?.cooldownUntil ?? 0);
  circuits.set(providerId, {
    consecutiveFailures,
    cooldownUntil,
    lastError: msg || 'Provider error',
    lastSuccessAt: prev?.lastSuccessAt ?? null,
    lastFailureAt: nowMs,
    avgLatencyMs: prev?.avgLatencyMs ?? null,
  });
  return openCircuit;
}

/** True when a provider is currently inside its backoff cooldown window. */
export function isProviderCoolingDown(providerId: string, nowMs = Date.now(), scope?: string): boolean {
  const e = scopes.get(scope || DEFAULT_SCOPE)?.get(providerId);
  return Boolean(e && e.cooldownUntil > nowMs);
}

/** Returns the current health snapshot of a single provider. */
export function providerHealth(providerId: string, nowMs = Date.now(), scope?: string): ProviderHealthSnapshot {
  const e = scopes.get(scope || DEFAULT_SCOPE)?.get(providerId);
  if (!e) {
    return {
      providerId,
      state: 'healthy',
      consecutiveFailures: 0,
      cooldownUntil: 0,
      cooldownRemainingMs: 0,
      lastError: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      avgLatencyMs: null,
    };
  }
  const remaining = Math.max(0, e.cooldownUntil - nowMs);
  const state: ProviderHealthState = remaining > 0 ? 'cooling_down' : e.consecutiveFailures > 0 ? 'degraded' : 'healthy';
  return {
    providerId,
    state,
    consecutiveFailures: e.consecutiveFailures,
    cooldownUntil: e.cooldownUntil,
    cooldownRemainingMs: remaining,
    lastError: e.lastError,
    lastSuccessAt: e.lastSuccessAt,
    lastFailureAt: e.lastFailureAt,
    avgLatencyMs: e.avgLatencyMs,
  };
}

/** Returns health snapshots for all requested (or tracked) providers in a scope. */
export function listProviderHealth(providerIds?: string[], nowMs = Date.now(), scope?: string): ProviderHealthSnapshot[] {
  const m = scopes.get(scope || DEFAULT_SCOPE);
  const ids = providerIds?.length ? [...new Set(providerIds)] : m ? [...m.keys()] : [];
  return ids.map((id) => providerHealth(id, nowMs, scope));
}

/**
 * Reorders a candidate chain so healthy providers run before cooling-down ones while preserving
 * relative priority within each tier. Never drops candidates: if all are cooling down, the one
 * closest to recovery goes first.
 */
export function orderCascadeCandidates<T>(candidates: readonly T[], providerIdOf: (item: T) => string, nowMs = Date.now(), scope?: string): T[] {
  if (candidates.length <= 1) return [...candidates];
  const m = scopes.get(scope || DEFAULT_SCOPE);
  if (!m || !m.size) return [...candidates];
  const healthy: T[] = [];
  const cooling: Array<{ item: T; until: number; idx: number }> = [];
  candidates.forEach((item, idx) => {
    const pid = providerIdOf(item);
    const e = m.get(pid);
    if (e && e.cooldownUntil > nowMs) cooling.push({ item, until: e.cooldownUntil, idx });
    else healthy.push(item);
  });
  if (!cooling.length) return healthy;
  cooling.sort((a, b) => a.until - b.until || a.idx - b.idx);
  return [...healthy, ...cooling.map((c) => c.item)];
}

/** Clears circuit-breaker history for one provider or all providers (optionally within one scope). */
export function resetProviderHealth(providerId?: string, scope?: string): void {
  if (scope) {
    const m = scopes.get(scope);
    if (!m) return;
    if (providerId) m.delete(providerId);
    else scopes.delete(scope);
    return;
  }
  if (providerId) {
    for (const m of scopes.values()) m.delete(providerId);
  } else {
    scopes.clear();
  }
}
