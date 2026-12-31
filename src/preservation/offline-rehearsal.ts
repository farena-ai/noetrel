// Supported Offline Candidate Preparation & Preflight Path (Non-Activating, Strictly Isolated).
// Converts an approved read-only legacy-format recovery set into an isolated disposable Noetrel
// candidate with genuine intercepted scheduler replay, rollback verification, native encrypted
// .nbak backup + disposable restore drill, and unsigned review requests for any missing owner
// decisions, host-path mappings, or independent references.
//
// Hard guarantees:
// - Strictly generic and per-agent isolated (zero hardcoded personal data, paths, or IDs).
// - NEVER modifies the read-only recovery set or live owner directories.
// - Replays on a disposable copy so synthetic provider state NEVER contaminates preserved
//   recovery tables (ops_discord_positions, memories, conversations, messages, protected_entries,
//   ops_preserved_deliveries, ops_pending_observations), verified via exact set equality after
//   rollback AND after disposable .nbak restore.
// - Separates real wall-clock observation (executed_at <= wallNow + 5m) from projected schedule
//   occurrences (due, execution_mode='projected-schedule'), keeping original timezone/recurrence/DST.
// - Uses bounded-memory 4 MiB streaming SHA-256 (handles >2 GiB sparse/real archives cleanly)
//   and fails preflight early with exact byte limits + lossless packaging instructions when
//   single-buffer JSON/backup limits are exceeded.
// - NEVER mints private keys, owner approvals, trust anchors, independent references, off-device
//   attestations, or artificial execution history.
// - NEVER sends live Discord/Telegram/network messages (global transport interceptor + offline guard).
// - NEVER activates a candidate (always rolls back to staged-inactive after intercepted replay).
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DiscordBridge, type GatewaySocket } from '../bridges/discord.ts';
import { botVaultKey } from '../bridges/own-bots.ts';
import type { AppContext, ChatEvent } from '../chat.ts';
import { embedTarget, MemoryVectors } from '../embeddings.ts';
import { MemoryStore } from '../memory.ts';
import { setNetTransport } from '../net-guard.ts';
import { Store } from '../store.ts';
import { Vault } from '../vault.ts';
import {
  assertNoReportAliasing,
  assertSafeLocalPath,
  resolveCurrentBuildProvenance,
  scanEscapingSymlinks,
  sha256FileBounded,
  verifyAcceptancePayload,
  type AcceptanceTrustBundle,
  type OutstandingArtifactItem,
  type SignedInventoryArtifact,
  type SignedReferenceArtifact,
} from './acceptance-verifier.ts';
import {
  AGENT_BACKUPS_DIR,
  AGENT_BACKUP_VAULT_KEY,
  createAgentBackup,
  MAX_NBAK_V1_FILE_BYTES,
  MAX_NBAK_V1_PAYLOAD_BYTES,
  restoreCombinedAgentBackup,
  verifyAgentBackup,
} from './agent-backup.ts';
import { calendarNext } from './automation.ts';
import { CutoverController } from './cutover.ts';
import { stageDynamicWorkflowInput, type DynamicDeliveryCategory } from './dynamic-delivery.ts';
import { registerAuthenticatedBaseline } from './evidence.ts';
import {
  deterministicSyntheticEmbedding,
  evaluateOperationalContractSatisfaction,
  listOperationalExecutions,
  OPERATIONAL_CONTRACTS,
  stageOperationalParams,
  TELEGRAM_PLACEHOLDER_RE,
  type OperationalArea,
} from './processors.ts';
import { changeProgram, enroll, type Host, type Program } from './programs.ts';
import { compileWork } from './qualification.ts';
import type { OperationalClassification } from './readiness-report.ts';
import { nativeTick, type OfflineReplayObservationHook } from './runtime.ts';
import { digest } from './vault.ts';

const AGENT_RE = /^[a-z0-9-]{4,40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAGIC_LEGACY_ENC = 'NOETREL-LEGACY-ENC/1';
const NODE_READFILE_CAP_BYTES = 2_147_483_647; // 2 GiB - 1 byte
export const MAX_LEGACY_JSON_PAYLOAD_BYTES = 512 * 1024 * 1024; // 512 MiB

export {
  CORE_TIME_SENSITIVE_CATEGORIES,
  prepareAllTimeSensitiveSyntheticFixtures,
  prepareTimeRelativeSyntheticFixture,
  type FrozenTimeRelativeExpected,
  type PreparedTimeRelativeSyntheticFixture,
  type PrepareTimeRelativeFixtureOptions,
  type SyntheticDbSeedRows,
  type SyntheticWindowMode,
  type TimeSensitiveReplayCategory,
} from './synthetic-fixtures.ts';

export interface LegacyJobSpec {
  legacyJobId: string;
  name: string;
  area: OperationalArea;
  revision: string;
  scheduleKind: 'calendar' | 'interval';
  minutes?: number;
  calendar?: { expr: string; zone: string };
  routeKind: 'discord-room' | 'telegram' | 'discord-dm' | 'discord-gateway' | 'none';
  route?: { channel: 'discord' | 'telegram' | 'discord-room' | 'discord-gateway'; account?: string; guild?: string; recipient: string };
  dynamicCategory?: DynamicDeliveryCategory;
  fixedNotice?: string;
  held?: boolean;
  suggestedDisposition?: OperationalClassification;
  hostPaths?: string[];
  dependencies?: string[];
}

export interface LegacyMemoryVectorEntry {
  memoryId: number;
  model: string;
  sig: string;
  /** Optional genuine Float32 vector bytes (base64). Never fabricated when omitted. */
  vecBase64?: string;
  /** Optional genuine finite float vector values. Never fabricated when omitted. */
  values?: number[];
  /** Optional independent provenance digest attesting supplied vector bytes. */
  provenanceDigest?: string;
}

export interface LegacyEligibleData {
  memories: Array<{ id: number; kind: string; content: string; happenedOn?: string | null }>;
  conversations: Array<{ id: string; title: string; private?: boolean; partner?: string | null; updatedAt: string }>;
  messages: Array<{ id: number; conversationId: string; role: string; content: string; createdAt: string }>;
  protectedRecords: Array<{ id: string; payload: string }>;
  discordPositions: Array<{ channelId: string; lastMessageId: string; suspended: boolean }>;
  failedDeliveries: Array<{ recordId: string; channel: string; payloadDigest: string; recordedAt: number }>;
  pendingObservations: Array<{ recordId: string; payloadDigest: string; recordedAt: number }>;
  libraryFiles?: Array<{ relPath: string; contentBase64: string }>;
  memoryVectors?: LegacyMemoryVectorEntry[];
}

export interface LegacyRecoverySetManifest {
  format: 'noetrel-legacy-recovery-set/1';
  sourceFingerprint: string;
  snapshotCutoff: string;
  sourceArchives: Array<{ relPath: string; sha256: string; kind: 'source-archive' }>;
  encryptedPayloadRelPath?: string;
  eligibleData?: LegacyEligibleData;
  legacyJobs: LegacyJobSpec[];
}

export interface LegacyJobMappingFile {
  format: 'noetrel-legacy-job-map/1';
  mappings: Record<string, { slotId: string; sourceId?: string; programId?: string }>;
}

export interface OfflineGatewayEventInput {
  messageId: string;
  channelId?: string;
  guildId?: string;
  parentChannelId?: string;
  authorId: string;
  authorUsername?: string;
  content: string;
  mentionsBot?: boolean;
  replyText?: string;
}

export interface OfflineEmbeddingFixtureInput {
  providerId: string;
  model: string;
  dimensions: number;
  mode: 'deterministic-synthetic' | 'explicit-vectors';
  /** Optional explicit synthetic vectors keyed by input text or stringified memory id. */
  vectorsByInput?: Record<string, number[]>;
  /** Optional synthetic transient 503 failure count before succeeding (for retry tests). */
  failOnce503?: boolean;
}

export interface OfflineProviderInputsFile {
  format: 'noetrel-offline-provider-inputs/1';
  bySlotId: Record<
    string,
    {
      processorParams?: Record<string, unknown>;
      dynamicInput?: {
        category?: DynamicDeliveryCategory;
        sourceScope: string;
        params: Record<string, unknown>;
        expiresInMs?: number;
      };
      gatewayEvent?: OfflineGatewayEventInput;
      embeddingFixture?: OfflineEmbeddingFixtureInput;
    }
  >;
}

export interface ResolvedJobIdentity {
  legacyJobId: string;
  slotId: string;
  sourceId: string;
  programId: string;
  revision: string;
  area: OperationalArea;
  routeKind: 'discord-room' | 'telegram' | 'discord-dm' | 'discord-gateway' | 'none';
  scheduleKind: 'calendar' | 'interval';
  held: boolean;
  suggestedDisposition: OperationalClassification;
}

export interface UnresolvedHostPathReview {
  slotId: string;
  legacyJobId: string;
  revision: string;
  hostPath: string;
  requiresExplicitPathMapping: true;
}

export interface UnsignedReviewRequests {
  format: 'noetrel-unsigned-review-requests/1';
  note: 'UNSIGNED REQUESTS ONLY — private signing keys remain exclusively with authorized signers. Never auto-signed by preparation tooling.';
  generatedAt: string;
  agent: string;
  sourceFingerprint: string;
  snapshotCutoff: string;
  outstandingArtifacts: OutstandingArtifactItem[];
  unresolvedHostPathReviews: UnresolvedHostPathReview[];
  ownerApprovalRequests: Array<{
    slotId: string;
    legacyJobId: string;
    sourceId: string;
    revision: string;
    suggestedDisposition: OperationalClassification;
    routeKind: string;
    destinationHash?: string;
    requiresExplicitOwnerSignoff: true;
  }>;
  independentReferenceRequests: Array<{
    slotId: string;
    legacyJobId: string;
    sourceId: string;
    programId: string;
    revision: string;
    area: OperationalArea;
    routeKind: string;
    requiresIndependentAuthoring: true;
  }>;
  offDeviceRecoveryRequest: {
    agent: string;
    requiredArchiveSha256s: Record<string, string>;
    requiresIndependentOffDeviceVerification: true;
  };
}

export interface OfflinePreflightReport {
  format: 'noetrel-offline-preflight/1';
  generatedAt: string;
  agent: string;
  buildProvenance: ReturnType<typeof resolveCurrentBuildProvenance>;
  sourceFingerprint: string;
  snapshotCutoff: string;
  archivesExpected: number;
  archivesVerified: number;
  archiveErrors: string[];
  resolvedJobs: ResolvedJobIdentity[];
  portabilityFindings: Array<{ slotId: string; legacyJobId: string; hostPaths: string[]; requiresPathMapping: boolean }>;
  unresolvedHostPathReviews: UnresolvedHostPathReview[];
  largeFileAssessment: {
    boundedChecksumUsed: true;
    maxSingleArchiveBytes: number;
    totalArchiveBytes: number;
    encryptedPayloadBytes: number | null;
    exceedsNodeReadFileCap: boolean;
    nbakV1MaxFileBytes: number;
    nbakV1MaxAggregateBytes: number;
    maxLegacyJsonPayloadBytes: number;
    packagingGuidance: string[];
  };
  capacity: { freeGiB: number | null; requiredFreeGiB: number; headroomOk: boolean };
  readiness: {
    capacitySufficientToPrepare: boolean;
    archivesVerifiedOk: boolean;
    largeFileCompatible: boolean;
    readyForCandidatePreparation: boolean;
    readyForTransfer: false;
    transferBlockedReasons: string[];
  };
  outstandingArtifacts: OutstandingArtifactItem[];
  unsignedReviewRequestsPath: string;
  readyForCandidatePreparation: boolean;
}

export interface SlotPreparationResult {
  slotId: string;
  legacyJobId: string;
  sourceId: string;
  programId: string;
  area: OperationalArea;
  routeKind: 'discord-room' | 'telegram' | 'discord-dm' | 'discord-gateway' | 'none';
  scheduleKind: 'calendar' | 'interval';
  due: number;
  observedAt: number;
  executionMode: 'live-window' | 'projected-schedule' | 'held';
  status: 'completed' | 'acknowledged' | 'blocked' | 'missing-input' | 'incomplete' | 'suspended' | 'skipped' | 'failed';
  scheduled: boolean;
  attempted: boolean;
  nativeRunStatus: string | null;
  persistedReceiptTable: 'ops_execution_history' | 'ops_delivery_evidence' | null;
  persistedReceiptVerified: boolean;
  reason?: string;
}

export interface OfflineCandidatePrepReport {
  format: 'noetrel-offline-candidate-prep/1';
  generatedAt: string;
  agent: string;
  candidateDir: string;
  buildProvenance: ReturnType<typeof resolveCurrentBuildProvenance>;
  sourceFingerprint: string;
  snapshotCutoff: string;
  activated: false;
  liveMessagesSent: 0;
  importedCounts: {
    memories: number;
    conversations: number;
    messages: number;
    protectedRecords: number;
    activeDiscordPositions: number;
    suspendedDiscordPositions: number;
    failedDeliveries: number;
    pendingObservations: number;
    libraryFiles: number;
  };
  preservedStateVerified: {
    exactDiscordPositionsMatchPostRollback: boolean;
    exactDiscordPositionsMatchPostRestore: boolean;
    exactPreservedDeliveriesMatch: boolean;
    exactPendingObservationsMatch: boolean;
  };
  replaySummary: {
    totalJobs: number;
    scheduled: number;
    attempted: number;
    activeReplayed: number;
    completed: number;
    acknowledged: number;
    blocked: number;
    missingInputs: number;
    incomplete: number;
    suspended: number;
    skipped: number;
    failed: number;
    projectedSchedules: number;
    heldPreserved: number;
    observedOperationalExecutions: number;
    observedDeliveryReceipts: number;
    interceptedDeliveries: number;
    rollbackVerified: boolean;
    postRollbackDeliveries: number;
    complete: boolean;
  };
  slotResults: SlotPreparationResult[];
  backupSummary: {
    archiveRelPath: string;
    archiveSha256: string;
    verifyPassed: boolean;
    disposableRestorePassed: boolean;
    restoredCandidateInactive: boolean;
    chainLength: number;
  };
  sourceArchiveSha256s: Record<string, string>;
  baselineRegistered: boolean;
  outstandingArtifacts: OutstandingArtifactItem[];
  unsignedReviewRequestsPath: string;
  transferAuthorization: {
    authorized: false;
    requiresIndependentProtectedVerification: true;
  };
}

/** Deterministic, order-independent 64-hex sourceId derived strictly from stable legacyJobId. */
export function stableSourceIdFromLegacy(legacyJobId: string): string {
  if (!legacyJobId || !legacyJobId.trim()) throw Error('legacyJobId must be non-empty');
  return digest(JSON.stringify(['noetrel-stable-source-id/1', legacyJobId.trim()]));
}

/** Encrypts a legacy JSON payload with AES-256-GCM + scrypt for realistic encrypted recovery set testing. */
export function encryptLegacyRecoveryBundle(payload: unknown, passphrase: string): Buffer {
  if (!passphrase || passphrase.length < 8) throw Error('Passphrase must be at least 8 characters');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope = {
    magic: MAGIC_LEGACY_ENC,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
  return Buffer.from(JSON.stringify(envelope), 'utf8');
}

/** Decrypts an authenticated AES-256-GCM legacy recovery payload read-only. */
export function decryptLegacyRecoveryBundle<T = LegacyEligibleData>(rawBytes: Buffer, passphrase: string): T {
  const env = JSON.parse(rawBytes.toString('utf8')) as {
    magic?: string;
    salt?: string;
    iv?: string;
    tag?: string;
    ciphertext?: string;
  };
  if (env.magic !== MAGIC_LEGACY_ENC || !env.salt || !env.iv || !env.tag || !env.ciphertext) {
    throw Error('Unsupported or corrupt encrypted legacy recovery bundle');
  }
  const key = scryptSync(passphrase, Buffer.from(env.salt, 'base64'), 32);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(env.ciphertext, 'base64')), decipher.final()]);
  return JSON.parse(plain.toString('utf8')) as T;
}

function loadLegacyManifest(recoverySetDir: string): LegacyRecoverySetManifest {
  const manifestPath = assertSafeLocalPath(join(recoverySetDir, 'legacy-manifest.json'), 'legacy-manifest.json', recoverySetDir);
  if (!existsSync(manifestPath)) throw Error(`Missing legacy-manifest.json in recovery set: ${recoverySetDir}`);
  const m = JSON.parse(readFileSync(manifestPath, 'utf8')) as LegacyRecoverySetManifest;
  if (m?.format !== 'noetrel-legacy-recovery-set/1') throw Error('Invalid legacy-manifest.json format');
  if (!HEX64.test(m.sourceFingerprint ?? '')) throw Error('Invalid 64-hex sourceFingerprint in legacy-manifest.json');
  if (!Array.isArray(m.legacyJobs) || m.legacyJobs.length === 0) throw Error('legacy-manifest.json must declare at least one job');
  return m;
}

function resolveLegacyJobs(jobs: readonly LegacyJobSpec[], jobMap?: LegacyJobMappingFile): ResolvedJobIdentity[] {
  const seenLegacy = new Set<string>();
  const seenSlot = new Set<string>();
  const seenSource = new Set<string>();
  const out: ResolvedJobIdentity[] = [];

  for (const job of jobs) {
    if (!job.legacyJobId?.trim()) throw Error('Legacy job missing stable legacyJobId');
    if (seenLegacy.has(job.legacyJobId)) throw Error(`Duplicate legacyJobId in recovery set: ${job.legacyJobId}`);
    seenLegacy.add(job.legacyJobId);
    if (!HEX64.test(job.revision ?? '')) throw Error(`Invalid revision digest for legacy job ${job.legacyJobId}`);
    if (!OPERATIONAL_CONTRACTS[job.area]) throw Error(`Unsupported operational area '${job.area}' for ${job.legacyJobId}`);

    const mapped = jobMap?.mappings?.[job.legacyJobId];
    const sourceId = mapped?.sourceId && HEX64.test(mapped.sourceId) ? mapped.sourceId : stableSourceIdFromLegacy(job.legacyJobId);
    // Stable slotId from explicit mapping, or deterministic hash-prefix slot key (NEVER array index!)
    const slotId = mapped?.slotId?.trim() || `S_${sourceId.slice(0, 8)}`;
    const programId =
      mapped?.programId?.trim() ||
      `p_${slotId.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`;

    if (seenSlot.has(slotId)) throw Error(`Duplicate resolved slotId: ${slotId}`);
    if (seenSource.has(sourceId)) throw Error(`Duplicate resolved sourceId: ${sourceId}`);
    seenSlot.add(slotId);
    seenSource.add(sourceId);

    out.push({
      legacyJobId: job.legacyJobId,
      slotId,
      sourceId,
      programId,
      revision: job.revision,
      area: job.area,
      routeKind: job.routeKind,
      scheduleKind: job.scheduleKind,
      held: Boolean(job.held),
      suggestedDisposition:
        job.suggestedDisposition ?? (job.held ? 'review-only' : 'verified-equivalent'),
    });
  }
  out.sort((a, b) => a.slotId.localeCompare(b.slotId));
  return out;
}

function collectUnresolvedHostPaths(
  manifest: LegacyRecoverySetManifest,
  resolvedJobs: readonly ResolvedJobIdentity[],
): UnresolvedHostPathReview[] {
  const jobByLegacy = new Map(manifest.legacyJobs.map((j) => [j.legacyJobId, j]));
  const reviews: UnresolvedHostPathReview[] = [];
  for (const rj of resolvedJobs) {
    const raw = jobByLegacy.get(rj.legacyJobId)!;
    for (const hp of raw.hostPaths ?? []) {
      if (!hp || !hp.trim()) continue;
      reviews.push({
        slotId: rj.slotId,
        legacyJobId: rj.legacyJobId,
        revision: rj.revision,
        hostPath: hp,
        requiresExplicitPathMapping: true,
      });
    }
  }
  return reviews;
}

function buildUnsignedRequests(opts: {
  agent: string;
  now: Date;
  manifest: LegacyRecoverySetManifest;
  resolvedJobs: ResolvedJobIdentity[];
  archiveSha256s: Record<string, string>;
  measuredBuild: ReturnType<typeof resolveCurrentBuildProvenance>;
  existingInventory?: SignedInventoryArtifact;
  existingReference?: SignedReferenceArtifact;
  existingTrust?: AcceptanceTrustBundle;
}): UnsignedReviewRequests {
  const { agent, now, manifest, resolvedJobs, archiveSha256s, measuredBuild, existingInventory, existingReference, existingTrust } = opts;
  const nowMs = now.getTime();
  const outstanding: OutstandingArtifactItem[] = [];
  const jobByLegacy = new Map(manifest.legacyJobs.map((j) => [j.legacyJobId, j]));

  // Strict trust validation: NEVER let a wrong-build, unpinned, or malformed trust suppress requests!
  let trustValid = false;
  if (
    existingTrust &&
    existingTrust.format === 'noetrel-acceptance-trust/1' &&
    existingTrust.trustedKeys?.inventory &&
    existingTrust.trustedKeys?.reference &&
    existingTrust.trustedKeys?.approval &&
    existingTrust.trustedKeys?.recovery
  ) {
    const verOk = !existingTrust.expectedBuildVersion || existingTrust.expectedBuildVersion === measuredBuild.version;
    const shaOk = !existingTrust.expectedCommitSha || (Boolean(measuredBuild.commitSha) && existingTrust.expectedCommitSha === measuredBuild.commitSha);
    const digOk = !existingTrust.expectedSourceTreeDigest || existingTrust.expectedSourceTreeDigest === measuredBuild.sourceTreeDigest;
    const pinned = Boolean(existingTrust.expectedCommitSha || existingTrust.expectedSourceTreeDigest);
    trustValid = verOk && shaOk && digOk && pinned;
  }
  if (!trustValid) {
    outstanding.push({
      kind: 'trust-bundle',
      requiredSigner: 'operator',
      reason: 'Provide valid noetrel-acceptance-trust/1 matching current build provenance and pinning Ed25519 public keys',
    });
  }

  // Strict inventory validation: wrong-agent, wrong-snapshot, or wrong-revision signatures NEVER suppress requests!
  let invValid = false;
  if (trustValid && existingInventory && existingTrust) {
    const sigOk = verifyAcceptancePayload('noetrel-signed-inventory/1', existingInventory.payload, existingInventory.signature, existingTrust.trustedKeys.inventory).ok;
    const p = existingInventory.payload;
    if (
      sigOk &&
      p.agent === agent &&
      p.sourceFingerprint === manifest.sourceFingerprint &&
      p.snapshotCutoff === manifest.snapshotCutoff &&
      p.expectedCount === resolvedJobs.length &&
      p.jobs.length === resolvedJobs.length
    ) {
      const invBySlot = new Map(p.jobs.map((j) => [j.slotId, j]));
      invValid = resolvedJobs.every((rj) => {
        const hit = invBySlot.get(rj.slotId);
        return Boolean(hit && hit.sourceId === rj.sourceId && hit.revision === rj.revision);
      });
    }
  }
  if (!invValid) {
    outstanding.push({
      kind: 'signed-inventory',
      requiredSigner: 'inventory',
      reason: 'Authoritative inventory matching current agent, snapshot, and revisions must be signed by the trusted inventory Ed25519 key',
    });
  }

  // Strict reference, approval & recovery validation (stale/wrong-agent/wrong-revision NEVER suppress requests!)
  const approvedSlots = new Set<string>();
  const refSlots = new Set<string>();
  let recoveryManifestValid = false;
  let offDeviceValid = false;

  if (trustValid && existingReference && existingTrust) {
    const refOk = verifyAcceptancePayload('noetrel-acceptance-reference/1', existingReference.payload, existingReference.signature, existingTrust.trustedKeys.reference).ok;
    const rp = existingReference.payload;
    const genMs = Date.parse(rp?.evidenceGeneratedAt ?? '');
    const maxAgeMs = Math.min(Number(rp?.maxEvidenceAgeHours || 168), Number(existingTrust.maxEvidenceAgeHours ?? 168)) * 3_600_000;
    const fresh = Number.isFinite(genMs) && genMs <= nowMs + 300_000 && nowMs - genMs <= maxAgeMs;
    const refScopeOk =
      refOk &&
      fresh &&
      rp.agent === agent &&
      rp.sourceFingerprint === manifest.sourceFingerprint &&
      rp.snapshotCutoff === manifest.snapshotCutoff;

    if (refScopeOk) {
      const resolvedBySlot = new Map(resolvedJobs.map((rj) => [rj.slotId, rj]));
      for (const s of rp.slots) {
        const rj = resolvedBySlot.get(s.slotId);
        if (rj && s.sourceId === rj.sourceId && s.expectedRevision === rj.revision) {
          refSlots.add(s.slotId);
        }
      }
      const appArt = rp.ownerApprovals;
      if (
        appArt &&
        verifyAcceptancePayload('noetrel-owner-approvals/1', appArt.payload, appArt.signature, existingTrust.trustedKeys.approval).ok &&
        appArt.payload.agent === agent &&
        appArt.payload.sourceFingerprint === manifest.sourceFingerprint
      ) {
        for (const a of appArt.payload.approvals) {
          const rj = resolvedBySlot.get(a.slotId);
          if (!rj) continue;
          const raw = jobByLegacy.get(rj.legacyJobId)!;
          const isDel = rj.routeKind !== 'none' && !rj.held && raw.route;
          const destHash = isDel ? digest(JSON.stringify([agent, raw.route])) : undefined;
          if (
            a.approved === true &&
            a.sourceId === rj.sourceId &&
            a.revision === rj.revision &&
            (!destHash || a.destinationHash === destHash)
          ) {
            approvedSlots.add(a.slotId);
          }
        }
      }
      const recArt = rp.recoveryManifest;
      if (
        recArt &&
        verifyAcceptancePayload('noetrel-recovery-manifest/1', recArt.payload, recArt.signature, existingTrust.trustedKeys.recovery).ok &&
        recArt.payload.agent === agent &&
        recArt.payload.sourceFingerprint === manifest.sourceFingerprint &&
        recArt.payload.snapshotCutoff === manifest.snapshotCutoff
      ) {
        recoveryManifestValid = true;
        const off = recArt.payload.offDeviceRecovery;
        if (
          off &&
          verifyAcceptancePayload('noetrel-off-device-recovery/1', off.payload, off.signature, existingTrust.trustedKeys.recovery).ok &&
          off.payload.agent === agent &&
          Boolean(off.payload.mediaId?.trim())
        ) {
          const allCovered = Object.entries(archiveSha256s).every(
            ([rel, sha]) => off.payload.archiveSha256s?.[rel] === sha,
          );
          if (allCovered && Object.keys(archiveSha256s).length > 0) offDeviceValid = true;
        }
      }
    }
  }

  const unresolvedHostPathReviews = collectUnresolvedHostPaths(manifest, resolvedJobs);
  for (const hp of unresolvedHostPathReviews) {
    outstanding.push({
      kind: 'host-path-mapping',
      slotId: hp.slotId,
      requiredSigner: 'approval',
      reason: `Unresolved host-specific path '${hp.hostPath}' on ${hp.slotId} (${hp.legacyJobId}) requires explicit portable mapping & fresh review`,
    });
  }

  const ownerApprovalRequests: UnsignedReviewRequests['ownerApprovalRequests'] = [];
  const independentReferenceRequests: UnsignedReviewRequests['independentReferenceRequests'] = [];

  for (const rj of resolvedJobs) {
    const raw = jobByLegacy.get(rj.legacyJobId)!;
    const isDelivery = rj.routeKind !== 'none' && !rj.held && raw.route;
    const destHash = isDelivery ? digest(JSON.stringify([agent, raw.route])) : undefined;
    if (!approvedSlots.has(rj.slotId)) {
      outstanding.push({
        kind: 'owner-approval',
        slotId: rj.slotId,
        requiredSigner: 'approval',
        reason: `Explicit owner disposition & Ed25519 signature required for ${rj.slotId} (${rj.legacyJobId})`,
      });
      ownerApprovalRequests.push({
        slotId: rj.slotId,
        legacyJobId: rj.legacyJobId,
        sourceId: rj.sourceId,
        revision: rj.revision,
        suggestedDisposition: rj.suggestedDisposition,
        routeKind: rj.routeKind,
        ...(destHash ? { destinationHash: destHash } : {}),
        requiresExplicitOwnerSignoff: true,
      });
    }
    if (!rj.held && !refSlots.has(rj.slotId)) {
      outstanding.push({
        kind: 'signed-reference',
        slotId: rj.slotId,
        requiredSigner: 'reference',
        reason: `Independent expected output/invariant required for active workflow ${rj.slotId} (${rj.legacyJobId})`,
      });
      independentReferenceRequests.push({
        slotId: rj.slotId,
        legacyJobId: rj.legacyJobId,
        sourceId: rj.sourceId,
        programId: rj.programId,
        revision: rj.revision,
        area: rj.area,
        routeKind: rj.routeKind,
        requiresIndependentAuthoring: true,
      });
    }
  }

  if (!recoveryManifestValid) {
    outstanding.push({
      kind: 'recovery-manifest',
      requiredSigner: 'recovery',
      reason: 'Signed noetrel-recovery-manifest/1 matching current agent, snapshot, and baseline counts is required',
    });
  }
  if (!offDeviceValid) {
    outstanding.push({
      kind: 'off-device-recovery',
      requiredSigner: 'recovery',
      reason: 'Independent off-device media verification & Ed25519 attestation required covering all recovery archives',
    });
  }

  return {
    format: 'noetrel-unsigned-review-requests/1',
    note: 'UNSIGNED REQUESTS ONLY — private signing keys remain exclusively with authorized signers. Never auto-signed by preparation tooling.',
    generatedAt: now.toISOString(),
    agent,
    sourceFingerprint: manifest.sourceFingerprint,
    snapshotCutoff: manifest.snapshotCutoff,
    outstandingArtifacts: outstanding,
    unresolvedHostPathReviews,
    ownerApprovalRequests,
    independentReferenceRequests,
    offDeviceRecoveryRequest: {
      agent,
      requiredArchiveSha256s: archiveSha256s,
      requiresIndependentOffDeviceVerification: true,
    },
  };
}

export interface OfflinePreflightOptions {
  recoverySetDir: string;
  agent: string;
  outDir: string;
  jobMapPath?: string;
  inventoryPath?: string;
  referencePath?: string;
  trustPath?: string;
  minRequiredFreeGiB?: number;
  repoRoot?: string;
  allowSimulationOverrides?: boolean;
  now?: Date;
  freeGiBOverride?: number;
}

/**
 * Strictly read-only preflight over a legacy recovery set.
 * Verifies archive digests via bounded-memory 4 MiB streaming SHA-256 (supports >2 GiB archives),
 * maps stable source IDs, exposes unresolved host-path reviews separately, checks disk headroom,
 * distinguishes preparation capacity from transfer readiness, and emits separate unsigned review
 * requests without minting any signature or approval.
 */
export function runOfflinePreflight(opts: OfflinePreflightOptions): OfflinePreflightReport {
  if (!AGENT_RE.test(opts.agent)) throw Error(`Invalid --agent identifier: ${opts.agent}`);
  const recoveryDir = assertSafeLocalPath(opts.recoverySetDir, '--recovery-set');
  const outDir = assertSafeLocalPath(opts.outDir, '--out');
  if (!existsSync(recoveryDir) || !lstatSync(recoveryDir).isDirectory()) {
    throw Error('--recovery-set must be an existing readable directory');
  }
  scanEscapingSymlinks(recoveryDir);
  assertNoReportAliasing(join(outDir, 'preflight-report.json'), recoveryDir, [
    opts.jobMapPath ?? '',
    opts.inventoryPath ?? '',
    opts.referencePath ?? '',
    opts.trustPath ?? '',
  ]);

  const now = opts.allowSimulationOverrides && opts.now ? opts.now : new Date();
  const measuredBuild = resolveCurrentBuildProvenance(opts.repoRoot ?? process.cwd());
  const manifest = loadLegacyManifest(recoveryDir);
  const jobMap = opts.jobMapPath
    ? (JSON.parse(readFileSync(assertSafeLocalPath(opts.jobMapPath, '--job-map'), 'utf8')) as LegacyJobMappingFile)
    : undefined;
  const resolvedJobs = resolveLegacyJobs(manifest.legacyJobs, jobMap);

  const archiveErrors: string[] = [];
  const archiveSha256s: Record<string, string> = {};
  const packagingGuidance: string[] = [];
  let archivesVerified = 0;
  let maxSingleArchiveBytes = 0;
  let totalArchiveBytes = 0;
  let encryptedPayloadBytes: number | null = null;
  let largeFileCompatible = true;

  for (const a of manifest.sourceArchives) {
    try {
      const abs = assertSafeLocalPath(join(recoveryDir, a.relPath), `archive:${a.relPath}`, recoveryDir);
      if (!existsSync(abs)) {
        archiveErrors.push(`Missing source archive: ${a.relPath}`);
        continue;
      }
      const sz = statSync(abs).size;
      if (sz > maxSingleArchiveBytes) maxSingleArchiveBytes = sz;
      totalArchiveBytes += sz;
      const actual = sha256FileBounded(abs);
      if (actual !== a.sha256) {
        archiveErrors.push(`SHA-256 mismatch on ${a.relPath}`);
        continue;
      }
      archivesVerified++;
      archiveSha256s[a.relPath] = actual;
    } catch (err) {
      archiveErrors.push((err as Error).message);
    }
  }

  if (manifest.encryptedPayloadRelPath) {
    const encAbs = assertSafeLocalPath(join(recoveryDir, manifest.encryptedPayloadRelPath), 'encryptedPayload', recoveryDir);
    if (!existsSync(encAbs)) {
      archiveErrors.push(`Missing encrypted legacy payload: ${manifest.encryptedPayloadRelPath}`);
    } else {
      encryptedPayloadBytes = statSync(encAbs).size;
      if (encryptedPayloadBytes > MAX_LEGACY_JSON_PAYLOAD_BYTES) {
        largeFileCompatible = false;
        const msg =
          `Encrypted legacy JSON payload '${manifest.encryptedPayloadRelPath}' (${encryptedPayloadBytes} bytes) exceeds supported single-buffer JSON decryption limit (${MAX_LEGACY_JSON_PAYLOAD_BYTES} bytes / 512 MiB). ` +
          `Package large binary blobs/attachments as separate external verified source archives (hashed with bounded-memory streaming SHA-256, kept outside JSON & .nbak under recovery/) or split losslessly into <=512 MiB verified JSON shards.`;
        archiveErrors.push(msg);
        packagingGuidance.push(msg);
      }
    }
  }

  const exceedsNodeReadFileCap = maxSingleArchiveBytes >= NODE_READFILE_CAP_BYTES || totalArchiveBytes >= NODE_READFILE_CAP_BYTES;
  if (exceedsNodeReadFileCap) {
    packagingGuidance.push(
      `Source recovery set exceeds Node's 2 GiB-1 single-buffer cap (max single archive=${maxSingleArchiveBytes} bytes, total=${totalArchiveBytes} bytes). ` +
        `External source archives are verified using bounded-memory 4 MiB streaming SHA-256 and kept outside candidate .nbak v1 backups under recovery/ (disclosed in manifest.coverageLimitations and manifest.externalArchives; native .nbak v1 creation limits: ${MAX_NBAK_V1_FILE_BYTES} bytes / 1 GiB per file, ${MAX_NBAK_V1_PAYLOAD_BYTES} bytes / 1.5 GiB aggregate). ` +
        `For valid legacy .nbak v1 archives larger than 1.5 GiB, use bounded-memory streaming recovery (verifyLegacyLargeBackup / restoreLegacyLargeBackup / convertLegacyLargeBackup) rather than single-buffer verifyAgentBackup.`,
    );
  }

  const jobByLegacy = new Map(manifest.legacyJobs.map((j) => [j.legacyJobId, j]));
  const portabilityFindings: OfflinePreflightReport['portabilityFindings'] = [];
  for (const rj of resolvedJobs) {
    const raw = jobByLegacy.get(rj.legacyJobId)!;
    if (Array.isArray(raw.hostPaths) && raw.hostPaths.length > 0) {
      portabilityFindings.push({
        slotId: rj.slotId,
        legacyJobId: rj.legacyJobId,
        hostPaths: raw.hostPaths,
        requiresPathMapping: true,
      });
    }
  }
  const unresolvedHostPathReviews = collectUnresolvedHostPaths(manifest, resolvedJobs);

  const requiredFreeGiB = opts.minRequiredFreeGiB ?? 2;
  let freeGiB: number | null = null;
  if (opts.allowSimulationOverrides && opts.freeGiBOverride !== undefined) {
    freeGiB = opts.freeGiBOverride;
  } else {
    try {
      const st = statfsSync(existsSync(outDir) ? outDir : recoveryDir);
      freeGiB = Math.round(((Number(st.bavail) * Number(st.bsize)) / 1024 ** 3) * 100) / 100;
    } catch {
      freeGiB = null;
    }
  }
  const headroomOk = freeGiB !== null && freeGiB >= requiredFreeGiB;

  const existingInventory = opts.inventoryPath
    ? (JSON.parse(readFileSync(assertSafeLocalPath(opts.inventoryPath, '--inventory'), 'utf8')) as SignedInventoryArtifact)
    : undefined;
  const existingReference = opts.referencePath
    ? (JSON.parse(readFileSync(assertSafeLocalPath(opts.referencePath, '--reference'), 'utf8')) as SignedReferenceArtifact)
    : undefined;
  const existingTrust = opts.trustPath
    ? (JSON.parse(readFileSync(assertSafeLocalPath(opts.trustPath, '--trust'), 'utf8')) as AcceptanceTrustBundle)
    : undefined;

  const unsignedReqs = buildUnsignedRequests({
    agent: opts.agent,
    now,
    manifest,
    resolvedJobs,
    archiveSha256s,
    measuredBuild,
    existingInventory,
    existingReference,
    existingTrust,
  });

  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const reqPath = join(outDir, 'unsigned-review-requests.json');
  writeFileSync(reqPath, `${JSON.stringify(unsignedReqs, null, 2)}\n`, { mode: 0o600 });

  const archivesVerifiedOk = archiveErrors.length === 0 && archivesVerified === manifest.sourceArchives.length;
  const readyForCandidatePreparation = archivesVerifiedOk && largeFileCompatible && headroomOk;
  const transferBlockedReasons: string[] = [
    'Preflight only establishes preparation viability; transfer requires full candidate replay, independent signing, and protected acceptance',
  ];
  if (unsignedReqs.outstandingArtifacts.length > 0) {
    transferBlockedReasons.push(`${unsignedReqs.outstandingArtifacts.length} outstanding signed artifact(s) / review(s) required`);
  }
  if (unresolvedHostPathReviews.length > 0) {
    transferBlockedReasons.push(`${unresolvedHostPathReviews.length} unresolved host-path review(s) require explicit portable mapping`);
  }

  const report: OfflinePreflightReport = {
    format: 'noetrel-offline-preflight/1',
    generatedAt: now.toISOString(),
    agent: opts.agent,
    buildProvenance: measuredBuild,
    sourceFingerprint: manifest.sourceFingerprint,
    snapshotCutoff: manifest.snapshotCutoff,
    archivesExpected: manifest.sourceArchives.length,
    archivesVerified,
    archiveErrors,
    resolvedJobs,
    portabilityFindings,
    unresolvedHostPathReviews,
    largeFileAssessment: {
      boundedChecksumUsed: true,
      maxSingleArchiveBytes,
      totalArchiveBytes,
      encryptedPayloadBytes,
      exceedsNodeReadFileCap,
      nbakV1MaxFileBytes: MAX_NBAK_V1_FILE_BYTES,
      nbakV1MaxAggregateBytes: MAX_NBAK_V1_PAYLOAD_BYTES,
      maxLegacyJsonPayloadBytes: MAX_LEGACY_JSON_PAYLOAD_BYTES,
      packagingGuidance,
    },
    capacity: { freeGiB, requiredFreeGiB, headroomOk },
    readiness: {
      capacitySufficientToPrepare: headroomOk,
      archivesVerifiedOk,
      largeFileCompatible,
      readyForCandidatePreparation,
      readyForTransfer: false,
      transferBlockedReasons,
    },
    outstandingArtifacts: unsignedReqs.outstandingArtifacts,
    unsignedReviewRequestsPath: reqPath,
    readyForCandidatePreparation,
  };
  writeFileSync(join(outDir, 'preflight-report.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  return report;
}

const DURABLE_EVIDENCE_TABLES = [
  'native_work',
  'native_versions',
  'native_runs',
  'private_deliveries',
  'ops_execution_history',
  'ops_delivery_evidence',
  'bridge_inbound',
  'memory_vectors',
  'ops_embedding_worker_runs',
  'ops_preserved_vector_metadata',
  'migration_lease',
  'migration_program_bindings',
  'migration_audit',
  'dynamic_deliveries',
  'dynamic_rate_state',
  'dynamic_workflow_inputs',
  'ops_program_inputs',
] as const;

function copyTablesBetweenDbs(srcDbPath: string, dstDbPath: string, tables: readonly string[]): void {
  const src = new DatabaseSync(srcDbPath, { readOnly: true });
  const dst = new DatabaseSync(dstDbPath);
  try {
    for (const tbl of tables) {
      const schemaRow = src.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(tbl) as { sql?: string } | undefined;
      if (!schemaRow?.sql) continue;
      dst.exec(`DROP TABLE IF EXISTS "${tbl}"`);
      dst.exec(schemaRow.sql);
      const rows = src.prepare(`SELECT * FROM "${tbl}"`).all() as Record<string, unknown>[];
      if (rows.length === 0) continue;
      const cols = Object.keys(rows[0]!);
      const ins = dst.prepare(`INSERT INTO "${tbl}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
      for (const r of rows) {
        ins.run(...(cols.map((c) => r[c]) as import('node:sqlite').SQLInputValue[]));
      }
    }
  } finally {
    src.close();
    dst.close();
  }
}

function readExactDiscordPositions(dbPath: string): Array<[string, string, string, number]> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const has = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ops_discord_positions'").get());
    if (!has) return [];
    const rows = db
      .prepare('SELECT agent, channel_id, last_message_id, suspended FROM ops_discord_positions ORDER BY agent, channel_id')
      .all() as { agent: string; channel_id: string; last_message_id: string; suspended: number }[];
    return rows.map((r) => [String(r.agent), String(r.channel_id), String(r.last_message_id), Number(r.suspended)]);
  } finally {
    db.close();
  }
}

function readExactPreservedDeliveries(dbPath: string): Array<[string, string, string, string | null]> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const has = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ops_preserved_deliveries'").get());
    if (!has) return [];
    const rows = db
      .prepare('SELECT agent, record_id, status, payload_digest FROM ops_preserved_deliveries ORDER BY agent, record_id')
      .all() as { agent: string; record_id: string; status: string; payload_digest: string | null }[];
    return rows.map((r) => [String(r.agent), String(r.record_id), String(r.status), r.payload_digest]);
  } finally {
    db.close();
  }
}

function readExactPendingObservations(dbPath: string): Array<[string, string, string, string | null]> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const has = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ops_pending_observations'").get());
    if (!has) return [];
    const rows = db
      .prepare('SELECT agent, record_id, status, payload_digest FROM ops_pending_observations ORDER BY agent, record_id')
      .all() as { agent: string; record_id: string; status: string; payload_digest: string | null }[];
    return rows.map((r) => [String(r.agent), String(r.record_id), String(r.status), r.payload_digest]);
  } finally {
    db.close();
  }
}

export interface PrepareOfflineCandidateOptions {
  recoverySetDir: string;
  candidateDir: string;
  agent: string;
  outDir: string;
  jobMapPath?: string;
  providerInputsPath?: string;
  inventoryPath?: string;
  referencePath?: string;
  trustPath?: string;
  recoveryPassphrase?: string;
  backupPassphrase?: string;
  writeBackupPassphraseFile?: boolean;
  repoRoot?: string;
  allowSimulationOverrides?: boolean;
  now?: Date;
}

/**
 * Complete supported offline candidate preparation path:
 * 1. Verifies read-only legacy recovery set via bounded-memory SHA-256 (never mutates originals)
 * 2. Initializes a brand-new disposable candidate directory & full Noetrel Store+MemoryStore DB (staged-inactive)
 * 3. Imports eligible memories, conversations, messages, protected records, Discord positions,
 *    preserved failed deliveries, pending observations, and safe library files
 * 4. Clones candidate into a strictly isolated disposable replay workspace so synthetic provider
 *    state (e.g. discord-mentions upserts) NEVER contaminates preserved recovery tables
 * 5. Executes real intercepted scheduler replay separating real wall-clock observation (executed_at)
 *    from projected schedule occurrence (due, execution_mode) + rolls back to staged-inactive
 * 6. Exports ONLY durable execution/enrollment evidence + sealed control vault back into candidateDir
 *    and verifies EXACT set equality of preserved Discord positions, failed deliveries & pending observations
 * 7. Creates real encrypted native .nbak backup and runs full disposable restore drill + re-verifies exact sets
 * 8. Optionally registers authenticated baseline (never forging signatures) & emits unsigned review requests
 */
export async function prepareOfflineCandidate(opts: PrepareOfflineCandidateOptions): Promise<OfflineCandidatePrepReport> {
  if (process.env.NOETREL_STRICT_AGENTS !== '1') {
    throw Error('prepare-candidate requires NOETREL_STRICT_AGENTS=1');
  }
  if (!AGENT_RE.test(opts.agent)) throw Error(`Invalid --agent identifier: ${opts.agent}`);

  const recoveryDir = assertSafeLocalPath(opts.recoverySetDir, '--recovery-set');
  const candidateDir = assertSafeLocalPath(opts.candidateDir, '--candidate-dir');
  const outDir = assertSafeLocalPath(opts.outDir, '--out');

  if (!existsSync(recoveryDir) || !lstatSync(recoveryDir).isDirectory()) {
    throw Error('--recovery-set must be an existing readable directory');
  }
  scanEscapingSymlinks(recoveryDir);
  assertNoReportAliasing(join(outDir, 'preparation-report.json'), recoveryDir, [
    opts.jobMapPath ?? '',
    opts.providerInputsPath ?? '',
    opts.inventoryPath ?? '',
    opts.referencePath ?? '',
    opts.trustPath ?? '',
  ]);
  assertNoReportAliasing(join(outDir, 'preparation-report.json'), candidateDir, []);
  if (existsSync(join(candidateDir, 'sara.db'))) {
    throw Error('Refusing --candidate-dir that already contains a pre-populated sara.db; use a fresh disposable directory');
  }

  const realWallNow = () => (opts.allowSimulationOverrides && opts.now ? opts.now.getTime() : Date.now());
  let lastWallMs = realWallNow();
  const monotonicWallNow = () => {
    const t = Math.max(lastWallMs, realWallNow());
    lastWallMs = t;
    return t;
  };
  const baseMs = monotonicWallNow();
  const measuredBuild = resolveCurrentBuildProvenance(opts.repoRoot ?? process.cwd());
  const manifest = loadLegacyManifest(recoveryDir);
  const cutoffMs = Date.parse(manifest.snapshotCutoff);
  if (!Number.isFinite(cutoffMs) || cutoffMs > baseMs + 60_000) {
    throw Error(`Invalid snapshotCutoff in legacy-manifest.json: ${manifest.snapshotCutoff}`);
  }

  // 1. Verify all read-only source archives via bounded-memory 4 MiB streaming SHA-256
  const sourceArchiveSha256s: Record<string, string> = {};
  for (const a of manifest.sourceArchives) {
    const abs = assertSafeLocalPath(join(recoveryDir, a.relPath), `archive:${a.relPath}`, recoveryDir);
    if (!existsSync(abs)) throw Error(`Missing source archive: ${a.relPath}`);
    const actual = sha256FileBounded(abs);
    if (actual !== a.sha256) throw Error(`Source archive SHA-256 mismatch: ${a.relPath}`);
    sourceArchiveSha256s[`recovery/${a.relPath.replace(/^recovery\//, '')}`] = actual;
  }

  // Decrypt or load eligible legacy data (never mutating recovery set; guard against oversized JSON payloads)
  let eligible: LegacyEligibleData;
  if (manifest.encryptedPayloadRelPath) {
    const encPath = assertSafeLocalPath(join(recoveryDir, manifest.encryptedPayloadRelPath), 'encryptedPayload', recoveryDir);
    if (!existsSync(encPath)) throw Error(`Missing encrypted legacy payload: ${manifest.encryptedPayloadRelPath}`);
    const encSize = statSync(encPath).size;
    if (encSize > MAX_LEGACY_JSON_PAYLOAD_BYTES) {
      throw Error(
        `Encrypted legacy JSON payload (${encSize} bytes) exceeds supported limit (${MAX_LEGACY_JSON_PAYLOAD_BYTES} bytes / 512 MiB); separate large blobs into external verified source archives.`,
      );
    }
    if (!opts.recoveryPassphrase) throw Error('Encrypted legacy payload requires recovery passphrase via --recovery-passphrase-env');
    eligible = decryptLegacyRecoveryBundle<LegacyEligibleData>(readFileSync(encPath), opts.recoveryPassphrase);
  } else if (manifest.eligibleData) {
    eligible = manifest.eligibleData;
  } else {
    throw Error('Legacy manifest missing both encryptedPayloadRelPath and eligibleData');
  }

  const jobMap = opts.jobMapPath
    ? (JSON.parse(readFileSync(assertSafeLocalPath(opts.jobMapPath, '--job-map'), 'utf8')) as LegacyJobMappingFile)
    : undefined;
  const resolvedJobs = resolveLegacyJobs(manifest.legacyJobs, jobMap);
  const jobByLegacy = new Map(manifest.legacyJobs.map((j) => [j.legacyJobId, j]));

  const providerInputs = opts.providerInputsPath
    ? (JSON.parse(readFileSync(assertSafeLocalPath(opts.providerInputsPath, '--provider-inputs'), 'utf8')) as OfflineProviderInputsFile)
    : undefined;

  // 2. Initialize brand-new disposable candidate directory with REAL Noetrel Store + MemoryStore
  mkdirSync(candidateDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(candidateDir, 'private-records'), { recursive: true, mode: 0o700 });
  mkdirSync(join(candidateDir, 'recovery'), { recursive: true, mode: 0o700 });
  mkdirSync(join(candidateDir, 'library'), { recursive: true, mode: 0o700 });

  for (const a of manifest.sourceArchives) {
    const srcAbs = assertSafeLocalPath(join(recoveryDir, a.relPath), `archive:${a.relPath}`, recoveryDir);
    const dstRel = a.relPath.replace(/^recovery\//, '');
    const dstAbs = assertSafeLocalPath(join(candidateDir, 'recovery', dstRel), `copy:${dstRel}`, candidateDir);
    mkdirSync(dirname(dstAbs), { recursive: true, mode: 0o700 });
    copyFileSync(srcAbs, dstAbs);
  }

  const candDbPath = join(candidateDir, 'sara.db');
  const backupPassphrase = opts.backupPassphrase || randomBytes(24).toString('hex');
  const candVault = new Vault(candidateDir);
  candVault.set(AGENT_BACKUP_VAULT_KEY, backupPassphrase);

  let activeDiscordPositions = 0;
  let suspendedDiscordPositions = 0;
  let libraryFilesCount = 0;

  // 3. Import eligible preserved data strictly into candidateDir/sara.db (IMMUTABLE during synthetic replay!)
  {
    const store = new Store(candDbPath);
    try {
      const db = store.db;
      new MemoryStore(db);
      db.exec(`
        CREATE TABLE IF NOT EXISTS protected_entries(id TEXT PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS ops_discord_positions(agent TEXT, channel_id TEXT, last_message_id TEXT, suspended INTEGER, updated_at INTEGER, PRIMARY KEY(agent, channel_id));
        CREATE TABLE IF NOT EXISTS ops_preserved_deliveries(agent TEXT NOT NULL, record_id TEXT NOT NULL, channel TEXT, status TEXT NOT NULL, payload_digest TEXT, recorded_at INTEGER NOT NULL, PRIMARY KEY(agent, record_id));
        CREATE TABLE IF NOT EXISTS ops_pending_observations(agent TEXT NOT NULL, record_id TEXT NOT NULL, status TEXT NOT NULL, payload_digest TEXT, recorded_at INTEGER NOT NULL, PRIMARY KEY(agent, record_id));
      `);

      const insMem = db.prepare('INSERT INTO memories(id, kind, content, happened_on, created_at, updated_at) VALUES(?,?,?,?,?,?)');
      for (const m of eligible.memories) {
        insMem.run(m.id, m.kind, m.content, m.happenedOn ?? manifest.snapshotCutoff.slice(0, 10), manifest.snapshotCutoff, manifest.snapshotCutoff);
      }
      const insConv = db.prepare('INSERT INTO conversations(id, title, private, partner, created_at, updated_at) VALUES(?,?,?,?,?,?)');
      for (const c of eligible.conversations) {
        insConv.run(c.id, c.title, c.private ? 1 : 0, c.partner ?? null, c.updatedAt, c.updatedAt);
      }
      const insMsg = db.prepare('INSERT INTO messages(id, conversation_id, role, content, created_at) VALUES(?,?,?,?,?)');
      for (const msg of eligible.messages) {
        insMsg.run(msg.id, msg.conversationId, msg.role, msg.content, msg.createdAt);
      }
      const insProt = db.prepare('INSERT INTO protected_entries(id, payload) VALUES(?,?)');
      for (const pr of eligible.protectedRecords) {
        insProt.run(pr.id, pr.payload);
      }
      const insPos = db.prepare('INSERT INTO ops_discord_positions(agent, channel_id, last_message_id, suspended, updated_at) VALUES(?,?,?,?,?)');
      for (const pos of eligible.discordPositions) {
        insPos.run(opts.agent, pos.channelId, pos.lastMessageId, pos.suspended ? 1 : 0, cutoffMs);
        if (pos.suspended) suspendedDiscordPositions++;
        else activeDiscordPositions++;
      }
      const insFail = db.prepare("INSERT INTO ops_preserved_deliveries(agent, record_id, channel, status, payload_digest, recorded_at) VALUES(?,?,?,'failed',?,?)");
      for (const f of eligible.failedDeliveries) {
        insFail.run(opts.agent, f.recordId, f.channel, f.payloadDigest, f.recordedAt);
      }
      const insPend = db.prepare("INSERT INTO ops_pending_observations(agent, record_id, status, payload_digest, recorded_at) VALUES(?,?,'pending',?,?)");
      for (const p of eligible.pendingObservations) {
        insPend.run(opts.agent, p.recordId, p.payloadDigest, p.recordedAt);
      }
      for (const lf of eligible.libraryFiles ?? []) {
        if (!lf.relPath || lf.relPath.startsWith('/') || lf.relPath.includes('..') || lf.relPath.includes('\\')) {
          throw Error(`Unsafe library file path in recovery set: ${lf.relPath}`);
        }
        const target = assertSafeLocalPath(join(candidateDir, 'library', lf.relPath), `library:${lf.relPath}`, candidateDir);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, Buffer.from(lf.contentBase64, 'base64'));
        libraryFilesCount++;
      }
      if (eligible.memoryVectors?.length) {
        // Preserve imported vector metadata as inert evidence; NEVER fabricate placeholder Float32Array([1,0,0,0]) blobs!
        db.exec(`
          CREATE TABLE IF NOT EXISTS ops_preserved_vector_metadata(
            agent TEXT NOT NULL,
            memory_id INTEGER NOT NULL,
            model TEXT NOT NULL,
            sig TEXT NOT NULL,
            has_vector_bytes INTEGER NOT NULL DEFAULT 0,
            provenance_digest TEXT,
            imported_at INTEGER NOT NULL,
            PRIMARY KEY(agent, memory_id)
          );
        `);
        const insMeta = db.prepare(
          'INSERT OR REPLACE INTO ops_preserved_vector_metadata(agent, memory_id, model, sig, has_vector_bytes, provenance_digest, imported_at) VALUES(?,?,?,?,?,?,?)',
        );
        for (const v of eligible.memoryVectors) {
          let validBytes: Uint8Array | null = null;
          if (typeof v.vecBase64 === 'string' && v.vecBase64.trim()) {
            const raw = Buffer.from(v.vecBase64, 'base64');
            if (raw.byteLength >= 8 && raw.byteLength % 4 === 0) {
              const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
              let ok = true;
              for (let k = 0; k < raw.byteLength / 4; k++) {
                if (!Number.isFinite(dv.getFloat32(k * 4, true))) {
                  ok = false;
                  break;
                }
              }
              if (ok) validBytes = new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
            }
          } else if (Array.isArray(v.values) && v.values.length >= 2 && v.values.every((x) => typeof x === 'number' && Number.isFinite(x))) {
            const f32 = Float32Array.from(v.values);
            validBytes = new Uint8Array(f32.buffer.slice(f32.byteOffset, f32.byteOffset + f32.byteLength));
          }
          insMeta.run(opts.agent, v.memoryId, v.model, v.sig, validBytes ? 1 : 0, v.provenanceDigest ?? null, cutoffMs);
          if (validBytes) {
            db.exec('CREATE TABLE IF NOT EXISTS memory_vectors(memory_id INTEGER PRIMARY KEY, model TEXT NOT NULL, sig TEXT NOT NULL, vec BLOB NOT NULL)');
            db.prepare('INSERT OR REPLACE INTO memory_vectors(memory_id, model, sig, vec) VALUES(?, ?, ?, ?)').run(
              v.memoryId,
              v.model,
              v.sig,
              validBytes,
            );
          }
        }
      }

      // Stage candidate strictly inactive before cloning into isolated replay workspace
      const ctrlInit = new CutoverController(opts.agent, db);
      ctrlInit.stageImport(manifest.sourceFingerprint, new Date(baseMs), { dir: candidateDir });
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      store.close();
    }
  }

  // Snapshot exact expected preserved sets BEFORE synthetic replay runs!
  const expectedDiscordPositions = readExactDiscordPositions(candDbPath);
  const expectedPreservedDeliveries = readExactPreservedDeliveries(candDbPath);
  const expectedPendingObservations = readExactPendingObservations(candDbPath);

  // 4. Create strictly ISOLATED disposable replay workspace so synthetic provider state
  //    (e.g. discord-mentions upserts, event caches, etc.) NEVER touches candidateDir's preserved tables!
  const replayDir = mkdtempSync(join(tmpdir(), `noetrel-replay-iso-${opts.agent}-`));
  const slotResults: SlotPreparationResult[] = [];
  const interceptedDeliveries: Array<{ channel: string; recipient: string; text: string }> = [];
  let rollbackVerified = false;
  let postRollbackDeliveries = 0;

  try {
    // Copy candidate DB + library + vaults (excluding recovery/ which can hold multi-GiB read-only archives!)
    copyFileSync(candDbPath, join(replayDir, 'sara.db'));
    if (existsSync(join(candidateDir, 'library'))) cpSync(join(candidateDir, 'library'), join(replayDir, 'library'), { recursive: true });
    if (existsSync(join(candidateDir, 'private-records'))) cpSync(join(candidateDir, 'private-records'), join(replayDir, 'private-records'), { recursive: true });
    if (existsSync(join(candidateDir, 'master.key'))) copyFileSync(join(candidateDir, 'master.key'), join(replayDir, 'master.key'));
    if (existsSync(join(candidateDir, 'vault.enc'))) copyFileSync(join(candidateDir, 'vault.enc'), join(replayDir, 'vault.enc'));

    const replayStore = new Store(join(replayDir, 'sara.db'));
    const rdb = replayStore.db;
    const replayVault = new Vault(replayDir);
    replayVault.set(AGENT_BACKUP_VAULT_KEY, backupPassphrase);
    let dc: DiscordBridge | null = null;

    try {
      const ctrl = new CutoverController(opts.agent, rdb);
      const staged = ctrl.lease();

      const defaultAccount = '880000000000000001';
      const defaultGuild = '880000000000000002';
      const defaultChannel = '880000000000000003';
      const defaultTelegramAccount = '999999';
      const defaultTelegramChat = '44444';
      const defaultDmUser = '33333';

      const roomTargets = new Map<string, { account: string; guild: string; channel: string }>();
      const gatewayTargets = new Map<string, { account: string; guild: string; channel: string }>();
      let discordAccount = defaultAccount;
      let telegramAccount = defaultTelegramAccount;
      let telegramOwnerChat = Number(defaultTelegramChat);
      let discordOwnerUser = defaultDmUser;

      for (const j of manifest.legacyJobs) {
        if (!j.route) continue;
        if (j.route.channel === 'discord-room' && j.route.account && j.route.guild && j.route.recipient) {
          discordAccount = j.route.account;
          roomTargets.set(j.route.recipient, { account: j.route.account, guild: j.route.guild, channel: j.route.recipient });
        } else if (j.route.channel === 'discord-gateway' && j.route.account && j.route.guild && j.route.recipient) {
          discordAccount = j.route.account;
          gatewayTargets.set(j.route.recipient, { account: j.route.account, guild: j.route.guild, channel: j.route.recipient });
        } else if (j.route.channel === 'discord' && j.route.recipient) {
          if (j.route.account) discordAccount = j.route.account;
          discordOwnerUser = j.route.recipient;
        } else if (j.route.channel === 'telegram' && j.route.recipient) {
          if (j.route.account) telegramAccount = j.route.account;
          telegramOwnerChat = Number(j.route.recipient);
        }
      }

      const fakeApi = `http://127.0.0.1/offline-prep-${opts.agent}`;
      replayVault.set(botVaultKey('discord', opts.agent), `offline-intercepted-token-${opts.agent}`);

      let scheduleClockMs = baseMs;
      let currentExecMode: 'live-window' | 'projected-schedule' = 'live-window';
      const obsHook: OfflineReplayObservationHook = {
        observedAt: () => monotonicWallNow(),
        executionMode: () => currentExecMode,
      };

      const allDiscordTargets = [...roomTargets.values(), ...gatewayTargets.values()];
      const serverIds = [...new Set(allDiscordTargets.map((r) => r.guild))];
      const embedApiBase = `http://127.0.0.1/offline-embed-${opts.agent}/v1`;
      let activeEmbedFixture: OfflineEmbeddingFixtureInput | null = null;
      let embedFailOnceRemaining = false;

      const dcSettings: {
        timeZone: string;
        proactive: { enabled: boolean; quietStart: number; quietEnd: number };
        chats: { native: boolean };
        realism: { typingDelay: boolean; multiBeat: boolean };
        discord: {
          enabled: boolean;
          allowServers: boolean;
          ownerUserId: string;
          answerName: boolean;
          servers: Array<{ id: string; answer: 'on'; channelIds: string[]; skipChannelIds: string[] }>;
        };
        telegram: { enabled: boolean; ownerChatId: number };
        providers: Array<{ id: string; kind: 'openai-compatible'; label: string; baseUrl: string; local: boolean }>;
        routes?: { embeddings?: { providerId: string; model: string } };
      } = {
        timeZone: 'America/Chicago',
        proactive: { enabled: true, quietStart: 0, quietEnd: 0 },
        chats: { native: false },
        realism: { typingDelay: false, multiBeat: false },
        discord: {
          enabled: true,
          allowServers: true,
          ownerUserId: discordOwnerUser,
          answerName: false,
          servers: serverIds.map((gid) => ({
            id: gid,
            answer: 'on' as const,
            channelIds: [...new Set(allDiscordTargets.filter((r) => r.guild === gid).map((r) => r.channel))],
            skipChannelIds: [] as string[],
          })),
        },
        telegram: { enabled: true, ownerChatId: telegramOwnerChat },
        providers: [],
      };

      let nextGatewayReplyText = '';
      let activeTurnDone: (() => void) | null = null;
      const interceptedPosts: Array<{ channelId: string; messageId: string; content: string; isDm: boolean }> = [];
      const replayMemoryStore = new MemoryStore(rdb, () => new Date(scheduleClockMs));

      const appStub = {
        companionId: opts.agent,
        dataDir: replayDir,
        store: replayStore,
        redactor: { redact: (x: string) => x },
        vault: replayVault,
        now: () => new Date(scheduleClockMs),
        offlineReplayObservation: obsHook,
        offlineEmbeddingOrigin: 'synthetic-local-fixture' as const,
        settings: { get: () => dcSettings },
        persona: { name: opts.agent, traits: { curiosity: 5, initiative: 5 }, expression: { texting: 3 } },
        vectors: undefined as MemoryVectors | undefined,
        runTracked: async (_convId: string, _content: string, onEvent: (ev: ChatEvent) => void) => {
          if (nextGatewayReplyText) {
            onEvent({ type: 'token', text: nextGatewayReplyText });
          }
          activeTurnDone?.();
        },
        bridges: {
          discord: null as unknown as DiscordBridge,
          telegram: {
            status: () => ({ running: true }),
            workflowAccount: () => telegramAccount,
            send: async (chatId: number, text: string) => {
              interceptedDeliveries.push({ channel: 'telegram', recipient: String(chatId), text });
            },
          } as unknown as NonNullable<AppContext['bridges']>['telegram'],
        },
      } as unknown as AppContext;

      const gwSockets: Array<GatewaySocket & { open: boolean }> = [];
      let gwSeq = 0;
      const sendGwFrame = (t: string, d: unknown) => {
        const frame = JSON.stringify({ op: 0, t, s: ++gwSeq, d });
        for (const s of gwSockets) {
          if (s.open) s.onmessage?.(frame);
        }
      };

      dc = new DiscordBridge(appStub, {
        api: fakeApi,
        connect: () => {
          const s: GatewaySocket & { open: boolean } = {
            open: true,
            onmessage: null,
            onclose: null,
            send(raw: string) {
              const p = JSON.parse(raw) as { op: number };
              if (p.op === 2) {
                setImmediate(() => {
                  if (!s.open) return;
                  s.onmessage?.(
                    JSON.stringify({
                      op: 0,
                      t: 'READY',
                      s: ++gwSeq,
                      d: { user: { id: discordAccount, username: opts.agent, bot: true }, application: { id: `app-${discordAccount}` } },
                    }),
                  );
                });
              }
            },
            close() {
              if (!s.open) return;
              s.open = false;
              setImmediate(() => s.onclose?.(1000));
            },
          };
          gwSockets.push(s);
          setImmediate(() => {
            if (s.open) s.onmessage?.(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 }, s: null, t: null }));
          });
          return s;
        },
      });
      dc.sendOwnText = async (t: string) => {
        interceptedDeliveries.push({ channel: 'discord', recipient: discordOwnerUser, text: t });
      };
      appStub.bridges!.discord = dc;

      setNetTransport(async (url, init) => {
        const u = String(url);
        if (u === embedApiBase + '/embeddings' && init?.method === 'POST') {
          if (!activeEmbedFixture) {
            return new Response(JSON.stringify({ error: 'No synthetic embedding fixture configured' }), { status: 503, headers: { 'content-type': 'application/json' } });
          }
          if (embedFailOnceRemaining) {
            embedFailOnceRemaining = false;
            return new Response(JSON.stringify({ error: 'Synthetic transient 503' }), { status: 503, headers: { 'content-type': 'application/json' } });
          }
          const reqBody = JSON.parse(String(init.body ?? '{}')) as { model?: string; input?: string | string[] };
          const inputs = Array.isArray(reqBody.input) ? reqBody.input : [String(reqBody.input ?? '')];
          const modelName = String(reqBody.model ?? activeEmbedFixture.model);
          const dims = Math.max(2, Math.trunc(activeEmbedFixture.dimensions || 4));
          const data = inputs.map((inp, index) => {
            const explicit = activeEmbedFixture!.vectorsByInput?.[inp];
            const embedding =
              activeEmbedFixture!.mode === 'explicit-vectors' && Array.isArray(explicit)
                ? explicit
                : deterministicSyntheticEmbedding(opts.agent, modelName, inp, dims);
            return { index, embedding };
          });
          return Response.json({ data });
        }
        if (u === fakeApi + '/users/@me') return Response.json({ id: discordAccount, username: opts.agent, bot: true });
        if (u.startsWith(fakeApi + '/guilds/') && (init?.method ?? 'GET') === 'GET') {
          const gId = u.slice((fakeApi + '/guilds/').length).split('/')[0]!;
          return Response.json({ id: gId, name: `OfflineGuild-${gId.slice(-4)}` });
        }
        if (u.startsWith(fakeApi + '/channels/') && u.endsWith('/typing') && init?.method === 'POST') {
          return new Response(null, { status: 204 });
        }
        if (u.startsWith(fakeApi + '/channels/') && (init?.method ?? 'GET') === 'GET') {
          const chId = u.slice((fakeApi + '/channels/').length).split('/')[0]!;
          const target = roomTargets.get(chId) ?? gatewayTargets.get(chId);
          if (!target) {
            return new Response(JSON.stringify({ message: 'Unknown Channel' }), { status: 404, headers: { 'content-type': 'application/json' } });
          }
          return Response.json({ id: target.channel, type: 0, guild_id: target.guild, nsfw: false, name: `room-${target.channel.slice(-4)}` });
        }
        if (u === fakeApi + '/users/@me/channels' && init?.method === 'POST') {
          interceptedPosts.push({ channelId: 'dm-channel', messageId: 'dm-blocked', content: 'DM_ATTEMPT', isDm: true });
          throw Error('Offline candidate preparation blocked unexpected DM fallback');
        }
        if (u.startsWith(fakeApi + '/channels/') && u.endsWith('/messages') && init?.method === 'POST') {
          const chId = u.slice((fakeApi + '/channels/').length).split('/')[0]!;
          const content = (JSON.parse(String(init.body)) as { content: string }).content;
          const replyMsgId = String(996000000000000000n + BigInt(interceptedDeliveries.length + 1));
          const chKind = gatewayTargets.has(chId) && !roomTargets.has(chId) ? 'discord-gateway' : 'discord-room';
          interceptedDeliveries.push({ channel: chKind, recipient: chId, text: content });
          interceptedPosts.push({ channelId: chId, messageId: replyMsgId, content, isDm: false });
          return Response.json({ id: replyMsgId, channel_id: chId });
        }
        throw Error(`Offline candidate preparation blocked external URL: ${u}`);
      });

      await dc.restart();
      await new Promise((r) => setTimeout(r, 25));

      // Isolated local handover strictly inside disposable replay workspace
      const lease = ctrl.handoverToCandidate({
        expectedEpoch: staged.epoch,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest(`offline-quiescence-${opts.agent}-${manifest.sourceFingerprint}`),
        finalDeltaDigest: manifest.sourceFingerprint,
        now: new Date(monotonicWallNow()),
        dir: replayDir,
      });

      const host: Host = { agent: opts.agent, db: rdb, dir: replayDir };

      // 5. Compile, enroll, stage offline provider inputs & tick REAL scheduler per job
      for (const rj of resolvedJobs) {
        const raw = jobByLegacy.get(rj.legacyJobId)!;
        const wallAtSlot = monotonicWallNow();
        const slotDue =
          rj.scheduleKind === 'calendar' && raw.calendar
            ? calendarNext(raw.calendar, baseMs - 60_000)
            : baseMs;

        const isDelivery = rj.routeKind !== 'none' && rj.routeKind !== 'discord-gateway' && !rj.held;
        const rawNonGwRoute: Program['route'] | undefined =
          raw.route && raw.route.channel !== 'discord-gateway'
            ? {
                channel: raw.route.channel,
                ...(raw.route.account ? { account: raw.route.account } : {}),
                ...(raw.route.guild ? { guild: raw.route.guild } : {}),
                recipient: raw.route.recipient,
              }
            : undefined;
        const route: Program['route'] | undefined = isDelivery ? rawNonGwRoute : undefined;

        const isGateway = rj.routeKind === 'discord-gateway' && !rj.held;
        const provSlot = providerInputs?.bySlotId?.[rj.slotId];

        // Distinguish real live-window occurrences from future projected schedules!
        currentExecMode = slotDue > wallAtSlot + 300_000 ? 'projected-schedule' : 'live-window';

        // Refuse missing route, missing reviewed notice/dynamic definition, or placeholder static notice (ZERO generic "Notice for Wxx" fallback!)
        if (isDelivery) {
          if (!route) {
            slotResults.push({
              slotId: rj.slotId,
              legacyJobId: rj.legacyJobId,
              sourceId: rj.sourceId,
              programId: rj.programId,
              area: rj.area,
              routeKind: rj.routeKind,
              scheduleKind: rj.scheduleKind,
              due: slotDue,
              observedAt: wallAtSlot,
              executionMode: currentExecMode,
              status: 'missing-input',
              scheduled: true,
              attempted: false,
              nativeRunStatus: null,
              persistedReceiptTable: null,
              persistedReceiptVerified: false,
              reason: `Missing explicit approved route for delivery workflow ${rj.slotId}`,
            });
            continue;
          }
          if (!raw.dynamicCategory) {
            const staticText = typeof raw.fixedNotice === 'string' ? raw.fixedNotice.trim() : '';
            if (!staticText) {
              slotResults.push({
                slotId: rj.slotId,
                legacyJobId: rj.legacyJobId,
                sourceId: rj.sourceId,
                programId: rj.programId,
                area: rj.area,
                routeKind: rj.routeKind,
                scheduleKind: rj.scheduleKind,
                due: slotDue,
                observedAt: wallAtSlot,
                executionMode: currentExecMode,
                status: 'missing-input',
                scheduled: true,
                attempted: false,
                nativeRunStatus: null,
                persistedReceiptTable: null,
                persistedReceiptVerified: false,
                reason: `Missing reviewed fixedNotice or dynamicCategory for delivery workflow ${rj.slotId} (placeholder fallback refused)`,
              });
              continue;
            }
            if (TELEGRAM_PLACEHOLDER_RE.test(staticText)) {
              slotResults.push({
                slotId: rj.slotId,
                legacyJobId: rj.legacyJobId,
                sourceId: rj.sourceId,
                programId: rj.programId,
                area: rj.area,
                routeKind: rj.routeKind,
                scheduleKind: rj.scheduleKind,
                due: slotDue,
                observedAt: wallAtSlot,
                executionMode: currentExecMode,
                status: 'blocked',
                scheduled: true,
                attempted: false,
                nativeRunStatus: null,
                persistedReceiptTable: null,
                persistedReceiptVerified: false,
                reason: `Refused placeholder static notice text for delivery workflow ${rj.slotId}`,
              });
              continue;
            }
          }
        }

        if (isGateway) {
          const gwAccount = raw.route?.account?.trim() ?? '';
          const gwGuild = raw.route?.guild?.trim() ?? '';
          const gwChan = raw.route?.recipient?.trim() ?? '';
          if (!gwAccount || !gwGuild || !gwChan || !gatewayTargets.has(gwChan)) {
            slotResults.push({
              slotId: rj.slotId,
              legacyJobId: rj.legacyJobId,
              sourceId: rj.sourceId,
              programId: rj.programId,
              area: rj.area,
              routeKind: rj.routeKind,
              scheduleKind: rj.scheduleKind,
              due: slotDue,
              observedAt: wallAtSlot,
              executionMode: currentExecMode,
              status: 'missing-input',
              scheduled: true,
              attempted: false,
              nativeRunStatus: null,
              persistedReceiptTable: null,
              persistedReceiptVerified: false,
              reason: `Gateway workflow ${rj.slotId} requires explicit reviewed (account, guild, channel) binding (no cross-workflow room fallback)`,
            });
            continue;
          }
        }

        const invObj = {
          agent: opts.agent,
          fingerprint: digest(`offline-prep-inv-${opts.agent}-${rj.slotId}`),
          jobs: [{ id: rj.sourceId, revision: rj.revision, flags: isDelivery || isGateway ? ['outbound'] : [], destination: !isDelivery && !isGateway ? 'local' : rj.routeKind === 'telegram' ? 'telegram' : 'discord' }],
          files: {},
        };

        const scheduleFields =
          rj.scheduleKind === 'calendar' && raw.calendar ? { calendar: raw.calendar } : { minutes: raw.minutes ?? 30 };

        const gwAccount = isGateway ? raw.route!.account! : '';
        const gwGuild = isGateway ? raw.route!.guild! : '';
        const gwChan = isGateway ? raw.route!.recipient! : '';

        const rawProg: Program = isDelivery && route
          ? {
              id: rj.programId,
              agent: opts.agent,
              version: 1,
              action: 'notify',
              source: rj.sourceId,
              body: raw.dynamicCategory ? `Dynamic ${raw.dynamicCategory} workflow (${raw.name})` : raw.fixedNotice!.trim(),
              route,
              limit: 10,
              due: slotDue,
              until: slotDue + 30 * 86_400_000,
              ...scheduleFields,
              migration: { sourceFingerprint: manifest.sourceFingerprint, epoch: lease.epoch, generation: lease.generation },
              ...(raw.dynamicCategory
                ? {
                    dynamicDelivery: {
                      category: raw.dynamicCategory,
                      producer: rj.area,
                      dataScope: [provSlot?.dynamicInput?.sourceScope ?? `offline:${rj.slotId}`],
                      maxChars: 800,
                      allowUrls: false,
                      dedupWindowMs: 3_600_000,
                      minSpacingMs: 60_000,
                    },
                  }
                : {}),
            }
          : {
              id: rj.programId,
              agent: opts.agent,
              version: 1,
              action: 'monitor',
              source: rj.sourceId,
              body: `${rj.slotId} ${raw.name}`,
              limit: 10,
              due: slotDue,
              until: slotDue + 30 * 86_400_000,
              ...scheduleFields,
              migration: { sourceFingerprint: manifest.sourceFingerprint, epoch: lease.epoch, generation: lease.generation },
              operation: { area: rj.area, params: isGateway ? { mode: 'inbound-gateway', allowedChannels: [gwChan], noCompetingTimer: true } : {} },
            };

        const prog = compileWork(invObj, {
          agent: opts.agent,
          program: rawProg,
          inventory: invObj.fingerprint,
          revision: rj.revision,
          reviewedFlags: isDelivery || isGateway ? ['outbound'] : [],
          inputs: [],
          writes: [],
          permissions: isDelivery && route ? ['notify', route.channel] : isGateway ? ['monitor', 'discord-gateway'] : ['monitor'],
          delivery: isDelivery && route ? (route.channel === 'discord-room' ? 'room' : 'owner') : 'none',
          purpose: `${rj.slotId} ${raw.name}`,
          fallback: 'hold',
          ...(isDelivery && route
            ? {
                effects: [
                  route.channel === 'discord-room'
                    ? { kind: 'send', outcome: 'preserve', approved: true, channel: 'discord-room', account: route.account!, guild: route.guild!, recipient: route.recipient, proof: digest(`prep-proof-${rj.slotId}`) }
                    : { kind: 'send', outcome: 'preserve', approved: true, channel: route.channel, recipient: route.recipient, proof: digest(`prep-proof-${rj.slotId}`) },
                ],
              }
            : isGateway
              ? {
                  effects: [
                    { kind: 'send', outcome: 'retire', approved: true, channel: 'discord-gateway', account: gwAccount, guild: gwGuild, recipient: gwChan, proof: digest(`prep-proof-${rj.slotId}`) },
                  ],
                }
              : {}),
        });

        enroll(host, prog);
        if (rj.held) {
          slotResults.push({
            slotId: rj.slotId,
            legacyJobId: rj.legacyJobId,
            sourceId: rj.sourceId,
            programId: rj.programId,
            area: rj.area,
            routeKind: rj.routeKind,
            scheduleKind: rj.scheduleKind,
            due: slotDue,
            observedAt: wallAtSlot,
            executionMode: 'held',
            status: 'suspended',
            scheduled: false,
            attempted: false,
            nativeRunStatus: null,
            persistedReceiptTable: null,
            persistedReceiptVerified: true,
            reason: 'Intentionally held / review-only workflow preserved suspended',
          });
          continue;
        }

        const missingDynamicInput = Boolean(isDelivery && raw.dynamicCategory && !provSlot?.dynamicInput);
        if (isDelivery && raw.dynamicCategory && provSlot?.dynamicInput?.category && provSlot.dynamicInput.category !== raw.dynamicCategory) {
          slotResults.push({
            slotId: rj.slotId,
            legacyJobId: rj.legacyJobId,
            sourceId: rj.sourceId,
            programId: rj.programId,
            area: rj.area,
            routeKind: rj.routeKind,
            scheduleKind: rj.scheduleKind,
            due: slotDue,
            observedAt: wallAtSlot,
            executionMode: currentExecMode,
            status: 'blocked',
            scheduled: true,
            attempted: false,
            nativeRunStatus: null,
            persistedReceiptTable: null,
            persistedReceiptVerified: false,
            reason: `Dynamic input category '${provSlot.dynamicInput.category}' does not match workflow category '${raw.dynamicCategory}'`,
          });
          continue;
        }
        if (!isDelivery && provSlot?.processorParams) {
          stageOperationalParams(rdb, opts.agent, rj.programId, provSlot.processorParams, wallAtSlot);
        }
        // Only wire a real isolated MemoryVectors worker when an explicit local synthetic embeddingFixture is injected!
        if (!isDelivery && rj.area === 'embedding-index' && provSlot?.embeddingFixture) {
          const ef = provSlot.embeddingFixture;
          activeEmbedFixture = ef;
          embedFailOnceRemaining = Boolean(ef.failOnce503);
          dcSettings.providers = [
            {
              id: ef.providerId,
              kind: 'openai-compatible',
              label: `Synthetic Local Embed (${opts.agent})`,
              baseUrl: embedApiBase,
              local: true,
            },
          ];
          dcSettings.routes = { embeddings: { providerId: ef.providerId, model: ef.model } };
          appStub.vectors = new MemoryVectors(rdb, replayMemoryStore, () => embedTarget(appStub));
        } else {
          activeEmbedFixture = null;
          embedFailOnceRemaining = false;
          dcSettings.providers = [];
          delete dcSettings.routes;
          appStub.vectors = undefined;
        }
        if (isDelivery && raw.dynamicCategory && provSlot?.dynamicInput) {
          stageDynamicWorkflowInput(rdb, opts.agent, rj.programId, {
            sourceScope: provSlot.dynamicInput.sourceScope,
            params: provSlot.dynamicInput.params,
            capturedAt: wallAtSlot,
            expiresAt: slotDue + (provSlot.dynamicInput.expiresInMs ?? 3_600_000),
          });
        }

        if (isGateway) {
          const gwEv = provSlot?.gatewayEvent;
          if (!gwEv || !gwEv.messageId?.trim() || !gwEv.authorId?.trim() || !gwEv.content?.trim()) {
            slotResults.push({
              slotId: rj.slotId,
              legacyJobId: rj.legacyJobId,
              sourceId: rj.sourceId,
              programId: rj.programId,
              area: rj.area,
              routeKind: rj.routeKind,
              scheduleKind: rj.scheduleKind,
              due: slotDue,
              observedAt: monotonicWallNow(),
              executionMode: currentExecMode,
              status: 'missing-input',
              scheduled: true,
              attempted: false,
              nativeRunStatus: null,
              persistedReceiptTable: null,
              persistedReceiptVerified: false,
              reason: `Missing required inbound Discord gateway MESSAGE_CREATE event for ${rj.slotId} (no fabricated gateway reply allowed)`,
            });
            continue;
          }

          const evChannel = gwEv.channelId?.trim() || gwChan;
          const evGuild = gwEv.guildId?.trim() || gwGuild;
          if (gwEv.parentChannelId) {
            sendGwFrame('GUILD_CREATE', {
              id: evGuild,
              name: `OfflineGuild-${evGuild.slice(-4)}`,
              channels: [{ id: gwEv.parentChannelId, name: 'parent', type: 0 }],
              threads: [{ id: evChannel, parent_id: gwEv.parentChannelId }],
            });
          } else {
            sendGwFrame('GUILD_CREATE', {
              id: evGuild,
              name: `OfflineGuild-${evGuild.slice(-4)}`,
              channels: [{ id: gwChan, name: `room-${gwChan.slice(-4)}`, type: 0 }],
              threads: [],
            });
          }

          const beforePosts = interceptedPosts.length;
          const existingConvIds = new Set(
            (rdb.prepare('SELECT id FROM conversations').all() as { id: string }[]).map((r) => String(r.id)),
          );
          nextGatewayReplyText = gwEv.replyText ?? raw.fixedNotice ?? 'Gateway mention acknowledged in originating channel.';
          scheduleClockMs = slotDue;

          let turnFinished = false;
          const turnWait = new Promise<void>((resolveWait) => {
            activeTurnDone = () => {
              turnFinished = true;
              resolveWait();
            };
          });

          sendGwFrame('MESSAGE_CREATE', {
            id: gwEv.messageId,
            channel_id: evChannel,
            guild_id: evGuild,
            author: { id: gwEv.authorId, username: gwEv.authorUsername ?? 'member', global_name: gwEv.authorUsername ?? 'Member' },
            content: gwEv.content,
            mentions: gwEv.mentionsBot === false ? [] : [{ id: gwAccount, username: opts.agent, bot: true }],
            timestamp: new Date(slotDue).toISOString(),
          });

          // Wait deterministically for the real DiscordBridge inbound handler + REST send to complete (or settle idle if blocked/ignored).
          await Promise.race([turnWait, new Promise((r) => setTimeout(r, 150))]);
          if (turnFinished) {
            const postDeadline = Date.now() + 1500;
            while (Date.now() < postDeadline && interceptedPosts.length === beforePosts) {
              await new Promise((r) => setTimeout(r, 10));
            }
          }
          await new Promise((r) => setTimeout(r, 25));
          activeTurnDone = null;
          nextGatewayReplyText = '';
          // Keep preserved conversations/messages untouched for subsequent slots (W06/W16/W41) in the same replay loop.
          const afterConvIds = (rdb.prepare('SELECT id FROM conversations').all() as { id: string }[]).map((r) => String(r.id));
          for (const cid of afterConvIds) {
            if (!existingConvIds.has(cid)) {
              rdb.prepare('DELETE FROM messages WHERE conversation_id = ?').run(cid);
              rdb.prepare('DELETE FROM conversations WHERE id = ?').run(cid);
            }
          }

          const captured = interceptedPosts.slice(beforePosts);
          const dmOrWrongRoom = captured.some((c) => c.isDm || c.channelId !== gwChan);
          const validReplies = captured.filter((c) => !c.isDm && c.channelId === gwChan);
          const observedGw = monotonicWallNow();

          if (dmOrWrongRoom || validReplies.length !== 1) {
            slotResults.push({
              slotId: rj.slotId,
              legacyJobId: rj.legacyJobId,
              sourceId: rj.sourceId,
              programId: rj.programId,
              area: rj.area,
              routeKind: rj.routeKind,
              scheduleKind: rj.scheduleKind,
              due: slotDue,
              observedAt: observedGw,
              executionMode: currentExecMode,
              status: 'blocked',
              scheduled: true,
              attempted: true,
              nativeRunStatus: 'blocked',
              persistedReceiptTable: null,
              persistedReceiptVerified: false,
              reason: dmOrWrongRoom
                ? 'Gateway reply attempted forbidden DM or wrong-channel delivery'
                : `Inbound gateway event ${gwEv.messageId} produced ${validReplies.length} captured reply(ies) in ${gwChan} (expected 1)`,
            });
            continue;
          }

          const cap = validReplies[0]!;
          const gwRoute = { channel: 'discord-gateway', account: gwAccount, guild: gwGuild, recipient: gwChan };
          const gwRouteHash = digest(JSON.stringify([opts.agent, gwRoute]));
          const gwPayloadDigest = digest(cap.content);
          const inboundEventDigest = digest(
            JSON.stringify([opts.agent, gwAccount, gwGuild, gwChan, gwEv.messageId, cap.messageId, rj.revision, slotDue, gwPayloadDigest]),
          );
          rdb.exec(`
            CREATE TABLE IF NOT EXISTS private_deliveries(agent TEXT NOT NULL, id TEXT NOT NULL, occurrence TEXT NOT NULL, version INTEGER NOT NULL, due INTEGER NOT NULL, destination TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(agent, id, occurrence));
            CREATE TABLE IF NOT EXISTS ops_delivery_evidence(agent TEXT NOT NULL, program_id TEXT NOT NULL, version INTEGER NOT NULL, source_digest TEXT NOT NULL, due INTEGER NOT NULL, channel TEXT NOT NULL, account TEXT, guild TEXT, recipient TEXT NOT NULL, route_hash TEXT NOT NULL, payload_digest TEXT NOT NULL, payload_text TEXT NOT NULL, status TEXT NOT NULL, executed_at INTEGER NOT NULL, execution_mode TEXT DEFAULT 'live-window', inbound_event_id TEXT, reply_message_id TEXT, inbound_event_digest TEXT, PRIMARY KEY(agent, program_id, due));
          `);
          const gwDelCols = new Set(
            (rdb.prepare('PRAGMA table_info(ops_delivery_evidence)').all() as { name: string }[]).map((c) => String(c.name)),
          );
          if (!gwDelCols.has('inbound_event_id')) rdb.exec('ALTER TABLE ops_delivery_evidence ADD COLUMN inbound_event_id TEXT');
          if (!gwDelCols.has('reply_message_id')) rdb.exec('ALTER TABLE ops_delivery_evidence ADD COLUMN reply_message_id TEXT');
          if (!gwDelCols.has('inbound_event_digest')) rdb.exec('ALTER TABLE ops_delivery_evidence ADD COLUMN inbound_event_digest TEXT');

          rdb
            .prepare("INSERT OR REPLACE INTO private_deliveries VALUES(?,?,?,?,?,?,?,'acknowledged')")
            .run(opts.agent, rj.programId, `${rj.programId}:${slotDue}:gw:${gwEv.messageId}`, prog.version, slotDue, gwRouteHash, digest(JSON.stringify([opts.agent, prog.version, gwRoute, cap.content, []])));
          rdb
            .prepare("INSERT OR REPLACE INTO ops_delivery_evidence(agent,program_id,version,source_digest,due,channel,account,guild,recipient,route_hash,payload_digest,payload_text,status,executed_at,execution_mode,inbound_event_id,reply_message_id,inbound_event_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'acknowledged',?,?,?,?,?)")
            .run(opts.agent, rj.programId, prog.version, rj.revision, slotDue, 'discord-gateway', gwAccount, gwGuild, gwChan, gwRouteHash, gwPayloadDigest, cap.content, observedGw, currentExecMode, gwEv.messageId, cap.messageId, inboundEventDigest);
          slotResults.push({
            slotId: rj.slotId,
            legacyJobId: rj.legacyJobId,
            sourceId: rj.sourceId,
            programId: rj.programId,
            area: rj.area,
            routeKind: rj.routeKind,
            scheduleKind: rj.scheduleKind,
            due: slotDue,
            observedAt: observedGw,
            executionMode: currentExecMode,
            status: 'acknowledged',
            scheduled: true,
            attempted: true,
            nativeRunStatus: 'acknowledged',
            persistedReceiptTable: 'ops_delivery_evidence',
            persistedReceiptVerified: true,
          });
          continue;
        }

        changeProgram(host, rj.programId, 'resume', slotDue);
        scheduleClockMs = slotDue;
        await nativeTick(appStub, new Date(scheduleClockMs));
        try {
          changeProgram(host, rj.programId, 'suspend', slotDue);
        } catch {
          /* already completed */
        }

        // Verify actual durable native_runs + ops_execution_history / ops_delivery_evidence match!
        const runRow = rdb
          .prepare('SELECT status, due FROM native_runs WHERE id = ? AND due = ? ORDER BY version DESC LIMIT 1')
          .get(rj.programId, slotDue) as { status?: string; due?: number } | undefined;
        const runStatus = runRow?.status ?? null;
        const observedAfter = monotonicWallNow();

        if (isDelivery) {
          const hasDelTbl = Boolean(rdb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ops_delivery_evidence'").get());
          const delRow = hasDelTbl
            ? (rdb.prepare('SELECT status, executed_at, payload_text FROM ops_delivery_evidence WHERE agent = ? AND program_id = ? AND due = ?').get(opts.agent, rj.programId, slotDue) as { status?: string; executed_at?: number; payload_text?: string } | undefined)
            : undefined;
          const placeholderHit = Boolean(delRow?.payload_text && TELEGRAM_PLACEHOLDER_RE.test(delRow.payload_text.trim()));
          const verified = runStatus === 'acknowledged' && delRow?.status === 'acknowledged' && !placeholderHit;
          const status: SlotPreparationResult['status'] = verified
            ? 'acknowledged'
            : missingDynamicInput
              ? 'missing-input'
              : runStatus === 'blocked' || placeholderHit
                ? 'blocked'
                : 'failed';
          slotResults.push({
            slotId: rj.slotId,
            legacyJobId: rj.legacyJobId,
            sourceId: rj.sourceId,
            programId: rj.programId,
            area: rj.area,
            routeKind: rj.routeKind,
            scheduleKind: rj.scheduleKind,
            due: slotDue,
            observedAt: delRow?.executed_at ?? observedAfter,
            executionMode: currentExecMode,
            status,
            scheduled: true,
            attempted: true,
            nativeRunStatus: runStatus,
            persistedReceiptTable: delRow ? 'ops_delivery_evidence' : null,
            persistedReceiptVerified: verified,
            ...(verified
              ? {}
              : {
                  reason: missingDynamicInput
                    ? `Missing required offline dynamic provider input for ${raw.dynamicCategory}`
                    : placeholderHit
                      ? 'Refused generic placeholder delivery payload'
                      : `Delivery run did not acknowledge (native_runs.status=${String(runStatus)})`,
                }),
          });
        } else {
          const hasExTbl = Boolean(rdb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ops_execution_history'").get());
          let exRow: { status?: string; executed_at?: number; output_json?: string; reason?: string | null } | undefined;
          if (hasExTbl) {
            const exCols = new Set(
              (rdb.prepare('PRAGMA table_info(ops_execution_history)').all() as { name: string }[]).map((c) => String(c.name)),
            );
            const selReason = exCols.has('reason') ? 'reason' : 'NULL AS reason';
            exRow = rdb
              .prepare(`SELECT status, executed_at, output_json, ${selReason} FROM ops_execution_history WHERE agent = ? AND program_id = ? AND due = ?`)
              .get(opts.agent, rj.programId, slotDue) as { status?: string; executed_at?: number; output_json?: string; reason?: string | null } | undefined;
          }
          let contractCheck: ReturnType<typeof evaluateOperationalContractSatisfaction> = {
            satisfied: false,
            kind: 'failed',
            reason: 'Missing persisted operational execution output',
          };
          if (exRow?.output_json) {
            try {
              const parsedOut = JSON.parse(exRow.output_json) as Record<string, unknown>;
              contractCheck = evaluateOperationalContractSatisfaction(rj.area, parsedOut);
            } catch {
              contractCheck = { satisfied: false, kind: 'failed', reason: 'Malformed output_json in ops_execution_history' };
            }
          }
          const verified =
            (runStatus === 'completed' || runStatus === 'ok') &&
            (exRow?.status === 'completed' || exRow?.status === 'ok') &&
            contractCheck.satisfied;
          const status: SlotPreparationResult['status'] = verified
            ? 'completed'
            : exRow?.status === 'missing-input' || contractCheck.kind === 'missing-input'
              ? 'missing-input'
              : exRow?.status === 'incomplete' || contractCheck.kind === 'incomplete'
                ? 'incomplete'
                : runStatus === 'blocked'
                  ? 'blocked'
                  : 'failed';
          slotResults.push({
            slotId: rj.slotId,
            legacyJobId: rj.legacyJobId,
            sourceId: rj.sourceId,
            programId: rj.programId,
            area: rj.area,
            routeKind: rj.routeKind,
            scheduleKind: rj.scheduleKind,
            due: slotDue,
            observedAt: exRow?.executed_at ?? observedAfter,
            executionMode: currentExecMode,
            status,
            scheduled: true,
            attempted: true,
            nativeRunStatus: runStatus,
            persistedReceiptTable: exRow ? 'ops_execution_history' : null,
            persistedReceiptVerified: verified,
            ...(verified
              ? {}
              : {
                  reason:
                    exRow?.reason ??
                    contractCheck.reason ??
                    `Operational run did not satisfy contract (native_runs.status=${String(runStatus)}, history.status=${String(exRow?.status ?? null)})`,
                }),
          });
        }
      }

      // 6. Roll back to source & restage staged-inactive using REAL monotonic wall clock; verify ZERO post-rollback deliveries!
      const preRollbackCount = interceptedDeliveries.length;
      const rbWall = monotonicWallNow();
      ctrl.rollbackToSource({ expectedEpoch: lease.epoch, now: new Date(rbWall) });
      ctrl.stageImport(manifest.sourceFingerprint, new Date(monotonicWallNow()), { dir: replayDir });
      scheduleClockMs = monotonicWallNow();
      currentExecMode = 'live-window';
      await nativeTick(appStub, new Date(scheduleClockMs));
      postRollbackDeliveries = interceptedDeliveries.length - preRollbackCount;
      rollbackVerified = postRollbackDeliveries === 0 && ctrl.lease().phase === 'staged-inactive';

      rdb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      dc?.stop();
      setNetTransport();
      replayStore.close();
    }

    // Export ONLY durable execution/enrollment evidence tables + sealed control vault into candidateDir!
    // Preserved tables (ops_discord_positions, memories, conversations, messages, protected_entries,
    // ops_preserved_deliveries, ops_pending_observations) remain 100% UNTOUCHED!
    copyTablesBetweenDbs(join(replayDir, 'sara.db'), candDbPath, DURABLE_EVIDENCE_TABLES);
    if (existsSync(join(replayDir, 'private-records'))) {
      cpSync(join(replayDir, 'private-records'), join(candidateDir, 'private-records'), { recursive: true });
    }
  } finally {
    rmSync(replayDir, { recursive: true, force: true, maxRetries: 5 });
  }

  // Verify EXACT set equality of preserved recovery tables in candidateDir after rollback!
  const exactDiscordPositionsMatchPostRollback =
    JSON.stringify(readExactDiscordPositions(candDbPath)) === JSON.stringify(expectedDiscordPositions);
  const exactPreservedDeliveriesMatch =
    JSON.stringify(readExactPreservedDeliveries(candDbPath)) === JSON.stringify(expectedPreservedDeliveries);
  const exactPendingObservationsMatch =
    JSON.stringify(readExactPendingObservations(candDbPath)) === JSON.stringify(expectedPendingObservations);

  if (!exactDiscordPositionsMatchPostRollback || !exactPreservedDeliveriesMatch || !exactPendingObservationsMatch) {
    throw Error('Internal invariant violation: synthetic replay contaminated preserved candidate recovery tables');
  }

  // Optional authenticated baseline registration (only when caller supplies signed inventory+reference+trust)
  let baselineRegistered = false;
  let existingInventory: SignedInventoryArtifact | undefined;
  let existingReference: SignedReferenceArtifact | undefined;
  let existingTrust: AcceptanceTrustBundle | undefined;

  let observedOperationalExecutions = 0;
  let observedDeliveryReceipts = 0;
  {
    const cDb = new DatabaseSync(candDbPath);
    try {
      if (opts.inventoryPath && opts.referencePath && opts.trustPath) {
        existingInventory = JSON.parse(readFileSync(assertSafeLocalPath(opts.inventoryPath, '--inventory'), 'utf8')) as SignedInventoryArtifact;
        existingReference = JSON.parse(readFileSync(assertSafeLocalPath(opts.referencePath, '--reference'), 'utf8')) as SignedReferenceArtifact;
        existingTrust = JSON.parse(readFileSync(assertSafeLocalPath(opts.trustPath, '--trust'), 'utf8')) as AcceptanceTrustBundle;
        registerAuthenticatedBaseline(cDb, opts.agent, candidateDir, {
          inventory: existingInventory,
          reference: existingReference,
          trust: existingTrust,
          now: new Date(monotonicWallNow()),
        });
        baselineRegistered = true;
      }
      observedOperationalExecutions = listOperationalExecutions(cDb, opts.agent).length;
      observedDeliveryReceipts = Boolean(
        cDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ops_delivery_evidence'").get(),
      )
        ? Number((cDb.prepare('SELECT count(*) n FROM ops_delivery_evidence WHERE agent = ?').get(opts.agent) as { n: number }).n)
        : 0;
      cDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      cDb.close();
    }
  }

  // 7. Create real encrypted native .nbak backup and run full disposable restore drill + re-verify exact preserved sets!
  const bakRel = `${AGENT_BACKUPS_DIR}/cand-full.nbak`;
  const bakFile = join(candidateDir, bakRel);
  createAgentBackup({
    agentId: opts.agent,
    agentDir: candidateDir,
    outFile: bakFile,
    passphrase: backupPassphrase,
    now: new Date(monotonicWallNow()),
  });
  if (opts.writeBackupPassphraseFile) {
    writeFileSync(join(candidateDir, 'recovery', 'synthetic-passphrase.txt'), backupPassphrase, { mode: 0o600 });
  }
  const bakSha = sha256FileBounded(bakFile);
  verifyAgentBackup({ file: bakFile, passphrase: backupPassphrase, expectedAgentId: opts.agent });

  let disposableRestorePassed = false;
  let restoredCandidateInactive = false;
  let exactDiscordPositionsMatchPostRestore = false;
  let chainLength = 0;
  const dispDir = mkdtempSync(join(tmpdir(), 'noetrel-prep-restore-'));
  try {
    const restored = restoreCombinedAgentBackup({
      externalArchives: Object.keys(sourceArchiveSha256s).map((relPath) => ({
        relPath,
        file: assertSafeLocalPath(join(candidateDir, relPath), 'candidate external archive', candidateDir),
        agentId: opts.agent,
      })),
      file: bakFile,
      archiveDir: dirname(bakFile),
      targetDir: dispDir,
      passphrase: backupPassphrase,
      expectedAgentId: opts.agent,
    });
    if (!restored.completeRecovery || !restored.externalArchiveReport.verified ||
        restored.restoredExternalFiles !== Object.keys(sourceArchiveSha256s).length) {
      throw Error('Incomplete combined recovery in preparation drill');
    }
    for (const [relPath, expected] of Object.entries(sourceArchiveSha256s)) {
      const file = assertSafeLocalPath(join(dispDir, relPath), 'restored external archive', dispDir);
      if (sha256FileBounded(file) !== expected) throw Error('Restored external archive checksum mismatch');
    }
    chainLength = restored.chainLength;
    if (!restored.sqliteIntegrityOk) throw Error('Disposable restore SQLite integrity failed');
    const rDbPath = join(dispDir, 'sara.db');
    const rDb = new DatabaseSync(rDbPath, { readOnly: true });
    try {
      const fk = rDb.prepare('PRAGMA foreign_key_check').all();
      if (fk.length > 0) throw Error(`Disposable restore has ${fk.length} foreign key violation(s)`);
      const rLease = new CutoverController(opts.agent, rDb).lease();
      restoredCandidateInactive = rLease.phase !== 'cutover-active';
      if (!restoredCandidateInactive) throw Error('Restored candidate started cutover-active');
    } finally {
      rDb.close();
    }
    exactDiscordPositionsMatchPostRestore =
      JSON.stringify(readExactDiscordPositions(rDbPath)) === JSON.stringify(expectedDiscordPositions);
    if (!exactDiscordPositionsMatchPostRestore) {
      throw Error('Restored candidate Discord positions diverged from exact preserved baseline');
    }
    disposableRestorePassed = true;
  } finally {
    rmSync(dispDir, { recursive: true, force: true, maxRetries: 5 });
  }

  const allArchiveSha256s: Record<string, string> = {
    [bakRel]: bakSha,
    ...sourceArchiveSha256s,
  };

  // 8. Emit separate UNSIGNED review requests for any missing owner decisions / host-path reviews / independent references / off-device attestations!
  const finalWall = new Date(monotonicWallNow());
  const unsignedReqs = buildUnsignedRequests({
    agent: opts.agent,
    now: finalWall,
    manifest,
    resolvedJobs,
    archiveSha256s: allArchiveSha256s,
    measuredBuild,
    existingInventory,
    existingReference,
    existingTrust,
  });

  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const reqPath = join(outDir, 'unsigned-review-requests.json');
  writeFileSync(reqPath, `${JSON.stringify(unsignedReqs, null, 2)}\n`, { mode: 0o600 });

  const scheduled = slotResults.filter((s) => s.scheduled).length;
  const attempted = slotResults.filter((s) => s.attempted).length;
  const completed = slotResults.filter((s) => s.status === 'completed').length;
  const acknowledged = slotResults.filter((s) => s.status === 'acknowledged').length;
  const blocked = slotResults.filter((s) => s.status === 'blocked').length;
  const missingInputs = slotResults.filter((s) => s.status === 'missing-input').length;
  const incomplete = slotResults.filter((s) => s.status === 'incomplete').length;
  const suspended = slotResults.filter((s) => s.status === 'suspended').length;
  const skipped = slotResults.filter((s) => s.status === 'skipped').length;
  const failed = slotResults.filter((s) => s.status === 'failed').length;
  const projectedSchedules = slotResults.filter((s) => s.executionMode === 'projected-schedule').length;
  const activeReplayed = completed + acknowledged;
  const complete =
    blocked === 0 &&
    missingInputs === 0 &&
    incomplete === 0 &&
    failed === 0 &&
    activeReplayed === scheduled &&
    rollbackVerified &&
    exactDiscordPositionsMatchPostRollback &&
    exactDiscordPositionsMatchPostRestore;

  const prepReport: OfflineCandidatePrepReport = {
    format: 'noetrel-offline-candidate-prep/1',
    generatedAt: finalWall.toISOString(),
    agent: opts.agent,
    candidateDir,
    buildProvenance: measuredBuild,
    sourceFingerprint: manifest.sourceFingerprint,
    snapshotCutoff: manifest.snapshotCutoff,
    activated: false,
    liveMessagesSent: 0,
    importedCounts: {
      memories: eligible.memories.length,
      conversations: eligible.conversations.length,
      messages: eligible.messages.length,
      protectedRecords: eligible.protectedRecords.length,
      activeDiscordPositions,
      suspendedDiscordPositions,
      failedDeliveries: eligible.failedDeliveries.length,
      pendingObservations: eligible.pendingObservations.length,
      libraryFiles: libraryFilesCount,
    },
    preservedStateVerified: {
      exactDiscordPositionsMatchPostRollback,
      exactDiscordPositionsMatchPostRestore,
      exactPreservedDeliveriesMatch,
      exactPendingObservationsMatch,
    },
    replaySummary: {
      totalJobs: resolvedJobs.length,
      scheduled,
      attempted,
      activeReplayed,
      completed,
      acknowledged,
      blocked,
      missingInputs,
      incomplete,
      suspended,
      skipped,
      failed,
      projectedSchedules,
      heldPreserved: suspended,
      observedOperationalExecutions,
      observedDeliveryReceipts,
      interceptedDeliveries: interceptedDeliveries.length,
      rollbackVerified,
      postRollbackDeliveries,
      complete,
    },
    slotResults,
    backupSummary: {
      archiveRelPath: bakRel,
      archiveSha256: bakSha,
      verifyPassed: true,
      disposableRestorePassed,
      restoredCandidateInactive,
      chainLength,
    },
    sourceArchiveSha256s: allArchiveSha256s,
    baselineRegistered,
    outstandingArtifacts: unsignedReqs.outstandingArtifacts,
    unsignedReviewRequestsPath: reqPath,
    transferAuthorization: {
      authorized: false,
      requiresIndependentProtectedVerification: true,
    },
  };
  writeFileSync(join(outDir, 'preparation-report.json'), `${JSON.stringify(prepReport, null, 2)}\n`, { mode: 0o600 });
  return prepReport;
}

// ============================================================================
// REQUIREMENT 4: OFFLINE NON-DESTRUCTIVE INPUT COMPATIBILITY RECONCILIATION
// ============================================================================

export type CompatibilityFindingKind =
  | 'legacy-dm-route'
  | 'placeholder-or-missing-notice'
  | 'missing-reviewed-template-binding'
  | 'partition-only-embedding-definition'
  | 'incomplete-embedding-input'
  | 'incomplete-host-binding-input'
  | 'missing-gateway-inbound-event'
  | 'unresolved-host-path'
  | 'revision-needs-fresh-review'
  | 'stale-approval-not-promoted';

export interface InputCompatibilityFinding {
  slotId: string;
  legacyJobId: string;
  area: OperationalArea;
  revision: string;
  kind: CompatibilityFindingKind;
  needsFreshReview: boolean;
  oldApprovalPromoted: false;
  detail: string;
}

export interface OfflineInputCompatibilityReport {
  format: 'noetrel-input-compatibility/1';
  generatedAt: string;
  agent: string;
  buildProvenance: ReturnType<typeof resolveCurrentBuildProvenance>;
  sourceFingerprint: string;
  snapshotCutoff: string;
  originalsModified: false;
  approvalsPromoted: 0;
  slotAccounting: {
    totalSlots: number;
    activeSlots: number;
    heldSlots: number;
    heldSlotIds: string[];
  };
  observationSeparation: {
    candidateInspected: boolean;
    liveWindowObservations: number;
    projectedScheduleObservations: number;
    keptSeparate: true;
  };
  summary: {
    compatible: boolean;
    totalFindings: number;
    oldDmDefinitions: number;
    placeholderDefinitions: number;
    partitionOnlyDefinitions: number;
    revisionsNeedingFreshReview: number;
    unresolvedHostPaths: number;
  };
  findings: InputCompatibilityFinding[];
  transferAuthorization: {
    authorized: false;
    requiresExplicitOwnerReview: true;
  };
}

export interface ReconcilePreparedInputsOptions {
  recoverySetDir: string;
  agent: string;
  outDir: string;
  jobMapPath?: string;
  providerInputsPath?: string;
  priorInventoryPath?: string;
  priorReferencePath?: string;
  candidateDir?: string;
  repoRoot?: string;
  now?: Date;
}

/**
 * Offline, strictly non-destructive compatibility reconciliation for previously prepared migration
 * inputs under the final operational contracts. Identifies old DM routes, placeholder/unreviewed
 * notices, partition-only embedding definitions, incomplete host bindings, missing gateway events,
 * and every changed revision requiring fresh review. NEVER mutates original files, NEVER signs,
 * and NEVER promotes old approvals.
 */
export function reconcilePreparedInputs(opts: ReconcilePreparedInputsOptions): OfflineInputCompatibilityReport {
  if (!AGENT_RE.test(opts.agent)) throw Error(`Invalid --agent identifier: ${opts.agent}`);
  const recoveryDir = assertSafeLocalPath(opts.recoverySetDir, '--recovery-set');
  const outDir = assertSafeLocalPath(opts.outDir, '--out');
  if (!existsSync(recoveryDir) || !lstatSync(recoveryDir).isDirectory()) {
    throw Error('--recovery-set must be an existing readable directory');
  }
  scanEscapingSymlinks(recoveryDir);
  assertNoReportAliasing(join(outDir, 'compatibility-report.json'), recoveryDir, [
    opts.jobMapPath ?? '',
    opts.providerInputsPath ?? '',
    opts.priorInventoryPath ?? '',
    opts.priorReferencePath ?? '',
  ]);
  if (opts.candidateDir) {
    assertNoReportAliasing(join(outDir, 'compatibility-report.json'), assertSafeLocalPath(opts.candidateDir, '--candidate-dir'), []);
  }

  const now = opts.now ?? new Date();
  const measuredBuild = resolveCurrentBuildProvenance(opts.repoRoot ?? process.cwd());
  const manifest = loadLegacyManifest(recoveryDir);
  const jobMap = opts.jobMapPath
    ? (JSON.parse(readFileSync(assertSafeLocalPath(opts.jobMapPath, '--job-map'), 'utf8')) as LegacyJobMappingFile)
    : undefined;
  const providerInputs = opts.providerInputsPath
    ? (JSON.parse(readFileSync(assertSafeLocalPath(opts.providerInputsPath, '--provider-inputs'), 'utf8')) as OfflineProviderInputsFile)
    : undefined;
  const priorInventory = opts.priorInventoryPath
    ? (JSON.parse(readFileSync(assertSafeLocalPath(opts.priorInventoryPath, '--inventory'), 'utf8')) as Partial<SignedInventoryArtifact>)
    : undefined;
  const priorReference = opts.priorReferencePath
    ? (JSON.parse(readFileSync(assertSafeLocalPath(opts.priorReferencePath, '--reference'), 'utf8')) as Partial<SignedReferenceArtifact>)
    : undefined;

  const resolvedJobs = resolveLegacyJobs(manifest.legacyJobs, jobMap);
  const jobByLegacy = new Map(manifest.legacyJobs.map((j) => [j.legacyJobId, j]));
  const priorInvBySlot = new Map((priorInventory?.payload?.jobs ?? []).map((j) => [j.slotId, j]));
  const priorAppBySlot = new Map((priorReference?.payload?.ownerApprovals?.payload?.approvals ?? []).map((a) => [a.slotId, a]));

  const findings: InputCompatibilityFinding[] = [];
  const pushFinding = (
    rj: ResolvedJobIdentity,
    kind: CompatibilityFindingKind,
    detail: string,
    needsFreshReview = true,
  ) => {
    findings.push({
      slotId: rj.slotId,
      legacyJobId: rj.legacyJobId,
      area: rj.area,
      revision: rj.revision,
      kind,
      needsFreshReview,
      oldApprovalPromoted: false,
      detail,
    });
  };

  for (const rj of resolvedJobs) {
    const raw = jobByLegacy.get(rj.legacyJobId)!;
    const provSlot = providerInputs?.bySlotId?.[rj.slotId];

    // 1. Revision drift & refusal to promote old approvals
    const prevJob = priorInvBySlot.get(rj.slotId);
    if (prevJob && prevJob.revision !== rj.revision) {
      pushFinding(
        rj,
        'revision-needs-fresh-review',
        `Revision changed from ${prevJob.revision.slice(0, 12)} to ${rj.revision.slice(0, 12)}; requires fresh owner review`,
      );
    }
    const prevApp = priorAppBySlot.get(rj.slotId);
    if (prevApp && (prevApp.revision !== rj.revision || !prevApp.approved)) {
      pushFinding(
        rj,
        'stale-approval-not-promoted',
        `Prior approval for ${rj.slotId} (${prevApp.revision.slice(0, 12)}) does not match current revision (${rj.revision.slice(0, 12)}) and was NOT promoted`,
      );
    }

    // 2. Unresolved host-specific paths
    for (const hp of raw.hostPaths ?? []) {
      if (hp && hp.trim()) {
        pushFinding(rj, 'unresolved-host-path', `Unresolved host-specific path '${hp}' requires explicit portable mapping & fresh review`);
      }
    }

    if (rj.held) continue;

    // 3. Old DM route definitions (e.g., discord-mentions using discord-dm instead of discord-gateway, or legacy DM fallback)
    if (rj.routeKind === 'discord-dm' || raw.route?.channel === 'discord') {
      pushFinding(
        rj,
        'legacy-dm-route',
        `Workflow ${rj.slotId} (${rj.area}) still declares legacy DM route (${rj.routeKind}); migrate to reviewed discord-gateway, discord-room, or telegram route and re-review`,
      );
    }

    // 4. Placeholder or unreviewed delivery notices
    const isDelivery = rj.routeKind !== 'none' && rj.routeKind !== 'discord-gateway';
    if (isDelivery) {
      if (!raw.dynamicCategory) {
        const notice = typeof raw.fixedNotice === 'string' ? raw.fixedNotice.trim() : '';
        if (!notice || TELEGRAM_PLACEHOLDER_RE.test(notice)) {
          pushFinding(
            rj,
            'placeholder-or-missing-notice',
            `Delivery workflow ${rj.slotId} lacks a non-placeholder reviewed fixedNotice or dynamicCategory`,
          );
        }
      } else if (raw.dynamicCategory === 'approved-workflow-notice') {
        const p = (provSlot?.dynamicInput?.params ?? {}) as Record<string, unknown>;
        const missing: string[] = [];
        if (typeof p.reviewedTemplate !== 'string' || !p.reviewedTemplate.trim()) missing.push('reviewedTemplate');
        if (typeof p.templateDigest !== 'string' || !HEX64.test(p.templateDigest)) missing.push('templateDigest');
        if (typeof p.approvedOwnerChatId !== 'string' || !p.approvedOwnerChatId.trim()) missing.push('approvedOwnerChatId');
        if (typeof p.approvedBotAccountId !== 'string' || !p.approvedBotAccountId.trim()) missing.push('approvedBotAccountId');
        if (typeof p.noticeText === 'string' && !p.reviewedTemplate) missing.push('legacy-noticeText-only');
        if (missing.length > 0) {
          pushFinding(
            rj,
            'missing-reviewed-template-binding',
            `Reviewed notice workflow ${rj.slotId} missing authenticated fields: ${missing.join(', ')}`,
          );
        }
      }
    }

    // 5. Partition-only embedding definitions & incomplete embedding worker inputs
    if (rj.area === 'recall-partition' && /embed|vector/i.test(`${raw.name} ${raw.legacyJobId}`)) {
      pushFinding(
        rj,
        'partition-only-embedding-definition',
        `Workflow ${rj.slotId} (${raw.name}) is still mapped to recall-partition instead of per-agent embedding-index`,
      );
    }
    if (rj.area === 'embedding-index') {
      const p = (provSlot?.processorParams ?? {}) as Record<string, unknown>;
      if (!p.embeddingModel || !p.embeddingScope || p.workerScheduled !== true) {
        pushFinding(
          rj,
          'incomplete-embedding-input',
          `Embedding workflow ${rj.slotId} missing valid embeddingModel, embeddingScope, or workerScheduled=true`,
        );
      }
    }

    // 6. Incomplete host-binding-audit inputs (interpreter+script for source-inspection; utility for utility mode)
    if (rj.area === 'host-binding-audit') {
      const p = (provSlot?.processorParams ?? {}) as Record<string, unknown>;
      const mode = p.mode === 'utility' || p.mode === 'utility-and-evidence' ? 'utility-and-evidence' : 'source-inspection';
      const bindings = Array.isArray(p.bindings) ? (p.bindings as { kind?: string }[]) : [];
      const kindsOk =
        mode === 'source-inspection'
          ? bindings.some((b) => b.kind === 'interpreter') && bindings.some((b) => b.kind === 'script')
          : bindings.some((b) => b.kind === 'utility');
      if (!kindsOk) {
        pushFinding(
          rj,
          'incomplete-host-binding-input',
          mode === 'source-inspection'
            ? `Host audit workflow ${rj.slotId} requires both interpreter AND script bindings`
            : `Host audit workflow ${rj.slotId} requires a utility binding`,
        );
      }
    }

    // 7. Gateway workflow missing explicit route or inbound event
    if (rj.routeKind === 'discord-gateway') {
      if (!raw.route?.account || !raw.route?.guild || !raw.route?.recipient || !provSlot?.gatewayEvent?.messageId) {
        pushFinding(
          rj,
          'missing-gateway-inbound-event',
          `Gateway workflow ${rj.slotId} requires explicit (account, guild, channel) route and an inbound MESSAGE_CREATE event`,
        );
      }
    }
  }

  // Separate live-window observations from projected-schedule observations if a read-only candidate DB is supplied
  let candidateInspected = false;
  let liveWindowObservations = 0;
  let projectedScheduleObservations = 0;
  if (opts.candidateDir) {
    const cDbPath = assertSafeLocalPath(join(opts.candidateDir, 'sara.db'), 'candidate sara.db', assertSafeLocalPath(opts.candidateDir, '--candidate-dir'));
    if (existsSync(cDbPath)) {
      candidateInspected = true;
      const ro = new DatabaseSync(cDbPath, { readOnly: true });
      try {
        for (const tbl of ['ops_execution_history', 'ops_delivery_evidence']) {
          if (!ro.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tbl)) continue;
          const cols = new Set((ro.prepare(`PRAGMA table_info(${tbl})`).all() as { name: string }[]).map((c) => String(c.name)));
          if (!cols.has('execution_mode')) continue;
          const rows = ro.prepare(`SELECT execution_mode FROM ${tbl} WHERE agent = ?`).all(opts.agent) as { execution_mode: string }[];
          for (const row of rows) {
            if (row.execution_mode === 'projected-schedule') projectedScheduleObservations++;
            else liveWindowObservations++;
          }
        }
      } finally {
        ro.close();
      }
    }
  }

  const heldSlotIds = resolvedJobs.filter((j) => j.held).map((j) => j.slotId);
  const report: OfflineInputCompatibilityReport = {
    format: 'noetrel-input-compatibility/1',
    generatedAt: now.toISOString(),
    agent: opts.agent,
    buildProvenance: measuredBuild,
    sourceFingerprint: manifest.sourceFingerprint,
    snapshotCutoff: manifest.snapshotCutoff,
    originalsModified: false,
    approvalsPromoted: 0,
    slotAccounting: {
      totalSlots: resolvedJobs.length,
      activeSlots: resolvedJobs.length - heldSlotIds.length,
      heldSlots: heldSlotIds.length,
      heldSlotIds,
    },
    observationSeparation: {
      candidateInspected,
      liveWindowObservations,
      projectedScheduleObservations,
      keptSeparate: true,
    },
    summary: {
      compatible: findings.length === 0,
      totalFindings: findings.length,
      oldDmDefinitions: findings.filter((f) => f.kind === 'legacy-dm-route').length,
      placeholderDefinitions: findings.filter((f) => f.kind === 'placeholder-or-missing-notice' || f.kind === 'missing-reviewed-template-binding').length,
      partitionOnlyDefinitions: findings.filter((f) => f.kind === 'partition-only-embedding-definition').length,
      revisionsNeedingFreshReview: new Set(findings.filter((f) => f.needsFreshReview).map((f) => f.slotId)).size,
      unresolvedHostPaths: findings.filter((f) => f.kind === 'unresolved-host-path').length,
    },
    findings,
    transferAuthorization: {
      authorized: false,
      requiresExplicitOwnerReview: true,
    },
  };

  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(outDir, 'compatibility-report.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  return report;
}
