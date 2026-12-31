// 9.4.2 Priority 5: Generic per-agent migration readiness, exclusive writer cutover,
// revocation-floor protection, confirmed-delivery watermark protection, unsupported material
// preservation, and post-cutover rollback preservation.
// Strictly generic (zero agent-specific hardcoding) and NEVER auto-activates an imported agent,
// grants permissions, enables schedules, or sends messages during import.
import type { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { strictAgents } from '../agent-boundary.ts';
import { Vault } from '../vault.ts';
import { getAgentBackupStatus, verifyLatestAgentBackupHealth } from './agent-backup.ts';
import { reviewState, type Host } from './programs.ts';
import type { OperationalReadinessReport } from './readiness-report.ts';
import { status as preservationStatus } from './status710.ts';
import { digest } from './vault.ts';

/** Typed error thrown when ownership or permission fails strictly BEFORE crossing an external transport boundary. */
export class PreTransportBlockedError extends Error {
  readonly preTransport = true as const;
  constructor(message: string) {
    super(message);
    this.name = 'PreTransportBlockedError';
  }
}

const ownershipListeners = new Map<string, Set<() => void>>();

/** Subscribe to immediate in-process cancellation when an agent loses exclusive ownership or has a permission revoked. */
export function onOwnershipLoss(agent: string, listener: () => void): () => void {
  let set = ownershipListeners.get(agent);
  if (!set) {
    set = new Set();
    ownershipListeners.set(agent, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) ownershipListeners.delete(agent);
  };
}

/** Immediately signals all active in-flight work for `agent` to abort on rollback, suspension, or revocation. */
export function notifyOwnershipLoss(agent: string): void {
  const set = ownershipListeners.get(agent);
  if (!set) return;
  for (const fn of [...set]) {
    try {
      fn();
    } catch {
      /* never let one listener block cancelling others */
    }
  }
}

const VALID_HOLDERS = new Set(['source', 'candidate', 'none']);
const VALID_PHASES = new Set(['uninitialized', 'staged-inactive', 'rehearsed', 'cutover-active', 'rolled-back']);
const HEX64 = /^[0-9a-f]{64}$/;

export interface MigrationGateOptions {
  /** Companion data directory for independent durable vault membership verification. */
  dir?: string;
  programId?: string;
  programVersion?: number;
  route?: { channel: string; recipient: string; guild?: string; account?: string };
  expectedEpoch?: number;
  expectedSourceFingerprint?: string;
  expectedGeneration?: number;
  migrationBound?: boolean;
}

export interface MigrationGateResult {
  managed: boolean;
  allowed: boolean;
  epoch: number;
  generation: number;
  sourceFingerprint: string | null;
  phase: CutoverPhase | 'corrupt';
  holder: 'source' | 'candidate' | 'none' | 'corrupt';
  reason?: string;
}

export interface DurableMigrationMembership {
  agent: string;
  installationDigest: string;
  generation: number;
  sourceFingerprint: string;
  updatedAt: string;
}

const MEMBERSHIP_VAULT_PREFIX = 'migration-membership-v1:';

/** Records durable migration membership in the companion's sealed control vault (independent of SQLite migration_lease). */
export function recordDurableMigrationMembership(
  dir: string | undefined,
  agent: string,
  meta: { generation: number; sourceFingerprint: string; at?: string },
): void {
  if (!dir) return;
  try {
    const privDir = join(dir, 'private-records');
    if (!existsSync(join(privDir, 'master.key'))) return;
    const v = new Vault(privDir);
    const payload: DurableMigrationMembership = {
      agent,
      installationDigest: digest(resolve(dir)),
      generation: meta.generation,
      sourceFingerprint: meta.sourceFingerprint,
      updatedAt: meta.at ?? new Date().toISOString(),
    };
    v.set(`${MEMBERSHIP_VAULT_PREFIX}${agent}`, JSON.stringify(payload));
  } catch {
    /* non-fatal if control vault is read-only or unavailable */
  }
}

/** Reads durable migration membership from the sealed control vault (survives loss/deletion of migration_lease). */
export function readDurableMigrationMembership(dir: string | undefined, agent: string): DurableMigrationMembership | null {
  if (!dir) return null;
  try {
    const privDir = join(dir, 'private-records');
    if (!existsSync(join(privDir, 'master.key'))) return null;
    const v = new Vault(privDir);
    const raw = v.get(`${MEMBERSHIP_VAULT_PREFIX}${agent}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DurableMigrationMembership;
    if (parsed?.agent !== agent || !HEX64.test(parsed.sourceFingerprint ?? '')) return null;
    return parsed;
  } catch {
    return null;
  }
}

function hasMigrationArtifactRows(db: DatabaseSync, agent: string): boolean {
  for (const tbl of [
    'migration_program_bindings',
    'migration_revocation_floor',
    'migration_post_cutover_records',
    'migration_delivery_watermarks',
    'migration_meta',
  ]) {
    try {
      const exists = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tbl));
      if (!exists) continue;
      if (db.prepare(`SELECT 1 FROM ${tbl} WHERE agent = ? LIMIT 1`).get(agent)) return true;
    } catch {
      return true; // Corrupt migration table -> fail closed!
    }
  }
  return false;
}

/** Records a durable snapshot + generation binding for an enrolled program inside a migration-managed companion. */
export function bindProgramToMigrationSnapshot(
  db: DatabaseSync,
  agent: string,
  dir: string | undefined,
  binding: {
    programId: string;
    version: number;
    sourceRevision: string;
    explicitSourceFingerprint?: string;
    explicitEpoch?: number;
    explicitGeneration?: number;
  },
): { managed: boolean; sourceFingerprint?: string; generation?: number } {
  const hasLeaseTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='migration_lease'").get());
  const vaultMembership = readDurableMigrationMembership(dir, agent);
  const artifactRows = hasMigrationArtifactRows(db, agent);
  let row: Record<string, unknown> | undefined;
  if (hasLeaseTable) {
    row = db.prepare('SELECT * FROM migration_lease WHERE agent = ?').get(agent) as Record<string, unknown> | undefined;
  }
  const explicitBound = Boolean(binding.explicitSourceFingerprint || binding.explicitEpoch !== undefined || binding.explicitGeneration !== undefined);
  const managed = Boolean(row || explicitBound || vaultMembership || artifactRows);
  if (!managed) return { managed: false };

  if (!row) {
    throw Error('Migration lease metadata missing or unavailable; cannot enroll migrated workload');
  }
  const phase = String(row.phase ?? '');
  const epoch = Number(row.epoch);
  const generation = Number(row.generation ?? 1);
  const fp = row.source_fingerprint === null || row.source_fingerprint === undefined ? null : String(row.source_fingerprint);
  if (
    !VALID_PHASES.has(phase) ||
    phase === 'uninitialized' ||
    !Number.isSafeInteger(epoch) ||
    epoch < 1 ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    !fp ||
    !HEX64.test(fp)
  ) {
    throw Error('Corrupt or uninitialized migration lease metadata; cannot enroll migrated workload');
  }
  if (binding.explicitSourceFingerprint && binding.explicitSourceFingerprint !== fp) {
    throw Error('Migration snapshot fingerprint mismatch: workflow bound to a different source snapshot');
  }
  if (binding.explicitGeneration !== undefined && binding.explicitGeneration !== generation) {
    throw Error(`Migration generation mismatch: active generation ${generation}, workflow claimed ${binding.explicitGeneration}`);
  }
  if (binding.explicitEpoch !== undefined && phase === 'cutover-active' && binding.explicitEpoch !== epoch) {
    throw Error(`Stale migration epoch at enrollment: active ${epoch}, workflow claimed ${binding.explicitEpoch}`);
  }

  ensureCutoverTables(db);
  const instDigest = dir ? digest(resolve(dir)) : digest(agent);
  const at = new Date().toISOString();
  db.prepare(
    `INSERT INTO migration_program_bindings(agent,program_id,version,source_fingerprint,migration_generation,source_revision,installation_digest,created_at)
     VALUES(?,?,?,?,?,?,?,?)
     ON CONFLICT(agent,program_id,version) DO UPDATE SET
       source_fingerprint=excluded.source_fingerprint,
       migration_generation=excluded.migration_generation,
       source_revision=excluded.source_revision,
       installation_digest=excluded.installation_digest,
       created_at=excluded.created_at`,
  ).run(agent, binding.programId, binding.version, fp, generation, binding.sourceRevision, instDigest, at);
  recordDurableMigrationMembership(dir, agent, { generation, sourceFingerprint: fp, at });
  return { managed: true, sourceFingerprint: fp, generation };
}

/**
 * Canonical runtime exclusive-writer ownership gate enforced across scheduling, dispatch, resume,
 * processor execution, consequential DB writes, and external transport calls.
 * - Ordinary non-migrated agents (no lease, no durable vault membership, no migration bindings/rows, not migrationBound) pass unimpeded.
 * - Migrated agents fail closed unless holder==='candidate', phase==='cutover-active',
 *   final_sync_done===1, valid quiescence_digest, matching epoch, matching source_fingerprint & generation,
 *   durable program binding, uncorrupted metadata, and no applicable revocation.
 */
export function migrationExecutionGate(
  db: DatabaseSync,
  agent: string,
  opts: MigrationGateOptions = {},
): MigrationGateResult {
  if (!agent || !/^[a-z0-9-]{4,40}$/.test(agent)) {
    return { managed: true, allowed: false, epoch: 0, generation: 0, sourceFingerprint: null, phase: 'corrupt', holder: 'corrupt', reason: 'Invalid agent id' };
  }
  const hasLeaseTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='migration_lease'").get());
  const vaultMembership = readDurableMigrationMembership(opts.dir, agent);
  const artifactRows = hasMigrationArtifactRows(db, agent);
  const explicitBound = Boolean(opts.migrationBound || opts.expectedSourceFingerprint || opts.expectedGeneration !== undefined);

  if (!hasLeaseTable) {
    if (explicitBound || vaultMembership || artifactRows) {
      return {
        managed: true,
        allowed: false,
        epoch: 0,
        generation: 0,
        sourceFingerprint: null,
        phase: 'corrupt',
        holder: 'corrupt',
        reason: 'Missing migration lease table for migrated companion',
      };
    }
    return { managed: false, allowed: true, epoch: 0, generation: 0, sourceFingerprint: null, phase: 'uninitialized', holder: 'none' };
  }
  let row: Record<string, unknown> | undefined;
  try {
    row = db.prepare('SELECT * FROM migration_lease WHERE agent = ?').get(agent) as Record<string, unknown> | undefined;
  } catch {
    return { managed: true, allowed: false, epoch: 0, generation: 0, sourceFingerprint: null, phase: 'corrupt', holder: 'corrupt', reason: 'Corrupt migration_lease table' };
  }
  if (!row) {
    if (explicitBound || vaultMembership || artifactRows) {
      return {
        managed: true,
        allowed: false,
        epoch: 0,
        generation: 0,
        sourceFingerprint: null,
        phase: 'corrupt',
        holder: 'corrupt',
        reason: 'Missing migration lease metadata for migrated companion',
      };
    }
    return { managed: false, allowed: true, epoch: 0, generation: 0, sourceFingerprint: null, phase: 'uninitialized', holder: 'none' };
  }

  const holder = String(row.holder ?? '');
  const phase = String(row.phase ?? '');
  const epoch = Number(row.epoch);
  const generation = Number(row.generation ?? 1);
  const fp = row.source_fingerprint === null || row.source_fingerprint === undefined ? null : String(row.source_fingerprint);
  const finalSync = Number(row.final_sync_done ?? 0);
  const quiescence = row.quiescence_digest === null || row.quiescence_digest === undefined ? null : String(row.quiescence_digest);

  // Detect missing, corrupt, or inconsistent migration ownership state -> fail closed!
  if (
    !VALID_HOLDERS.has(holder) ||
    !VALID_PHASES.has(phase) ||
    !Number.isSafeInteger(epoch) ||
    epoch < 0 ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    (phase !== 'uninitialized' && (epoch < 1 || !fp || !HEX64.test(fp))) ||
    (phase === 'cutover-active' && holder !== 'candidate') ||
    (holder === 'candidate' && phase !== 'cutover-active')
  ) {
    return {
      managed: true,
      allowed: false,
      epoch: Number.isSafeInteger(epoch) ? epoch : 0,
      generation: Number.isSafeInteger(generation) ? generation : 0,
      sourceFingerprint: fp,
      phase: 'corrupt',
      holder: 'corrupt',
      reason: 'Corrupt or inconsistent migration lease metadata',
    };
  }

  if (phase === 'uninitialized' && !explicitBound && !vaultMembership && !artifactRows) {
    return { managed: false, allowed: true, epoch, generation, sourceFingerprint: fp, phase: 'uninitialized', holder: holder as 'none' };
  }

  const deny = (reason: string): MigrationGateResult => ({
    managed: true,
    allowed: false,
    epoch,
    generation,
    sourceFingerprint: fp,
    phase: phase as CutoverPhase,
    holder: holder as 'source' | 'candidate' | 'none',
    reason,
  });

  if (holder !== 'candidate') return deny(`Exclusive writer lease is held by ${holder}`);
  if (phase !== 'cutover-active') return deny(`Migration phase is ${phase}, not cutover-active`);
  if (finalSync !== 1) return deny('Final incremental synchronization is incomplete');
  if (!quiescence || !HEX64.test(quiescence)) return deny('Missing verified source quiescence evidence');
  if (opts.expectedEpoch !== undefined && epoch !== opts.expectedEpoch) {
    return deny(`Stale ownership epoch: active ${epoch}, caller ${opts.expectedEpoch}`);
  }
  if (opts.expectedSourceFingerprint && opts.expectedSourceFingerprint !== fp) {
    return deny('Migration snapshot fingerprint mismatch: workflow bound to different source snapshot');
  }
  if (opts.expectedGeneration !== undefined && opts.expectedGeneration !== generation) {
    return deny(`Migration generation mismatch: active generation ${generation}, workflow bound to ${opts.expectedGeneration}`);
  }

  // Verify durable per-program snapshot & generation binding (prevents stale/pre-upgrade work from running under a new staging!).
  if (opts.programId) {
    const hasBindingsTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='migration_program_bindings'").get());
    if (!hasBindingsTable) {
      return deny('Pre-upgrade migrated workflow lacks durable snapshot binding; operator review required');
    }
    const bRow = (
      opts.programVersion !== undefined
        ? db
            .prepare('SELECT source_fingerprint, migration_generation, installation_digest FROM migration_program_bindings WHERE agent = ? AND program_id = ? AND version = ?')
            .get(agent, opts.programId, opts.programVersion)
        : db
            .prepare('SELECT source_fingerprint, migration_generation, installation_digest FROM migration_program_bindings WHERE agent = ? AND program_id = ? ORDER BY version DESC LIMIT 1')
            .get(agent, opts.programId)
    ) as { source_fingerprint: string; migration_generation: number; installation_digest: string } | undefined;
    if (!bRow) {
      return deny('Pre-upgrade migrated workflow lacks durable snapshot binding; operator review required');
    }
    if (bRow.source_fingerprint !== fp) {
      return deny('Workflow source snapshot mismatch against active migration lease; requalification required');
    }
    if (Number(bRow.migration_generation) !== generation) {
      return deny(`Workflow belongs to stale migration generation ${bRow.migration_generation} (active ${generation}); reauthorization required`);
    }
    if (opts.dir && bRow.installation_digest && bRow.installation_digest !== digest(resolve(opts.dir))) {
      return deny('Workflow installation root mismatch; reauthorization required');
    }
  }

  // Enforce revocation floor against applicable program and route permissions.
  const hasRevTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='migration_revocation_floor'").get());
  if (hasRevTable) {
    const keys: string[] = ['migration:all'];
    if (opts.programId) keys.push(`workflow:${opts.programId}`);
    if (opts.route) {
      keys.push(`route:${opts.route.channel}:${opts.route.recipient}`);
      keys.push(`${opts.route.channel}:${opts.route.recipient}`);
      if (opts.route.guild) keys.push(`${opts.route.channel}:${opts.route.guild}:${opts.route.recipient}`);
      if (opts.route.channel.startsWith('discord')) keys.push(`discord:channel:${opts.route.recipient}`);
      if (opts.route.channel === 'telegram') keys.push(`telegram:chat:${opts.route.recipient}`);
    }
    const stmt = db.prepare('SELECT 1 FROM migration_revocation_floor WHERE agent = ? AND permission_key = ?');
    for (const k of keys) {
      if (stmt.get(agent, k)) return deny(`Permission revoked: ${k}`);
    }
  }

  return { managed: true, allowed: true, epoch, generation, sourceFingerprint: fp, phase: 'cutover-active', holder: 'candidate' };
}

export type CutoverPhase =
  | 'uninitialized'
  | 'staged-inactive'
  | 'rehearsed'
  | 'cutover-active'
  | 'rolled-back';

export interface ExclusiveWriterLease {
  agent: string;
  holder: 'source' | 'candidate' | 'none';
  epoch: number;
  generation: number;
  phase: CutoverPhase;
  acquiredAt: string;
  sourceFingerprint: string | null;
  finalDeltaDigest?: string | null;
  quiescenceDigest?: string | null;
}

export interface UnsupportedArtifact {
  id: string;
  kind: string;
  sourceDigest: string;
  disposition: 'preserved-unsupported' | 'deferred-review' | 'retired-by-owner';
  reason: string;
  preservedAt: string;
}

export interface PostCutoverRecord {
  id: string;
  kind: string;
  createdAt: string;
  contentDigest: string;
  payloadJson: string;
}

export interface MigrationReadinessSnapshot {
  format: 'noetrel-migration-readiness/1';
  agent: string;
  strictIsolation: boolean;
  generatedAt: string;
  sourceInventory: {
    fingerprint: string | null;
    stagedAt: string | null;
    phase: CutoverPhase;
  };
  backup: ReturnType<typeof getAgentBackupStatus>;
  identity: {
    allDialsResponsive: boolean;
    responsiveDials: number;
    totalDials: number;
    storedPositions: number;
    identityDocuments: number;
  };
  memoryAndArchives: {
    memoryEnabled: boolean;
    activeMemories: number;
    conversations: number;
    messages: number;
    archivedHistorical: number;
    reviewedPrivateHistory: number;
    reviewedProjects: number;
    protectedOrSealed: number;
  };
  dependencies: {
    unresolvedRequired: number;
    ambiguous: number;
    substituted: number;
  };
  workflows: {
    enrolled: number;
    ready: number;
    suspended: number;
    serviceGrants: number;
    operationalSummary: OperationalReadinessReport['counts'] | null;
    fullyOperationalCount: number;
    readyForCompleteRetirement: boolean;
  };
  messaging: {
    verifiedDestinations: number;
    activePositions: number;
    suspendedPositions: number;
    pendingDeliveries: number;
    preservedFailedDeliveries: number;
    confirmedDeliveries: number;
  };
  storage: {
    availableBytes: number;
    estimatedRequiredBytes: number;
    headroomOk: boolean;
  };
  exclusiveWriter: ExclusiveWriterLease;
  finalIncrementalSyncRequired: boolean;
  rollbackReadiness: {
    verifiedBackupPresent: boolean;
    postCutoverRecordsCount: number;
    rollbackReady: boolean;
  };
  revocationFloorCount: number;
  unsupportedMaterial: UnsupportedArtifact[];
  autoActivatedOnImport: false;
  blockers: string[];
}

function ensureCutoverTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS migration_lease(
      agent TEXT PRIMARY KEY,
      holder TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      generation INTEGER NOT NULL DEFAULT 1,
      phase TEXT NOT NULL,
      source_fingerprint TEXT,
      final_delta_digest TEXT,
      staged_at TEXT,
      final_sync_done INTEGER NOT NULL DEFAULT 0,
      quiescence_digest TEXT,
      acquired_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS migration_program_bindings(
      agent TEXT NOT NULL,
      program_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      source_fingerprint TEXT NOT NULL,
      migration_generation INTEGER NOT NULL,
      source_revision TEXT,
      installation_digest TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY(agent, program_id, version)
    );
    CREATE TABLE IF NOT EXISTS migration_revocation_floor(
      agent TEXT NOT NULL,
      permission_key TEXT NOT NULL,
      revoked_at TEXT NOT NULL,
      revoked_epoch INTEGER NOT NULL,
      PRIMARY KEY(agent, permission_key)
    );
    CREATE TABLE IF NOT EXISTS migration_delivery_watermarks(
      agent TEXT NOT NULL,
      route_key TEXT NOT NULL,
      confirmed_cursor TEXT NOT NULL,
      confirmed_seq INTEGER NOT NULL,
      confirmed_at TEXT NOT NULL,
      PRIMARY KEY(agent, route_key)
    );
    CREATE TABLE IF NOT EXISTS migration_post_cutover_records(
      agent TEXT NOT NULL,
      record_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY(agent, record_id)
    );
    CREATE TABLE IF NOT EXISTS migration_unsupported_material(
      agent TEXT NOT NULL,
      artifact_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      source_digest TEXT NOT NULL,
      disposition TEXT NOT NULL,
      reason TEXT NOT NULL,
      preserved_at TEXT NOT NULL,
      PRIMARY KEY(agent, artifact_id)
    );
    CREATE TABLE IF NOT EXISTS migration_meta(
      agent TEXT PRIMARY KEY,
      unresolved_required INTEGER NOT NULL DEFAULT 0,
      ambiguous_deps INTEGER NOT NULL DEFAULT 0,
      substituted_deps INTEGER NOT NULL DEFAULT 0,
      verified_destinations INTEGER NOT NULL DEFAULT 0,
      active_positions INTEGER NOT NULL DEFAULT 0,
      suspended_positions INTEGER NOT NULL DEFAULT 0,
      preserved_failed_deliveries INTEGER NOT NULL DEFAULT 0,
      operational_report_json TEXT
    );
  `);
  const leaseCols = new Set(
    (db.prepare('PRAGMA table_info(migration_lease)').all() as { name: string }[]).map((c) => String(c.name)),
  );
  if (!leaseCols.has('quiescence_digest')) {
    db.exec('ALTER TABLE migration_lease ADD COLUMN quiescence_digest TEXT');
  }
  if (!leaseCols.has('generation')) {
    db.exec('ALTER TABLE migration_lease ADD COLUMN generation INTEGER NOT NULL DEFAULT 1');
  }
  if (!leaseCols.has('final_delta_digest')) {
    db.exec('ALTER TABLE migration_lease ADD COLUMN final_delta_digest TEXT');
  }
}

function tableCount(db: DatabaseSync, table: string, where = ''): number {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  if (!exists) return 0;
  return Number((db.prepare(`SELECT count(*) n FROM ${table} ${where}`).get() as { n: number }).n);
}

/**
 * Per-agent exclusive writer, revocation-floor, confirmed-delivery watermark,
 * unsupported-material preservation, and rollback controller.
 */
export class CutoverController {
  readonly #agent: string;
  readonly #db: DatabaseSync;

  constructor(agent: string, db: DatabaseSync) {
    if (!agent || !/^[a-z0-9-]{4,40}$/.test(agent)) throw Error('Invalid agent id');
    this.#agent = agent;
    this.#db = db;
    ensureCutoverTables(db);
  }

  /**
   * Stages an imported agent strictly INACTIVE/SUSPENDED:
   * - Never grants permissions, activates schedules, or enables delivery.
   * - Advances monotonic migration generation so stale work from earlier snapshots/generations cannot auto-run.
   * - Suspends any previously ready native_work rows and records durable vault membership if `opts.dir` is supplied.
   */
  stageImport(sourceFingerprint: string, now = new Date(), opts?: { dir?: string }): ExclusiveWriterLease {
    if (!/^[0-9a-f]{64}$/.test(sourceFingerprint)) throw Error('Invalid source fingerprint');
    const cur = this.lease();
    if (cur.phase === 'cutover-active') throw Error('Cannot re-stage while candidate writer is active');
    const epoch = cur.epoch + 1;
    const generation = cur.generation + 1;
    const at = now.toISOString();
    this.#db
      .prepare(
        `INSERT INTO migration_lease(agent,holder,epoch,generation,phase,source_fingerprint,final_delta_digest,staged_at,final_sync_done,quiescence_digest,acquired_at)
         VALUES(?,?,?,?,?,?,NULL,?,0,NULL,?)
         ON CONFLICT(agent) DO UPDATE SET
           holder=excluded.holder,
           epoch=excluded.epoch,
           generation=excluded.generation,
           phase=excluded.phase,
           source_fingerprint=excluded.source_fingerprint,
           final_delta_digest=NULL,
           staged_at=excluded.staged_at,
           final_sync_done=0,
           quiescence_digest=NULL,
           acquired_at=excluded.acquired_at`,
      )
      .run(this.#agent, 'source', epoch, generation, 'staged-inactive', sourceFingerprint, at, at);
    // Invalidate/suspend any previously active scheduled work from earlier staging generations.
    if (this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_work'").get()) {
      this.#db.prepare("UPDATE native_work SET state='suspended' WHERE state IN ('ready','running')").run();
    }
    recordDurableMigrationMembership(opts?.dir, this.#agent, { generation, sourceFingerprint, at });
    notifyOwnershipLoss(this.#agent);
    return this.lease();
  }

  /** Records unsupported source material visibly so nothing is ever silently discarded. */
  preserveUnsupported(item: Omit<UnsupportedArtifact, 'preservedAt'>, now = new Date()): UnsupportedArtifact {
    if (!item.id || !/^[0-9a-f]{64}$/.test(item.sourceDigest)) throw Error('Invalid unsupported artifact');
    const preservedAt = now.toISOString();
    this.#db
      .prepare(
        `INSERT INTO migration_unsupported_material(agent,artifact_id,kind,source_digest,disposition,reason,preserved_at)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(agent,artifact_id) DO UPDATE SET kind=excluded.kind,source_digest=excluded.source_digest,disposition=excluded.disposition,reason=excluded.reason,preserved_at=excluded.preserved_at`,
      )
      .run(this.#agent, item.id, item.kind, item.sourceDigest, item.disposition, item.reason, preservedAt);
    return { ...item, preservedAt };
  }

  listUnsupported(): UnsupportedArtifact[] {
    const rows = this.#db
      .prepare('SELECT artifact_id, kind, source_digest, disposition, reason, preserved_at FROM migration_unsupported_material WHERE agent = ? ORDER BY artifact_id ASC')
      .all(this.#agent) as { artifact_id: string; kind: string; source_digest: string; disposition: UnsupportedArtifact['disposition']; reason: string; preserved_at: string }[];
    return rows.map((r) => ({
      id: r.artifact_id,
      kind: r.kind,
      sourceDigest: r.source_digest,
      disposition: r.disposition,
      reason: r.reason,
      preservedAt: r.preserved_at,
    }));
  }

  /** Records a permanent revocation floor entry so restoring an older archive can NEVER resurrect revoked permissions. */
  revokePermission(permissionKey: string, now = new Date()): void {
    if (!permissionKey.trim()) throw Error('Invalid permission key');
    const epoch = this.lease().epoch;
    this.#db
      .prepare(
        `INSERT INTO migration_revocation_floor(agent,permission_key,revoked_at,revoked_epoch)
         VALUES(?,?,?,?)
         ON CONFLICT(agent,permission_key) DO UPDATE SET revoked_at=excluded.revoked_at,revoked_epoch=MAX(migration_revocation_floor.revoked_epoch, excluded.revoked_epoch)`,
      )
      .run(this.#agent, permissionKey, now.toISOString(), epoch);
    notifyOwnershipLoss(this.#agent);
  }

  isPermissionRevoked(permissionKey: string): boolean {
    return Boolean(
      this.#db
        .prepare('SELECT 1 FROM migration_revocation_floor WHERE agent = ? AND permission_key = ?')
        .get(this.#agent, permissionKey),
    );
  }

  /**
   * Filters a restored archive's permission map against the monotonic revocation floor.
   * Any previously revoked permission stays revoked (cannot be resurrected by an older archive).
   */
  applyRestoredPermissions(archivePermissions: Record<string, boolean>): { applied: Record<string, boolean>; blockedRevoked: string[] } {
    const applied: Record<string, boolean> = {};
    const blockedRevoked: string[] = [];
    for (const [k, val] of Object.entries(archivePermissions)) {
      if (val && this.isPermissionRevoked(k)) {
        applied[k] = false;
        blockedRevoked.push(k);
      } else {
        applied[k] = val;
      }
    }
    return { applied, blockedRevoked };
  }

  /**
   * Advances a confirmed delivery watermark monotonically.
   * Refuses any older cursor (lower sequence) so restoring an older backup/cursor can NEVER overwrite a confirmed delivery!
   */
  recordConfirmedDelivery(routeKey: string, cursor: string, seq: number, now = new Date()): { accepted: boolean; currentCursor: string; currentSeq: number } {
    if (!routeKey || !cursor || !Number.isSafeInteger(seq) || seq < 0) throw Error('Invalid delivery watermark');
    const cur = this.#db
      .prepare('SELECT confirmed_cursor, confirmed_seq FROM migration_delivery_watermarks WHERE agent = ? AND route_key = ?')
      .get(this.#agent, routeKey) as { confirmed_cursor: string; confirmed_seq: number } | undefined;
    if (cur && seq <= Number(cur.confirmed_seq)) {
      return { accepted: false, currentCursor: cur.confirmed_cursor, currentSeq: Number(cur.confirmed_seq) };
    }
    this.#db
      .prepare(
        `INSERT INTO migration_delivery_watermarks(agent,route_key,confirmed_cursor,confirmed_seq,confirmed_at)
         VALUES(?,?,?,?,?)
         ON CONFLICT(agent,route_key) DO UPDATE SET confirmed_cursor=excluded.confirmed_cursor,confirmed_seq=excluded.confirmed_seq,confirmed_at=excluded.confirmed_at`,
      )
      .run(this.#agent, routeKey, cursor, seq, now.toISOString());
    return { accepted: true, currentCursor: cursor, currentSeq: seq };
  }

  /**
   * Exclusive writer handover: requires expected current epoch, confirmed source pause,
   * verified source quiescence evidence (64-hex digest or structured quiescence proof),
   * and verified final delta synchronization digest.
   * When `nextSourceFingerprint` is provided for a final-delta snapshot transition, atomically
   * promotes ONLY `unchangedProgramIds` to the new snapshot while suspending any modified workflows
   * until explicitly re-reviewed and requalified.
   */
  handoverToCandidate(opts: {
    expectedEpoch: number;
    sourcePausedConfirmed: boolean;
    finalDeltaDigest: string;
    sourceQuiescenceDigest?: string;
    sourceQuiescenceEvidence?: { pausedAt: string; lastSourceEventAt: string; verificationDigest: string };
    nextSourceFingerprint?: string;
    unchangedProgramIds?: string[];
    dir?: string;
    now?: Date;
  }): ExclusiveWriterLease {
    if (!opts.sourcePausedConfirmed) throw Error('Source writer must be paused before handover');
    if (!HEX64.test(opts.finalDeltaDigest)) throw Error('Missing verified final delta digest');
    if (opts.nextSourceFingerprint !== undefined && !HEX64.test(opts.nextSourceFingerprint)) {
      throw Error('Invalid next source fingerprint');
    }
    const qDigest = opts.sourceQuiescenceEvidence
      ? (() => {
          const ev = opts.sourceQuiescenceEvidence;
          if (!ev.pausedAt || !ev.lastSourceEventAt || !HEX64.test(ev.verificationDigest)) {
            throw Error('Invalid source quiescence evidence');
          }
          if (Date.parse(ev.pausedAt) < Date.parse(ev.lastSourceEventAt)) {
            throw Error('Source activity detected after declared pause timestamp');
          }
          return digest(JSON.stringify(['quiescence-v1', this.#agent, ev.pausedAt, ev.lastSourceEventAt, ev.verificationDigest]));
        })()
      : opts.sourceQuiescenceDigest;
    if (!qDigest || !HEX64.test(qDigest)) {
      throw Error('Missing verified source quiescence evidence');
    }
    const cur = this.lease();
    if (cur.epoch !== opts.expectedEpoch) throw Error(`Stale writer epoch: expected ${cur.epoch}, got ${opts.expectedEpoch}`);
    if (cur.holder === 'candidate' && cur.phase === 'cutover-active') throw Error('Candidate writer already active');
    const nextEpoch = cur.epoch + 1;
    const generation = Math.max(1, cur.generation);
    const activeFp = opts.nextSourceFingerprint ?? cur.sourceFingerprint ?? opts.finalDeltaDigest;
    const at = (opts.now ?? new Date()).toISOString();
    this.#db
      .prepare(
        `INSERT INTO migration_lease(agent,holder,epoch,generation,phase,source_fingerprint,final_delta_digest,staged_at,final_sync_done,quiescence_digest,acquired_at)
         VALUES(?,?,?,?,?,?,?,?,1,?,?)
         ON CONFLICT(agent) DO UPDATE SET
           holder='candidate',
           epoch=excluded.epoch,
           generation=excluded.generation,
           phase='cutover-active',
           source_fingerprint=excluded.source_fingerprint,
           final_delta_digest=excluded.final_delta_digest,
           final_sync_done=1,
           quiescence_digest=excluded.quiescence_digest,
           acquired_at=excluded.acquired_at`,
      )
      .run(this.#agent, 'candidate', nextEpoch, generation, 'cutover-active', activeFp, opts.finalDeltaDigest, cur.acquiredAt, qDigest, at);

    // Atomic final-delta promotion: keep unchanged valid jobs bound to activeFp so they are not stranded,
    // while leaving any changed job on its prior snapshot fingerprint (requiring explicit re-review).
    if (opts.nextSourceFingerprint && opts.unchangedProgramIds?.length) {
      const promote = this.#db.prepare(
        'UPDATE migration_program_bindings SET source_fingerprint = ? WHERE agent = ? AND program_id = ? AND migration_generation = ?',
      );
      for (const pid of opts.unchangedProgramIds) {
        promote.run(activeFp, this.#agent, pid, generation);
      }
      if (this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_work'").get()) {
        const keep = new Set(opts.unchangedProgramIds);
        const rows = this.#db.prepare("SELECT id FROM native_work WHERE state = 'ready'").all() as { id: string }[];
        for (const r of rows) {
          if (!keep.has(r.id)) {
            this.#db.prepare("UPDATE native_work SET state='suspended' WHERE id=?").run(r.id);
          }
        }
      }
    }
    recordDurableMigrationMembership(opts.dir, this.#agent, { generation, sourceFingerprint: activeFp, at });
    return this.lease();
  }

  /** Asserts that the caller holds the exact current exclusive writer lease & epoch (blocks split-brain writes). */
  assertExclusiveWriter(holder: 'source' | 'candidate', epoch: number): void {
    const cur = this.lease();
    if (cur.holder !== holder || cur.epoch !== epoch) {
      throw Error(`Split-brain write rejected: active writer is ${cur.holder}@${cur.epoch}, caller claimed ${holder}@${epoch}`);
    }
  }

  /** Records new data created after cutover so a rollback never loses post-cutover activity. */
  recordPostCutoverData(opts: { epoch: number; recordId: string; kind: string; payload: unknown; now?: Date }): PostCutoverRecord {
    this.assertExclusiveWriter('candidate', opts.epoch);
    const createdAt = (opts.now ?? new Date()).toISOString();
    const payloadJson = JSON.stringify(opts.payload);
    const contentDigest = digest(JSON.stringify([this.#agent, opts.recordId, opts.kind, payloadJson]));
    this.#db
      .prepare(
        `INSERT INTO migration_post_cutover_records(agent,record_id,kind,created_at,content_digest,payload_json)
         VALUES(?,?,?,?,?,?)`,
      )
      .run(this.#agent, opts.recordId, opts.kind, createdAt, contentDigest, payloadJson);
    return { id: opts.recordId, kind: opts.kind, createdAt, contentDigest, payloadJson };
  }

  /**
   * Rolls back writer authority cleanly back to 'source' under a higher epoch while returning
   * EVERY post-cutover record intact so zero newly created records are lost.
   */
  rollbackToSource(opts: { expectedEpoch: number; now?: Date }): { lease: ExclusiveWriterLease; preservedPostCutover: PostCutoverRecord[]; deltaDigest: string } {
    this.assertExclusiveWriter('candidate', opts.expectedEpoch);
    const rows = this.#db
      .prepare('SELECT record_id, kind, created_at, content_digest, payload_json FROM migration_post_cutover_records WHERE agent = ? ORDER BY created_at ASC, record_id ASC')
      .all(this.#agent) as { record_id: string; kind: string; created_at: string; content_digest: string; payload_json: string }[];
    const preservedPostCutover: PostCutoverRecord[] = rows.map((r) => ({
      id: r.record_id,
      kind: r.kind,
      createdAt: r.created_at,
      contentDigest: r.content_digest,
      payloadJson: r.payload_json,
    }));
    const nextEpoch = opts.expectedEpoch + 1;
    const at = (opts.now ?? new Date()).toISOString();
    this.#db
      .prepare("UPDATE migration_lease SET holder='source', epoch=?, phase='rolled-back', acquired_at=? WHERE agent=?")
      .run(nextEpoch, at, this.#agent);
    // Immediately abort any queued or in-flight candidate work for this agent.
    notifyOwnershipLoss(this.#agent);
    return {
      lease: this.lease(),
      preservedPostCutover,
      deltaDigest: digest(JSON.stringify(preservedPostCutover.map((r) => r.contentDigest))),
    };
  }

  lease(): ExclusiveWriterLease {
    const row = this.#db
      .prepare('SELECT holder, epoch, generation, phase, source_fingerprint, final_delta_digest, quiescence_digest, acquired_at FROM migration_lease WHERE agent = ?')
      .get(this.#agent) as
      | {
          holder: 'source' | 'candidate' | 'none';
          epoch: number;
          generation: number;
          phase: CutoverPhase;
          source_fingerprint: string | null;
          final_delta_digest: string | null;
          quiescence_digest: string | null;
          acquired_at: string;
        }
      | undefined;
    if (!row) {
      return {
        agent: this.#agent,
        holder: 'none',
        epoch: 0,
        generation: 0,
        phase: 'uninitialized',
        acquiredAt: '',
        sourceFingerprint: null,
        finalDeltaDigest: null,
        quiescenceDigest: null,
      };
    }
    return {
      agent: this.#agent,
      holder: row.holder,
      epoch: Number(row.epoch),
      generation: Number(row.generation ?? 1),
      phase: row.phase,
      acquiredAt: row.acquired_at,
      sourceFingerprint: row.source_fingerprint,
      finalDeltaDigest: row.final_delta_digest ?? null,
      quiescenceDigest: row.quiescence_digest ?? null,
    };
  }

  updateInventoryMeta(meta: {
    unresolvedRequired?: number;
    ambiguousDeps?: number;
    substitutedDeps?: number;
    verifiedDestinations?: number;
    activePositions?: number;
    suspendedPositions?: number;
    preservedFailedDeliveries?: number;
    operationalReport?: OperationalReadinessReport;
  }): void {
    this.#db
      .prepare(
        `INSERT INTO migration_meta(agent,unresolved_required,ambiguous_deps,substituted_deps,verified_destinations,active_positions,suspended_positions,preserved_failed_deliveries,operational_report_json)
         VALUES(?,?,?,?,?,?,?,?,?)
         ON CONFLICT(agent) DO UPDATE SET
           unresolved_required=excluded.unresolved_required,
           ambiguous_deps=excluded.ambiguous_deps,
           substituted_deps=excluded.substituted_deps,
           verified_destinations=excluded.verified_destinations,
           active_positions=excluded.active_positions,
           suspended_positions=excluded.suspended_positions,
           preserved_failed_deliveries=excluded.preserved_failed_deliveries,
           operational_report_json=excluded.operational_report_json`,
      )
      .run(
        this.#agent,
        meta.unresolvedRequired ?? 0,
        meta.ambiguousDeps ?? 0,
        meta.substitutedDeps ?? 0,
        meta.verifiedDestinations ?? 0,
        meta.activePositions ?? 0,
        meta.suspendedPositions ?? 0,
        meta.preservedFailedDeliveries ?? 0,
        meta.operationalReport ? JSON.stringify(meta.operationalReport) : null,
      );
  }
}

/** Builds the complete per-agent migration readiness snapshot (Section 9). Read-only against operational state. */
export function buildMigrationReadiness(opts: {
  host: Host;
  persona: unknown;
  settings: { memory?: { enabled?: boolean } };
  now?: Date;
  availableBytesProbe?: (dir: string) => number;
  passphrase?: string;
}): MigrationReadinessSnapshot {
  const { host, persona, settings } = opts;
  ensureCutoverTables(host.db);
  const ctrl = new CutoverController(host.agent, host.db);
  const st = preservationStatus(host, persona, settings);
  const backup = getAgentBackupStatus(host.agent, host.dir, {
    ...(opts.availableBytesProbe ? { availableBytesProbe: opts.availableBytesProbe } : {}),
  });
  const backupHealth = verifyLatestAgentBackupHealth({
    agentId: host.agent,
    agentDir: host.dir,
    ...(opts.passphrase ? { passphrase: opts.passphrase } : {}),
  });
  const lease = ctrl.lease();
  const gate = migrationExecutionGate(host.db, host.agent);
  const leaseRow = host.db
    .prepare('SELECT staged_at, final_sync_done FROM migration_lease WHERE agent = ?')
    .get(host.agent) as { staged_at: string | null; final_sync_done: number } | undefined;
  const metaRow = host.db
    .prepare('SELECT * FROM migration_meta WHERE agent = ?')
    .get(host.agent) as
    | {
        unresolved_required: number;
        ambiguous_deps: number;
        substituted_deps: number;
        verified_destinations: number;
        active_positions: number;
        suspended_positions: number;
        preserved_failed_deliveries: number;
        operational_report_json: string | null;
      }
    | undefined;

  let jobs: ReturnType<typeof reviewState> = [];
  if (existsSync(join(host.dir, 'private-records', 'master.key'))) {
    try {
      jobs = reviewState(host);
    } catch {
      jobs = [];
    }
  }
  const opReportRaw = metaRow?.operational_report_json ? (JSON.parse(metaRow.operational_report_json) as OperationalReadinessReport) : null;
  const opReportWrongAgent = Boolean(opReportRaw && opReportRaw.agent !== host.agent);
  const opReportStale = Boolean(
    opReportRaw?.sourceFingerprint && lease.sourceFingerprint && opReportRaw.sourceFingerprint !== lease.sourceFingerprint,
  );
  const opReport = opReportRaw && !opReportWrongAgent ? opReportRaw : null;
  const pendingDeliveries = tableCount(host.db, 'private_deliveries', "WHERE status = 'uncertain'");
  const confirmedDeliveries = tableCount(host.db, 'migration_delivery_watermarks', `WHERE agent = '${host.agent}'`);
  const postCutoverRecordsCount = tableCount(host.db, 'migration_post_cutover_records', `WHERE agent = '${host.agent}'`);
  const revocationFloorCount = tableCount(host.db, 'migration_revocation_floor', `WHERE agent = '${host.agent}'`);
  const unsupportedMaterial = ctrl.listUnsupported();

  const blockers: string[] = [];
  if (!strictAgents()) blockers.push('NOETREL_STRICT_AGENTS=1 is not enabled in the running process.');
  if (!st.allResponsive) blockers.push('Not all personality dials are responsive.');
  if (!backup.storage.sufficient) blockers.push('Insufficient disk headroom for encrypted backup and rollback.');
  if (gate.managed && gate.phase === 'corrupt') blockers.push(gate.reason ?? 'Corrupt migration lease metadata.');
  if (gate.managed && !gate.allowed && gate.phase !== 'corrupt') blockers.push(gate.reason ?? 'Candidate does not hold exclusive writer lease.');
  if (!backupHealth.valid) blockers.push(backupHealth.reason ?? 'No verified recoverable encrypted backup is present.');
  if ((metaRow?.unresolved_required ?? 0) > 0) blockers.push(`${metaRow!.unresolved_required} unresolved required workflow dependency(ies).`);
  if ((metaRow?.ambiguous_deps ?? 0) > 0) blockers.push(`${metaRow!.ambiguous_deps} ambiguous workflow dependency(ies).`);
  if (opReportWrongAgent) blockers.push('Operational workflow readiness report belongs to a different agent.');
  else if (!opReport) blockers.push('Operational workflow readiness report is missing.');
  else if (opReportStale) blockers.push('Operational workflow readiness report is stale after source revision change.');
  else if (!opReport.readyForCompleteRetirement) blockers.push(`${opReport.blockers.length} workflow(s) are not operationally ready for source retirement.`);
  if (pendingDeliveries > 0) blockers.push(`${pendingDeliveries} uncertain/pending delivery receipt(s) require inspection.`);

  const verifiedBackupPresent = Boolean(backup.lastVerifiedRestoreAt) && backupHealth.valid;
  const effectiveReadyForRetirement = Boolean(opReport?.readyForCompleteRetirement) && !opReportStale && !opReportWrongAgent;

  return {
    format: 'noetrel-migration-readiness/1',
    agent: host.agent,
    strictIsolation: strictAgents(),
    generatedAt: (opts.now ?? new Date()).toISOString(),
    sourceInventory: {
      fingerprint: lease.sourceFingerprint,
      stagedAt: leaseRow?.staged_at ?? null,
      phase: lease.phase,
    },
    backup,
    identity: {
      allDialsResponsive: st.allResponsive,
      responsiveDials: st.dials,
      totalDials: st.totalDials,
      storedPositions: st.storedPositions,
      identityDocuments: st.identityDocuments,
    },
    memoryAndArchives: {
      memoryEnabled: st.memory,
      activeMemories: tableCount(host.db, 'memories', 'WHERE superseded_by IS NULL'),
      conversations: tableCount(host.db, 'conversations'),
      messages: tableCount(host.db, 'messages'),
      archivedHistorical: st.archived,
      reviewedPrivateHistory: st.reviewedPrivateHistory,
      reviewedProjects: st.reviewedProjects,
      protectedOrSealed: Math.max(0, st.archived - st.reviewedPrivateHistory),
    },
    dependencies: {
      unresolvedRequired: Number(metaRow?.unresolved_required ?? 0),
      ambiguous: Number(metaRow?.ambiguous_deps ?? 0),
      substituted: Number(metaRow?.substituted_deps ?? 0),
    },
    workflows: {
      enrolled: jobs.length,
      ready: jobs.filter((j) => j.state === 'ready').length,
      suspended: jobs.filter((j) => j.state === 'suspended').length,
      serviceGrants: st.serviceGrants,
      operationalSummary: opReport?.counts ?? null,
      fullyOperationalCount: opReport && !opReportStale ? opReport.fullyOperationalCount : 0,
      readyForCompleteRetirement: effectiveReadyForRetirement,
    },
    messaging: {
      verifiedDestinations: Number(metaRow?.verified_destinations ?? 0),
      activePositions: Number(metaRow?.active_positions ?? 0),
      suspendedPositions: Number(metaRow?.suspended_positions ?? 0),
      pendingDeliveries,
      preservedFailedDeliveries: Number(metaRow?.preserved_failed_deliveries ?? 0),
      confirmedDeliveries,
    },
    storage: {
      availableBytes: backup.storage.availableBytes,
      estimatedRequiredBytes: backup.storage.estimatedRequiredBytes,
      headroomOk: backup.storage.sufficient,
    },
    exclusiveWriter: lease,
    finalIncrementalSyncRequired: !(leaseRow?.final_sync_done === 1),
    rollbackReadiness: {
      verifiedBackupPresent,
      postCutoverRecordsCount,
      rollbackReady: verifiedBackupPresent,
    },
    revocationFloorCount,
    unsupportedMaterial,
    autoActivatedOnImport: false,
    blockers,
  };
}
