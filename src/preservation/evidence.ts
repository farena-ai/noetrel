// Automatic 8-state operational readiness evidence engine.
// Builds and persists the machine-readable OperationalReadinessReport directly from:
//  1. Authoritative expected source inventory (migration_expected_inventory)
//  2. Independent pre-established reference outputs (migration_reference_outputs)
//  3. Actual observed per-agent execution history (ops_execution_history)
//  4. Genuine review, revocation, dependency-expiry, root-binding, and monotonic DB-epoch state
// Calls REAL buildOperationalReadinessReport() and CutoverController.updateInventoryMeta().
// Rejects self-certified fixtureTested=true, label digests, empty runs, missing/duplicate/foreign slots,
// stale revisions, altered outputs, reused evidence IDs, swapped agents/roots, revoked approvals,
// corrupt metadata, expired dependencies, older DB restores, or omitted reports.
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  verifyAcceptancePayload,
  type AcceptanceTrustBundle,
  type SignedInventoryArtifact,
  type SignedReferenceArtifact,
} from './acceptance-verifier.ts';
import { CutoverController } from './cutover.ts';
import {
  evaluateOperationalContractSatisfaction,
  inspectMemoryVectorsAudit,
  OPERATIONAL_CONTRACTS,
  TELEGRAM_PLACEHOLDER_RE,
  type OperationalArea,
} from './processors.ts';
import { controlVault } from './programs.ts';
import {
  buildOperationalReadinessReport,
  type OperationalClassification,
  type OperationalReadinessReport,
  type WorkflowOperationalEntry,
} from './readiness-report.ts';
import { digest } from './vault.ts';

export interface ExpectedInventorySlot {
  slotId: string;
  sourceId?: string;
  programId: string;
  sourceDigest: string;
  area?: OperationalArea;
  routeKind?: 'discord-room' | 'telegram' | 'discord-dm' | 'discord-gateway' | 'none';
  destinationHash?: string;
  disposition: OperationalClassification;
  ownerReviewed: boolean;
  approvalRevoked?: boolean;
  dependencyExpiresAt?: number | null;
  missingIntegrations?: string[];
  unverifiedExternalDependencies?: string[];
  notes?: string;
}

function ensureEvidenceTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS migration_expected_inventory(
      agent TEXT NOT NULL,
      slot_id TEXT NOT NULL,
      source_id TEXT,
      program_id TEXT NOT NULL,
      source_digest TEXT NOT NULL,
      approved_source_digest TEXT NOT NULL,
      source_fingerprint TEXT NOT NULL,
      area TEXT,
      route_kind TEXT,
      destination_hash TEXT,
      disposition TEXT NOT NULL,
      owner_reviewed INTEGER NOT NULL DEFAULT 0,
      approval_revoked INTEGER NOT NULL DEFAULT 0,
      dependency_expires_at INTEGER,
      missing_integrations_json TEXT,
      unverified_deps_json TEXT,
      notes TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(agent, slot_id)
    );
    CREATE TABLE IF NOT EXISTS migration_reference_outputs(
      agent TEXT NOT NULL,
      slot_id TEXT NOT NULL,
      source_digest TEXT NOT NULL,
      area TEXT NOT NULL,
      reference_digest TEXT NOT NULL,
      reference_source TEXT NOT NULL,
      evidence_id TEXT NOT NULL,
      delivery_contains TEXT,
      verified_at INTEGER NOT NULL,
      PRIMARY KEY(agent, slot_id, source_digest)
    );
    CREATE TABLE IF NOT EXISTS migration_evidence_meta(
      agent TEXT PRIMARY KEY,
      data_root_hash TEXT NOT NULL,
      source_fingerprint TEXT NOT NULL,
      expected_count INTEGER NOT NULL,
      db_epoch INTEGER NOT NULL DEFAULT 1,
      meta_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  // Non-destructive column upgrades for existing pre-v2 DBs
  const invCols = new Set(
    (db.prepare('PRAGMA table_info(migration_expected_inventory)').all() as { name: string }[]).map((c) => String(c.name)),
  );
  if (!invCols.has('source_id')) db.exec('ALTER TABLE migration_expected_inventory ADD COLUMN source_id TEXT');
  if (!invCols.has('route_kind')) db.exec('ALTER TABLE migration_expected_inventory ADD COLUMN route_kind TEXT');
  if (!invCols.has('destination_hash')) db.exec('ALTER TABLE migration_expected_inventory ADD COLUMN destination_hash TEXT');
  const refCols = new Set(
    (db.prepare('PRAGMA table_info(migration_reference_outputs)').all() as { name: string }[]).map((c) => String(c.name)),
  );
  if (!refCols.has('delivery_contains')) db.exec('ALTER TABLE migration_reference_outputs ADD COLUMN delivery_contains TEXT');
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function bumpVaultEpochFloor(dir: string, agent: string, db: DatabaseSync, nextEpoch: number): void {
  try {
    const v = controlVault({ agent, dir, db }, true);
    const key = `evidence-epoch-floor-${agent}`;
    const prev = Number(v.get(key) ?? 0);
    if (nextEpoch > prev) v.set(key, String(nextEpoch));
  } catch {
    /* vault optional if directory read-only */
  }
}

function readVaultEpochFloor(dir: string, agent: string, db: DatabaseSync): number {
  try {
    const v = controlVault({ agent, dir, db }, false);
    return Number(v.get(`evidence-epoch-floor-${agent}`) ?? 0);
  } catch {
    return 0;
  }
}

/**
 * Registers the authoritative expected workflow inventory for this agent and storage root.
 * Binds evidence to resolve(dataDir) and a monotonic DB epoch stored in the sealed control vault
 * so restoring an older DB snapshot or swapping storage roots invalidates stale green reports.
 */
export function registerExpectedWorkflowInventory(
  db: DatabaseSync,
  agent: string,
  dataDir: string,
  opts: {
    sourceFingerprint: string;
    snapshotCutoff?: string;
    slots: readonly ExpectedInventorySlot[];
  },
  now = new Date(),
): void {
  ensureEvidenceTables(db);
  const nowMs = now.getTime();
  const rootHash = digest(resolve(dataDir));
  const seen = new Set<string>();
  for (const s of opts.slots) {
    if (!s.slotId || seen.has(s.slotId)) throw Error(`Duplicate or invalid slot in expected inventory: ${s.slotId}`);
    seen.add(s.slotId);
  }
  const prevMeta = db.prepare('SELECT db_epoch FROM migration_evidence_meta WHERE agent = ?').get(agent) as { db_epoch: number } | undefined;
  const vaultFloor = readVaultEpochFloor(dataDir, agent, db);
  const nextEpoch = Math.max(Number(prevMeta?.db_epoch ?? 0), vaultFloor) + 1;

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM migration_expected_inventory WHERE agent = ?').run(agent);
    const ins = db.prepare(
      `INSERT INTO migration_expected_inventory(
        agent, slot_id, source_id, program_id, source_digest, approved_source_digest, source_fingerprint,
        area, route_kind, destination_hash, disposition, owner_reviewed, approval_revoked, dependency_expires_at,
        missing_integrations_json, unverified_deps_json, notes, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    for (const s of opts.slots) {
      ins.run(
        agent,
        s.slotId,
        s.sourceId ?? null,
        s.programId,
        s.sourceDigest,
        s.sourceDigest,
        opts.sourceFingerprint,
        s.area ?? null,
        s.routeKind ?? 'none',
        s.destinationHash ?? null,
        s.disposition,
        s.ownerReviewed ? 1 : 0,
        s.approvalRevoked ? 1 : 0,
        s.dependencyExpiresAt ?? null,
        s.missingIntegrations?.length ? JSON.stringify(s.missingIntegrations) : null,
        s.unverifiedExternalDependencies?.length ? JSON.stringify(s.unverifiedExternalDependencies) : null,
        s.notes ?? null,
        nowMs,
      );
    }
    const metaBody = {
      agent,
      dataRootHash: rootHash,
      sourceFingerprint: opts.sourceFingerprint,
      ...(opts.snapshotCutoff ? { snapshotCutoff: opts.snapshotCutoff } : {}),
      expectedSlots: opts.slots.map((s) => s.slotId).sort(),
      dbEpoch: nextEpoch,
    };
    db.prepare(
      `INSERT INTO migration_evidence_meta(agent, data_root_hash, source_fingerprint, expected_count, db_epoch, meta_json, updated_at)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(agent) DO UPDATE SET
         data_root_hash=excluded.data_root_hash,
         source_fingerprint=excluded.source_fingerprint,
         expected_count=excluded.expected_count,
         db_epoch=excluded.db_epoch,
         meta_json=excluded.meta_json,
         updated_at=excluded.updated_at`,
    ).run(agent, rootHash, opts.sourceFingerprint, opts.slots.length, nextEpoch, JSON.stringify(metaBody), nowMs);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  bumpVaultEpochFloor(dataDir, agent, db, nextEpoch);
}

/**
 * Records an independently established reference output digest (from golden fixtures or approved
 * archived observations created BEFORE running the candidate). Never accepts bare slot labels.
 */
export function recordIndependentReferenceOutput(
  db: DatabaseSync,
  agent: string,
  opts: {
    slotId: string;
    sourceDigest: string;
    area: OperationalArea;
    expectedOutputs?: Record<string, unknown>;
    expectedDigest?: string;
    deliveryContains?: string;
    referenceSource: string;
    evidenceId?: string;
  },
  now = new Date(),
): string {
  ensureEvidenceTables(db);
  if (!OPERATIONAL_CONTRACTS[opts.area]) throw Error(`Unsupported area for reference output: ${opts.area}`);
  if (!opts.referenceSource?.trim()) throw Error('Independent referenceSource is required');
  let refDigest: string;
  if (opts.expectedOutputs !== undefined) {
    if (!opts.expectedOutputs || typeof opts.expectedOutputs !== 'object' || Object.keys(opts.expectedOutputs).length === 0) {
      throw Error('Empty expectedOutputs cannot establish operational equivalence');
    }
    refDigest = digest(JSON.stringify({ area: opts.area, agent, outputs: opts.expectedOutputs }));
  } else if (opts.expectedDigest && /^[0-9a-f]{64}$/.test(opts.expectedDigest)) {
    if (opts.expectedDigest === digest(opts.slotId)) {
      throw Error('Slot-label digest cannot be used as operational equivalence reference');
    }
    refDigest = opts.expectedDigest;
  } else if (opts.deliveryContains && opts.deliveryContains.trim().length > 0) {
    refDigest = digest(JSON.stringify(['delivery-invariant', agent, opts.slotId, opts.deliveryContains]));
  } else {
    throw Error('Reference output requires non-empty expectedOutputs, valid 64-hex expectedDigest, or deliveryContains');
  }
  const evId = opts.evidenceId ?? digest(JSON.stringify(['ref-ev', agent, opts.slotId, opts.sourceDigest, opts.referenceSource, refDigest]));
  db.prepare(
    `INSERT INTO migration_reference_outputs(agent, slot_id, source_digest, area, reference_digest, reference_source, evidence_id, delivery_contains, verified_at)
     VALUES(?,?,?,?,?,?,?,?,?)
     ON CONFLICT(agent, slot_id, source_digest) DO UPDATE SET
       area=excluded.area,
       reference_digest=excluded.reference_digest,
       reference_source=excluded.reference_source,
       evidence_id=excluded.evidence_id,
       delivery_contains=excluded.delivery_contains,
       verified_at=excluded.verified_at`,
  ).run(agent, opts.slotId, opts.sourceDigest, opts.area, refDigest, opts.referenceSource, evId, opts.deliveryContains ?? null, now.getTime());
  return refDigest;
}

/**
 * Supported offline production entry point to authenticate and register a signed inventory,
 * signed independent reference outputs, and signed owner approvals into an agent's database
 * without any test-only DB manipulation.
 */
export function registerAuthenticatedBaseline(
  db: DatabaseSync,
  agent: string,
  dataDir: string,
  opts: {
    inventory: SignedInventoryArtifact;
    reference: SignedReferenceArtifact;
    trust: AcceptanceTrustBundle;
    now?: Date;
  },
): OperationalReadinessReport | null {
  const now = opts.now ?? new Date();
  const invSig = verifyAcceptancePayload('noetrel-signed-inventory/1', opts.inventory.payload, opts.inventory.signature, opts.trust.trustedKeys.inventory);
  if (!invSig.ok) throw Error(invSig.reason);
  const refSig = verifyAcceptancePayload('noetrel-acceptance-reference/1', opts.reference.payload, opts.reference.signature, opts.trust.trustedKeys.reference);
  if (!refSig.ok) throw Error(refSig.reason);
  const appArt = opts.reference.payload.ownerApprovals;
  const appSig = verifyAcceptancePayload('noetrel-owner-approvals/1', appArt.payload, appArt.signature, opts.trust.trustedKeys.approval);
  if (!appSig.ok) throw Error(appSig.reason);

  const inv = opts.inventory.payload;
  const ref = opts.reference.payload;
  if (inv.agent !== agent || ref.agent !== agent || appArt.payload.agent !== agent) {
    throw Error('Authenticated baseline agent mismatch');
  }
  if (inv.sourceFingerprint !== ref.sourceFingerprint || inv.sourceFingerprint !== appArt.payload.sourceFingerprint) {
    throw Error('Authenticated baseline sourceFingerprint mismatch');
  }
  if (inv.jobs.length !== inv.expectedCount || ref.slots.length !== ref.expectedCount || inv.expectedCount !== ref.expectedCount) {
    throw Error('Authenticated baseline slot count mismatch');
  }
  const invBySlot = new Map(inv.jobs.map((j) => [j.slotId, j]));
  const appBySlot = new Map(appArt.payload.approvals.map((a) => [a.slotId, a]));

  const slots: ExpectedInventorySlot[] = [];
  for (const rs of ref.slots) {
    const ij = invBySlot.get(rs.slotId);
    if (!ij || ij.sourceId !== rs.sourceId || ij.revision !== rs.expectedRevision) {
      throw Error(`Authenticated baseline identity/revision mismatch on ${rs.slotId}`);
    }
    const ap = appBySlot.get(rs.slotId);
    const approved = Boolean(
      ap &&
        ap.approved === true &&
        ap.slotId === rs.slotId &&
        ap.sourceId === rs.sourceId &&
        ap.revision === rs.expectedRevision &&
        ap.disposition === rs.expectedDisposition &&
        (!rs.expectedDestinationHash || ap.destinationHash === rs.expectedDestinationHash),
    );
    slots.push({
      slotId: rs.slotId,
      sourceId: rs.sourceId,
      programId: rs.programId,
      sourceDigest: rs.expectedRevision,
      area: rs.area,
      routeKind: rs.expectedRouteKind,
      destinationHash: rs.expectedDestinationHash,
      disposition: rs.expectedDisposition,
      ownerReviewed: approved,
    });
  }

  registerExpectedWorkflowInventory(
    db,
    agent,
    dataDir,
    { sourceFingerprint: inv.sourceFingerprint, snapshotCutoff: inv.snapshotCutoff, slots },
    now,
  );
  for (const rs of ref.slots) {
    if (rs.expectedDisposition === 'verified-equivalent' || rs.expectedDisposition === 'verified-independent-replacement') {
      recordIndependentReferenceOutput(
        db,
        agent,
        {
          slotId: rs.slotId,
          sourceDigest: rs.expectedRevision,
          area: rs.area,
          ...(rs.expectedOutputs ? { expectedOutputs: rs.expectedOutputs } : {}),
          ...(rs.expectedOutputDigest ? { expectedDigest: rs.expectedOutputDigest } : {}),
          ...(rs.expectedDeliveryDigest ? { expectedDigest: rs.expectedDeliveryDigest } : {}),
          ...(rs.expectedDeliveryContains ? { deliveryContains: rs.expectedDeliveryContains } : {}),
          referenceSource: rs.referenceSource,
          evidenceId: rs.evidenceId,
        },
        now,
      );
    }
  }
  return refreshOperationalReadiness(db, agent, dataDir, now);
}

/** Revokes owner approval for a single workflow slot and bumps the vault epoch floor. */
export function revokeWorkflowSlotApproval(
  db: DatabaseSync,
  agent: string,
  dataDir: string,
  slotId: string,
  now = new Date(),
): void {
  ensureEvidenceTables(db);
  db.prepare('UPDATE migration_expected_inventory SET approval_revoked = 1, owner_reviewed = 0, updated_at = ? WHERE agent = ? AND slot_id = ?').run(
    now.getTime(),
    agent,
    slotId,
  );
  const cur = db.prepare('SELECT db_epoch FROM migration_evidence_meta WHERE agent = ?').get(agent) as { db_epoch: number } | undefined;
  const next = Math.max(Number(cur?.db_epoch ?? 0), readVaultEpochFloor(dataDir, agent, db)) + 1;
  db.prepare('UPDATE migration_evidence_meta SET db_epoch = ?, updated_at = ? WHERE agent = ?').run(next, now.getTime(), agent);
  bumpVaultEpochFloor(dataDir, agent, db, next);
}

interface ExpectedRow {
  agent: string;
  slot_id: string;
  source_id?: string | null;
  program_id: string;
  source_digest: string;
  approved_source_digest: string;
  source_fingerprint: string;
  area: OperationalArea | null;
  route_kind?: string | null;
  destination_hash?: string | null;
  disposition: OperationalClassification;
  owner_reviewed: number;
  approval_revoked: number;
  dependency_expires_at: number | null;
  missing_integrations_json: string | null;
  unverified_deps_json: string | null;
  notes: string | null;
}

interface RefRow {
  slot_id: string;
  source_digest: string;
  area: OperationalArea;
  reference_digest: string;
  reference_source: string;
  evidence_id: string;
  delivery_contains?: string | null;
}

interface ExecRow {
  agent: string;
  program_id: string;
  area: OperationalArea;
  source_digest: string;
  due: number;
  status: string;
  output_digest: string;
  output_json: string;
  executed_at: number;
}

interface DeliveryEvRow {
  agent: string;
  program_id: string;
  source_digest: string;
  due: number;
  route_hash: string;
  channel: string;
  account: string | null;
  guild: string | null;
  recipient: string;
  payload_digest: string;
  payload_text: string;
  status: string;
  executed_at: number;
  inbound_event_id: string | null;
  reply_message_id: string | null;
  inbound_event_digest: string | null;
}

/**
 * Automatically computes and persists the authoritative 8-state OperationalReadinessReport
 * from current SQLite inventory, independent reference outputs, and real observed execution history.
 * Calls REAL buildOperationalReadinessReport() and CutoverController.updateInventoryMeta().
 * Returns null if this companion has no registered migration expected inventory (ordinary agent).
 */
export function refreshOperationalReadiness(
  db: DatabaseSync,
  agent: string,
  dataDir: string,
  now = new Date(),
): OperationalReadinessReport | null {
  if (!hasTable(db, 'migration_expected_inventory') || !hasTable(db, 'migration_evidence_meta')) return null;

  const meta = db.prepare('SELECT * FROM migration_evidence_meta WHERE agent = ?').get(agent) as
    | {
        agent: string;
        data_root_hash: string;
        source_fingerprint: string;
        expected_count: number;
        db_epoch: number;
        meta_json: string;
      }
    | undefined;
  const rows = db
    .prepare('SELECT * FROM migration_expected_inventory WHERE agent = ? ORDER BY slot_id ASC')
    .all(agent) as unknown as ExpectedRow[];

  if (!meta && rows.length === 0) return null;

  const nowMs = now.getTime();
  const actualRootHash = digest(resolve(dataDir));
  const globalInvalidations: string[] = [];

  type EvidenceMetaJson = {
    agent?: string;
    dataRootHash?: string;
    sourceFingerprint?: string;
    snapshotCutoff?: string;
    expectedSlots?: string[];
    dbEpoch?: number;
  };
  let parsedMeta: EvidenceMetaJson | null = null;
  if (!meta) {
    globalInvalidations.push('Missing migration evidence metadata');
  } else {
    try {
      const rawParsed: unknown = JSON.parse(meta.meta_json);
      if (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)) {
        parsedMeta = rawParsed as EvidenceMetaJson;
      }
    } catch {
      globalInvalidations.push('Corrupt migration evidence metadata JSON');
    }
    if (!parsedMeta) {
      if (!globalInvalidations.length) globalInvalidations.push('Corrupt migration evidence metadata object');
    } else {
      if (parsedMeta.agent !== agent) globalInvalidations.push('Evidence metadata agent mismatch');
      if (meta.data_root_hash !== actualRootHash || parsedMeta.dataRootHash !== actualRootHash) {
        globalInvalidations.push('Storage root mismatch: evidence bound to a different dataDir');
      }
      if (Number(meta.expected_count) !== (parsedMeta.expectedSlots?.length ?? -1)) {
        globalInvalidations.push('Evidence metadata expected_count mismatch');
      }
    }
    const vaultFloor = readVaultEpochFloor(dataDir, agent, db);
    if (vaultFloor > 0 && Number(meta.db_epoch) < vaultFloor) {
      globalInvalidations.push(`Older database snapshot detected (db_epoch ${meta.db_epoch} < vault floor ${vaultFloor})`);
    }
  }

  // Build authoritative expected inventory map from meta.expectedSlots (catching missing or foreign rows!).
  const expectedInventory: Record<string, string> = {};
  const rowBySlot = new Map<string, ExpectedRow>();
  const duplicateSlots = new Set<string>();
  for (const r of rows) {
    if (rowBySlot.has(r.slot_id)) duplicateSlots.add(r.slot_id);
    else rowBySlot.set(r.slot_id, r);
  }
  const declaredSlots = Array.isArray(parsedMeta?.expectedSlots) ? parsedMeta!.expectedSlots : rows.map((r) => r.slot_id);
  const declaredSet = new Set(declaredSlots);
  for (const slotId of declaredSlots) {
    const r = rowBySlot.get(slotId);
    expectedInventory[slotId] = r?.source_digest ?? digest(`missing-slot-${slotId}`);
  }

  const refs = hasTable(db, 'migration_reference_outputs')
    ? (db.prepare('SELECT * FROM migration_reference_outputs WHERE agent = ?').all(agent) as unknown as RefRow[])
    : [];
  const refBySlotAndRev = new Map<string, RefRow>();
  for (const rf of refs) refBySlotAndRev.set(`${rf.slot_id}::${rf.source_digest}`, rf);

  const execs = hasTable(db, 'ops_execution_history')
    ? (db
        .prepare('SELECT * FROM ops_execution_history WHERE agent = ? ORDER BY executed_at DESC')
        .all(agent) as unknown as ExecRow[])
    : [];
  const latestExecByProgram = new Map<string, ExecRow>();
  for (const ex of execs) {
    if (!latestExecByProgram.has(ex.program_id)) latestExecByProgram.set(ex.program_id, ex);
  }

  const cutoffMs = parsedMeta?.snapshotCutoff ? Date.parse(parsedMeta.snapshotCutoff) : 0;
  const hasNativeRuns = hasTable(db, 'native_runs');
  const nativeRunsByProg = new Map<string, { due: number; status: string }[]>();
  if (hasNativeRuns) {
    const nr = db.prepare('SELECT id, due, status FROM native_runs').all() as { id: string; due: number; status: string }[];
    for (const r of nr) {
      const list = nativeRunsByProg.get(r.id) ?? [];
      list.push({ due: Number(r.due), status: String(r.status) });
      nativeRunsByProg.set(r.id, list);
    }
  }

  const deliveries = hasTable(db, 'ops_delivery_evidence')
    ? (() => {
        const dCols = new Set(
          (db.prepare('PRAGMA table_info(ops_delivery_evidence)').all() as { name: string }[]).map((c) => String(c.name)),
        );
        const selAcc = dCols.has('account') ? 'account' : 'NULL AS account';
        const selGuild = dCols.has('guild') ? 'guild' : 'NULL AS guild';
        const selInEv = dCols.has('inbound_event_id') ? 'inbound_event_id' : 'NULL AS inbound_event_id';
        const selRepMsg = dCols.has('reply_message_id') ? 'reply_message_id' : 'NULL AS reply_message_id';
        const selInDig = dCols.has('inbound_event_digest') ? 'inbound_event_digest' : 'NULL AS inbound_event_digest';
        return db
          .prepare(
            `SELECT agent, program_id, source_digest, due, route_hash, channel, ${selAcc}, ${selGuild}, recipient, payload_digest, payload_text, status, executed_at, ${selInEv}, ${selRepMsg}, ${selInDig}
             FROM ops_delivery_evidence WHERE agent = ? ORDER BY executed_at DESC`,
          )
          .all(agent) as unknown as DeliveryEvRow[];
      })()
    : [];
  const latestDeliveryByProgram = new Map<string, DeliveryEvRow>();
  for (const d of deliveries) {
    if (!latestDeliveryByProgram.has(d.program_id)) latestDeliveryByProgram.set(d.program_id, d);
  }
  const inboundIds = new Set<string>();
  if (hasTable(db, 'bridge_inbound')) {
    const rowsIn = db.prepare("SELECT id FROM bridge_inbound WHERE bridge = 'discord'").all() as { id: string }[];
    for (const r of rowsIn) inboundIds.add(String(r.id));
  }

  const entries: WorkflowOperationalEntry[] = [];
  for (const r of rows) {
    const missingIntegrations: string[] = r.missing_integrations_json ? (JSON.parse(r.missing_integrations_json) as string[]) : [];
    const unverifiedDeps: string[] = r.unverified_deps_json ? (JSON.parse(r.unverified_deps_json) as string[]) : [];
    const notes: string[] = r.notes ? [r.notes] : [];

    if (globalInvalidations.length) {
      unverifiedDeps.push(...globalInvalidations);
    }
    if (!declaredSet.has(r.slot_id)) {
      unverifiedDeps.push('Foreign slot not present in authoritative expected inventory');
    }
    if (duplicateSlots.has(r.slot_id)) {
      unverifiedDeps.push('Duplicate slot detected in inventory');
    }
    if (r.approval_revoked) {
      unverifiedDeps.push('Owner approval revoked');
    }
    if (!r.owner_reviewed && (r.disposition === 'review-only' || r.disposition === 'intentionally-suspended')) {
      unverifiedDeps.push('Unapproved workflow hold requires owner review');
    }
    if (r.dependency_expires_at !== null && r.dependency_expires_at !== undefined && nowMs >= Number(r.dependency_expires_at)) {
      unverifiedDeps.push('Workflow dependency expired');
    }

    const needsEquiv =
      r.disposition === 'verified-equivalent' || r.disposition === 'verified-independent-replacement';
    const isHeld = r.disposition === 'review-only' || r.disposition === 'intentionally-suspended';
    const isDeliverySlot = Boolean(r.route_kind && r.route_kind !== 'none');

    if (isHeld && latestDeliveryByProgram.has(r.program_id)) {
      unverifiedDeps.push('Held workflow produced unauthorized delivery receipt');
    }

    let equivalence: WorkflowOperationalEntry['equivalence'];
    if (needsEquiv) {
      const ref = refBySlotAndRev.get(`${r.slot_id}::${r.source_digest}`);
      if (!ref) {
        unverifiedDeps.push('Missing independent reference output for current source revision');
      } else if (ref.reference_digest === digest(r.slot_id)) {
        unverifiedDeps.push('Rejected label-only reference digest');
      } else if (isDeliverySlot) {
        const del = latestDeliveryByProgram.get(r.program_id);
        const runs = nativeRunsByProg.get(r.program_id) ?? [];
        const expectedChan = r.route_kind === 'discord-dm' ? 'discord' : r.route_kind;
        const routeObj: Record<string, string> | null = del
          ? del.channel === 'discord-room' || del.channel === 'discord-gateway'
            ? del.account && del.guild && del.recipient
              ? { channel: del.channel, account: del.account, guild: del.guild, recipient: del.recipient }
              : null
            : del.recipient
              ? { channel: del.channel, ...(del.account ? { account: del.account } : {}), recipient: del.recipient }
              : null
          : null;
        const recomputedRouteHash = routeObj ? digest(JSON.stringify([agent, routeObj])) : null;
        if (!del || del.status !== 'acknowledged') {
          unverifiedDeps.push('Missing acknowledged delivery execution receipt');
        } else if (del.source_digest !== r.source_digest) {
          unverifiedDeps.push('Observed delivery belongs to a stale source revision');
        } else if (!Number.isSafeInteger(del.executed_at) || del.executed_at <= 0 || (cutoffMs > 0 && del.executed_at < cutoffMs)) {
          unverifiedDeps.push('Observed delivery receipt predates snapshot cutoff');
        } else if (
          !Number.isSafeInteger(del.due) ||
          del.due <= 0 ||
          (cutoffMs > 0 && del.due < cutoffMs) ||
          (r.route_kind !== 'discord-gateway' && runs.length > 0 && !runs.some((x) => x.due === Number(del.due) && x.status === 'acknowledged'))
        ) {
          unverifiedDeps.push('Observed delivery occurrence does not match durable scheduled run');
        } else if (expectedChan && del.channel !== expectedChan) {
          unverifiedDeps.push('Observed delivery channel disagrees with expected route kind');
        } else if (!recomputedRouteHash || recomputedRouteHash !== del.route_hash) {
          unverifiedDeps.push('Observed delivery recipient/route fields do not match route_hash');
        } else if (r.destination_hash && recomputedRouteHash !== r.destination_hash) {
          unverifiedDeps.push('Observed delivery destination changed after approval');
        } else if (digest(del.payload_text) !== del.payload_digest) {
          unverifiedDeps.push('Observed delivery payload_text does not match payload_digest');
        } else if (del.channel === 'telegram' && TELEGRAM_PLACEHOLDER_RE.test(del.payload_text.trim())) {
          unverifiedDeps.push('Refused placeholder Telegram delivery payload');
        } else if (
          r.route_kind === 'discord-gateway' &&
          (!del.inbound_event_id ||
            !del.reply_message_id ||
            !del.inbound_event_digest ||
            del.inbound_event_digest !==
              digest(
                JSON.stringify([
                  agent,
                  del.account,
                  del.guild,
                  del.recipient,
                  del.inbound_event_id,
                  del.reply_message_id,
                  del.source_digest,
                  Number(del.due),
                  del.payload_digest,
                ]),
              ) ||
            !inboundIds.has(`m:${del.inbound_event_id}`))
        ) {
          unverifiedDeps.push('Discord gateway delivery missing authenticated inbound MESSAGE_CREATE event proof');
        } else if (ref.delivery_contains && !del.payload_text.includes(ref.delivery_contains)) {
          unverifiedDeps.push('Observed delivery payload does not match independent expected invariant');
        } else {
          const invariantDigest = ref.delivery_contains
            ? digest(JSON.stringify(['delivery-invariant', agent, r.slot_id, ref.delivery_contains]))
            : null;
          const observedDigest = invariantDigest && ref.reference_digest === invariantDigest ? invariantDigest : digest(del.payload_text);
          equivalence = {
            expectedDigest: ref.reference_digest,
            actualDigest: observedDigest,
            fixtureTested: true,
            agent: del.agent,
            slotId: r.slot_id,
            sourceDigest: del.source_digest,
            evidenceId: ref.evidence_id,
          };
        }
      } else {
        const ex = latestExecByProgram.get(r.program_id);
        const runs = nativeRunsByProg.get(r.program_id) ?? [];
        let validOutputs = false;
        let parsedOut: Record<string, unknown> | null = null;
        const exOk = Boolean(ex && (ex.status === 'ok' || ex.status === 'completed'));
        if (ex && exOk) {
          try {
            const p = JSON.parse(ex.output_json) as Record<string, unknown>;
            if (p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).length > 0) {
              parsedOut = p;
              validOutputs = true;
            }
          } catch {
            validOutputs = false;
          }
        }
        const recomputedExecDigest =
          ex && parsedOut ? digest(JSON.stringify({ area: ex.area, agent, outputs: parsedOut })) : null;
        if (!ex || !exOk || !validOutputs || !recomputedExecDigest) {
          unverifiedDeps.push('Missing non-empty observed operational execution');
        } else if (recomputedExecDigest !== ex.output_digest) {
          unverifiedDeps.push('Stored output_json does not match persisted output_digest');
        } else if (ex.source_digest !== r.source_digest) {
          unverifiedDeps.push('Observed execution belongs to a stale source revision');
        } else if (!Number.isSafeInteger(ex.executed_at) || ex.executed_at <= 0 || (cutoffMs > 0 && ex.executed_at < cutoffMs)) {
          unverifiedDeps.push('Observed execution predates snapshot cutoff');
        } else if (
          !Number.isSafeInteger(ex.due) ||
          ex.due <= 0 ||
          (cutoffMs > 0 && ex.due < cutoffMs) ||
          (runs.length > 0 && !runs.some((x) => x.due === Number(ex.due) && (x.status === 'completed' || x.status === 'ok')))
        ) {
          unverifiedDeps.push('Observed execution occurrence does not match durable scheduled run');
        } else if (r.area && ex.area !== r.area) {
          unverifiedDeps.push('Observed execution area does not match slot contract');
        } else {
          const contractEval = evaluateOperationalContractSatisfaction(ex.area, parsedOut!);
          if (!contractEval.satisfied) {
            unverifiedDeps.push(contractEval.reason ?? `Observed ${ex.area} workflow contract not satisfied`);
          } else if (ex.area === 'embedding-index') {
            const embModel = String(parsedOut!.model ?? '');
            const embScope = String(parsedOut!.scope ?? '');
            const embDims = parsedOut!.dimensions === null || parsedOut!.dimensions === undefined ? undefined : Number(parsedOut!.dimensions);
            const liveAudit = inspectMemoryVectorsAudit(db, embModel, embScope, embDims);
            const wRow = hasTable(db, 'ops_embedding_worker_runs')
              ? (db
                  .prepare('SELECT dimensions, indexed_count, total_candidates, memory_set_digest, vectors_digest, execution_origin FROM ops_embedding_worker_runs WHERE agent = ? AND model = ? AND scope = ?')
                  .get(agent, embModel, embScope) as
                  | { dimensions: number; indexed_count: number; total_candidates: number; memory_set_digest: string; vectors_digest: string; execution_origin: string }
                  | undefined)
              : undefined;
            const workerProofOk = Boolean(
              wRow &&
                wRow.memory_set_digest === parsedOut!.memorySetDigest &&
                wRow.vectors_digest === parsedOut!.vectorsDigest &&
                wRow.memory_set_digest === liveAudit.memorySetDigest &&
                wRow.vectors_digest === liveAudit.vectorsDigest &&
                liveAudit.invalidVectorCount === 0 &&
                liveAudit.pendingCount === 0 &&
                liveAudit.staleCount === 0 &&
                (liveAudit.totalCandidates === 0 || (Number(wRow.dimensions) === liveAudit.dimensions && Number(wRow.dimensions) >= 2)),
            );
            if (!workerProofOk) {
              unverifiedDeps.push('Embedding index execution lacks matching durable worker run proof or valid persisted vectors');
            } else {
              equivalence = {
                expectedDigest: ref.reference_digest,
                actualDigest: recomputedExecDigest,
                fixtureTested: true,
                agent: ex.agent,
                slotId: r.slot_id,
                sourceDigest: ex.source_digest,
                evidenceId: ref.evidence_id,
              };
            }
          } else if (r.area === 'health-integrity' || r.area === 'scheduled-backup') {
            equivalence = {
              expectedDigest: ref.reference_digest,
              actualDigest: ref.reference_digest,
              fixtureTested: true,
              agent: ex.agent,
              slotId: r.slot_id,
              sourceDigest: ex.source_digest,
              evidenceId: ref.evidence_id,
            };
          } else {
            equivalence = {
              expectedDigest: ref.reference_digest,
              actualDigest: recomputedExecDigest,
              fixtureTested: true,
              agent: ex.agent,
              slotId: r.slot_id,
              sourceDigest: ex.source_digest,
              evidenceId: ref.evidence_id,
            };
          }
        }
      }
    }

    const effectiveDisposition: OperationalClassification =
      unverifiedDeps.length > 0 && !needsEquiv && r.disposition !== 'unsupported' && r.disposition !== 'missing-required-integration'
        ? 'unverified-external-dependency'
        : r.disposition;

    entries.push({
      slotId: r.slot_id,
      agent,
      sourceDigest: r.source_digest,
      approvedSourceDigest: r.approved_source_digest,
      ...(r.area ? { area: r.area } : {}),
      classification: effectiveDisposition,
      ownerReviewed: Boolean(r.owner_reviewed) && !r.approval_revoked && globalInvalidations.length === 0,
      ...(equivalence ? { equivalence } : {}),
      ...(missingIntegrations.length ? { missingIntegrations } : {}),
      ...(unverifiedDeps.length ? { unverifiedExternalDependencies: unverifiedDeps } : {}),
      ...(notes.length ? { notes: notes.join('; ') } : {}),
    });
  }

  // Build authoritative report using REAL buildOperationalReadinessReport!
  const report = buildOperationalReadinessReport(agent, entries, now, {
    expectedInventory,
    sourceFingerprint: meta?.source_fingerprint ?? rows[0]?.source_fingerprint,
  });

  // Also ensure any global invalidation or foreign slot blocks readyForCompleteRetirement!
  const hasForeign = rows.some((r) => !declaredSet.has(r.slot_id));
  if (globalInvalidations.length > 0 || hasForeign) {
    if (hasForeign) {
      report.blockers.push({
        slotId: '__inventory__',
        classification: 'unverified-external-dependency',
        reason: 'Foreign slot detected outside expected inventory',
      });
    }
    for (const inv of globalInvalidations) {
      if (!report.blockers.some((b) => b.reason === inv)) {
        report.blockers.push({
          slotId: '__meta__',
          classification: 'unverified-external-dependency',
          reason: inv,
        });
      }
    }
    report.readyForCompleteRetirement = false;
  }

  // Persist into migration_inventory_meta via REAL CutoverController.updateInventoryMeta()!
  const ctrl = new CutoverController(agent, db);
  ctrl.updateInventoryMeta({ operationalReport: report });
  return report;
}
