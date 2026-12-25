/**
 * 8.4.0 Pillar 1: Multi-Node Local Compute Mesh, Warm-Model Residency & Local Savings Ledger.
 *
 * Tracks live local GPU nodes (e.g., 5090/Basalt, 128GB GB10/Great-Spirit, local Ollama, Mac)
 * alongside frontier subscriptions/cloud APIs:
 * - Probes local endpoints with bounded timeouts (never probing non-local hosts in Private Local mode)
 *   to discover warm-in-VRAM models (`/api/ps` on Ollama) and available model lists (`/models`).
 * - Tracks live in-flight concurrency per node and EWMA tokens/sec so sibling companions can favor
 *   warm, idle local nodes without cold-swap thrashing.
 * - Persists a lightweight Local Savings Ledger (`compute_mesh` schema v1) quantifying local vs
 *   frontier tokens and estimated USD saved over 24h / 7d / 30d.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './chat.ts';
import { defineSchema, ensureSchema } from './db-schema.ts';
import { isCloudModelName } from './model-names.ts';
import { providerHealth, resetProviderHealth, type ProviderHealthSnapshot } from './model-cascade.ts';
import { netFetch, privateLocalOn } from './net-guard.ts';
import { onThisComputer } from './private-local.ts';
import type { ProviderConfig } from './providers/types.ts';
import { billingOf } from './usage.ts';

export const COMPUTE_MESH_SCHEMA = defineSchema('compute_mesh', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mesh_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_id TEXT NOT NULL,
      model TEXT NOT NULL,
      tier TEXT NOT NULL,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      usd_actual REAL NOT NULL DEFAULT 0,
      usd_saved REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mesh_ledger_created ON mesh_ledger(created_at DESC);
  `);
});

export type ComputeTier = 'local' | 'subscription' | 'cloud';

export interface MeshNodeProbe {
  providerId: string;
  reachable: boolean;
  probeLatencyMs: number | null;
  warmModels: string[];
  availableModels: string[];
  probedAt: number;
  note?: string;
}

export interface MeshNodeSnapshot {
  providerId: string;
  label: string;
  kind: string;
  local: boolean;
  tier: ComputeTier;
  baseUrl: string;
  health: ProviderHealthSnapshot;
  inFlight: number;
  tokPerSec: number | null;
  reachable: boolean | null;
  probeLatencyMs: number | null;
  warmModels: string[];
  availableCount: number;
  probedAt: string | null;
  note?: string;
}

export interface MeshSavingsSummary {
  todayUsdSaved: number;
  weekUsdSaved: number;
  monthUsdSaved: number;
  localTokens7d: number;
  frontierTokens7d: number;
  localSharePct: number;
  avgLocalLatencyMs: number | null;
  avgFrontierLatencyMs: number | null;
}

export interface ComputeMeshSnapshot {
  privateLocal: boolean;
  nodes: MeshNodeSnapshot[];
  savings: MeshSavingsSummary;
  totalInFlight: number;
  warmNodeCount: number;
  updatedAt: string;
}

/** Conservative frontier equivalent blended rate ($/1M tokens) used to estimate local hardware savings. */
const FRONTIER_EQUIV_PER_M = 8.0;
const PROBE_CACHE_MS = 15_000;
const PROBE_TIMEOUT_MS = 2_800;

interface LiveNodeRuntime {
  inFlight: number;
  tokPerSec: number | null;
  probe?: MeshNodeProbe;
}

const runtimeScopes = new Map<string, Map<string, LiveNodeRuntime>>();

function rtMap(scope?: string): Map<string, LiveNodeRuntime> {
  const k = scope || '__default__';
  let m = runtimeScopes.get(k);
  if (!m) runtimeScopes.set(k, (m = new Map()));
  return m;
}

function rtOf(providerId: string, scope?: string): LiveNodeRuntime {
  const m = rtMap(scope);
  let r = m.get(providerId);
  if (!r) m.set(providerId, (r = { inFlight: 0, tokPerSec: null }));
  return r;
}

export function classifyComputeTier(provider: ProviderConfig, model = ''): ComputeTier {
  if (provider.local === true && !isCloudModelName(model)) return 'local';
  const b = billingOf(provider, model || provider.defaultModel || '');
  if (b === 'local') return 'local';
  if (b === 'subscription') return 'subscription';
  // Tailscale / private LAN OpenAI-compatible GPU boxes (e.g., GB10 over Tailscale) count as local hardware.
  if (provider.kind === 'openai-compatible' && provider.baseUrl && /\.(?:ts\.net|local|lan)(?:\/|:|$)|^https?:\/\/(?:127\.|10\.|100\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(provider.baseUrl)) {
    return 'local';
  }
  return 'cloud';
}

export function beginMeshTurn(providerId: string, scope?: string): () => void {
  const r = rtOf(providerId, scope);
  r.inFlight++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    r.inFlight = Math.max(0, r.inFlight - 1);
  };
}

export function recordMeshTelemetry(
  db: DatabaseSync | undefined,
  entry: {
    providerId: string;
    model: string;
    tier: ComputeTier;
    tokensIn: number;
    tokensOut: number;
    latencyMs: number;
    usdActual?: number;
    now?: Date;
    scope?: string;
  },
): void {
  const r = rtOf(entry.providerId, entry.scope);
  if (entry.tokensOut > 0 && entry.latencyMs > 0) {
    const tps = Math.round((entry.tokensOut / (entry.latencyMs / 1000)) * 10) / 10;
    if (Number.isFinite(tps) && tps > 0 && tps < 2000) {
      r.tokPerSec = r.tokPerSec != null ? Math.round((r.tokPerSec * 0.7 + tps * 0.3) * 10) / 10 : tps;
    }
  }
  if (!db) return;
  try {
    ensureSchema(db, COMPUTE_MESH_SCHEMA);
    const totalTokens = Math.max(0, Math.round(entry.tokensIn)) + Math.max(0, Math.round(entry.tokensOut));
    const usdActual = Math.max(0, Number(entry.usdActual ?? 0) || 0);
    const usdSaved = entry.tier === 'local' ? Math.round(((totalTokens / 1_000_000) * FRONTIER_EQUIV_PER_M) * 10000) / 10000 : 0;
    db.prepare(
      `INSERT INTO mesh_ledger (provider_id, model, tier, tokens_in, tokens_out, latency_ms, usd_actual, usd_saved, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.providerId,
      entry.model,
      entry.tier,
      Math.max(0, Math.round(entry.tokensIn)),
      Math.max(0, Math.round(entry.tokensOut)),
      Math.max(0, Math.round(entry.latencyMs)),
      usdActual,
      usdSaved,
      (entry.now ?? new Date()).toISOString(),
    );
  } catch {
    /* non-fatal telemetry */
  }
}

/**
 * Selects the best warm, healthy, lowest-queue candidate from a list of model candidates.
 * Preserves input order when all candidates have equal score.
 */
export function selectWarmCandidate<T>(
  candidates: readonly T[],
  infoOf: (item: T) => { providerId: string; model: string },
  scope?: string,
  nowMs = Date.now(),
): T[] {
  if (candidates.length <= 1) return [...candidates];
  const scored = candidates.map((item, idx) => {
    const { providerId, model } = infoOf(item);
    const h = providerHealth(providerId, nowMs, scope);
    const r = rtOf(providerId, scope);
    const warm = Boolean(r.probe?.warmModels.some((m) => m.toLowerCase() === model.toLowerCase()));
    const penalty =
      (h.state === 'cooling_down' ? 100 : h.state === 'degraded' ? 20 : 0) +
      r.inFlight * 8 -
      (warm ? 12 : 0);
    return { item, idx, penalty };
  });
  scored.sort((a, b) => a.penalty - b.penalty || a.idx - b.idx);
  return scored.map((s) => s.item);
}

/** Probe a single provider node for reachability, warm VRAM models (Ollama `/api/ps`), and available models. */
export async function probeComputeNode(
  provider: ProviderConfig,
  opts: { scope?: string; force?: boolean; fetchImpl?: typeof fetch; nowMs?: number } = {},
): Promise<MeshNodeProbe> {
  const nowMs = opts.nowMs ?? Date.now();
  const r = rtOf(provider.id, opts.scope);
  if (!opts.force && r.probe && nowMs - r.probe.probedAt < PROBE_CACHE_MS) {
    return r.probe;
  }
  const tier = classifyComputeTier(provider, provider.defaultModel ?? '');
  if (privateLocalOn() && !onThisComputer(provider, provider.defaultModel ?? '')) {
    const blocked: MeshNodeProbe = {
      providerId: provider.id,
      reachable: false,
      probeLatencyMs: null,
      warmModels: [],
      availableModels: [],
      probedAt: nowMs,
      note: 'Paused by Private Local mode',
    };
    r.probe = blocked;
    return blocked;
  }
  // Only actively HTTP-probe local / OpenAI-compatible / Ollama nodes; cloud/CLI subscriptions report health passively.
  if (tier !== 'local' || !provider.baseUrl || !/^https?:\/\//i.test(provider.baseUrl)) {
    const passive: MeshNodeProbe = {
      providerId: provider.id,
      reachable: true,
      probeLatencyMs: null,
      warmModels: [],
      availableModels: provider.defaultModel ? [provider.defaultModel] : [],
      probedAt: nowMs,
      note: tier === 'subscription' ? 'Subscription CLI' : 'Cloud API',
    };
    r.probe = passive;
    return passive;
  }

  const doFetch = opts.fetchImpl ?? netFetch;
  const started = Date.now();
  const base = provider.baseUrl.replace(/\/+$/, '');
  const root = base.replace(/\/v1(?:\/v1)?$/i, '');
  const warmModels: string[] = [];
  const availableModels: string[] = [];
  let reachable = false;
  let note: string | undefined;

  const timed = async (url: string) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
    try {
      return await doFetch(url, { signal: ac.signal, headers: { accept: 'application/json' } });
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    // 1. Try Ollama `/api/ps` for live VRAM-resident warm models (fast no-op on non-Ollama servers).
    const psRes = await timed(`${root}/api/ps`).catch(() => null);
    if (psRes?.ok) {
      reachable = true;
      const psJson = (await psRes.json().catch(() => null)) as { models?: Array<{ name?: string; model?: string }> } | null;
      for (const m of psJson?.models ?? []) {
        const name = String(m.name || m.model || '').trim();
        if (name && !warmModels.includes(name)) warmModels.push(name);
      }
    }
    // 2. Try OpenAI-compatible `/models` to verify model list & latency.
    const modRes = await timed(`${base}/models`).catch(() => null);
    if (modRes?.ok) {
      reachable = true;
      const modJson = (await modRes.json().catch(() => null)) as { data?: Array<{ id?: string }> } | null;
      for (const m of modJson?.data ?? []) {
        const id = String(m.id || '').trim();
        if (id && !availableModels.includes(id)) availableModels.push(id);
      }
    } else if (!reachable) {
      note = modRes ? `HTTP ${modRes.status}` : 'Unreachable';
    }
  } catch (err) {
    note = (err as Error).message.slice(0, 100);
  }

  const probe: MeshNodeProbe = {
    providerId: provider.id,
    reachable,
    probeLatencyMs: reachable ? Math.max(1, Date.now() - started) : null,
    warmModels,
    availableModels: availableModels.slice(0, 40),
    probedAt: nowMs,
    ...(note ? { note } : {}),
  };
  r.probe = probe;
  return probe;
}

export function meshSavingsSummary(db: DatabaseSync, now = new Date()): MeshSavingsSummary {
  ensureSchema(db, COMPUTE_MESH_SCHEMA);
  const iso = (daysAgo: number) => new Date(now.getTime() - daysAgo * 86_400_000).toISOString();
  const sumSince = (since: string) =>
    db
      .prepare(
        `SELECT
           COALESCE(SUM(usd_saved), 0) AS saved,
           COALESCE(SUM(CASE WHEN tier = 'local' THEN tokens_in + tokens_out ELSE 0 END), 0) AS local_toks,
           COALESCE(SUM(CASE WHEN tier != 'local' THEN tokens_in + tokens_out ELSE 0 END), 0) AS frontier_toks,
           AVG(CASE WHEN tier = 'local' AND latency_ms > 0 THEN latency_ms END) AS local_lat,
           AVG(CASE WHEN tier != 'local' AND latency_ms > 0 THEN latency_ms END) AS frontier_lat
         FROM mesh_ledger WHERE created_at >= ?`,
      )
      .get(since) as { saved: number; local_toks: number; frontier_toks: number; local_lat: number | null; frontier_lat: number | null };

  const d1 = sumSince(iso(1));
  const d7 = sumSince(iso(7));
  const d30 = sumSince(iso(30));
  const total7 = (d7.local_toks || 0) + (d7.frontier_toks || 0);
  return {
    todayUsdSaved: Math.round((d1.saved || 0) * 100) / 100,
    weekUsdSaved: Math.round((d7.saved || 0) * 100) / 100,
    monthUsdSaved: Math.round((d30.saved || 0) * 100) / 100,
    localTokens7d: Math.round(d7.local_toks || 0),
    frontierTokens7d: Math.round(d7.frontier_toks || 0),
    localSharePct: total7 > 0 ? Math.round(((d7.local_toks || 0) / total7) * 100) : 0,
    avgLocalLatencyMs: d7.local_lat != null ? Math.round(d7.local_lat) : null,
    avgFrontierLatencyMs: d7.frontier_lat != null ? Math.round(d7.frontier_lat) : null,
  };
}

export async function buildComputeMeshSnapshot(
  app: AppContext,
  opts: { probe?: boolean; forceProbe?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<ComputeMeshSnapshot> {
  const s = app.settings.get();
  const scope = app.rootDir ?? app.dataDir;
  const now = app.now();
  const nowMs = now.getTime();
  const providers = s.providers ?? [];

  if (opts.probe) {
    await Promise.all(
      providers.map((p) => probeComputeNode(p, { scope, force: opts.forceProbe, fetchImpl: opts.fetchImpl, nowMs }).catch(() => undefined)),
    );
  }

  let totalInFlight = 0;
  let warmNodeCount = 0;
  const nodes: MeshNodeSnapshot[] = providers.map((p) => {
    const r = rtOf(p.id, scope);
    const tier = classifyComputeTier(p, p.defaultModel ?? '');
    const h = providerHealth(p.id, nowMs, scope);
    totalInFlight += r.inFlight;
    if (r.probe?.warmModels.length) warmNodeCount++;
    return {
      providerId: p.id,
      label: p.label || p.id,
      kind: p.kind,
      local: tier === 'local',
      tier,
      baseUrl: p.baseUrl ?? '',
      health: h,
      inFlight: r.inFlight,
      tokPerSec: r.tokPerSec,
      reachable: r.probe ? r.probe.reachable : null,
      probeLatencyMs: r.probe?.probeLatencyMs ?? null,
      warmModels: r.probe?.warmModels ?? [],
      availableCount: r.probe?.availableModels.length ?? 0,
      probedAt: r.probe ? new Date(r.probe.probedAt).toISOString() : null,
      ...(r.probe?.note ? { note: r.probe.note } : {}),
    };
  });

  const savings = meshSavingsSummary(app.store.db, now);
  return {
    privateLocal: privateLocalOn(),
    nodes,
    savings,
    totalInFlight,
    warmNodeCount,
    updatedAt: now.toISOString(),
  };
}

export function resetComputeNode(providerId: string | undefined, scope?: string): void {
  resetProviderHealth(providerId, scope);
  const m = runtimeScopes.get(scope || '__default__');
  if (!m) return;
  if (providerId) m.delete(providerId);
  else m.clear();
}
