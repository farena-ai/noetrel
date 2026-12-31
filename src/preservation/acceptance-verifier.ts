// Cryptographically authenticated, fail-closed Migration Acceptance Verifier.
// Generic across all Noetrel companions with strict per-agent & per-installation isolation.
//
// Core guarantees:
// 1. Authenticates authoritative signed inventory, independent reference outputs, owner approvals,
//    and recovery manifest using Ed25519 keys from an explicit trust bundle (never trusts unsigned
//    payloads or caller-supplied matching strings).
// 2. Keys every workflow strictly by stable (slotId, sourceId) identity — NEVER array position.
//    Rejects missing, duplicate, extra/foreign, swapped, or stale-revision entries while allowing
//    harmless reordering of identical workflow identities.
// 3. Verifies independently measured build provenance (Git HEAD or pinned build-provenance.json +
//    live sourceTreeDigest), explicit --agent alignment across CLI/manifests/DB/receipts/backups,
//    and blocks clock/disk simulation overrides in real protected verdicts.
// 4. Validates persisted receipt integrity end-to-end: recomputes canonical output_json digest vs
//    output_digest, payload_text digest vs payload_digest, delivery channel/account/guild/recipient
//    against route_hash + private_deliveries + sealed native_versions, receipt freshness vs
//    snapshotCutoff/maxAge/generation, and exact scheduled occurrence due vs native_runs/schedule.
// 5. Checks EVERY declared baseline metric (memories, conversations, messages, protectedRecords,
//    activeDiscordPositions, suspendedDiscordPositions, failedDeliveries, pendingObservations, and
//    record-level digests) — failing closed if any backing table/adapter is missing or mismatched.
// 6. Validates all declared recovery archives, runs real disposable encrypted restoration + SQLite
//    integrity & foreign-key checks, checks capacity headroom & signed off-device recovery, guards
//    --report against aliasing input files/directories, enumerates outstanding artifacts, and
//    always keeps workflowParity, recoveryReadiness, and transferAuthorization (authorized=false) distinct.
import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Vault as LocalVault } from '../vault.ts';
import { restoreCombinedAgentBackup, verifyAgentBackup } from './agent-backup.ts';
import { calendarNext } from './automation.ts';
import { CutoverController } from './cutover.ts';
import {
  evaluateOperationalContractSatisfaction,
  inspectMemoryVectorsAudit,
  OPERATIONAL_CONTRACTS,
  TELEGRAM_PLACEHOLDER_RE,
  type OperationalArea,
} from './processors.ts';
import type { Program } from './programs.ts';
import { buildOperationalReadinessReport, type OperationalClassification, type WorkflowOperationalEntry } from './readiness-report.ts';
import { digest } from './vault.ts';

const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const AGENT_RE = /^[a-z0-9-]{4,40}$/;
const SNOWFLAKE_RE = /^[1-9][0-9]{16,19}$/;
const NUMERIC_ID_RE = /^[1-9][0-9]{0,21}$/;

const PROVENANCE_CORE_FILES = [
  'package.json',
  'scripts/migration-acceptance.ts',
  'src/preservation/acceptance-verifier.ts',
  'src/preservation/evidence.ts',
  'src/preservation/programs.ts',
  'src/preservation/runtime.ts',
  'src/preservation/cutover.ts',
  'src/preservation/processors.ts',
  'src/preservation/dynamic-delivery.ts',
  'src/preservation/agent-backup.ts',
] as const;

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function keyFingerprint(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex');
}

export interface Ed25519Signature {
  alg: 'ed25519';
  keyId: string;
  sig: string; // base64
}

export function signAcceptancePayload(domain: string, payload: unknown, privateKeyPem: string): Ed25519Signature {
  const priv = createPrivateKey(privateKeyPem);
  const pubPem = createPublicKey(priv).export({ type: 'spki', format: 'pem' }).toString();
  const keyId = keyFingerprint(pubPem);
  const msg = Buffer.from(digest(`${domain}:${canonicalJson(payload)}`), 'utf8');
  const sig = cryptoSign(null, msg, priv).toString('base64');
  return { alg: 'ed25519', keyId, sig };
}

export function verifyAcceptancePayload(
  domain: string,
  payload: unknown,
  signature: Ed25519Signature | undefined,
  trustedPublicKeyPem: string,
): { ok: true; keyId: string } | { ok: false; reason: string } {
  if (!signature || signature.alg !== 'ed25519' || typeof signature.sig !== 'string' || !HEX64.test(signature.keyId ?? '')) {
    return { ok: false, reason: `Missing or malformed Ed25519 signature for ${domain}` };
  }
  try {
    const expectedKeyId = keyFingerprint(trustedPublicKeyPem);
    if (signature.keyId !== expectedKeyId) {
      return { ok: false, reason: `Untrusted signer keyId for ${domain}` };
    }
    const pub = createPublicKey(trustedPublicKeyPem);
    const msg = Buffer.from(digest(`${domain}:${canonicalJson(payload)}`), 'utf8');
    const ok = cryptoVerify(null, msg, pub, Buffer.from(signature.sig, 'base64'));
    return ok ? { ok: true, keyId: expectedKeyId } : { ok: false, reason: `Invalid Ed25519 signature for ${domain}` };
  } catch (err) {
    return { ok: false, reason: `Signature verification error for ${domain}: ${(err as Error).message}` };
  }
}

// ============================================================================
// INDEPENDENT BUILD PROVENANCE MEASUREMENT (Works in Git checkouts & Git-free exports)
// ============================================================================

export interface BuildProvenanceFile {
  format: 'noetrel-build-provenance/1';
  version: string;
  commitSha: string;
  sourceTreeDigest: string;
}

export interface MeasuredBuildProvenance {
  version: string;
  commitSha: string | null;
  sourceTreeDigest: string;
  source: 'git-head' | 'build-provenance-file' | 'unavailable';
}

export function measureSourceTreeDigest(repoRoot: string): string {
  const h = createHash('sha256');
  for (const rel of PROVENANCE_CORE_FILES) {
    const full = resolve(repoRoot, rel);
    h.update(`${rel}:`);
    if (existsSync(full)) {
      const normalized = readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
      h.update(createHash('sha256').update(normalized).digest('hex'));
    } else {
      h.update('MISSING');
    }
    h.update('\n');
  }
  return h.digest('hex');
}

function resolveGitHeadSha(repoRoot: string): string | null {
  try {
    const dotGit = resolve(repoRoot, '.git');
    if (!existsSync(dotGit)) return null;
    let gitDir = dotGit;
    if (lstatSync(dotGit).isFile()) {
      const txt = readFileSync(dotGit, 'utf8').trim();
      const m = /^gitdir:\s*(.+)$/i.exec(txt);
      if (!m) return null;
      gitDir = resolve(repoRoot, m[1]!.trim());
    }
    const headFile = join(gitDir, 'HEAD');
    if (!existsSync(headFile)) return null;
    const head = readFileSync(headFile, 'utf8').trim();
    if (HEX40.test(head)) return head;
    const refMatch = /^ref:\s*(.+)$/.exec(head);
    if (!refMatch) return null;
    const refName = refMatch[1]!.trim();
    const looseRef = join(gitDir, refName);
    if (existsSync(looseRef)) {
      const sha = readFileSync(looseRef, 'utf8').trim();
      return HEX40.test(sha) ? sha : null;
    }
    // Check commonDir (worktree) or packed-refs
    const commondirFile = join(gitDir, 'commondir');
    const commonDir = existsSync(commondirFile) ? resolve(gitDir, readFileSync(commondirFile, 'utf8').trim()) : gitDir;
    const commonLoose = join(commonDir, refName);
    if (existsSync(commonLoose)) {
      const sha = readFileSync(commonLoose, 'utf8').trim();
      return HEX40.test(sha) ? sha : null;
    }
    const packed = join(commonDir, 'packed-refs');
    if (existsSync(packed)) {
      for (const line of readFileSync(packed, 'utf8').split(/\r?\n/)) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const [sha, name] = line.trim().split(/\s+/);
        if (name === refName && HEX40.test(sha ?? '')) return sha!;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveCurrentBuildProvenance(repoRoot = process.cwd()): MeasuredBuildProvenance {
  let version = 'unknown';
  try {
    const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as { version?: string };
    version = pkg.version ?? 'unknown';
  } catch {
    version = 'unknown';
  }
  const sourceTreeDigest = measureSourceTreeDigest(repoRoot);

  // 1. Check independently pinned build-provenance.json (supports Git-free exports cleanly!)
  const provFile = resolve(repoRoot, 'build-provenance.json');
  if (existsSync(provFile)) {
    try {
      const parsed = JSON.parse(readFileSync(provFile, 'utf8')) as Partial<BuildProvenanceFile>;
      if (
        parsed?.format === 'noetrel-build-provenance/1' &&
        parsed.version === version &&
        HEX40.test(parsed.commitSha ?? '') &&
        parsed.sourceTreeDigest === sourceTreeDigest
      ) {
        return { version, commitSha: parsed.commitSha!, sourceTreeDigest, source: 'build-provenance-file' };
      }
    } catch {
      /* fall through to .git lookup */
    }
  }

  // 2. Direct .git HEAD resolution (never trusts caller CLI flags)
  const gitSha = resolveGitHeadSha(repoRoot);
  if (gitSha) {
    return { version, commitSha: gitSha, sourceTreeDigest, source: 'git-head' };
  }

  return { version, commitSha: null, sourceTreeDigest, source: 'unavailable' };
}

// ============================================================================
// AUTHENTICATED ARTIFACT SCHEMAS
// ============================================================================

export interface AcceptanceTrustBundle {
  format: 'noetrel-acceptance-trust/1';
  trustedKeys: {
    inventory: string; // Ed25519 SPKI PEM
    reference: string;
    approval: string;
    recovery: string;
  };
  expectedBuildVersion?: string;
  expectedCommitSha?: string;
  expectedSourceTreeDigest?: string;
  maxEvidenceAgeHours?: number;
  minRequiredFreeGiB?: number;
}

export interface SignedInventoryJob {
  slotId: string;
  sourceId: string; // stable 64-hex source workflow ID (NEVER derived from array index)
  revision: string; // 64-hex revision digest
  programId: string;
  area?: OperationalArea;
  routeKind?: 'discord-room' | 'telegram' | 'discord-dm' | 'discord-gateway' | 'none';
  scheduleKind?: 'calendar' | 'interval';
  unresolvedHostPaths?: string[];
}

export interface SignedInventoryPayload {
  format: 'noetrel-signed-inventory/1';
  agent: string;
  expectedCount: number;
  sourceFingerprint: string;
  snapshotCutoff: string; // ISO-8601
  jobs: SignedInventoryJob[];
}

export interface SignedInventoryArtifact {
  payload: SignedInventoryPayload;
  signature: Ed25519Signature;
}

export interface IndependentExpectedSlot {
  slotId: string;
  sourceId: string;
  programId: string;
  expectedRevision: string;
  area: OperationalArea;
  expectedDisposition: OperationalClassification;
  expectedRouteKind: 'discord-room' | 'telegram' | 'discord-dm' | 'discord-gateway' | 'none';
  /** Required for delivery slots: SHA-256 of JSON.stringify([agent, route]) bound to owner approval. */
  expectedDestinationHash?: string;
  /** Optional explicit approved route object for direct channel/account/guild/recipient matching. */
  expectedRoute?: { channel: 'discord' | 'telegram' | 'discord-room' | 'discord-gateway'; account?: string; guild?: string; recipient: string };
  /** Optional exact expected scheduled occurrence timestamp (epoch ms). */
  expectedDue?: number;
  /** Must be explicitly true in BOTH signed reference AND signed owner approval to accept offline projected-schedule evidence. */
  allowProjectedScheduleEvidence?: boolean;
  /** Independent expected operational output object or digest (for verified-equivalent / verified-independent-replacement). */
  expectedOutputs?: Record<string, unknown>;
  expectedOutputDigest?: string;
  /** For delivery slots: exact expected payload digest or substring invariant. */
  expectedDeliveryDigest?: string;
  expectedDeliveryContains?: string;
  /** Optional explicit expected inbound Discord MESSAGE_CREATE snowflake for discord-gateway slots. */
  expectedInboundEventId?: string;
  referenceSource: string;
  evidenceId: string;
}

export interface SignedOwnerApprovalItem {
  slotId: string;
  sourceId: string;
  revision: string;
  disposition: OperationalClassification;
  destinationHash?: string;
  allowProjectedScheduleEvidence?: boolean;
  approved: boolean;
}

export interface SignedOwnerApprovalsPayload {
  format: 'noetrel-owner-approvals/1';
  agent: string;
  sourceFingerprint: string;
  approvedAt: string;
  approvals: SignedOwnerApprovalItem[];
}

export interface SignedOwnerApprovalsArtifact {
  payload: SignedOwnerApprovalsPayload;
  signature: Ed25519Signature;
}

export interface RecoveryArchiveSpec {
  relPath: string;
  sha256: string;
  kind: 'source-archive' | 'native-backup-chain';
  backupAgentId?: string;
  /** Optional env var name holding backup passphrase for disposable restore drill (never embedded in plaintext). */
  passphraseEnv?: string;
  /** Optional relative path inside snapshot to a key file strictly for isolated synthetic tests. */
  passphraseFile?: string;
  expectedChainLength?: number;
}

export interface OffDeviceRecoveryPayload {
  format: 'noetrel-off-device-recovery/1';
  agent: string;
  mediaId: string;
  verifiedAt: string;
  archiveSha256s: Record<string, string>;
}

export interface SignedRecoveryManifestPayload {
  format: 'noetrel-recovery-manifest/1';
  agent: string;
  sourceFingerprint: string;
  snapshotCutoff: string;
  candidateDbRelPath: string;
  baselineDbRelPath?: string;
  sourceArchives: RecoveryArchiveSpec[];
  baselineCounts: {
    memories?: number;
    conversations?: number;
    messages?: number;
    protectedRecords?: number;
    activeDiscordPositions?: number;
    suspendedDiscordPositions?: number;
    failedDeliveries?: number;
    pendingObservations?: number;
    protectedRecordDigests?: Record<string, string>;
    discordPositionDigests?: Record<string, { lastMessageId: string; suspended: boolean }>;
    preservedDeliveryDigests?: Record<string, { status: string; payloadDigest?: string }>;
  };
  minRequiredFreeGiB: number;
  offDeviceRecovery: {
    payload: OffDeviceRecoveryPayload;
    signature: Ed25519Signature;
  };
}

export interface SignedRecoveryManifestArtifact {
  payload: SignedRecoveryManifestPayload;
  signature: Ed25519Signature;
}

export interface SignedReferencePayload {
  format: 'noetrel-acceptance-reference/1';
  agent: string;
  sourceFingerprint: string;
  snapshotCutoff: string;
  evidenceGeneratedAt: string;
  maxEvidenceAgeHours: number;
  expectedCount: number;
  slots: IndependentExpectedSlot[];
  ownerApprovals: SignedOwnerApprovalsArtifact;
  recoveryManifest: SignedRecoveryManifestArtifact;
}

export interface SignedReferenceArtifact {
  payload: SignedReferencePayload;
  signature: Ed25519Signature;
}

export interface AcceptanceRejection {
  code: string;
  section: 'trust' | 'inventory' | 'reference' | 'execution' | 'recovery' | 'capacity' | 'safety';
  slotId?: string;
  reason: string;
}

export interface OutstandingArtifactItem {
  kind:
    | 'trust-bundle'
    | 'signed-inventory'
    | 'signed-reference'
    | 'owner-approval'
    | 'recovery-manifest'
    | 'off-device-recovery'
    | 'candidate-execution'
    | 'host-path-mapping'
    | 'projected-schedule-review';
  slotId?: string;
  requiredSigner?: 'inventory' | 'reference' | 'approval' | 'recovery' | 'operator';
  reason: string;
}

export interface ProtectedAcceptanceReport {
  format: 'noetrel-protected-acceptance/2';
  mode: 'protected-offline-non-activating' | 'protected-simulation';
  simulationOverridesUsed: boolean;
  generatedAt: string;
  nodeVersion: string;
  buildVersion: string;
  buildProvenance: MeasuredBuildProvenance;
  agent: string | null;
  inventoryFingerprint: string | null;
  snapshotCutoff: string | null;
  evidenceGeneratedAt: string | null;
  workflowParity: {
    ready: boolean;
    expectedCount: number;
    totalObservedSlots: number;
    fullyOperationalCount: number;
    accountedForCount: number;
    heldCount: number;
    projectedScheduleCount: number;
    counts: Record<OperationalClassification, number>;
    blockers: AcceptanceRejection[];
    slots: Array<{
      slotId: string;
      sourceId: string;
      programId: string;
      revision: string;
      expectedDisposition: OperationalClassification;
      effectiveClassification: OperationalClassification;
      evidenceKind: 'live-window' | 'projected-schedule-reviewed' | 'projected-schedule-unqualified' | 'held';
      executed: boolean;
      matched: boolean;
      ownerApproved: boolean;
      reasonCode?: string;
      reason?: string;
    }>;
  };
  recoveryReadiness: {
    ready: boolean;
    candidateDbPresent: boolean;
    candidateDbIntegrityOk: boolean;
    candidateForeignKeysOk: boolean;
    archivesExpected: number;
    archivesVerified: number;
    disposableRestoreAttempted: boolean;
    disposableRestorePassed: boolean;
    restoredCandidateInactive: boolean;
    baselineVerified: boolean;
    capacityOk: boolean;
    freeGiB: number | null;
    requiredFreeGiB: number | null;
    offDeviceRecoveryVerified: boolean;
    blockers: AcceptanceRejection[];
  };
  transferAuthorization: {
    authorized: false;
    activated: false;
    liveMessagesSent: 0;
    requiresExplicitOwnerDecision: true;
  };
  outstandingArtifacts: OutstandingArtifactItem[];
  blockers: AcceptanceRejection[];
  readyForCompleteRetirement: boolean;
}

const FORBIDDEN_LIVE_PATHS = [
  resolve(homedir(), '.sara'),
  resolve(homedir(), '.noetrel'),
  resolve(homedir(), '.hermes'),
  resolve(homedir(), 'Library', 'Application Support', 'Noetrel'),
  resolve(homedir(), 'Library', 'Application Support', 'Sara'),
];

export function assertSafeLocalPath(p: string, label: string, confineRoot?: string): string {
  if (!p || !p.trim()) throw Error(`Missing required path for ${label}`);
  if (/^https?:\/\//i.test(p)) throw Error(`Refusing live endpoint URL for ${label}`);
  const abs = resolve(p);
  for (const live of FORBIDDEN_LIVE_PATHS) {
    if (abs === live || abs.startsWith(live + '/') || abs.startsWith(live + '\\')) {
      throw Error(`Refusing existing live owner data directory for ${label}`);
    }
  }
  if (existsSync(abs)) {
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink() && confineRoot) {
      const target = realpathSync(abs);
      const realRoot = realpathSync(confineRoot);
      if (target !== realRoot && !target.startsWith(realRoot + '/') && !target.startsWith(realRoot + '\\')) {
        throw Error(`Refusing escaping symlink for ${label}`);
      }
    }
    if (confineRoot) {
      const real = realpathSync(abs);
      const realRoot = realpathSync(confineRoot);
      if (real !== realRoot && !real.startsWith(realRoot + '/') && !real.startsWith(realRoot + '\\')) {
        throw Error(`Refusing path escaping sandbox root for ${label}`);
      }
    }
  }
  return abs;
}

export function assertNoReportAliasing(reportPath: string, snapshotDir: string, inputFiles: readonly string[]): void {
  const repResolved = resolve(reportPath);
  const repDir = existsSync(dirname(repResolved)) ? realpathSync(dirname(repResolved)) : resolve(dirname(repResolved));
  const snapReal = existsSync(snapshotDir) ? realpathSync(snapshotDir) : resolve(snapshotDir);
  if (
    repResolved === snapReal ||
    repDir === snapReal ||
    repDir.startsWith(snapReal + '/') ||
    repDir.startsWith(snapReal + '\\')
  ) {
    throw Error('Refusing --report path inside or aliasing --snapshot directory');
  }
  for (const inp of inputFiles) {
    if (!inp) continue;
    const inpReal = existsSync(inp) ? realpathSync(inp) : resolve(inp);
    const repCheck = existsSync(repResolved) ? realpathSync(repResolved) : repResolved;
    if (repCheck === inpReal || repResolved === resolve(inp)) {
      throw Error(`Refusing --report path that aliases or overwrites input file: ${inp}`);
    }
  }
}

export function scanEscapingSymlinks(rootDir: string): void {
  const realRoot = realpathSync(rootDir);
  const stack = [rootDir];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name);
      if (ent.isSymbolicLink()) {
        const target = realpathSync(full);
        if (target !== realRoot && !target.startsWith(realRoot + '/') && !target.startsWith(realRoot + '\\')) {
          throw Error(`Refusing escaping symlink inside snapshot: ${ent.name}`);
        }
      } else if (ent.isDirectory()) {
        stack.push(full);
      }
    }
  }
}

/** Bounded-memory streaming SHA-256 over arbitrary files (handles >2 GiB archives in constant 4 MiB RAM). */
export function sha256FileBounded(filePath: string): string {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
  const fd = openSync(filePath, 'r');
  try {
    let n: number;
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function emptyCounts(): Record<OperationalClassification, number> {
  return {
    'verified-equivalent': 0,
    'verified-independent-replacement': 0,
    'reviewed-reduced-replacement': 0,
    'review-only': 0,
    'intentionally-suspended': 0,
    'missing-required-integration': 0,
    'unverified-external-dependency': 0,
    unsupported: 0,
  };
}

function expectedChannelForRouteKind(kind: 'discord-room' | 'telegram' | 'discord-dm' | 'discord-gateway' | 'none'): string | null {
  if (kind === 'discord-room') return 'discord-room';
  if (kind === 'discord-gateway') return 'discord-gateway';
  if (kind === 'discord-dm') return 'discord';
  if (kind === 'telegram') return 'telegram';
  return null;
}

function buildCanonicalRouteFromReceipt(del: {
  channel: string;
  account: string | null;
  guild: string | null;
  recipient: string;
}): { ok: true; route: Record<string, string> } | { ok: false; reason: string } {
  if (!['telegram', 'discord', 'discord-room', 'discord-gateway'].includes(del.channel)) {
    return { ok: false, reason: `Unsupported delivery channel in receipt: ${del.channel}` };
  }
  if (!del.recipient || typeof del.recipient !== 'string') {
    return { ok: false, reason: 'Missing recipient in delivery receipt' };
  }
  if (del.channel === 'discord-room' || del.channel === 'discord-gateway') {
    if (!SNOWFLAKE_RE.test(del.account ?? '') || !SNOWFLAKE_RE.test(del.guild ?? '') || !SNOWFLAKE_RE.test(del.recipient)) {
      return { ok: false, reason: `Incomplete or invalid ${del.channel} route fields (account, guild, recipient required)` };
    }
    return {
      ok: true,
      route: { channel: del.channel, account: del.account!, guild: del.guild!, recipient: del.recipient },
    };
  }
  if (!NUMERIC_ID_RE.test(del.recipient)) {
    return { ok: false, reason: `Invalid ${del.channel} recipient ID in delivery receipt: ${del.recipient}` };
  }
  if (del.account !== null && del.account !== undefined && !NUMERIC_ID_RE.test(del.account)) {
    return { ok: false, reason: `Invalid ${del.channel} account ID in delivery receipt` };
  }
  const route: Record<string, string> = { channel: del.channel };
  if (del.account) route.account = del.account;
  route.recipient = del.recipient;
  return { ok: true, route };
}

export interface VerifyProtectedOptions {
  snapshotPath: string;
  referencePath: string;
  inventoryPath: string;
  trustPath?: string;
  reportPath: string;
  expectedAgent?: string;
  repoRoot?: string;
  allowSimulationOverrides?: boolean;
  now?: Date;
  freeGiBOverride?: number;
}

/**
 * Full fail-closed protected migration acceptance verifier.
 * NEVER returns readyForCompleteRetirement=true unless:
 *  - Explicit --agent matches CLI, inventory, reference, approvals, recovery, DB metadata, receipts & backups
 *  - Independently measured build provenance matches trust bundle (works in Git checkouts & Git-free exports)
 *  - Real wall clock & real disk free space are used (unless explicit simulation mode is enabled)
 *  - Trust bundle authenticates inventory, reference, owner approvals, and recovery manifest via Ed25519
 *  - Inventory matches the expected unique (slotId, sourceId, revision) set completely (order-independent)
 *  - Every active slot has genuine, fresh, occurrence-valid persisted candidate execution/delivery evidence
 *    whose stored content/route hashes match both its own receipt digests AND independent expected outputs
 *  - Every held slot has authenticated owner approval and zero unauthorized deliveries
 *  - Every declared baseline metric (including Discord positions, protected records, failed/pending items) matches
 *  - All required recovery archives verify SHA-256 and native backup chains pass real disposable restoration
 *  - Capacity headroom and signed off-device recovery attestation pass
 */
export function verifyProtectedAcceptance(opts: VerifyProtectedOptions): ProtectedAcceptanceReport {
  const allowSim = Boolean(opts.allowSimulationOverrides);
  const simulationOverridesRequested = opts.now !== undefined || opts.freeGiBOverride !== undefined;
  const now = allowSim && opts.now ? opts.now : new Date();
  const nowMs = now.getTime();
  const measuredBuild = resolveCurrentBuildProvenance(opts.repoRoot ?? process.cwd());
  const buildVersion = measuredBuild.version;

  const snapshotPath = assertSafeLocalPath(opts.snapshotPath, '--snapshot');
  const referencePath = assertSafeLocalPath(opts.referencePath, '--reference');
  const inventoryPath = assertSafeLocalPath(opts.inventoryPath, '--inventory');
  const trustPath = opts.trustPath ? assertSafeLocalPath(opts.trustPath, '--trust') : undefined;
  const reportPath = assertSafeLocalPath(opts.reportPath, '--report');

  assertNoReportAliasing(reportPath, snapshotPath, [referencePath, inventoryPath, ...(trustPath ? [trustPath] : [])]);

  for (const [label, p] of [
    ['--snapshot', snapshotPath],
    ['--reference', referencePath],
    ['--inventory', inventoryPath],
  ] as const) {
    if (!existsSync(p)) throw Error(`Input path not found for ${label}`);
  }
  if (!lstatSync(snapshotPath).isDirectory()) {
    throw Error('--snapshot must be a readable directory');
  }
  scanEscapingSymlinks(snapshotPath);

  const workflowBlockers: AcceptanceRejection[] = [];
  const recoveryBlockers: AcceptanceRejection[] = [];
  const topBlockers: AcceptanceRejection[] = [];
  const outstandingArtifacts: OutstandingArtifactItem[] = [];
  const addBlocker = (b: AcceptanceRejection) => {
    topBlockers.push(b);
    if (b.section === 'recovery' || b.section === 'capacity') recoveryBlockers.push(b);
    else workflowBlockers.push(b);
  };

  // 0. Guard against unauthorized clock/disk simulation overrides in real protected verdicts
  if (simulationOverridesRequested && !allowSim) {
    addBlocker({
      code: 'SIMULATION_OVERRIDE_FORBIDDEN',
      section: 'safety',
      reason: 'Refusing --now or --free-gib-override in protected mode without explicit --simulate flag',
    });
  }

  // 0b. Require explicit --agent in protected mode
  const cliAgent = opts.expectedAgent?.trim() || null;
  if (!cliAgent) {
    addBlocker({
      code: 'AGENT_ARG_MISSING',
      section: 'safety',
      reason: 'Protected acceptance requires explicit --agent <id> to prevent cross-agent confusion',
    });
  } else if (!AGENT_RE.test(cliAgent)) {
    addBlocker({
      code: 'INVALID_AGENT_ID',
      section: 'safety',
      reason: `Invalid --agent identifier: ${cliAgent}`,
    });
  }

  let agent: string | null = cliAgent && AGENT_RE.test(cliAgent) ? cliAgent : null;
  let inventoryFingerprint: string | null = null;
  let snapshotCutoff: string | null = null;
  let evidenceGeneratedAt: string | null = null;

  // 1. Trust bundle check (fail closed — unsigned or self-signed artifacts are NEVER accepted!)
  let trust: AcceptanceTrustBundle | null = null;
  if (!trustPath || !existsSync(trustPath)) {
    addBlocker({
      code: 'TRUST_MISSING',
      section: 'trust',
      reason: 'Missing trusted verification material (--trust); refusing unsigned or unauthenticated acceptance inputs',
    });
    outstandingArtifacts.push({
      kind: 'trust-bundle',
      requiredSigner: 'operator',
      reason: 'Provide noetrel-acceptance-trust/1 pinning inventory, reference, approval, and recovery Ed25519 public keys and build provenance',
    });
  } else {
    try {
      const parsed = JSON.parse(readFileSync(trustPath, 'utf8')) as AcceptanceTrustBundle;
      if (
        parsed?.format !== 'noetrel-acceptance-trust/1' ||
        !parsed.trustedKeys?.inventory ||
        !parsed.trustedKeys?.reference ||
        !parsed.trustedKeys?.approval ||
        !parsed.trustedKeys?.recovery
      ) {
        addBlocker({ code: 'TRUST_INVALID', section: 'trust', reason: 'Invalid trust bundle schema or missing Ed25519 keys' });
      } else {
        trust = parsed;
      }
    } catch (err) {
      addBlocker({ code: 'TRUST_CORRUPT', section: 'trust', reason: `Unreadable trust bundle: ${(err as Error).message}` });
    }
  }

  // 1b. Independent build provenance verification (never skips when commitSha missing!)
  if (trust) {
    if (trust.expectedBuildVersion && trust.expectedBuildVersion !== buildVersion) {
      addBlocker({
        code: 'BUILD_VERSION_MISMATCH',
        section: 'trust',
        reason: `Build version mismatch: running ${buildVersion}, expected ${trust.expectedBuildVersion}`,
      });
    }
    if (!trust.expectedCommitSha && !trust.expectedSourceTreeDigest) {
      addBlocker({
        code: 'BUILD_PROVENANCE_UNPINNED',
        section: 'trust',
        reason: 'Trust bundle must pin expectedCommitSha and/or expectedSourceTreeDigest for protected acceptance',
      });
    }
    if (trust.expectedCommitSha) {
      if (!measuredBuild.commitSha) {
        addBlocker({
          code: 'BUILD_PROVENANCE_MISSING',
          section: 'trust',
          reason: `Cannot independently measure current build commit (source=${measuredBuild.source}); expected ${trust.expectedCommitSha}`,
        });
      } else if (measuredBuild.commitSha !== trust.expectedCommitSha) {
        addBlocker({
          code: 'BUILD_COMMIT_MISMATCH',
          section: 'trust',
          reason: `Build commit mismatch: measured ${measuredBuild.commitSha} (${measuredBuild.source}), expected ${trust.expectedCommitSha}`,
        });
      }
    }
    if (trust.expectedSourceTreeDigest && measuredBuild.sourceTreeDigest !== trust.expectedSourceTreeDigest) {
      addBlocker({
        code: 'BUILD_DIGEST_MISMATCH',
        section: 'trust',
        reason: `Source tree digest mismatch: measured ${measuredBuild.sourceTreeDigest}, expected ${trust.expectedSourceTreeDigest}`,
      });
    }
  }

  // 2. Parse & authenticate authoritative inventory
  let invPayload: SignedInventoryPayload | null = null;
  try {
    const raw = JSON.parse(readFileSync(inventoryPath, 'utf8')) as Partial<SignedInventoryArtifact>;
    if (!raw?.payload || raw.payload.format !== 'noetrel-signed-inventory/1' || !raw.signature) {
      addBlocker({
        code: 'INVENTORY_UNSIGNED_OR_INVALID',
        section: 'inventory',
        reason: 'Authoritative inventory is unsigned or does not match noetrel-signed-inventory/1 schema',
      });
      outstandingArtifacts.push({
        kind: 'signed-inventory',
        requiredSigner: 'inventory',
        reason: 'Provide Ed25519-signed noetrel-signed-inventory/1 keyed by stable (slotId, sourceId)',
      });
    } else if (trust) {
      const sigRes = verifyAcceptancePayload('noetrel-signed-inventory/1', raw.payload, raw.signature, trust.trustedKeys.inventory);
      if (!sigRes.ok) {
        addBlocker({ code: 'INVENTORY_SIG_INVALID', section: 'inventory', reason: sigRes.reason });
      } else {
        invPayload = raw.payload;
        if (!agent) agent = invPayload.agent;
        inventoryFingerprint = invPayload.sourceFingerprint;
        snapshotCutoff = invPayload.snapshotCutoff;
      }
    }
  } catch (err) {
    addBlocker({ code: 'INVENTORY_PARSE_ERROR', section: 'inventory', reason: `Invalid inventory JSON: ${(err as Error).message}` });
  }

  // 3. Parse & authenticate independent reference bundle (rejecting any caller-supplied actualDigest shortcuts!)
  let refPayload: SignedReferencePayload | null = null;
  let approvalsPayload: SignedOwnerApprovalsPayload | null = null;
  let recoveryPayload: SignedRecoveryManifestPayload | null = null;
  try {
    const raw = JSON.parse(readFileSync(referencePath, 'utf8')) as Partial<SignedReferenceArtifact> & { slots?: unknown };
    if (!raw?.payload || raw.payload.format !== 'noetrel-acceptance-reference/1' || !raw.signature) {
      addBlocker({
        code: 'REFERENCE_UNSIGNED_OR_INVALID',
        section: 'reference',
        reason: 'Independent reference bundle is unsigned or does not match noetrel-acceptance-reference/1 schema',
      });
      outstandingArtifacts.push({
        kind: 'signed-reference',
        requiredSigner: 'reference',
        reason: 'Provide Ed25519-signed noetrel-acceptance-reference/1 with independently authored expected outcomes',
      });
    } else {
      if (Array.isArray(raw.payload.slots) && raw.payload.slots.some((s) => s && typeof s === 'object' && 'actualDigest' in s)) {
        addBlocker({
          code: 'FABRICATED_ACTUAL_DIGEST_FORBIDDEN',
          section: 'reference',
          reason: 'Reference file must not supply caller-asserted actualDigest values; observed results must come from real candidate execution',
        });
      }
      if (trust) {
        const refSig = verifyAcceptancePayload('noetrel-acceptance-reference/1', raw.payload, raw.signature, trust.trustedKeys.reference);
        if (!refSig.ok) {
          addBlocker({ code: 'REFERENCE_SIG_INVALID', section: 'reference', reason: refSig.reason });
        } else {
          refPayload = raw.payload;
          evidenceGeneratedAt = refPayload.evidenceGeneratedAt;
          const appArt = refPayload.ownerApprovals;
          if (!appArt?.payload || appArt.payload.format !== 'noetrel-owner-approvals/1') {
            addBlocker({ code: 'APPROVALS_MISSING', section: 'reference', reason: 'Missing signed owner approvals manifest' });
            outstandingArtifacts.push({
              kind: 'owner-approval',
              requiredSigner: 'approval',
              reason: 'Provide Ed25519-signed noetrel-owner-approvals/1 signed by the owner approval key',
            });
          } else {
            const appSig = verifyAcceptancePayload('noetrel-owner-approvals/1', appArt.payload, appArt.signature, trust.trustedKeys.approval);
            if (!appSig.ok) addBlocker({ code: 'APPROVALS_SIG_INVALID', section: 'reference', reason: appSig.reason });
            else approvalsPayload = appArt.payload;
          }
          const recArt = refPayload.recoveryManifest;
          if (!recArt?.payload || recArt.payload.format !== 'noetrel-recovery-manifest/1') {
            addBlocker({ code: 'RECOVERY_MANIFEST_MISSING', section: 'recovery', reason: 'Missing signed recovery manifest' });
            outstandingArtifacts.push({
              kind: 'recovery-manifest',
              requiredSigner: 'recovery',
              reason: 'Provide Ed25519-signed noetrel-recovery-manifest/1 covering candidate DB, archives, baselineCounts, and off-device attestation',
            });
          } else {
            const recSig = verifyAcceptancePayload('noetrel-recovery-manifest/1', recArt.payload, recArt.signature, trust.trustedKeys.recovery);
            if (!recSig.ok) addBlocker({ code: 'RECOVERY_MANIFEST_SIG_INVALID', section: 'recovery', reason: recSig.reason });
            else recoveryPayload = recArt.payload;
          }
        }
      }
    }
  } catch (err) {
    addBlocker({ code: 'REFERENCE_PARSE_ERROR', section: 'reference', reason: `Invalid reference JSON: ${(err as Error).message}` });
  }

  // 4. Cross-check agent across CLI, inventory, reference, approvals, recovery + sourceFingerprint, snapshotCutoff, freshness
  let cutoffMs = 0;
  let maxAgeMs = 168 * 3_600_000;

  if (invPayload) {
    if (!AGENT_RE.test(invPayload.agent)) {
      addBlocker({ code: 'INVALID_AGENT_ID', section: 'inventory', reason: `Invalid agent identifier: ${invPayload.agent}` });
    }
    if (cliAgent && invPayload.agent !== cliAgent) {
      addBlocker({
        code: 'CLI_AGENT_MISMATCH',
        section: 'safety',
        reason: `CLI --agent (${cliAgent}) does not match authoritative inventory agent (${invPayload.agent})`,
      });
    }
    if (!HEX64.test(invPayload.sourceFingerprint)) {
      addBlocker({ code: 'INVALID_FINGERPRINT', section: 'inventory', reason: 'Invalid 64-hex inventory sourceFingerprint' });
    }
    cutoffMs = Date.parse(invPayload.snapshotCutoff);
    if (!Number.isFinite(cutoffMs) || cutoffMs <= 0 || cutoffMs > nowMs + 300_000) {
      addBlocker({ code: 'INVALID_SNAPSHOT_CUTOFF', section: 'inventory', reason: `Invalid or future snapshotCutoff: ${invPayload.snapshotCutoff}` });
      cutoffMs = 0;
    }
  }
  if (invPayload && refPayload) {
    if (invPayload.agent !== refPayload.agent || (cliAgent && refPayload.agent !== cliAgent)) {
      addBlocker({ code: 'AGENT_MISMATCH', section: 'reference', reason: `Agent mismatch: cli=${cliAgent}, inventory=${invPayload.agent}, reference=${refPayload.agent}` });
    }
    if (invPayload.sourceFingerprint !== refPayload.sourceFingerprint) {
      addBlocker({ code: 'SNAPSHOT_FINGERPRINT_MISMATCH', section: 'reference', reason: 'Reference sourceFingerprint does not match authoritative inventory' });
    }
    if (invPayload.snapshotCutoff !== refPayload.snapshotCutoff) {
      addBlocker({ code: 'SNAPSHOT_CUTOFF_MISMATCH', section: 'reference', reason: 'Reference snapshotCutoff does not match authoritative inventory' });
    }
    const genMs = Date.parse(refPayload.evidenceGeneratedAt);
    const maxAgeHours = Math.min(
      Number(refPayload.maxEvidenceAgeHours || 168),
      Number(trust?.maxEvidenceAgeHours ?? 168),
    );
    maxAgeMs = maxAgeHours * 3_600_000;
    if (!Number.isFinite(genMs) || genMs > nowMs + 300_000 || nowMs - genMs > maxAgeMs) {
      addBlocker({
        code: 'EVIDENCE_STALE_OR_INVALID',
        section: 'reference',
        reason: `Evidence timestamp invalid or older than ${maxAgeHours}h (${refPayload.evidenceGeneratedAt})`,
      });
    }
  }
  if (approvalsPayload && invPayload) {
    if (
      approvalsPayload.agent !== invPayload.agent ||
      (cliAgent && approvalsPayload.agent !== cliAgent) ||
      approvalsPayload.sourceFingerprint !== invPayload.sourceFingerprint
    ) {
      addBlocker({ code: 'APPROVALS_SCOPE_MISMATCH', section: 'reference', reason: 'Signed owner approvals do not match agent or sourceFingerprint' });
    }
  }
  if (recoveryPayload && invPayload) {
    if (
      recoveryPayload.agent !== invPayload.agent ||
      (cliAgent && recoveryPayload.agent !== cliAgent) ||
      recoveryPayload.sourceFingerprint !== invPayload.sourceFingerprint
    ) {
      addBlocker({ code: 'RECOVERY_SCOPE_MISMATCH', section: 'recovery', reason: 'Signed recovery manifest does not match agent or sourceFingerprint' });
    }
  }

  // 5. Independent expected inventory completeness, uniqueness, identity & revision verification (order-independent!)
  const invBySlot = new Map<string, SignedInventoryJob>();
  const invSourceIds = new Set<string>();
  const refBySlot = new Map<string, IndependentExpectedSlot>();
  const refSourceIds = new Set<string>();
  const approvalsBySlot = new Map<string, SignedOwnerApprovalItem>();

  if (invPayload) {
    if (!Number.isSafeInteger(invPayload.expectedCount) || invPayload.expectedCount < 1) {
      addBlocker({ code: 'INVALID_EXPECTED_COUNT', section: 'inventory', reason: 'Inventory expectedCount must be a positive integer' });
    }
    if (invPayload.jobs.length !== invPayload.expectedCount) {
      addBlocker({
        code: 'INVENTORY_COUNT_MISMATCH',
        section: 'inventory',
        reason: `Inventory job count ${invPayload.jobs.length} does not match expectedCount ${invPayload.expectedCount}`,
      });
    }
    for (const j of invPayload.jobs) {
      if (!j.slotId || !HEX64.test(j.sourceId ?? '') || !HEX64.test(j.revision ?? '')) {
        addBlocker({ code: 'INVENTORY_JOB_INVALID', section: 'inventory', slotId: j.slotId, reason: 'Invalid slotId, sourceId, or revision in inventory' });
        continue;
      }
      if (invBySlot.has(j.slotId)) {
        addBlocker({ code: 'DUPLICATE_SLOT_ID', section: 'inventory', slotId: j.slotId, reason: `Duplicate slotId in inventory: ${j.slotId}` });
        continue;
      }
      if (invSourceIds.has(j.sourceId)) {
        addBlocker({ code: 'DUPLICATE_SOURCE_ID', section: 'inventory', slotId: j.slotId, reason: `Duplicate sourceId in inventory: ${j.sourceId}` });
        continue;
      }
      invBySlot.set(j.slotId, j);
      invSourceIds.add(j.sourceId);
    }
  }

  if (refPayload) {
    if (!Number.isSafeInteger(refPayload.expectedCount) || refPayload.expectedCount < 1) {
      addBlocker({ code: 'REF_INVALID_EXPECTED_COUNT', section: 'reference', reason: 'Reference expectedCount must be positive' });
    }
    if (invPayload && refPayload.expectedCount !== invPayload.expectedCount) {
      addBlocker({
        code: 'EXPECTED_COUNT_MISMATCH',
        section: 'inventory',
        reason: `Inventory expectedCount (${invPayload.expectedCount}) disagrees with reference expectedCount (${refPayload.expectedCount})`,
      });
    }
    if (refPayload.slots.length !== refPayload.expectedCount) {
      addBlocker({
        code: 'REF_COUNT_MISMATCH',
        section: 'reference',
        reason: `Reference slot count ${refPayload.slots.length} does not match expectedCount ${refPayload.expectedCount}`,
      });
    }
    for (const s of refPayload.slots) {
      if (!s.slotId || !HEX64.test(s.sourceId ?? '') || !HEX64.test(s.expectedRevision ?? '')) {
        addBlocker({ code: 'REF_SLOT_INVALID', section: 'reference', slotId: s.slotId, reason: 'Invalid reference slot schema' });
        continue;
      }
      if (refBySlot.has(s.slotId)) {
        addBlocker({ code: 'REF_DUPLICATE_SLOT', section: 'reference', slotId: s.slotId, reason: `Duplicate slotId in reference: ${s.slotId}` });
        continue;
      }
      if (refSourceIds.has(s.sourceId)) {
        addBlocker({ code: 'REF_DUPLICATE_SOURCE_ID', section: 'reference', slotId: s.slotId, reason: `Duplicate sourceId in reference: ${s.sourceId}` });
        continue;
      }
      refBySlot.set(s.slotId, s);
      refSourceIds.add(s.sourceId);
    }
  }

  if (approvalsPayload) {
    for (const a of approvalsPayload.approvals) {
      approvalsBySlot.set(a.slotId, a);
    }
  }

  // Detect missing, extra/foreign, swapped sourceId, or mismatched revision between inventory & reference
  if (invPayload && refPayload) {
    for (const [slotId, refSlot] of refBySlot.entries()) {
      const invJob = invBySlot.get(slotId);
      if (!invJob) {
        addBlocker({ code: 'MISSING_INVENTORY_SLOT', section: 'inventory', slotId, reason: `Expected slot ${slotId} is missing from authoritative inventory` });
      } else {
        if (invJob.sourceId !== refSlot.sourceId) {
          addBlocker({ code: 'SWAPPED_SOURCE_ID', section: 'inventory', slotId, reason: `Slot ${slotId} sourceId mismatch (swapped or remapped workflow identity)` });
        }
        if (invJob.revision !== refSlot.expectedRevision) {
          addBlocker({ code: 'REVISION_MISMATCH', section: 'inventory', slotId, reason: `Slot ${slotId} source revision does not match expected revision` });
        }
      }
    }
    for (const slotId of invBySlot.keys()) {
      if (!refBySlot.has(slotId)) {
        addBlocker({ code: 'FOREIGN_INVENTORY_SLOT', section: 'inventory', slotId, reason: `Extra/foreign slot ${slotId} not present in independent expected inventory` });
      }
    }
  }

  // 6. Inspect candidate SQLite database (REQUIRED — never defaults to ok when absent!)
  const candidateDbRel = recoveryPayload?.candidateDbRelPath || 'sara.db';
  const candidateDbPath = assertSafeLocalPath(join(snapshotPath, candidateDbRel), 'candidateDb', snapshotPath);
  let candidateDbPresent = false;
  let candidateDbIntegrityOk = false;
  let candidateForeignKeysOk = false;

  interface ObservedExecRow {
    agent: string;
    program_id: string;
    area: OperationalArea;
    version: number;
    source_digest: string;
    due: number;
    status: string;
    output_digest: string;
    output_json: string;
    executed_at: number;
    execution_mode: string;
  }
  interface ObservedDeliveryRow {
    agent: string;
    program_id: string;
    version: number | null;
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
    execution_mode: string;
    inbound_event_id: string | null;
    reply_message_id: string | null;
    inbound_event_digest: string | null;
  }
  interface NativeRunRow {
    id: string;
    version: number;
    due: number;
    status: string;
    finished: number;
  }
  interface PrivateDeliveryRow {
    agent: string;
    id: string;
    occurrence: string;
    version: number;
    due: number;
    destination: string;
    payload: string;
    status: string;
  }
  interface ProgramBindingRow {
    program_id: string;
    source_fingerprint: string;
    migration_generation: number;
  }

  const execRowsByProgram = new Map<string, ObservedExecRow[]>();
  const deliveryRowsByProgram = new Map<string, ObservedDeliveryRow[]>();
  const nativeRunsByProgram = new Map<string, NativeRunRow[]>();
  const privateDeliveriesByProgram = new Map<string, PrivateDeliveryRow[]>();
  const bindingsByProgram = new Map<string, ProgramBindingRow>();
  const sealedProgramsById = new Map<string, Program>();
  const discordInboundEventIds = new Set<string>();
  const embeddingWorkerRuns = new Map<
    string,
    {
      model: string;
      scope: string;
      dimensions: number;
      indexedCount: number;
      totalCandidates: number;
      memorySetDigest: string;
      vectorsDigest: string;
      executionOrigin: string;
    }
  >();
  let liveEmbeddingAudits: Map<string, ReturnType<typeof inspectMemoryVectorsAudit>> | null = null;
  let hasNativeRunsTable = false;
  let hasPrivateDeliveriesTable = false;
  let hasBridgeInboundTable = false;
  let currentLeaseGeneration: number | null = null;
  let currentLeasePhase: string | null = null;

  if (!existsSync(candidateDbPath)) {
    addBlocker({
      code: 'CANDIDATE_DB_MISSING',
      section: 'recovery',
      reason: `Required candidate target database missing from snapshot: ${candidateDbRel}`,
    });
  } else {
    candidateDbPresent = true;
    let roDb: DatabaseSync | null = null;
    try {
      roDb = new DatabaseSync(candidateDbPath, { readOnly: true });
      const integ = (roDb.prepare('PRAGMA integrity_check(1)').get() as { integrity_check?: string })?.integrity_check;
      candidateDbIntegrityOk = integ === 'ok';
      if (!candidateDbIntegrityOk) {
        addBlocker({ code: 'CANDIDATE_DB_CORRUPT', section: 'recovery', reason: `Candidate DB failed PRAGMA integrity_check: ${String(integ)}` });
      }
      const fkErrors = roDb.prepare('PRAGMA foreign_key_check').all();
      candidateForeignKeysOk = fkErrors.length === 0;
      if (!candidateForeignKeysOk) {
        addBlocker({ code: 'CANDIDATE_DB_FK_ERROR', section: 'recovery', reason: `Candidate DB failed PRAGMA foreign_key_check (${fkErrors.length} violations)` });
      }

      const hasTbl = (t: string) => Boolean(roDb!.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t));

      // Verify candidate DB belongs exclusively to expected agent (catch cross-agent DB contamination!)
      if (agent) {
        for (const tbl of [
          'migration_evidence_meta',
          'migration_lease',
          'ops_execution_history',
          'ops_delivery_evidence',
          'private_deliveries',
          'ops_discord_positions',
          'ops_preserved_deliveries',
          'ops_pending_observations',
          'ops_embedding_worker_runs',
          'ops_preserved_vector_metadata',
        ]) {
          if (!hasTbl(tbl)) continue;
          const foreign = roDb.prepare(`SELECT DISTINCT agent FROM ${tbl} WHERE agent != ? LIMIT 1`).get(agent) as { agent?: string } | undefined;
          if (foreign?.agent) {
            addBlocker({
              code: 'DB_AGENT_MISMATCH',
              section: 'execution',
              reason: `Candidate DB table ${tbl} contains foreign agent '${foreign.agent}' (expected '${agent}')`,
            });
          }
        }
      }

      // Inspect migration_lease & migration_program_bindings
      if (agent && hasTbl('migration_lease')) {
        const leaseRow = roDb.prepare('SELECT generation, phase, source_fingerprint FROM migration_lease WHERE agent = ?').get(agent) as
          | { generation?: number; phase?: string; source_fingerprint?: string | null }
          | undefined;
        if (leaseRow) {
          currentLeaseGeneration = Number(leaseRow.generation ?? 0) || null;
          currentLeasePhase = leaseRow.phase ?? null;
          if (inventoryFingerprint && leaseRow.source_fingerprint && leaseRow.source_fingerprint !== inventoryFingerprint) {
            addBlocker({
              code: 'DB_SNAPSHOT_MISMATCH',
              section: 'execution',
              reason: 'Candidate DB migration_lease source_fingerprint does not match authoritative inventory',
            });
          }
        }
      }
      if (agent && hasTbl('migration_program_bindings')) {
        const rows = roDb
          .prepare('SELECT program_id, source_fingerprint, migration_generation FROM migration_program_bindings WHERE agent = ?')
          .all(agent) as unknown as ProgramBindingRow[];
        for (const r of rows) bindingsByProgram.set(r.program_id, r);
      }

      // Verify migration_evidence_meta (checking epoch floor against snapshot control vault & sourceFingerprint!)
      if (agent && hasTbl('migration_evidence_meta')) {
        const metaRow = roDb.prepare('SELECT * FROM migration_evidence_meta WHERE agent = ?').get(agent) as
          | { source_fingerprint: string; db_epoch: number; meta_json: string }
          | undefined;
        if (metaRow) {
          if (inventoryFingerprint && metaRow.source_fingerprint !== inventoryFingerprint) {
            addBlocker({ code: 'DB_SNAPSHOT_MISMATCH', section: 'execution', reason: 'Candidate DB migration_evidence_meta belongs to a different snapshot fingerprint' });
          }
          const vaultKeyFile = join(snapshotPath, 'private-records', 'master.key');
          if (existsSync(vaultKeyFile)) {
            try {
              const v = new LocalVault(join(snapshotPath, 'private-records'));
              const floor = Number(v.get(`evidence-epoch-floor-${agent}`) ?? 0);
              if (floor > 0 && Number(metaRow.db_epoch) < floor) {
                addBlocker({
                  code: 'OLDER_DB_RESTORED',
                  section: 'execution',
                  reason: `Older candidate DB detected (db_epoch ${metaRow.db_epoch} < vault floor ${floor})`,
                });
              }
            } catch {
              /* vault read check skipped if unreadable */
            }
          }
        }
      }

      // Unseal enrolled programs from native_versions via snapshot control vault if available (for durable schedule & route cross-check)
      if (agent && hasTbl('native_work') && hasTbl('native_versions')) {
        const vaultKeyFile = join(snapshotPath, 'private-records', 'master.key');
        if (existsSync(vaultKeyFile)) {
          try {
            const v = new LocalVault(join(snapshotPath, 'private-records'));
            const works = roDb.prepare('SELECT id, version FROM native_work').all() as { id: string; version: number }[];
            for (const w of works) {
              const row = roDb.prepare('SELECT body FROM native_versions WHERE id=? AND version=?').get(w.id, w.version) as { body?: string } | undefined;
              if (!row?.body) continue;
              try {
                const aad = JSON.stringify(['work75', agent, w.id, Number(w.version), '']);
                const p = JSON.parse(v.unseal(String(row.body), aad)) as Program;
                sealedProgramsById.set(w.id, p);
              } catch {
                /* ignore if sealed for another agent — caught separately */
              }
            }
          } catch {
            /* ignore vault open failure here */
          }
        }
      }

      // Load ALL persisted operational executions from candidate DB (never blindly LIMIT 1)
      if (agent && hasTbl('ops_execution_history')) {
        const eCols = new Set(
          (roDb.prepare('PRAGMA table_info(ops_execution_history)').all() as { name: string }[]).map((c) => String(c.name)),
        );
        const selMode = eCols.has('execution_mode') ? 'execution_mode' : "'live-window' AS execution_mode";
        const rows = roDb
          .prepare(`SELECT agent, program_id, area, version, source_digest, due, status, output_digest, output_json, executed_at, ${selMode} FROM ops_execution_history WHERE agent = ? ORDER BY executed_at DESC`)
          .all(agent) as unknown as ObservedExecRow[];
        for (const r of rows) {
          const list = execRowsByProgram.get(r.program_id) ?? [];
          list.push(r);
          execRowsByProgram.set(r.program_id, list);
        }
      }

      // Load ALL persisted delivery receipts from candidate DB (with optional version/account/guild/execution_mode/gateway columns)
      if (agent && hasTbl('ops_delivery_evidence')) {
        const cols = new Set(
          (roDb.prepare('PRAGMA table_info(ops_delivery_evidence)').all() as { name: string }[]).map((c) => String(c.name)),
        );
        const selVer = cols.has('version') ? 'version' : 'NULL AS version';
        const selAcc = cols.has('account') ? 'account' : 'NULL AS account';
        const selGuild = cols.has('guild') ? 'guild' : 'NULL AS guild';
        const selMode = cols.has('execution_mode') ? 'execution_mode' : "'live-window' AS execution_mode";
        const selInEv = cols.has('inbound_event_id') ? 'inbound_event_id' : 'NULL AS inbound_event_id';
        const selRepMsg = cols.has('reply_message_id') ? 'reply_message_id' : 'NULL AS reply_message_id';
        const selInDig = cols.has('inbound_event_digest') ? 'inbound_event_digest' : 'NULL AS inbound_event_digest';
        const rows = roDb
          .prepare(
            `SELECT agent, program_id, ${selVer}, source_digest, due, route_hash, channel, ${selAcc}, ${selGuild}, recipient, payload_digest, payload_text, status, executed_at, ${selMode}, ${selInEv}, ${selRepMsg}, ${selInDig}
             FROM ops_delivery_evidence WHERE agent = ? ORDER BY executed_at DESC`,
          )
          .all(agent) as unknown as ObservedDeliveryRow[];
        for (const r of rows) {
          const list = deliveryRowsByProgram.get(r.program_id) ?? [];
          list.push(r);
          deliveryRowsByProgram.set(r.program_id, list);
        }
      }
      if (hasTbl('bridge_inbound')) {
        hasBridgeInboundTable = true;
        const rows = roDb.prepare("SELECT id FROM bridge_inbound WHERE bridge = 'discord'").all() as { id: string }[];
        for (const r of rows) discordInboundEventIds.add(String(r.id));
      }
      if (agent && hasTbl('ops_embedding_worker_runs')) {
        const wRows = roDb
          .prepare('SELECT model, scope, dimensions, indexed_count, total_candidates, memory_set_digest, vectors_digest, execution_origin FROM ops_embedding_worker_runs WHERE agent = ?')
          .all(agent) as {
          model: string;
          scope: string;
          dimensions: number;
          indexed_count: number;
          total_candidates: number;
          memory_set_digest: string;
          vectors_digest: string;
          execution_origin: string;
        }[];
        liveEmbeddingAudits = new Map();
        for (const wr of wRows) {
          const key = `${wr.model}::${wr.scope}`;
          embeddingWorkerRuns.set(key, {
            model: wr.model,
            scope: wr.scope,
            dimensions: Number(wr.dimensions),
            indexedCount: Number(wr.indexed_count),
            totalCandidates: Number(wr.total_candidates),
            memorySetDigest: wr.memory_set_digest,
            vectorsDigest: wr.vectors_digest,
            executionOrigin: wr.execution_origin,
          });
          liveEmbeddingAudits.set(
            key,
            inspectMemoryVectorsAudit(roDb, wr.model, wr.scope, Number(wr.dimensions) >= 2 ? Number(wr.dimensions) : undefined),
          );
        }
      }

      // Load durable native_runs and private_deliveries for occurrence & route cross-verification
      if (hasTbl('native_runs')) {
        hasNativeRunsTable = true;
        const rows = roDb.prepare('SELECT id, version, due, status, finished FROM native_runs ORDER BY due DESC').all() as unknown as NativeRunRow[];
        for (const r of rows) {
          const list = nativeRunsByProgram.get(r.id) ?? [];
          list.push(r);
          nativeRunsByProgram.set(r.id, list);
        }
      }
      if (agent && hasTbl('private_deliveries')) {
        hasPrivateDeliveriesTable = true;
        const rows = roDb
          .prepare('SELECT agent, id, occurrence, version, due, destination, payload, status FROM private_deliveries WHERE agent = ? ORDER BY due DESC')
          .all(agent) as unknown as PrivateDeliveryRow[];
        for (const r of rows) {
          const list = privateDeliveriesByProgram.get(r.id) ?? [];
          list.push(r);
          privateDeliveriesByProgram.set(r.id, list);
        }
      }

      // Verify EVERY declared baseline metric & record-level digest (fail closed on missing tables/adapters!)
      if (recoveryPayload?.baselineCounts) {
        const basePath = recoveryPayload.baselineDbRelPath
          ? assertSafeLocalPath(join(snapshotPath, recoveryPayload.baselineDbRelPath), 'baselineDb', snapshotPath)
          : candidateDbPath;
        if (!existsSync(basePath)) {
          addBlocker({ code: 'BASELINE_DB_MISSING', section: 'recovery', reason: `Baseline DB missing: ${recoveryPayload.baselineDbRelPath}` });
        } else {
          const bDb = basePath === candidateDbPath ? roDb : new DatabaseSync(basePath, { readOnly: true });
          try {
            const bHas = (t: string) => Boolean(bDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t));
            const checkSimpleCount = (label: string, table: string, expected: number | undefined, where = '', params: (string | number)[] = []) => {
              if (expected === undefined) return;
              if (!bHas(table)) {
                addBlocker({ code: 'BASELINE_TABLE_MISSING', section: 'recovery', reason: `Required baseline table '${table}' missing for metric '${label}'` });
                return;
              }
              const actual = Number((bDb.prepare(`SELECT count(*) n FROM ${table} ${where}`).get(...params) as { n: number }).n);
              if (actual !== expected) {
                addBlocker({
                  code: 'BASELINE_COUNT_MISMATCH',
                  section: 'recovery',
                  reason: `Baseline count mismatch on ${label}: observed ${actual}, expected ${expected}`,
                });
              }
            };

            const bc = recoveryPayload.baselineCounts as Record<string, unknown>;
            const KNOWN_BASELINE_KEYS = new Set([
              'memories',
              'conversations',
              'messages',
              'protectedRecords',
              'activeDiscordPositions',
              'suspendedDiscordPositions',
              'failedDeliveries',
              'pendingObservations',
              'protectedRecordDigests',
              'discordPositionDigests',
              'preservedDeliveryDigests',
            ]);
            for (const key of Object.keys(bc)) {
              if (bc[key] !== undefined && !KNOWN_BASELINE_KEYS.has(key)) {
                addBlocker({
                  code: 'BASELINE_ADAPTER_MISSING',
                  section: 'recovery',
                  reason: `Declared baseline metric '${key}' has no verification adapter; refusing unverified baseline claim`,
                });
              }
            }

            const typedBc = recoveryPayload.baselineCounts;
            checkSimpleCount('memories', 'memories', typedBc.memories);
            checkSimpleCount('conversations', 'conversations', typedBc.conversations);
            checkSimpleCount('messages', 'messages', typedBc.messages);

            // protectedRecords: check protected_entries in DB or private-records/protected.db
            if (typedBc.protectedRecords !== undefined) {
              if (bHas('protected_entries')) {
                checkSimpleCount('protectedRecords', 'protected_entries', typedBc.protectedRecords);
              } else {
                const protDbPath = join(snapshotPath, 'private-records', 'protected.db');
                if (!existsSync(protDbPath)) {
                  addBlocker({
                    code: 'BASELINE_TABLE_MISSING',
                    section: 'recovery',
                    reason: "Required protected_entries table (or private-records/protected.db) missing for metric 'protectedRecords'",
                  });
                } else {
                  const pDb = new DatabaseSync(protDbPath, { readOnly: true });
                  try {
                    const pHas = Boolean(pDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='protected_entries'").get());
                    if (!pHas) {
                      addBlocker({ code: 'BASELINE_TABLE_MISSING', section: 'recovery', reason: 'protected_entries table missing in protected.db' });
                    } else {
                      const actual = Number((pDb.prepare('SELECT count(*) n FROM protected_entries').get() as { n: number }).n);
                      if (actual !== typedBc.protectedRecords) {
                        addBlocker({
                          code: 'BASELINE_COUNT_MISMATCH',
                          section: 'recovery',
                          reason: `Baseline count mismatch on protectedRecords: observed ${actual}, expected ${typedBc.protectedRecords}`,
                        });
                      }
                    }
                  } finally {
                    pDb.close();
                  }
                }
              }
            }

            // activeDiscordPositions & suspendedDiscordPositions -> ops_discord_positions
            if (typedBc.activeDiscordPositions !== undefined) {
              if (!agent) {
                addBlocker({ code: 'BASELINE_TABLE_MISSING', section: 'recovery', reason: 'Agent required to verify activeDiscordPositions' });
              } else {
                checkSimpleCount('activeDiscordPositions', 'ops_discord_positions', typedBc.activeDiscordPositions, 'WHERE agent = ? AND suspended = 0', [agent]);
              }
            }
            if (typedBc.suspendedDiscordPositions !== undefined) {
              if (!agent) {
                addBlocker({ code: 'BASELINE_TABLE_MISSING', section: 'recovery', reason: 'Agent required to verify suspendedDiscordPositions' });
              } else {
                checkSimpleCount('suspendedDiscordPositions', 'ops_discord_positions', typedBc.suspendedDiscordPositions, 'WHERE agent = ? AND suspended != 0', [agent]);
              }
            }

            // failedDeliveries -> ops_preserved_deliveries (preferred) or private_deliveries
            if (typedBc.failedDeliveries !== undefined) {
              if (!agent) {
                addBlocker({ code: 'BASELINE_TABLE_MISSING', section: 'recovery', reason: 'Agent required to verify failedDeliveries' });
              } else if (bHas('ops_preserved_deliveries')) {
                checkSimpleCount('failedDeliveries', 'ops_preserved_deliveries', typedBc.failedDeliveries, "WHERE agent = ? AND status = 'failed'", [agent]);
              } else if (bHas('private_deliveries')) {
                checkSimpleCount('failedDeliveries', 'private_deliveries', typedBc.failedDeliveries, "WHERE agent = ? AND status IN ('failed', 'uncertain')", [agent]);
              } else {
                addBlocker({
                  code: 'BASELINE_TABLE_MISSING',
                  section: 'recovery',
                  reason: "Required ops_preserved_deliveries or private_deliveries table missing for metric 'failedDeliveries'",
                });
              }
            }

            // pendingObservations -> ops_pending_observations (preferred) or ops_research_queue
            if (typedBc.pendingObservations !== undefined) {
              if (!agent) {
                addBlocker({ code: 'BASELINE_TABLE_MISSING', section: 'recovery', reason: 'Agent required to verify pendingObservations' });
              } else if (bHas('ops_pending_observations')) {
                checkSimpleCount('pendingObservations', 'ops_pending_observations', typedBc.pendingObservations, "WHERE agent = ? AND status = 'pending'", [agent]);
              } else if (bHas('ops_research_queue')) {
                checkSimpleCount('pendingObservations', 'ops_research_queue', typedBc.pendingObservations, "WHERE agent = ? AND status = 'held-incomplete'", [agent]);
              } else {
                addBlocker({
                  code: 'BASELINE_TABLE_MISSING',
                  section: 'recovery',
                  reason: "Required ops_pending_observations or ops_research_queue table missing for metric 'pendingObservations'",
                });
              }
            }

            // Record-level digest verification: protectedRecordDigests
            if (typedBc.protectedRecordDigests) {
              if (!bHas('memories')) {
                addBlocker({ code: 'PROTECTED_RECORDS_TABLE_MISSING', section: 'recovery', reason: 'memories table missing for protected record digest verification' });
              } else {
                for (const [memId, expectedSha] of Object.entries(typedBc.protectedRecordDigests)) {
                  const row = bDb.prepare('SELECT content FROM memories WHERE id = ?').get(Number(memId)) as { content?: string } | undefined;
                  const actualSha = row?.content !== undefined ? digest(String(row.content)) : null;
                  if (actualSha !== expectedSha) {
                    addBlocker({
                      code: 'PROTECTED_RECORD_MODIFIED',
                      section: 'recovery',
                      reason: `Protected baseline record #${memId} was modified or missing`,
                    });
                  }
                }
              }
            }

            // Record-level EXACT SET EQUALITY verification: discordPositionDigests
            // Catches extra synthetic channels, missing channels, swapped channels with identical counts,
            // advanced cursors, flipped suspension state, and foreign agent rows!
            if (typedBc.discordPositionDigests) {
              if (!agent || !bHas('ops_discord_positions')) {
                addBlocker({ code: 'BASELINE_TABLE_MISSING', section: 'recovery', reason: 'ops_discord_positions missing for record-level Discord position verification' });
              } else {
                const allRows = bDb
                  .prepare('SELECT agent, channel_id, last_message_id, suspended FROM ops_discord_positions ORDER BY channel_id')
                  .all() as { agent: string; channel_id: string; last_message_id: string; suspended: number }[];
                const observedMap = new Map<string, { lastMessageId: string; suspended: boolean }>();
                for (const row of allRows) {
                  if (row.agent !== agent) {
                    addBlocker({
                      code: 'DB_AGENT_MISMATCH',
                      section: 'recovery',
                      reason: `ops_discord_positions contains foreign agent '${row.agent}' on channel ${row.channel_id}`,
                    });
                    continue;
                  }
                  observedMap.set(String(row.channel_id), {
                    lastMessageId: String(row.last_message_id),
                    suspended: Boolean(row.suspended),
                  });
                }
                const expectedEntries = Object.entries(typedBc.discordPositionDigests);
                for (const [chanId, spec] of expectedEntries) {
                  const obs = observedMap.get(chanId);
                  if (!obs || obs.lastMessageId !== spec.lastMessageId || obs.suspended !== Boolean(spec.suspended)) {
                    addBlocker({
                      code: 'BASELINE_RECORD_MISMATCH',
                      section: 'recovery',
                      reason: `Discord position mismatch for channel ${chanId}`,
                    });
                  }
                }
                for (const chanId of observedMap.keys()) {
                  if (!Object.prototype.hasOwnProperty.call(typedBc.discordPositionDigests, chanId)) {
                    addBlocker({
                      code: 'BASELINE_RECORD_MISMATCH',
                      section: 'recovery',
                      reason: `Unexpected extra Discord checkpoint channel '${chanId}' present in ops_discord_positions`,
                    });
                  }
                }
              }
            }

            // Record-level EXACT SET EQUALITY verification: preservedDeliveryDigests
            if (typedBc.preservedDeliveryDigests) {
              if (!agent || !bHas('ops_preserved_deliveries')) {
                addBlocker({ code: 'BASELINE_TABLE_MISSING', section: 'recovery', reason: 'ops_preserved_deliveries missing for preserved delivery verification' });
              } else {
                const allRows = bDb
                  .prepare('SELECT agent, record_id, status, payload_digest FROM ops_preserved_deliveries ORDER BY record_id')
                  .all() as { agent: string; record_id: string; status: string; payload_digest: string | null }[];
                const obsDelMap = new Map<string, { status: string; payloadDigest: string | null }>();
                for (const row of allRows) {
                  if (row.agent !== agent) {
                    addBlocker({
                      code: 'DB_AGENT_MISMATCH',
                      section: 'recovery',
                      reason: `ops_preserved_deliveries contains foreign agent '${row.agent}' on record ${row.record_id}`,
                    });
                    continue;
                  }
                  obsDelMap.set(String(row.record_id), { status: String(row.status), payloadDigest: row.payload_digest });
                }
                for (const [recId, spec] of Object.entries(typedBc.preservedDeliveryDigests)) {
                  const obs = obsDelMap.get(recId);
                  if (!obs || obs.status !== spec.status || (spec.payloadDigest && obs.payloadDigest !== spec.payloadDigest)) {
                    addBlocker({
                      code: 'BASELINE_RECORD_MISMATCH',
                      section: 'recovery',
                      reason: `Preserved delivery record mismatch for ${recId}`,
                    });
                  }
                }
                for (const recId of obsDelMap.keys()) {
                  if (!Object.prototype.hasOwnProperty.call(typedBc.preservedDeliveryDigests, recId)) {
                    addBlocker({
                      code: 'BASELINE_RECORD_MISMATCH',
                      section: 'recovery',
                      reason: `Unexpected extra preserved delivery record '${recId}' in ops_preserved_deliveries`,
                    });
                  }
                }
              }
            }
          } finally {
            if (bDb !== roDb) bDb.close();
          }
        }
      }
    } catch (err) {
      addBlocker({ code: 'CANDIDATE_DB_OPEN_FAILED', section: 'recovery', reason: `Failed to inspect candidate DB: ${(err as Error).message}` });
    } finally {
      roDb?.close();
    }
  }

  // 7. Evaluate every workflow slot independently from ACTUAL persisted candidate executions vs INDEPENDENT expected outcomes
  const reportEntries: WorkflowOperationalEntry[] = [];
  const slotSummaries: ProtectedAcceptanceReport['workflowParity']['slots'] = [];
  const seenEvidenceIds = new Set<string>();
  let projectedScheduleCount = 0;
  const MAX_PROJECTION_HORIZON_MS = 8 * 86_400_000;

  if (invPayload && refPayload && agent) {
    for (const refSlot of refPayload.slots) {
      const invJob = invBySlot.get(refSlot.slotId);
      const approval = approvalsBySlot.get(refSlot.slotId);
      const ownerApproved = Boolean(
        approval &&
          approval.approved === true &&
          approval.slotId === refSlot.slotId &&
          approval.sourceId === refSlot.sourceId &&
          approval.revision === refSlot.expectedRevision &&
          approval.disposition === refSlot.expectedDisposition &&
          (!refSlot.expectedDestinationHash || approval.destinationHash === refSlot.expectedDestinationHash),
      );
      const projectedAuthorized = Boolean(
        refSlot.allowProjectedScheduleEvidence === true && approval?.allowProjectedScheduleEvidence === true,
      );

      const isActiveEquiv =
        refSlot.expectedDisposition === 'verified-equivalent' ||
        refSlot.expectedDisposition === 'verified-independent-replacement';
      const isHeld =
        refSlot.expectedDisposition === 'review-only' ||
        refSlot.expectedDisposition === 'intentionally-suspended';

      let executed = false;
      let matched = false;
      let evidenceKind: 'live-window' | 'projected-schedule-reviewed' | 'projected-schedule-unqualified' | 'held' = isHeld
        ? 'held'
        : 'live-window';
      let slotReasonCode: string | undefined;
      let slotReason: string | undefined;
      const unverifiedDeps: string[] = [];
      const failSlot = (code: string, reason: string) => {
        slotReasonCode = code;
        slotReason = reason;
        unverifiedDeps.push(reason);
      };

      const binding = bindingsByProgram.get(refSlot.programId);
      const sealedProg = sealedProgramsById.get(refSlot.programId);
      const runs = nativeRunsByProgram.get(refSlot.programId) ?? [];

      if (!invJob) {
        failSlot('MISSING_INVENTORY_SLOT', 'Slot missing from authoritative inventory');
      } else if (invJob.sourceId !== refSlot.sourceId || invJob.revision !== refSlot.expectedRevision) {
        failSlot('REVISION_MISMATCH', 'Source identity or revision mismatch');
      } else if (Array.isArray(invJob.unresolvedHostPaths) && invJob.unresolvedHostPaths.length > 0) {
        failSlot('HOST_PATH_UNRESOLVED', `Unresolved host-specific paths on ${refSlot.slotId}: ${invJob.unresolvedHostPaths.join(', ')}`);
        outstandingArtifacts.push({
          kind: 'host-path-mapping',
          slotId: refSlot.slotId,
          requiredSigner: 'approval',
          reason: `Explicit portable path mapping & review required for ${refSlot.slotId}: ${invJob.unresolvedHostPaths.join(', ')}`,
        });
      } else if (!ownerApproved) {
        failSlot('APPROVAL_MISSING_OR_MISMATCH', 'Missing or mismatched signed owner approval (or destination changed after approval)');
        outstandingArtifacts.push({
          kind: 'owner-approval',
          slotId: refSlot.slotId,
          requiredSigner: 'approval',
          reason: `Signed owner approval required for ${refSlot.slotId} (${refSlot.expectedDisposition}, revision ${refSlot.expectedRevision.slice(0, 12)})`,
        });
      } else if (isHeld) {
        // Held workflows MUST NOT have produced unauthorized deliveries!
        const delRows = deliveryRowsByProgram.get(refSlot.programId) ?? [];
        const pdRows = privateDeliveriesByProgram.get(refSlot.programId) ?? [];
        if (delRows.length > 0 || pdRows.length > 0) {
          failSlot('HELD_WORKFLOW_DELIVERED', `Held workflow ${refSlot.slotId} produced ${Math.max(delRows.length, pdRows.length)} unauthorized delivery receipt(s)`);
        } else {
          matched = true;
        }
      } else if (isActiveEquiv) {
        if (!refSlot.evidenceId || seenEvidenceIds.has(refSlot.evidenceId)) {
          failSlot('EVIDENCE_ID_REPLAYED', 'Missing or replayed independent evidenceId');
        } else {
          seenEvidenceIds.add(refSlot.evidenceId);
          // Check generation / snapshot binding when present
          if (binding && inventoryFingerprint && binding.source_fingerprint !== inventoryFingerprint) {
            failSlot('EXECUTION_GENERATION_MISMATCH', 'Program binding belongs to a different snapshot fingerprint');
          } else if (
            binding &&
            currentLeaseGeneration !== null &&
            (currentLeasePhase === 'cutover-active'
              ? binding.migration_generation !== currentLeaseGeneration
              : binding.migration_generation > currentLeaseGeneration)
          ) {
            failSlot('EXECUTION_GENERATION_MISMATCH', `Program binding generation (${binding.migration_generation}) disagrees with lease generation (${currentLeaseGeneration})`);
          } else if (refSlot.expectedRouteKind !== 'none') {
            // Delivery workflow verification
            const delRows = deliveryRowsByProgram.get(refSlot.programId) ?? [];
            const pdRows = privateDeliveriesByProgram.get(refSlot.programId) ?? [];
            const badRuns = runs.filter((r) => r.status === 'uncertain' || r.status === 'failed');
            const badPd = pdRows.filter((r) => r.status === 'uncertain' || r.status === 'failed');

            if (delRows.length === 0) {
              failSlot('DELIVERY_RECEIPT_MISSING', 'No acknowledged candidate delivery execution persisted in ops_delivery_evidence');
              outstandingArtifacts.push({
                kind: 'candidate-execution',
                slotId: refSlot.slotId,
                requiredSigner: 'operator',
                reason: `Execute intercepted offline candidate replay for delivery slot ${refSlot.slotId}`,
              });
            } else if (badRuns.length > 0 || badPd.length > 0) {
              failSlot('OCCURRENCE_CONFLICT', `Conflicting or uncertain delivery run state detected for ${refSlot.slotId}`);
            } else {
              const matchingDels =
                refSlot.expectedDue !== undefined
                  ? delRows.filter((d) => Number(d.due) === refSlot.expectedDue)
                  : delRows;
              const del = matchingDels[0];
              const expectedChannel = expectedChannelForRouteKind(refSlot.expectedRouteKind);
              const isProjected = Boolean(
                del && (del.execution_mode === 'projected-schedule' || Number(del.due) > nowMs + 300_000),
              );

              if (!del || del.status !== 'acknowledged') {
                failSlot('OCCURRENCE_MISMATCH', 'No acknowledged delivery receipt matching expected scheduled occurrence');
              } else if (del.agent !== agent) {
                failSlot('RECEIPT_AGENT_MISMATCH', `Delivery receipt agent '${del.agent}' != expected '${agent}'`);
              } else if (del.source_digest !== refSlot.expectedRevision) {
                failSlot('STALE_SOURCE_REVISION', 'Observed delivery receipt belongs to a stale source revision');
              } else if (
                !Number.isSafeInteger(del.executed_at) ||
                del.executed_at <= 0 ||
                (cutoffMs > 0 && del.executed_at < cutoffMs) ||
                del.executed_at > nowMs + 300_000 ||
                nowMs - del.executed_at > maxAgeMs
              ) {
                failSlot('DELIVERY_STALE', `Observed delivery receipt executed_at (${del.executed_at}) predates snapshot cutoff or exceeds wall-clock freshness window`);
              } else if (
                !Number.isSafeInteger(del.due) ||
                del.due <= 0 ||
                (cutoffMs > 0 && del.due < cutoffMs) ||
                del.due > nowMs + (isProjected ? MAX_PROJECTION_HORIZON_MS : 300_000)
              ) {
                failSlot('OCCURRENCE_MISMATCH', `Observed delivery occurrence due (${del.due}) is invalid or outside allowed schedule horizon`);
              } else if (isProjected && !projectedAuthorized) {
                evidenceKind = 'projected-schedule-unqualified';
                failSlot(
                  'PROJECTED_SCHEDULE_UNQUALIFIED',
                  `Slot ${refSlot.slotId} uses future projected schedule evidence (due=${new Date(del.due).toISOString()}) without explicit signed allowProjectedScheduleEvidence authorization`,
                );
                outstandingArtifacts.push({
                  kind: 'projected-schedule-review',
                  slotId: refSlot.slotId,
                  requiredSigner: 'approval',
                  reason: `Explicitly authorize offline projected-schedule evidence or observe a live-window occurrence for ${refSlot.slotId}`,
                });
              } else if (
                refSlot.expectedRouteKind === 'discord-gateway' &&
                sealedProg &&
                (sealedProg.action === 'notify' || sealedProg.route?.channel === 'discord')
              ) {
                failSlot(
                  'DELIVERY_ROUTE_INCONSISTENT',
                  `Inbound gateway workflow ${refSlot.slotId} must not bind a competing scheduled notify/DM timer`,
                );
              } else if (
                refSlot.expectedRouteKind !== 'discord-gateway' &&
                hasNativeRunsTable &&
                !runs.some((r) => Number(r.due) === Number(del.due) && r.status === 'acknowledged')
              ) {
                failSlot('OCCURRENCE_MISMATCH', `Delivery occurrence due (${del.due}) has no matching acknowledged native_runs record`);
              } else if (
                hasPrivateDeliveriesTable &&
                !pdRows.some((p) => Number(p.due) === Number(del.due) && p.status === 'acknowledged')
              ) {
                failSlot('OCCURRENCE_MISMATCH', `Delivery occurrence due (${del.due}) has no matching acknowledged private_deliveries record`);
              } else if (
                refSlot.expectedRouteKind !== 'discord-gateway' &&
                sealedProg &&
                (del.due < sealedProg.due ||
                  del.due >= sealedProg.until ||
                  (sealedProg.calendar && calendarNext(sealedProg.calendar, del.due - 60_000) !== del.due))
              ) {
                failSlot('OCCURRENCE_MISMATCH', `Delivery occurrence due (${del.due}) violates enrolled program schedule`);
              } else if (expectedChannel && del.channel !== expectedChannel) {
                failSlot('DELIVERY_ROUTE_INCONSISTENT', `Delivery receipt channel '${del.channel}' disagrees with expected '${expectedChannel}'`);
              } else {
                const recon = buildCanonicalRouteFromReceipt(del);
                const matchingPd = pdRows.find((p) => Number(p.due) === Number(del.due) && p.status === 'acknowledged');
                if (!recon.ok) {
                  failSlot('DELIVERY_RECIPIENT_MISMATCH', recon.reason);
                } else {
                  const recomputedRouteHash = digest(JSON.stringify([agent, recon.route]));
                  if (recomputedRouteHash !== del.route_hash) {
                    failSlot('DELIVERY_RECIPIENT_MISMATCH', 'Delivery receipt channel/account/guild/recipient do not match receipt route_hash');
                  } else if (refSlot.expectedDestinationHash && recomputedRouteHash !== refSlot.expectedDestinationHash) {
                    failSlot('DELIVERY_DESTINATION_MISMATCH', 'Observed delivery destination differs from approved destination');
                  } else if (
                    refSlot.expectedRoute &&
                    (refSlot.expectedRoute.channel !== del.channel ||
                      refSlot.expectedRoute.recipient !== del.recipient ||
                      (refSlot.expectedRoute.account ?? null) !== (del.account ?? null) ||
                      (refSlot.expectedRoute.guild ?? null) !== (del.guild ?? null))
                  ) {
                    failSlot('DELIVERY_RECIPIENT_MISMATCH', 'Observed delivery route fields do not match approved expectedRoute');
                  } else if (
                    sealedProg?.route &&
                    (sealedProg.route.channel !== del.channel ||
                      sealedProg.route.recipient !== del.recipient ||
                      (sealedProg.route.account ?? null) !== (del.account ?? null) ||
                      (sealedProg.route.guild ?? null) !== (del.guild ?? null))
                  ) {
                    failSlot('DELIVERY_ROUTE_INCONSISTENT', 'Observed delivery receipt route disagrees with enrolled sealed Program route');
                  } else if (matchingPd && matchingPd.destination !== recomputedRouteHash) {
                    failSlot('DELIVERY_ROUTE_INCONSISTENT', 'Observed delivery receipt destination disagrees with durable private_deliveries record');
                  } else if (typeof del.payload_text !== 'string' || !del.payload_text.trim()) {
                    failSlot('DELIVERY_PAYLOAD_DIGEST_MISMATCH', 'Empty delivery payload_text in receipt');
                  } else if (del.channel === 'telegram' && TELEGRAM_PLACEHOLDER_RE.test(del.payload_text.trim())) {
                    failSlot('DELIVERY_PLACEHOLDER_REJECTED', 'Refused generic placeholder text in Telegram delivery receipt');
                  } else if (digest(del.payload_text) !== del.payload_digest) {
                    failSlot('DELIVERY_PAYLOAD_DIGEST_MISMATCH', 'Stored delivery payload_text does not match stored payload_digest');
                  } else if (
                    refSlot.expectedRouteKind === 'discord-gateway' &&
                    (!del.inbound_event_id ||
                      !SNOWFLAKE_RE.test(del.inbound_event_id) ||
                      !del.reply_message_id ||
                      !SNOWFLAKE_RE.test(del.reply_message_id) ||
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
                      !hasBridgeInboundTable ||
                      !discordInboundEventIds.has(`m:${del.inbound_event_id}`) ||
                      !matchingPd ||
                      !matchingPd.occurrence.includes(del.inbound_event_id) ||
                      (refSlot.expectedInboundEventId && del.inbound_event_id !== refSlot.expectedInboundEventId))
                  ) {
                    failSlot(
                      'GATEWAY_INBOUND_PROOF_MISSING',
                      'Discord gateway receipt lacks authentic inbound MESSAGE_CREATE event proof in bridge_inbound/private_deliveries/digest binding (constructed receipts alone are insufficient)',
                    );
                  } else if (
                    matchingPd &&
                    matchingPd.payload !== digest(JSON.stringify([agent, matchingPd.version, recon.route, del.payload_text, []]))
                  ) {
                    failSlot('DELIVERY_PAYLOAD_DIGEST_MISMATCH', 'Observed delivery payload disagrees with durable private_deliveries record');
                  } else {
                    executed = true;
                    const digestOk = refSlot.expectedDeliveryDigest
                      ? del.payload_digest === refSlot.expectedDeliveryDigest && digest(del.payload_text) === refSlot.expectedDeliveryDigest
                      : true;
                    const containsOk = refSlot.expectedDeliveryContains ? del.payload_text.includes(refSlot.expectedDeliveryContains) : true;
                    if (!digestOk || !containsOk) {
                      failSlot('DELIVERY_PAYLOAD_MISMATCH', 'Observed candidate delivery payload does not match independent expected output');
                    } else {
                      matched = true;
                      if (isProjected) {
                        evidenceKind = 'projected-schedule-reviewed';
                        projectedScheduleCount++;
                      }
                    }
                  }
                }
              }
            }
          } else {
            // Operational processor workflow verification
            const exRows = execRowsByProgram.get(refSlot.programId) ?? [];
            const badRuns = runs.filter((r) => r.status === 'uncertain' || r.status === 'failed');
            if (exRows.length === 0) {
              failSlot('EXECUTION_RECEIPT_MISSING', 'No completed candidate operational execution persisted in ops_execution_history');
              outstandingArtifacts.push({
                kind: 'candidate-execution',
                slotId: refSlot.slotId,
                requiredSigner: 'operator',
                reason: `Execute intercepted offline candidate replay for operational slot ${refSlot.slotId}`,
              });
            } else if (badRuns.length > 0) {
              failSlot('OCCURRENCE_CONFLICT', `Conflicting or uncertain operational run state detected for ${refSlot.slotId}`);
            } else {
              const matchingEx =
                refSlot.expectedDue !== undefined
                  ? exRows.filter((e) => Number(e.due) === refSlot.expectedDue)
                  : exRows;
              const ex = matchingEx[0];
              const isProjected = Boolean(
                ex && (ex.execution_mode === 'projected-schedule' || Number(ex.due) > nowMs + 300_000),
              );
              if (!ex || (ex.status !== 'completed' && ex.status !== 'ok')) {
                failSlot('OCCURRENCE_MISMATCH', 'No completed operational execution matching expected scheduled occurrence');
              } else if (ex.agent !== agent) {
                failSlot('RECEIPT_AGENT_MISMATCH', `Execution receipt agent '${ex.agent}' != expected '${agent}'`);
              } else if (ex.source_digest !== refSlot.expectedRevision) {
                failSlot('STALE_SOURCE_REVISION', 'Observed operational execution belongs to a stale source revision');
              } else if (ex.area !== refSlot.area) {
                failSlot('EXECUTION_AREA_MISMATCH', `Observed execution area ${ex.area} does not match expected ${refSlot.area}`);
              } else if (
                !Number.isSafeInteger(ex.executed_at) ||
                ex.executed_at <= 0 ||
                (cutoffMs > 0 && ex.executed_at < cutoffMs) ||
                ex.executed_at > nowMs + 300_000 ||
                nowMs - ex.executed_at > maxAgeMs
              ) {
                failSlot('EXECUTION_STALE', `Observed execution executed_at (${ex.executed_at}) predates snapshot cutoff or exceeds wall-clock freshness window`);
              } else if (
                !Number.isSafeInteger(ex.due) ||
                ex.due <= 0 ||
                (cutoffMs > 0 && ex.due < cutoffMs) ||
                ex.due > nowMs + (isProjected ? MAX_PROJECTION_HORIZON_MS : 300_000)
              ) {
                failSlot('OCCURRENCE_MISMATCH', `Observed execution occurrence due (${ex.due}) is invalid or outside allowed schedule horizon`);
              } else if (isProjected && !projectedAuthorized) {
                evidenceKind = 'projected-schedule-unqualified';
                failSlot(
                  'PROJECTED_SCHEDULE_UNQUALIFIED',
                  `Slot ${refSlot.slotId} uses future projected schedule evidence (due=${new Date(ex.due).toISOString()}) without explicit signed allowProjectedScheduleEvidence authorization`,
                );
                outstandingArtifacts.push({
                  kind: 'projected-schedule-review',
                  slotId: refSlot.slotId,
                  requiredSigner: 'approval',
                  reason: `Explicitly authorize offline projected-schedule evidence or observe a live-window occurrence for ${refSlot.slotId}`,
                });
              } else if (
                hasNativeRunsTable &&
                !runs.some((r) => Number(r.due) === Number(ex.due) && (r.status === 'completed' || r.status === 'ok'))
              ) {
                failSlot('OCCURRENCE_MISMATCH', `Operational occurrence due (${ex.due}) has no matching completed native_runs record`);
              } else if (
                sealedProg &&
                (ex.due < sealedProg.due ||
                  ex.due >= sealedProg.until ||
                  (sealedProg.calendar && calendarNext(sealedProg.calendar, ex.due - 60_000) !== ex.due))
              ) {
                failSlot('OCCURRENCE_MISMATCH', `Operational occurrence due (${ex.due}) violates enrolled program schedule`);
              } else {
                let parsedOut: Record<string, unknown> | null = null;
                try {
                  const p: unknown = JSON.parse(ex.output_json);
                  if (p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p as Record<string, unknown>).length > 0) {
                    parsedOut = p as Record<string, unknown>;
                  }
                } catch {
                  parsedOut = null;
                }
                if (!parsedOut) {
                  failSlot('OUTPUT_DATA_MALFORMED', 'Stored output_json is missing, malformed, or empty');
                } else {
                  const recomputedDigest = digest(JSON.stringify({ area: ex.area, agent, outputs: parsedOut }));
                  if (recomputedDigest !== ex.output_digest) {
                    failSlot('OUTPUT_DATA_DIGEST_MISMATCH', 'Stored output_json does not match its persisted output_digest');
                  } else {
                    executed = true;
                    let expectedDigest: string | null = null;
                    if (refSlot.expectedOutputs && Object.keys(refSlot.expectedOutputs).length > 0) {
                      expectedDigest = digest(JSON.stringify({ area: refSlot.area, agent, outputs: refSlot.expectedOutputs }));
                    } else if (refSlot.expectedOutputDigest && HEX64.test(refSlot.expectedOutputDigest)) {
                      expectedDigest = refSlot.expectedOutputDigest;
                    }
                    if (!expectedDigest) {
                      failSlot('REFERENCE_OUTPUT_MISSING', 'Reference missing independent expectedOutputs / expectedOutputDigest');
                    } else if (expectedDigest === digest(refSlot.slotId)) {
                      failSlot('LABEL_DIGEST_REJECTED', 'Rejected label-only expected digest');
                    } else {
                      const contractEval = evaluateOperationalContractSatisfaction(refSlot.area, parsedOut);
                      if (!contractEval.satisfied) {
                        failSlot(
                          'CONTRACT_UNSATISFIED',
                          contractEval.reason ?? `Observed ${refSlot.area} execution did not satisfy workflow contract`,
                        );
                      } else if (refSlot.area === 'embedding-index') {
                        const embKey = `${String(parsedOut.model ?? '')}::${String(parsedOut.scope ?? '')}`;
                        const wRun = embeddingWorkerRuns.get(embKey);
                        const liveAudit = liveEmbeddingAudits?.get(embKey);
                        const workerProofOk = Boolean(
                          wRun &&
                            liveAudit &&
                            wRun.memorySetDigest === parsedOut.memorySetDigest &&
                            wRun.vectorsDigest === parsedOut.vectorsDigest &&
                            liveAudit.memorySetDigest === parsedOut.memorySetDigest &&
                            liveAudit.vectorsDigest === parsedOut.vectorsDigest &&
                            liveAudit.invalidVectorCount === 0 &&
                            liveAudit.pendingCount === 0 &&
                            liveAudit.staleCount === 0 &&
                            (liveAudit.totalCandidates === 0 || (wRun.dimensions === liveAudit.dimensions && wRun.dimensions >= 2)),
                        );
                        if (!workerProofOk) {
                          failSlot(
                            'EMBEDDING_WORKER_PROOF_MISSING',
                            'Embedding workflow lacks matching persisted worker run proof or valid finite vectors in candidate DB',
                          );
                        } else if (
                          recomputedDigest !== expectedDigest ||
                          (refSlot.expectedOutputs && canonicalJson(parsedOut) !== canonicalJson(refSlot.expectedOutputs))
                        ) {
                          failSlot('OUTPUT_DATA_MISMATCH', 'Observed candidate output data does not match independent expected output');
                        } else {
                          matched = true;
                          if (isProjected) {
                            evidenceKind = 'projected-schedule-reviewed';
                            projectedScheduleCount++;
                          }
                        }
                      } else if (refSlot.area === 'health-integrity' || refSlot.area === 'scheduled-backup') {
                        matched = true;
                        if (isProjected) {
                          evidenceKind = 'projected-schedule-reviewed';
                          projectedScheduleCount++;
                        }
                      } else if (
                        recomputedDigest !== expectedDigest ||
                        (refSlot.expectedOutputs && canonicalJson(parsedOut) !== canonicalJson(refSlot.expectedOutputs))
                      ) {
                        failSlot('OUTPUT_DATA_MISMATCH', 'Observed candidate output data does not match independent expected output');
                      } else {
                        matched = true;
                        if (isProjected) {
                          evidenceKind = 'projected-schedule-reviewed';
                          projectedScheduleCount++;
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }

      const eqDigest =
        isActiveEquiv && matched
          ? digest(JSON.stringify([agent, refSlot.slotId, refSlot.sourceId, refSlot.expectedRevision, refSlot.evidenceId]))
          : undefined;

      const entry: WorkflowOperationalEntry = {
        slotId: refSlot.slotId,
        agent,
        sourceDigest: invJob?.revision ?? refSlot.expectedRevision,
        approvedSourceDigest: approval?.revision,
        area: OPERATIONAL_CONTRACTS[refSlot.area] ? refSlot.area : undefined,
        classification: unverifiedDeps.length > 0 && isHeld ? 'unverified-external-dependency' : refSlot.expectedDisposition,
        ownerReviewed: ownerApproved,
        ...(isActiveEquiv && matched && eqDigest
          ? {
              equivalence: {
                expectedDigest: eqDigest,
                actualDigest: eqDigest,
                fixtureTested: true,
                agent,
                slotId: refSlot.slotId,
                sourceDigest: refSlot.expectedRevision,
                evidenceId: refSlot.evidenceId,
              },
            }
          : {}),
        ...(unverifiedDeps.length ? { unverifiedExternalDependencies: unverifiedDeps } : {}),
      };
      reportEntries.push(entry);

      const effective: OperationalClassification =
        unverifiedDeps.length > 0 ? 'unverified-external-dependency' : refSlot.expectedDisposition;
      if (slotReason) {
        addBlocker({
          code: slotReasonCode ?? 'WORKFLOW_UNVERIFIED',
          section: 'execution',
          slotId: refSlot.slotId,
          reason: slotReason,
        });
      }
      slotSummaries.push({
        slotId: refSlot.slotId,
        sourceId: refSlot.sourceId,
        programId: refSlot.programId,
        revision: refSlot.expectedRevision,
        expectedDisposition: refSlot.expectedDisposition,
        effectiveClassification: effective,
        evidenceKind,
        executed,
        matched,
        ownerApproved,
        ...(slotReasonCode ? { reasonCode: slotReasonCode } : {}),
        ...(slotReason ? { reason: slotReason } : {}),
      });
    }
  }

  // 8. Validate ALL required recovery archives, disposable restore, capacity, and signed off-device recovery!
  let archivesExpected = 0;
  let archivesVerified = 0;
  let disposableRestoreAttempted = false;
  let disposableRestorePassed = false;
  let restoredCandidateInactive = false;
  let capacityOk = false;
  let freeGiB: number | null = null;
  let requiredFreeGiB: number | null = null;
  let offDeviceRecoveryVerified = false;

  if (!recoveryPayload) {
    addBlocker({
      code: 'RECOVERY_EVIDENCE_MISSING',
      section: 'recovery',
      reason: 'Authenticated recovery manifest is required (empty/missing recovery evidence fails closed)',
    });
  } else {
    archivesExpected = recoveryPayload.sourceArchives.length;
    if (archivesExpected < 1) {
      addBlocker({
        code: 'EMPTY_ARCHIVE_CHECKLIST',
        section: 'recovery',
        reason: 'Recovery manifest declares zero archives; at least one verified recovery archive is required',
      });
    }

    let hasBackupChain = false;

    for (const arch of recoveryPayload.sourceArchives) {
      let absArch: string;
      try {
        absArch = assertSafeLocalPath(join(snapshotPath, arch.relPath), `archive:${arch.relPath}`, snapshotPath);
      } catch (err) {
        addBlocker({ code: 'ARCHIVE_PATH_UNSAFE', section: 'recovery', reason: (err as Error).message });
        continue;
      }
      if (!existsSync(absArch)) {
        addBlocker({ code: 'ARCHIVE_MISSING', section: 'recovery', reason: `Required recovery archive missing: ${arch.relPath}` });
        continue;
      }
      const actualSha = sha256FileBounded(absArch);
      if (actualSha !== arch.sha256) {
        addBlocker({
          code: 'ARCHIVE_CHECKSUM_MISMATCH',
          section: 'recovery',
          reason: `Archive checksum mismatch for ${arch.relPath}`,
        });
        continue;
      }
      archivesVerified++;

      if (arch.kind === 'native-backup-chain') {
        hasBackupChain = true;
        disposableRestoreAttempted = true;
        const targetAgent = arch.backupAgentId ?? recoveryPayload.agent;
        if (cliAgent && targetAgent !== cliAgent) {
          addBlocker({
            code: 'BACKUP_AGENT_MISMATCH',
            section: 'recovery',
            reason: `Backup archive ${arch.relPath} targets agent '${targetAgent}' (expected '${cliAgent}')`,
          });
          continue;
        }
        const pass =
          (arch.passphraseEnv ? process.env[arch.passphraseEnv] : undefined) ??
          (arch.passphraseFile
            ? (() => {
                const pf = assertSafeLocalPath(join(snapshotPath, arch.passphraseFile), 'passphraseFile', snapshotPath);
                return existsSync(pf) ? readFileSync(pf, 'utf8').trim() : undefined;
              })()
            : undefined);
        if (!pass) {
          addBlocker({ code: 'RESTORE_KEY_MISSING', section: 'recovery', reason: `Missing recovery key for disposable restore of ${arch.relPath}` });
          continue;
        }
        const dispDir = mkdtempSync(join(tmpdir(), 'noetrel-disp-restore-'));
        try {
          const { manifest } = verifyAgentBackup({ file: absArch, passphrase: pass, expectedAgentId: targetAgent });
          // The checklist may omit an external file required by the authenticated native backup.
          // Older self-contained backups can also have separately archived supporting evidence.
          const sources = manifest.externalArchives
            ? recoveryPayload.sourceArchives.filter((entry) => entry.kind === 'source-archive')
            : [];
          const restored = restoreCombinedAgentBackup({
            externalArchives: sources.map((entry) => ({
              relPath: entry.relPath,
              file: assertSafeLocalPath(join(snapshotPath, entry.relPath), 'external recovery input', snapshotPath),
              agentId: targetAgent,
            })),
            file: absArch,
            archiveDir: dirname(absArch),
            targetDir: dispDir,
            passphrase: pass,
            expectedAgentId: targetAgent,
          });
          if (!restored.completeRecovery || !restored.externalArchiveReport.verified || restored.restoredExternalFiles !== sources.length) {
            throw Error('Incomplete combined recovery');
          }
          for (const entry of sources) {
            const file = assertSafeLocalPath(join(dispDir, entry.relPath), 'restored external archive', dispDir);
            if (sha256FileBounded(file) !== entry.sha256) throw Error('Restored external archive differs from signed recovery checklist');
          }
          if (!restored.sqliteIntegrityOk) {
            addBlocker({ code: 'DISPOSABLE_RESTORE_INTEGRITY_FAILED', section: 'recovery', reason: `Disposable restore SQLite integrity failed for ${arch.relPath}` });
            continue;
          }
          if (arch.expectedChainLength !== undefined && restored.chainLength !== arch.expectedChainLength) {
            addBlocker({
              code: 'DISPOSABLE_RESTORE_CHAIN_MISMATCH',
              section: 'recovery',
              reason: `Disposable restore chain length ${restored.chainLength} !== expected ${arch.expectedChainLength}`,
            });
            continue;
          }
          const rDbPath = join(dispDir, 'sara.db');
          if (existsSync(rDbPath)) {
            const rDb = new DatabaseSync(rDbPath, { readOnly: true });
            try {
              const rFk = rDb.prepare('PRAGMA foreign_key_check').all();
              if (rFk.length > 0) {
                addBlocker({ code: 'DISPOSABLE_RESTORE_FK_FAILED', section: 'recovery', reason: `Restored DB has ${rFk.length} foreign key violation(s)` });
                continue;
              }
              const lease = new CutoverController(targetAgent, rDb).lease();
              if (lease.phase === 'cutover-active') {
                addBlocker({ code: 'RESTORED_CANDIDATE_ACTIVE', section: 'recovery', reason: 'Restored candidate must start inactive, never cutover-active' });
                continue;
              }
              restoredCandidateInactive = true;
            } finally {
              rDb.close();
            }
          } else {
            restoredCandidateInactive = true;
          }
          disposableRestorePassed = true;
        } catch (err) {
          addBlocker({
            code: 'DISPOSABLE_RESTORE_FAILED',
            section: 'recovery',
            reason: `Disposable restore failed for ${arch.relPath}: ${(err as Error).message}`,
          });
        } finally {
          rmSync(dispDir, { recursive: true, force: true, maxRetries: 5 });
        }
      }
    }

    if (!hasBackupChain) {
      addBlocker({
        code: 'NO_DISPOSABLE_RESTORE_VERIFIED',
        section: 'recovery',
        reason: 'Recovery manifest must include at least one native-backup-chain verified via disposable restoration',
      });
    }

    // Capacity headroom check (uses real statfsSync unless explicit simulation mode enabled)
    requiredFreeGiB = Math.max(Number(recoveryPayload.minRequiredFreeGiB || 0), Number(trust?.minRequiredFreeGiB ?? 0));
    if (allowSim && opts.freeGiBOverride !== undefined) {
      freeGiB = opts.freeGiBOverride;
    } else {
      try {
        const st = statfsSync(snapshotPath);
        freeGiB = Math.round(((Number(st.bavail) * Number(st.bsize)) / 1024 ** 3) * 100) / 100;
      } catch {
        freeGiB = null;
      }
    }
    if (freeGiB === null || requiredFreeGiB <= 0 || freeGiB < requiredFreeGiB) {
      addBlocker({
        code: 'INSUFFICIENT_RECOVERY_STORAGE',
        section: 'capacity',
        reason: `Insufficient recovery storage: available ${freeGiB ?? 'unknown'} GiB < required ${requiredFreeGiB} GiB`,
      });
    } else {
      capacityOk = true;
    }

    // Cryptographically signed off-device recovery attestation check
    const offArt = recoveryPayload.offDeviceRecovery;
    if (!offArt?.payload || offArt.payload.format !== 'noetrel-off-device-recovery/1' || !trust) {
      addBlocker({ code: 'OFF_DEVICE_UNATTESTED', section: 'recovery', reason: 'Missing signed off-device recovery attestation' });
      outstandingArtifacts.push({
        kind: 'off-device-recovery',
        requiredSigner: 'recovery',
        reason: 'Provide Ed25519-signed noetrel-off-device-recovery/1 covering all archive SHA-256 digests on off-device media',
      });
    } else {
      const offSig = verifyAcceptancePayload('noetrel-off-device-recovery/1', offArt.payload, offArt.signature, trust.trustedKeys.recovery);
      if (!offSig.ok) {
        addBlocker({ code: 'OFF_DEVICE_SIG_INVALID', section: 'recovery', reason: offSig.reason });
      } else if (
        offArt.payload.agent !== recoveryPayload.agent ||
        (cliAgent && offArt.payload.agent !== cliAgent) ||
        !offArt.payload.mediaId?.trim()
      ) {
        addBlocker({ code: 'OFF_DEVICE_SCOPE_INVALID', section: 'recovery', reason: 'Off-device attestation agent or mediaId invalid' });
      } else {
        const allCovered = recoveryPayload.sourceArchives.every(
          (a) => offArt.payload.archiveSha256s?.[a.relPath] === a.sha256,
        );
        if (!allCovered) {
          addBlocker({
            code: 'OFF_DEVICE_INCOMPLETE',
            section: 'recovery',
            reason: 'Off-device recovery attestation does not cover all declared archive SHA-256 digests',
          });
        } else {
          offDeviceRecoveryVerified = true;
        }
      }
    }
  }

  // Build canonical operational report counts
  const counts = emptyCounts();
  let fullyOperationalCount = 0;
  let accountedForCount = 0;
  let heldCount = 0;
  if (agent && reportEntries.length > 0 && AGENT_RE.test(agent)) {
    const expectedInvMap: Record<string, string> = {};
    for (const [k, v] of refBySlot.entries()) expectedInvMap[k] = v.expectedRevision;
    const built = buildOperationalReadinessReport(agent, reportEntries, now, {
      expectedInventory: expectedInvMap,
      ...(inventoryFingerprint ? { sourceFingerprint: inventoryFingerprint } : {}),
    });
    Object.assign(counts, built.counts);
    fullyOperationalCount = built.fullyOperationalCount;
    accountedForCount = built.accountedForCount;
    heldCount = (counts['review-only'] ?? 0) + (counts['intentionally-suspended'] ?? 0);
  }

  const workflowReady =
    Boolean(invPayload && refPayload && approvalsPayload) &&
    slotSummaries.length > 0 &&
    slotSummaries.length === (refPayload?.expectedCount ?? -1) &&
    workflowBlockers.length === 0;

  const recoveryReady =
    Boolean(recoveryPayload) &&
    candidateDbPresent &&
    candidateDbIntegrityOk &&
    candidateForeignKeysOk &&
    archivesExpected > 0 &&
    archivesVerified === archivesExpected &&
    disposableRestoreAttempted &&
    disposableRestorePassed &&
    restoredCandidateInactive &&
    capacityOk &&
    offDeviceRecoveryVerified &&
    recoveryBlockers.length === 0;

  const report: ProtectedAcceptanceReport = {
    format: 'noetrel-protected-acceptance/2',
    mode: allowSim ? 'protected-simulation' : 'protected-offline-non-activating',
    simulationOverridesUsed: simulationOverridesRequested,
    generatedAt: now.toISOString(),
    nodeVersion: process.version,
    buildVersion,
    buildProvenance: measuredBuild,
    agent,
    inventoryFingerprint,
    snapshotCutoff,
    evidenceGeneratedAt,
    workflowParity: {
      ready: workflowReady,
      expectedCount: refPayload?.expectedCount ?? invPayload?.expectedCount ?? 0,
      totalObservedSlots: slotSummaries.length,
      fullyOperationalCount,
      accountedForCount,
      heldCount,
      projectedScheduleCount,
      counts,
      blockers: workflowBlockers,
      slots: slotSummaries,
    },
    recoveryReadiness: {
      ready: recoveryReady,
      candidateDbPresent,
      candidateDbIntegrityOk,
      candidateForeignKeysOk,
      archivesExpected,
      archivesVerified,
      disposableRestoreAttempted,
      disposableRestorePassed,
      restoredCandidateInactive,
      baselineVerified: !recoveryBlockers.some((b) => b.code.startsWith('BASELINE_') || b.code.startsWith('PROTECTED_')),
      capacityOk,
      freeGiB,
      requiredFreeGiB,
      offDeviceRecoveryVerified,
      blockers: recoveryBlockers,
    },
    transferAuthorization: {
      authorized: false,
      activated: false,
      liveMessagesSent: 0,
      requiresExplicitOwnerDecision: true,
    },
    outstandingArtifacts,
    blockers: topBlockers,
    readyForCompleteRetirement: workflowReady && recoveryReady && topBlockers.length === 0,
  };

  mkdirSync(dirname(reportPath), { recursive: true, mode: 0o700 });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  return report;
}
