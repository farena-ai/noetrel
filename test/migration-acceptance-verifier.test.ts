// Permanent CLI Verifier & Independent Equivalence Mutation Regression Suite
// Exercises scripts/migration-acceptance.ts via real child-process invocation with strict mode,
// --offline, --intercept-all, --no-activation, --assert-complete, and isolated temp fixtures.
// Covers:
//  - All 4 reproduced false-positive cases + 2 original controls
//  - 1 complete independently valid 45-slot synthetic positive fixture (all 33 active + 12 holds)
//  - Single-variable invalidation of every trust, inventory, execution, recovery, capacity & safety check
//  - All 17 mandatory Blocker-2 equivalence & recovery mutation tests
//  - Clean-start offline register-baseline CLI <-> refreshOperationalReadiness <-> GET /api/workflows/readiness agreement
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import { CompanionManager, MAIN_ID } from '../src/companions.ts';
import { CompanionHub, EventHub } from '../src/events.ts';
import { setNetTransport } from '../src/net-guard.ts';
import {
  createProfileRuntime,
  executeSlotCase,
  independentExpectedForSlot,
  MATRIX_SLOTS,
} from '../src/preservation/acceptance-matrix.ts';
import {
  resolveCurrentBuildProvenance,
  signAcceptancePayload,
  verifyProtectedAcceptance,
  type AcceptanceTrustBundle,
  type BuildProvenanceFile,
  type IndependentExpectedSlot,
  type ProtectedAcceptanceReport,
  type SignedInventoryArtifact,
  type SignedInventoryJob,
  type SignedInventoryPayload,
  type SignedOwnerApprovalItem,
  type SignedOwnerApprovalsPayload,
  type SignedRecoveryManifestPayload,
  type SignedReferenceArtifact,
  type SignedReferencePayload,
} from '../src/preservation/acceptance-verifier.ts';
import {
  encryptLegacyRecoveryBundle,
  stableSourceIdFromLegacy,
  type LegacyJobMappingFile,
  type LegacyRecoverySetManifest,
  type OfflineCandidatePrepReport,
  type OfflinePreflightReport,
  type OfflineProviderInputsFile,
  type UnsignedReviewRequests,
} from '../src/preservation/offline-rehearsal.ts';
import { AGENT_BACKUPS_DIR, AGENT_BACKUP_VAULT_KEY, createAgentBackup } from '../src/preservation/agent-backup.ts';
import { calendarNext } from '../src/preservation/automation.ts';
import { CutoverController } from '../src/preservation/cutover.ts';
import { refreshOperationalReadiness, revokeWorkflowSlotApproval } from '../src/preservation/evidence.ts';
import { deterministicSyntheticEmbedding } from '../src/preservation/processors.ts';
import { digest } from '../src/preservation/vault.ts';
import { createSaraServer, pickCompanion } from '../src/server.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';

const BASE_MS = Date.UTC(2026, 11, 29, 16, 0, 0);
const NOW_ISO = '2027-01-05T18:00:00.000Z';
const CUTOFF_ISO = '2026-12-29T15:00:00.000Z';

function shaFile(p: string): string {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function genKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    pub: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function runAcceptanceCli(args: string[], extraEnv?: Record<string, string>, timeoutMs = 60_000) {
  const res = spawnSync(process.execPath, ['--no-warnings', 'scripts/migration-acceptance.ts', ...args], {
    cwd: ROOT,
    env: { ...process.env, NOETREL_STRICT_AGENTS: '1', ...(extraEnv ?? {}) },
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    killSignal: 'SIGKILL',
  });
  if (res.error || res.signal) {
    throw Error(
      `Acceptance CLI subprocess stalled or terminated abnormally (timeoutMs=${timeoutMs}, signal=${String(res.signal)}, error=${res.error?.message ?? 'none'}): args=${JSON.stringify(args)} | stderr_tail=${String(res.stderr ?? '').slice(-400)} | stdout_tail=${String(res.stdout ?? '').slice(-400)}`,
    );
  }
  return res;
}

function readReportSafe(reportPath: string): ProtectedAcceptanceReport | null {
  try {
    return JSON.parse(readFileSync(reportPath, 'utf8')) as ProtectedAcceptanceReport;
  } catch {
    return null;
  }
}

interface ValidFixtureBundle {
  rootDir: string;
  snapshotDir: string;
  inventoryPath: string;
  referencePath: string;
  trustPath: string;
  keys: {
    inventory: { pub: string; priv: string };
    reference: { pub: string; priv: string };
    approval: { pub: string; priv: string };
    recovery: { pub: string; priv: string };
  };
  trust: AcceptanceTrustBundle;
  inventoryPayload: SignedInventoryPayload;
  referencePayload: SignedReferencePayload;
  backupPassphrase: string;
  agent: string;
  fpA: string;
  cleanup: () => void;
}

/**
 * Constructs one COMPLETE, INDEPENDENTLY VALID 45-slot synthetic fixture:
 * - Executes a real isolated synthetic candidate through Case A for all 45 slots (33 active + 12 holds)
 * - Creates a real encrypted .nbak backup chain + 2 additional source archives
 * - Signs inventory, independent expected reference bundle, owner approvals, recovery manifest, and off-device attestation
 *   using separate Ed25519 keys!
 */
async function buildCompleteValidFixture(agent = 'valid-cand'): Promise<ValidFixtureBundle> {
  const prevStrict = process.env.NOETREL_STRICT_AGENTS;
  process.env.NOETREL_STRICT_AGENTS = '1';
  const rootDir = mkdtempSync(join(tmpdir(), 'verifier-valid-'));
  const snapshotDir = join(rootDir, 'snapshot');
  const rt = await createProfileRuntime(agent, BASE_MS);

  setNetTransport(async (url, init) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    if (u === rt.api + '/v1/embeddings' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; input?: string | string[] };
      const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
      const model = String(body.model ?? 'nomic-embed-text');
      return Response.json({
        data: inputs.map((text, index) => ({
          index,
          embedding: deterministicSyntheticEmbedding(agent, model, String(text), 4),
        })),
      });
    }
    if (u === rt.api + '/users/@me') return Response.json({ id: rt.account, username: agent, bot: true });
    if (u.startsWith(rt.api + '/guilds/') && method === 'GET') {
      return Response.json({ id: rt.guild, name: `VerifierGuild-${agent}` });
    }
    if (u.startsWith(rt.api + '/channels/') && u.endsWith('/typing') && method === 'POST') {
      return new Response(null, { status: 204 });
    }
    if (u.startsWith(rt.api + '/channels/') && method === 'GET') {
      return Response.json({ id: rt.channel, type: 0, guild_id: rt.guild, nsfw: false, name: 'verifier-room' });
    }
    if (u.startsWith(rt.api + '/channels/') && u.endsWith('/messages') && method === 'POST') {
      rt.postedRoom.push((JSON.parse(String(init?.body)) as { content: string }).content);
      return Response.json({ id: String(995000000000000000n + BigInt(rt.postedRoom.length)), channel_id: rt.channel });
    }
    throw Error(`Disallowed URL in fixture builder: ${u}`);
  });

  try {
    await rt.dc.restart();
    await new Promise((r) => setTimeout(r, 25));
    const fpA = digest(`valid-fpA-${agent}`);
    const fpB = digest(`valid-fpB-${agent}`);

    // Execute Case A for all 45 slots through REAL compileWork -> enroll -> nativeTick!
    for (const slot of MATRIX_SLOTS) {
      const res = await executeSlotCase(rt, slot, 'A', BASE_MS, fpA, fpB);
      assert.equal(res.passed, true, `Fixture build slot ${slot.code} failed: ${res.reason}`);
    }

    // Roll back to source & restage inactive so the backup snapshot's restored candidate starts cleanly inactive!
    const ctrl = new CutoverController(agent, rt.host.db);
    const curLease = ctrl.lease();
    if (curLease.phase === 'cutover-active') {
      ctrl.rollbackToSource({ expectedEpoch: curLease.epoch, now: new Date(BASE_MS + 60_000) });
    }
    ctrl.stageImport(fpA, new Date(BASE_MS + 120_000), { dir: rt.dir });

    // Seed real baseline Discord positions, protected_entries, preserved failed/pending records in candidate DB
    rt.host.db.exec(`
      CREATE TABLE IF NOT EXISTS protected_entries(id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ops_discord_positions(agent TEXT, channel_id TEXT, last_message_id TEXT, suspended INTEGER, updated_at INTEGER, PRIMARY KEY(agent, channel_id));
      CREATE TABLE IF NOT EXISTS ops_preserved_deliveries(agent TEXT NOT NULL, record_id TEXT NOT NULL, channel TEXT, status TEXT NOT NULL, payload_digest TEXT, recorded_at INTEGER NOT NULL, PRIMARY KEY(agent, record_id));
      CREATE TABLE IF NOT EXISTS ops_pending_observations(agent TEXT NOT NULL, record_id TEXT NOT NULL, status TEXT NOT NULL, payload_digest TEXT, recorded_at INTEGER NOT NULL, PRIMARY KEY(agent, record_id));
    `);
    rt.host.db.prepare("INSERT OR REPLACE INTO protected_entries VALUES('prot-1', 'sealed-synthetic-1')").run();
    rt.host.db
      .prepare("INSERT OR REPLACE INTO ops_discord_positions VALUES(?, '110000000000000001', '900000000000000001', 0, ?)")
      .run(agent, BASE_MS);
    rt.host.db
      .prepare("INSERT OR REPLACE INTO ops_discord_positions VALUES(?, '110000000000000002', '900000000000000002', 0, ?)")
      .run(agent, BASE_MS);
    rt.host.db
      .prepare("INSERT OR REPLACE INTO ops_discord_positions VALUES(?, '110000000000000099', '900000000000000099', 1, ?)")
      .run(agent, BASE_MS);
    rt.host.db
      .prepare("INSERT OR REPLACE INTO ops_preserved_deliveries VALUES(?, 'hist-fail-1', 'discord', 'failed', ?, ?)")
      .run(agent, digest('hist-fail-1'), BASE_MS - 10_000);
    rt.host.db
      .prepare("INSERT OR REPLACE INTO ops_pending_observations VALUES(?, 'hist-pend-1', 'pending', ?, ?)")
      .run(agent, digest('hist-pend-1'), BASE_MS - 10_000);

    // Create a real encrypted native backup archive + 2 additional source recovery archives (3 archives total)
    const backupPassphrase = rt.app.vault.get(AGENT_BACKUP_VAULT_KEY)!;
    const bakFile = join(rt.dir, AGENT_BACKUPS_DIR, 'cand-full.nbak');
    createAgentBackup({
      agentId: agent,
      agentDir: rt.dir,
      outFile: bakFile,
      passphrase: backupPassphrase,
      now: new Date(BASE_MS + 180_000),
    });

    // Flush WAL and copy complete isolated candidate state into snapshotDir
    rt.host.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    cpSync(rt.dir, snapshotDir, { recursive: true });
    mkdirSync(join(snapshotDir, 'recovery'), { recursive: true });
    const srcArch1 = join(snapshotDir, 'recovery', 'source-memories.enc');
    const srcArch2 = join(snapshotDir, 'recovery', 'source-history.enc');
    writeFileSync(srcArch1, Buffer.from(`encrypted-synthetic-memories-${agent}\n`));
    writeFileSync(srcArch2, Buffer.from(`encrypted-synthetic-history-${agent}\n`));
    const passFile = join(snapshotDir, 'recovery', 'synthetic-passphrase.txt');
    writeFileSync(passFile, backupPassphrase, { mode: 0o600 });

    const keys = {
      inventory: genKeyPair(),
      reference: genKeyPair(),
      approval: genKeyPair(),
      recovery: genKeyPair(),
    };
    const prov = resolveCurrentBuildProvenance(ROOT);
    const trust: AcceptanceTrustBundle = {
      format: 'noetrel-acceptance-trust/1',
      trustedKeys: {
        inventory: keys.inventory.pub,
        reference: keys.reference.pub,
        approval: keys.approval.pub,
        recovery: keys.recovery.pub,
      },
      expectedBuildVersion: prov.version,
      ...(prov.commitSha ? { expectedCommitSha: prov.commitSha } : {}),
      expectedSourceTreeDigest: prov.sourceTreeDigest,
      maxEvidenceAgeHours: 240,
      minRequiredFreeGiB: 1,
    };

    const jobs: SignedInventoryJob[] = [];
    const expectedSlots: IndependentExpectedSlot[] = [];
    const approvals: SignedOwnerApprovalItem[] = [];

    for (const s of MATRIX_SLOTS) {
      const slotDue = s.schedule === 'calendar' && s.calendar ? calendarNext(s.calendar, BASE_MS - 60_000) : BASE_MS;
      const sourceId = digest(`matrix-job-${agent}-${s.code}_a`);
      const revision = digest(`matrix-rev-${agent}-${s.code}-v1`);
      const programId = `w${String(s.index).padStart(2, '0')}_a`;
      const isDelivery = s.route !== 'none' && !s.heldInDefault;
      const routeObj =
        s.route === 'telegram'
          ? { channel: 'telegram', account: '999999', recipient: '44444' }
          : s.route === 'discord-dm'
            ? { channel: 'discord', account: rt.account, recipient: '33333' }
            : s.route === 'discord-gateway'
              ? { channel: 'discord-gateway', account: rt.account, guild: rt.guild, recipient: rt.channel }
              : { channel: 'discord-room', account: rt.account, guild: rt.guild, recipient: rt.channel };
      const destHash = isDelivery ? digest(JSON.stringify([agent, routeObj])) : undefined;
      const exp = independentExpectedForSlot(s, slotDue, agent);

      jobs.push({
        slotId: s.code,
        sourceId,
        revision,
        programId,
        area: s.area,
        routeKind: isDelivery ? s.route : 'none',
        scheduleKind: s.schedule,
      });

      expectedSlots.push({
        slotId: s.code,
        sourceId,
        programId,
        expectedRevision: revision,
        area: s.area,
        expectedDisposition: s.disposition,
        expectedRouteKind: isDelivery ? s.route : 'none',
        ...(destHash ? { expectedDestinationHash: destHash } : {}),
        ...(exp.expectedOutputs ? { expectedOutputs: exp.expectedOutputs } : {}),
        ...(exp.expectedOutputDigest ? { expectedOutputDigest: exp.expectedOutputDigest } : {}),
        ...(exp.expectedDeliveryDigest ? { expectedDeliveryDigest: exp.expectedDeliveryDigest } : {}),
        ...(exp.expectedDeliveryContains ? { expectedDeliveryContains: exp.expectedDeliveryContains } : {}),
        referenceSource: exp.referenceSource,
        evidenceId: digest(`valid-ev-${agent}-${s.code}`),
      });

      approvals.push({
        slotId: s.code,
        sourceId,
        revision,
        disposition: s.disposition,
        ...(destHash ? { destinationHash: destHash } : {}),
        approved: true,
      });
    }

    const inventoryPayload: SignedInventoryPayload = {
      format: 'noetrel-signed-inventory/1',
      agent,
      expectedCount: 45,
      sourceFingerprint: fpA,
      snapshotCutoff: CUTOFF_ISO,
      jobs,
    };

    const approvalsPayload: SignedOwnerApprovalsPayload = {
      format: 'noetrel-owner-approvals/1',
      agent,
      sourceFingerprint: fpA,
      approvedAt: NOW_ISO,
      approvals,
    };

    const bakRel = `${AGENT_BACKUPS_DIR}/cand-full.nbak`;
    const bakSha = shaFile(join(snapshotDir, bakRel));
    const arch1Sha = shaFile(srcArch1);
    const arch2Sha = shaFile(srcArch2);

    const offDevicePayload = {
      format: 'noetrel-off-device-recovery/1' as const,
      agent,
      mediaId: 'off-device-encrypted-vol-01',
      verifiedAt: NOW_ISO,
      archiveSha256s: {
        [bakRel]: bakSha,
        'recovery/source-memories.enc': arch1Sha,
        'recovery/source-history.enc': arch2Sha,
      },
    };

    const recoveryPayload: SignedRecoveryManifestPayload = {
      format: 'noetrel-recovery-manifest/1',
      agent,
      sourceFingerprint: fpA,
      snapshotCutoff: CUTOFF_ISO,
      candidateDbRelPath: 'sara.db',
      sourceArchives: [
        { relPath: bakRel, sha256: bakSha, kind: 'native-backup-chain', backupAgentId: agent, passphraseFile: 'recovery/synthetic-passphrase.txt', expectedChainLength: 1 },
        { relPath: 'recovery/source-memories.enc', sha256: arch1Sha, kind: 'source-archive' },
        { relPath: 'recovery/source-history.enc', sha256: arch2Sha, kind: 'source-archive' },
      ],
      baselineCounts: {
        memories: 1,
        conversations: 1,
        messages: 1,
        protectedRecords: 1,
        activeDiscordPositions: 3,
        suspendedDiscordPositions: 1,
        failedDeliveries: 1,
        pendingObservations: 1,
        protectedRecordDigests: {
          '1': digest(`${agent} keeps concise records`),
        },
        discordPositionDigests: {
          '110000000000000001': { lastMessageId: '900000000000000001', suspended: false },
          '110000000000000002': { lastMessageId: '900000000000000002', suspended: false },
          '110000000000000099': { lastMessageId: '900000000000000099', suspended: true },
          '900000000000000021': { lastMessageId: '100', suspended: false },
        },
        preservedDeliveryDigests: {
          'hist-fail-1': { status: 'failed', payloadDigest: digest('hist-fail-1') },
        },
      },
      minRequiredFreeGiB: 1,
      offDeviceRecovery: {
        payload: offDevicePayload,
        signature: signAcceptancePayload('noetrel-off-device-recovery/1', offDevicePayload, keys.recovery.priv),
      },
    };

    const referencePayload: SignedReferencePayload = {
      format: 'noetrel-acceptance-reference/1',
      agent,
      sourceFingerprint: fpA,
      snapshotCutoff: CUTOFF_ISO,
      evidenceGeneratedAt: NOW_ISO,
      maxEvidenceAgeHours: 240,
      expectedCount: 45,
      slots: expectedSlots,
      ownerApprovals: {
        payload: approvalsPayload,
        signature: signAcceptancePayload('noetrel-owner-approvals/1', approvalsPayload, keys.approval.priv),
      },
      recoveryManifest: {
        payload: recoveryPayload,
        signature: signAcceptancePayload('noetrel-recovery-manifest/1', recoveryPayload, keys.recovery.priv),
      },
    };

    const trustPath = join(rootDir, 'trust.json');
    const inventoryPath = join(rootDir, 'inventory.json');
    const referencePath = join(rootDir, 'reference.json');
    writeFileSync(trustPath, JSON.stringify(trust, null, 2));
    writeFileSync(
      inventoryPath,
      JSON.stringify({ payload: inventoryPayload, signature: signAcceptancePayload('noetrel-signed-inventory/1', inventoryPayload, keys.inventory.priv) } satisfies SignedInventoryArtifact, null, 2),
    );
    writeFileSync(
      referencePath,
      JSON.stringify({ payload: referencePayload, signature: signAcceptancePayload('noetrel-acceptance-reference/1', referencePayload, keys.reference.priv) } satisfies SignedReferenceArtifact, null, 2),
    );

    return {
      rootDir,
      snapshotDir,
      inventoryPath,
      referencePath,
      trustPath,
      keys,
      trust,
      inventoryPayload,
      referencePayload,
      backupPassphrase,
      agent,
      fpA,
      cleanup() {
        rmSync(rootDir, { recursive: true, force: true, maxRetries: 5 });
      },
    };
  } finally {
    setNetTransport();
    rt.close();
    if (prevStrict === undefined) delete process.env.NOETREL_STRICT_AGENTS;
    else process.env.NOETREL_STRICT_AGENTS = prevStrict;
  }
}

test('VER-FP: all four reproduced CLI false positives + two original controls now fail closed with nonzero exit and explicit reasons', () => {
  const runLegacyCase = (name: string, jobs: { id: string; revision: string }[], mutate?: (slots: Record<string, Record<string, unknown>>) => void) => {
    const dir = mkdtempSync(join(tmpdir(), `ver-fp-${name}-`));
    try {
      const snap = join(dir, 'empty-snap');
      mkdirSync(snap, { recursive: true });
      const invPath = join(dir, 'inventory.json');
      const refPath = join(dir, 'reference.json');
      const repPath = join(dir, 'report.json');
      writeFileSync(invPath, JSON.stringify({ fingerprint: digest(`inv-${name}`), jobs }));
      const slots: Record<string, Record<string, unknown>> = {};
      for (let i = 0; i < jobs.length; i++) {
        const code = `W${String(i).padStart(2, '0')}`;
        const d = digest(`fake-${code}`);
        slots[code] = { area: 'health-integrity', disposition: 'verified-equivalent', ownerReviewed: true, expectedDigest: d, actualDigest: d };
      }
      mutate?.(slots);
      writeFileSync(refPath, JSON.stringify({ snapshotCutoff: CUTOFF_ISO, slots }));

      const res = runAcceptanceCli([
        '--snapshot', snap,
        '--agent', 'legacy-cand',
        '--reference', refPath,
        '--inventory', invPath,
        '--offline', '--intercept-all', '--no-activation', '--assert-complete',
        '--simulate', '--now', NOW_ISO,
        '--report', repPath,
      ]);
      assert.notEqual(res.status, 0, `${name} must exit nonzero`);
      const rep = readReportSafe(repPath);
      assert.ok(rep, `${name} must emit structured rejection report (not crash at startup)`);
      assert.equal(rep.readyForCompleteRetirement, false, `${name} must NOT report readyForCompleteRetirement=true`);
      assert.equal(rep.workflowParity.ready, false);
      assert.equal(rep.recoveryReadiness.ready, false);
      assert.equal(rep.transferAuthorization.authorized, false);
      const codes = new Set(rep.blockers.map((b) => b.code));
      assert.ok(codes.has('TRUST_MISSING'), `${name} flags missing trust`);
      assert.ok(codes.has('INVENTORY_UNSIGNED_OR_INVALID'), `${name} flags unsigned inventory`);
      assert.ok(codes.has('REFERENCE_UNSIGNED_OR_INVALID'), `${name} flags unsigned reference`);
      assert.ok(codes.has('CANDIDATE_DB_MISSING'), `${name} flags missing DB`);
      assert.ok(codes.has('RECOVERY_EVIDENCE_MISSING'), `${name} flags missing recovery manifest`);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  };

  runLegacyCase('FP1-one-job', [{ id: digest('j0'), revision: digest('r0') }]);
  runLegacyCase('FP2-44-jobs', Array.from({ length: 44 }, (_, i) => ({ id: digest(`j${i}`), revision: digest(`r${i}`) })));
  runLegacyCase('FP3-45-dup-id', Array.from({ length: 45 }, (_, i) => ({ id: digest('same-id'), revision: digest(`r${i}`) })));
  runLegacyCase('FP4-45-empty-snap', Array.from({ length: 45 }, (_, i) => ({ id: digest(`j${i}`), revision: digest(`r${i}`) })));
  runLegacyCase('CTRL1-mismatch', Array.from({ length: 45 }, (_, i) => ({ id: digest(`j${i}`), revision: digest(`r${i}`) })), (s) => {
    s.W00.actualDigest = digest('different');
  });
  runLegacyCase('CTRL2-omit-ref', Array.from({ length: 45 }, (_, i) => ({ id: digest(`j${i}`), revision: digest(`r${i}`) })), (s) => {
    delete s.W00;
  });
});

test('VER-POSITIVE-AND-MUTATIONS: complete valid 45-slot fixture passes offline CLI; every single-variable mutation fails for its exact intended reason', async (t) => {
  const fx = await buildCompleteValidFixture('valid-cand');
  try {
    // 0. Baseline POSITIVE test (complete valid 45-slot fixture!)
    const posReport = join(fx.rootDir, 'report-positive.json');
    const posRes = runAcceptanceCli([
      '--snapshot', fx.snapshotDir,
      '--agent', fx.agent,
      '--reference', fx.referencePath,
      '--inventory', fx.inventoryPath,
      '--trust', fx.trustPath,
      '--offline', '--intercept-all', '--no-activation', '--assert-complete',
      '--simulate', '--now', NOW_ISO,
      '--free-gib-override', '48',
      '--report', posReport,
    ]);
    assert.equal(posRes.status, 0, `Complete valid fixture must pass: ${posRes.stderr}`);
    const rep = readReportSafe(posReport)!;
    assert.equal(rep.readyForCompleteRetirement, true);
    assert.equal(rep.workflowParity.ready, true);
    assert.equal(rep.workflowParity.fullyOperationalCount, 33);
    assert.equal(rep.workflowParity.accountedForCount, 45);
    assert.equal(rep.workflowParity.heldCount, 12);
    assert.equal(rep.recoveryReadiness.ready, true);
    assert.equal(rep.recoveryReadiness.archivesVerified, 3);
    assert.equal(rep.recoveryReadiness.disposableRestorePassed, true);
    assert.equal(rep.recoveryReadiness.restoredCandidateInactive, true);
    assert.equal(rep.recoveryReadiness.offDeviceRecoveryVerified, true);
    assert.equal(rep.transferAuthorization.authorized, false, 'Positive offline simulation NEVER authorizes live transfer');
    assert.equal(rep.transferAuthorization.liveMessagesSent, 0);

    // Helper: clone the 100%-valid fixture into a disposable sandbox so every mutation tests ONE defect with all other prerequisites satisfied!
    const runMutation = (
      name: string,
      mutate: (ctx: {
        dir: string;
        snap: string;
        invPath: string;
        refPath: string;
        trustPath: string;
        repPath: string;
        inv: SignedInventoryPayload;
        ref: SignedReferencePayload;
        trust: AcceptanceTrustBundle;
        extraArgs: string[];
        resignAll: () => void;
      }) => void,
      expectPass: boolean,
      expectedCode?: string,
    ) => {
      const mDir = mkdtempSync(join(tmpdir(), `ver-mut-${name}-`));
      try {
        const snap = join(mDir, 'snapshot');
        cpSync(fx.snapshotDir, snap, { recursive: true });
        const inv: SignedInventoryPayload = JSON.parse(JSON.stringify(fx.inventoryPayload));
        const ref: SignedReferencePayload = JSON.parse(JSON.stringify(fx.referencePayload));
        const trust: AcceptanceTrustBundle = JSON.parse(JSON.stringify(fx.trust));
        const invPath = join(mDir, 'inventory.json');
        const refPath = join(mDir, 'reference.json');
        const trustPath = join(mDir, 'trust.json');
        const repPath = join(mDir, 'report.json');
        const extraArgs: string[] = ['--free-gib-override', '48'];

        const resignAll = () => {
          ref.ownerApprovals.signature = signAcceptancePayload('noetrel-owner-approvals/1', ref.ownerApprovals.payload, fx.keys.approval.priv);
          ref.recoveryManifest.payload.offDeviceRecovery.signature = signAcceptancePayload(
            'noetrel-off-device-recovery/1',
            ref.recoveryManifest.payload.offDeviceRecovery.payload,
            fx.keys.recovery.priv,
          );
          ref.recoveryManifest.signature = signAcceptancePayload('noetrel-recovery-manifest/1', ref.recoveryManifest.payload, fx.keys.recovery.priv);
          writeFileSync(trustPath, JSON.stringify(trust, null, 2));
          writeFileSync(invPath, JSON.stringify({ payload: inv, signature: signAcceptancePayload('noetrel-signed-inventory/1', inv, fx.keys.inventory.priv) }, null, 2));
          writeFileSync(refPath, JSON.stringify({ payload: ref, signature: signAcceptancePayload('noetrel-acceptance-reference/1', ref, fx.keys.reference.priv) }, null, 2));
        };
        resignAll();
        mutate({ dir: mDir, snap, invPath, refPath, trustPath, repPath, inv, ref, trust, extraArgs, resignAll });

        const agentArgs = extraArgs.includes('--agent') ? [] : ['--agent', fx.agent];
        const r = runAcceptanceCli([
          '--snapshot', snap,
          ...agentArgs,
          '--reference', refPath,
          '--inventory', invPath,
          '--trust', trustPath,
          '--offline', '--intercept-all', '--no-activation', '--assert-complete',
          '--simulate', '--now', NOW_ISO,
          ...extraArgs,
          '--report', repPath,
        ]);
        const mRep = readReportSafe(repPath);
        if (expectPass) {
          assert.equal(r.status, 0, `${name} expected PASS: ${r.stderr}`);
          assert.equal(mRep?.readyForCompleteRetirement, true, `${name} must remain ready`);
        } else {
          assert.notEqual(r.status, 0, `${name} expected FAIL (nonzero exit)`);
          assert.ok(mRep, `${name} must emit structured report`);
          assert.equal(mRep.readyForCompleteRetirement, false, `${name} must report ready=false`);
          if (expectedCode) {
            assert.ok(
              mRep.blockers.some((b) => b.code === expectedCode),
              `${name} expected blocker ${expectedCode}, got ${JSON.stringify(mRep.blockers.map((b) => b.code))}`,
            );
          }
        }
      } finally {
        rmSync(mDir, { recursive: true, force: true, maxRetries: 5 });
      }
    };

    // Compare the stored data with its receipt, and validate which execution the receipt describes.
    const receiptChecks = [
      ['changed-output-data', `UPDATE ops_execution_history SET output_json='{"incorrect":true}' WHERE program_id='w00_a'`, 'OUTPUT_DATA_DIGEST_MISMATCH'],
      ['changed-receipt-text', "UPDATE ops_delivery_evidence SET payload_text='unrelated payload' WHERE program_id='w05_a'", 'DELIVERY_PAYLOAD_DIGEST_MISMATCH'],
      ['wrong-receipt-recipient', "UPDATE ops_delivery_evidence SET recipient='other' WHERE program_id='w05_a'", 'DELIVERY_RECIPIENT_MISMATCH'],
      ['stale-execution', "UPDATE ops_execution_history SET executed_at=1 WHERE program_id='w00_a'", 'EXECUTION_STALE'],
      ['wrong-occurrence', "UPDATE ops_delivery_evidence SET due=1 WHERE program_id='w05_a'", 'OCCURRENCE_MISMATCH'],
    ] as const;
    for (const [name, sql, expectedCode] of receiptChecks) {
      await t.test('MAC ' + name, () => {
        runMutation(name, ({ snap }) => {
          const db = new DatabaseSync(join(snap, 'sara.db'));
          try {
            assert.ok(Number(db.prepare(sql).run().changes) > 0, 'Fixture must contain the intended receipt');
          } finally {
            db.close();
          }
        }, false, expectedCode);
      });
    }
    await t.test('MAC different-build', () => {
      runMutation('different-build', ({ trust, resignAll }) => {
        trust.expectedCommitSha = 'abcd'.repeat(10);
        resignAll();
      }, false, 'BUILD_COMMIT_MISMATCH');
    });
    await t.test('MAC different-agent', () => {
      runMutation('different-agent', ({ extraArgs }) => {
        extraArgs.push('--agent', 'different-agent');
      }, false, 'CLI_AGENT_MISMATCH');
    });
    await t.test('MAC discord-count', () => {
      runMutation('discord-count', ({ ref, resignAll }) => {
        ref.recoveryManifest.payload.baselineCounts.activeDiscordPositions = 17825;
        resignAll();
      }, false, 'BASELINE_COUNT_MISMATCH');
    });
    await t.test('MAC unchanged-clone', () => runMutation('unchanged-clone', () => {}, true));

    // Mutation 1: Change ONE candidate output while leaving reference fixed
    await t.test('MUT-01: change one candidate output while leaving reference fixed', () => {
      runMutation('cand-out', ({ snap }) => {
        const db = new DatabaseSync(join(snap, 'sara.db'));
        try {
          db.prepare("UPDATE ops_execution_history SET output_digest=? WHERE agent=? AND program_id='w00_a'").run(digest('tampered-out'), fx.agent);
        } finally {
          db.close();
        }
      }, false, 'OUTPUT_DATA_DIGEST_MISMATCH');
    });

    // Mutation 2: Change ONE reference while leaving candidate fixed
    await t.test('MUT-02: change one independent reference while leaving candidate fixed', () => {
      runMutation('ref-out', ({ ref, resignAll }) => {
        const w00 = ref.slots.find((s) => s.slotId === 'W00')!;
        w00.expectedOutputs = { indexedFiles: 999 };
        w00.expectedOutputDigest = digest('changed-ref');
        resignAll();
      }, false, 'OUTPUT_DATA_MISMATCH');
    });

    // Mutation 3: Skip ONE scheduled workflow execution (delete its persisted operational run)
    await t.test('MUT-03: skip one scheduled workflow execution', () => {
      runMutation('skip-exec', ({ snap }) => {
        const db = new DatabaseSync(join(snap, 'sara.db'));
        try {
          db.prepare("DELETE FROM ops_execution_history WHERE agent=? AND program_id='w02_a'").run(fx.agent);
        } finally {
          db.close();
        }
      }, false, 'EXECUTION_RECEIPT_MISSING');
    });

    // Mutation 4: Remove ONE delivery execution receipt
    await t.test('MUT-04: remove one delivery execution receipt', () => {
      runMutation('del-receipt', ({ snap }) => {
        const db = new DatabaseSync(join(snap, 'sara.db'));
        try {
          db.prepare("DELETE FROM ops_delivery_evidence WHERE agent=? AND program_id='w03_a'").run(fx.agent);
        } finally {
          db.close();
        }
      }, false, 'DELIVERY_RECEIPT_MISSING');
    });

    // Mutation 5: Substitute another agent's valid evidence
    await t.test('MUT-05: substitute another agent valid evidence', () => {
      runMutation('other-agent', ({ snap }) => {
        const db = new DatabaseSync(join(snap, 'sara.db'));
        try {
          db.prepare("UPDATE ops_execution_history SET agent='other-agent' WHERE program_id='w06_a'").run();
        } finally {
          db.close();
        }
      }, false, 'DB_AGENT_MISMATCH');
    });

    // Mutation 6: Replay evidence from an earlier snapshot
    await t.test('MUT-06: replay evidence from an earlier snapshot', () => {
      runMutation('earlier-snap', ({ snap }) => {
        const db = new DatabaseSync(join(snap, 'sara.db'));
        try {
          db.exec('CREATE TABLE IF NOT EXISTS migration_evidence_meta(agent TEXT PRIMARY KEY, data_root_hash TEXT, source_fingerprint TEXT, expected_count INTEGER, db_epoch INTEGER, meta_json TEXT, updated_at INTEGER)');
          db.prepare('INSERT OR REPLACE INTO migration_evidence_meta VALUES(?,?,?,?,?,?,?)').run(
            fx.agent,
            digest(snap),
            digest('earlier-snapshot-fp'),
            45,
            1,
            '{}',
            BASE_MS,
          );
        } finally {
          db.close();
        }
      }, false, 'DB_SNAPSHOT_MISMATCH');
    });

    // Mutation 7: Change a workflow revision after verification
    await t.test('MUT-07: change a workflow revision after verification', () => {
      runMutation('rev-change', ({ inv, resignAll }) => {
        inv.jobs[0].revision = digest('post-verify-new-rev');
        resignAll();
      }, false, 'REVISION_MISMATCH');
    });

    // Mutation 8: Change destination after approval
    await t.test('MUT-08: change destination after approval', () => {
      runMutation('dest-change', ({ snap }) => {
        const db = new DatabaseSync(join(snap, 'sara.db'));
        try {
          db.prepare("UPDATE ops_delivery_evidence SET route_hash=? WHERE agent=? AND program_id='w05_a'").run(digest('wrong-dest'), fx.agent);
        } finally {
          db.close();
        }
      }, false, 'DELIVERY_RECIPIENT_MISMATCH');
    });

    // Mutation 9: Restore an older candidate database (vault epoch floor > DB db_epoch)
    await t.test('MUT-09: restore an older candidate database', () => {
      runMutation('older-db', ({ snap }) => {
        const db = new DatabaseSync(join(snap, 'sara.db'));
        try {
          db.exec('CREATE TABLE IF NOT EXISTS migration_evidence_meta(agent TEXT PRIMARY KEY, data_root_hash TEXT, source_fingerprint TEXT, expected_count INTEGER, db_epoch INTEGER, meta_json TEXT, updated_at INTEGER)');
          db.prepare('INSERT OR REPLACE INTO migration_evidence_meta VALUES(?,?,?,?,?,?,?)').run(fx.agent, digest(snap), fx.fpA, 45, 2, '{}', BASE_MS);
          // Bump sealed vault epoch floor to 9 via revokeWorkflowSlotApproval on a disposable copy, then restore DB epoch 2!
          revokeWorkflowSlotApproval(db, fx.agent, snap, 'W00', new Date(BASE_MS + 5000));
          db.prepare('UPDATE migration_evidence_meta SET db_epoch=1 WHERE agent=?').run(fx.agent);
        } finally {
          db.close();
        }
      }, false, 'OLDER_DB_RESTORED');
    });

    // Mutation 10: Reorder inventory without changing workflow identities -> MUST STILL PASS!
    await t.test('MUT-10: reorder inventory without changing workflow identities preserves readiness', () => {
      runMutation('reorder-ok', ({ inv, resignAll }) => {
        inv.jobs.reverse();
        resignAll();
      }, true);
    });

    // Mutation 11: Supply matching fabricated expected & actual digests inside reference
    await t.test('MUT-11: supply matching fabricated expected and actual digests', () => {
      runMutation('fab-digest', ({ ref, resignAll }) => {
        (ref.slots[0] as unknown as Record<string, unknown>).actualDigest = ref.slots[0].expectedOutputDigest ?? digest('fab');
        resignAll();
      }, false, 'FABRICATED_ACTUAL_DIGEST_FORBIDDEN');
    });

    // Mutation 12: Mark an unapproved hold as owner-approved (unapproved hold rejected!)
    await t.test('MUT-12: unapproved hold cannot be promoted as owner-approved', () => {
      runMutation('unapproved-hold', ({ ref, resignAll }) => {
        const w01App = ref.ownerApprovals.payload.approvals.find((a) => a.slotId === 'W01')!;
        w01App.approved = false;
        resignAll();
      }, false, 'APPROVAL_MISSING_OR_MISMATCH');
    });

    // Mutation 13: Modify a protected baseline record
    await t.test('MUT-13: modify a protected baseline record', () => {
      runMutation('mod-protected', ({ snap }) => {
        const db = new DatabaseSync(join(snap, 'sara.db'));
        try {
          db.prepare("UPDATE memories SET content='TAMPERED_RECORD' WHERE id=1").run();
        } finally {
          db.close();
        }
      }, false, 'PROTECTED_RECORD_MODIFIED');
    });

    // Mutation 14: Remove one required recovery archive
    await t.test('MUT-14: remove one required archive', () => {
      runMutation('missing-arch', ({ snap }) => {
        unlinkSync(join(snap, 'recovery', 'source-memories.enc'));
      }, false, 'ARCHIVE_MISSING');
    });

    // Mutation 15: Corrupt a restore dependency (.nbak encrypted backup)
    await t.test('MUT-15: corrupt a restore dependency', () => {
      runMutation('corrupt-restore', ({ snap, ref, resignAll }) => {
        const bak = join(snap, AGENT_BACKUPS_DIR, 'cand-full.nbak');
        const buf = Buffer.from(readFileSync(bak));
        buf[buf.length - 4] ^= 0xff;
        writeFileSync(bak, buf);
        // Even if the manifest SHA were updated to match the corrupted bytes, disposable restore MUST STILL FAIL!
        const newSha = shaFile(bak);
        const rel = `${AGENT_BACKUPS_DIR}/cand-full.nbak`;
        ref.recoveryManifest.payload.sourceArchives[0].sha256 = newSha;
        ref.recoveryManifest.payload.offDeviceRecovery.payload.archiveSha256s[rel] = newSha;
        resignAll();
      }, false, 'DISPOSABLE_RESTORE_FAILED');
    });

    // Mutation 16: Supply insufficient recovery storage
    await t.test('MUT-16: supply insufficient recovery storage', () => {
      runMutation('low-disk', ({ extraArgs }) => {
        extraArgs.splice(0, extraArgs.length, '--free-gib-override', '0.25');
      }, false, 'INSUFFICIENT_RECOVERY_STORAGE');
    });

    // Extra single-variable verifier hardening mutations:
    // Duplicate sourceId, missing 1 slot (44 jobs), swapped sourceId, stale evidence, bad signature, incomplete off-device, report aliasing
    await t.test('MUT-17..22: duplicate ID, 44-job omission, swapped ID, stale evidence, bad signature, incomplete off-device & report aliasing', () => {
      runMutation('dup-src-id', ({ inv, resignAll }) => {
        inv.jobs[1].sourceId = inv.jobs[0].sourceId;
        resignAll();
      }, false, 'DUPLICATE_SOURCE_ID');

      runMutation('omit-44', ({ inv, resignAll }) => {
        inv.jobs.pop();
        resignAll();
      }, false, 'INVENTORY_COUNT_MISMATCH');

      runMutation('swap-id', ({ inv, resignAll }) => {
        const tmp = inv.jobs[0].sourceId;
        inv.jobs[0].sourceId = inv.jobs[1].sourceId;
        inv.jobs[1].sourceId = tmp;
        resignAll();
      }, false, 'SWAPPED_SOURCE_ID');

      runMutation('stale-ev', ({ ref, resignAll }) => {
        ref.evidenceGeneratedAt = '2026-12-01T00:00:00.000Z';
        resignAll();
      }, false, 'EVIDENCE_STALE_OR_INVALID');

      runMutation('bad-inv-sig', ({ invPath }) => {
        const art = JSON.parse(readFileSync(invPath, 'utf8')) as SignedInventoryArtifact;
        art.payload.snapshotCutoff = '2026-12-29T14:00:00.000Z'; // mutate without re-signing!
        writeFileSync(invPath, JSON.stringify(art));
      }, false, 'INVENTORY_SIG_INVALID');

      runMutation('offdev-missing', ({ ref, resignAll }) => {
        delete ref.recoveryManifest.payload.offDeviceRecovery.payload.archiveSha256s['recovery/source-history.enc'];
        resignAll();
      }, false, 'OFF_DEVICE_INCOMPLETE');

      // Report path aliasing input file or inside --snapshot MUST fail before overwriting!
      const beforeInvBytes = readFileSync(fx.inventoryPath, 'utf8');
      const aliasRes = runAcceptanceCli([
        '--snapshot', fx.snapshotDir,
        '--reference', fx.referencePath,
        '--inventory', fx.inventoryPath,
        '--trust', fx.trustPath,
        '--offline', '--intercept-all', '--no-activation', '--assert-complete',
        '--report', fx.inventoryPath,
      ]);
      assert.notEqual(aliasRes.status, 0);
      assert.match(aliasRes.stderr, /aliases or overwrites input file/i);
      assert.equal(readFileSync(fx.inventoryPath, 'utf8'), beforeInvBytes, 'Aliased input file must remain untouched');

      const insideSnapRes = runAcceptanceCli([
        '--snapshot', fx.snapshotDir,
        '--reference', fx.referencePath,
        '--inventory', fx.inventoryPath,
        '--trust', fx.trustPath,
        '--offline', '--intercept-all', '--no-activation', '--assert-complete',
        '--report', join(fx.snapshotDir, 'out.json'),
      ]);
      assert.notEqual(insideSnapRes.status, 0);
      assert.match(insideSnapRes.stderr, /inside or aliasing --snapshot/i);
    });
  } finally {
    fx.cleanup();
  }
});

test('VER-CLEAN-START-AGREEMENT: offline register-baseline CLI, refreshOperationalReadiness, and GET /api/workflows/readiness agree end-to-end (including missing inventory & reopen mutation)', async () => {
  const prevStrict = process.env.NOETREL_STRICT_AGENTS;
  process.env.NOETREL_STRICT_AGENTS = '1';
  const fx = await buildCompleteValidFixture(MAIN_ID);
  const { dir: freshDir, cleanup: cleanFresh } = tempDir();
  const clock = { now: new Date(NOW_ISO) };
  let serverFront: Server | null = null;
  let mainApp: ReturnType<typeof makeApp> | null = null;

  try {
    // 1. Missing expected inventory on a brand-new clean agent MUST report readyForCompleteRetirement=false!
    const auth = new OwnerAuth(freshDir, () => clock.now);
    const token = auth.newToken!;
    const startHttp = async (d: string) => {
      const a = makeApp(d, clock);
      a.rootDir = d;
      a.companionId = MAIN_ID;
      const hub = new EventHub();
      const companions = new CompanionManager(d);
      a.companions = companions;
      a.events = new CompanionHub(hub, MAIN_ID);
      const s = createSaraServer({ app: a, auth: new OwnerAuth(d, () => clock.now), webDir: join(ROOT, 'web'), companions });
      companions.add({ id: MAIN_ID, app: a, server: s, start() {}, async stop() {} });
      const front: Server = createServer((req, res) => void pickCompanion(companions, req).server.emit('request', req, res));
      await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
      return { app: a, front, base: `http://127.0.0.1:${(front.address() as AddressInfo).port}` };
    };

    const s0 = await startHttp(freshDir);
    serverFront = s0.front;
    mainApp = s0.app;
    const missingRes = await fetch(`${s0.base}/api/workflows/readiness`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(missingRes.status, 200);
    const missingBody = (await missingRes.json()) as { workflows: { readyForCompleteRetirement: boolean }; blockers: string[] };
    assert.equal(missingBody.workflows.readyForCompleteRetirement, false, 'Missing expected inventory must never report ready');
    s0.front.close();
    s0.app.store.close();
    serverFront = null;
    mainApp = null;

    // 2. Import the real executed candidate preservation state into freshDir's full Store DB and register the authenticated baseline via REAL CLI subcommand!
    {
      const srcDb = new DatabaseSync(join(fx.snapshotDir, 'sara.db'), { readOnly: true });
      const dstDb = new DatabaseSync(join(freshDir, 'sara.db'));
      try {
        const preservationTables = [
          'memories', 'memory_vectors', 'ops_embedding_worker_runs', 'ops_preserved_vector_metadata',
          'native_work', 'native_versions', 'native_runs', 'private_deliveries',
          'ops_execution_history', 'ops_delivery_evidence', 'bridge_inbound', 'ops_event_cache',
          'ops_research_evidence', 'ops_website_state', 'ops_identity_proposals',
          'ops_archive_index', 'ops_memory_partitions', 'migration_lease',
          'migration_program_bindings', 'migration_audit',
        ];
        for (const tbl of preservationTables) {
          const schemaRow = srcDb.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(tbl) as { sql: string } | undefined;
          if (!schemaRow?.sql) continue;
          dstDb.exec(`DROP TABLE IF EXISTS "${tbl}"`);
          dstDb.exec(schemaRow.sql);
          const rows = srcDb.prepare(`SELECT * FROM "${tbl}"`).all() as Record<string, unknown>[];
          if (rows.length === 0) continue;
          const cols = Object.keys(rows[0]!);
          const ins = dstDb.prepare(`INSERT INTO "${tbl}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
          for (const r of rows) {
            ins.run(...(cols.map((c) => r[c]) as import('node:sqlite').SQLInputValue[]));
          }
        }
      } finally {
        srcDb.close();
        dstDb.close();
      }
    }
    cpSync(join(fx.snapshotDir, 'private-records'), join(freshDir, 'private-records'), { recursive: true });
    cpSync(join(fx.snapshotDir, 'library'), join(freshDir, 'library'), { recursive: true });

    const regRes = runAcceptanceCli([
      'register-baseline',
      '--agent-dir', freshDir,
      '--agent', MAIN_ID,
      '--inventory', fx.inventoryPath,
      '--reference', fx.referencePath,
      '--trust', fx.trustPath,
      '--offline',
      '--simulate', '--now', NOW_ISO,
    ]);
    assert.equal(regRes.status, 0, `register-baseline CLI failed: ${regRes.stderr}`);
    const regOut = JSON.parse(regRes.stdout) as { expectedWorkflows: number; fullyOperationalCount: number; readyForCompleteRetirement: boolean };
    assert.equal(regOut.expectedWorkflows, 45);
    assert.equal(regOut.fullyOperationalCount, 33);
    assert.equal(regOut.readyForCompleteRetirement, true);

    // 3. Query GET /api/workflows/readiness -> MUST agree 100% with CLI (33 operational, ready=true)!
    const s1 = await startHttp(freshDir);
    serverFront = s1.front;
    mainApp = s1.app;
    const okRes = await fetch(`${s1.base}/api/workflows/readiness`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { workflows: { fullyOperationalCount: number; readyForCompleteRetirement: boolean } };
    assert.equal(okBody.workflows.fullyOperationalCount, 33);
    assert.equal(okBody.workflows.readyForCompleteRetirement, true);

    // 4. Mutate ONE candidate output, reopen storage, and verify BOTH refreshOperationalReadiness & GET /api/workflows/readiness fail!
    s1.app.store.db.prepare("UPDATE ops_execution_history SET output_digest=? WHERE agent=? AND program_id='w00_a'").run(digest('mutated-post-start'), MAIN_ID);
    s1.front.close();
    s1.app.store.close();
    serverFront = null;
    mainApp = null;

    const s2 = await startHttp(freshDir);
    serverFront = s2.front;
    mainApp = s2.app;
    const afterMut = refreshOperationalReadiness(s2.app.store.db, MAIN_ID, freshDir, clock.now)!;
    assert.equal(afterMut.readyForCompleteRetirement, false, 'Reopened DB mutation immediately invalidates readiness');
    const badRes = await fetch(`${s2.base}/api/workflows/readiness`, { headers: { authorization: `Bearer ${token}` } });
    const badBody = (await badRes.json()) as { workflows: { readyForCompleteRetirement: boolean } };
    assert.equal(badBody.workflows.readyForCompleteRetirement, false, 'GET /api/workflows/readiness agrees with verifier on mutation');
  } finally {
    serverFront?.close();
    mainApp?.store.close();
    fx.cleanup();
    cleanFresh();
    if (prevStrict === undefined) delete process.env.NOETREL_STRICT_AGENTS;
    else process.env.NOETREL_STRICT_AGENTS = prevStrict;
  }
});


test('VER-OVERRIDE-GUARD-AND-BUILD-PROVENANCE: blocks unflagged simulation overrides, missing --agent, missing baseline tables, and unverified Git-free builds', async () => {
  const fx = await buildCompleteValidFixture('guard-cand');
  const workDir = mkdtempSync(join(tmpdir(), 'ver-guard-'));
  try {
    // 1. Passing --now or --free-gib-override WITHOUT --simulate MUST fail closed with SIMULATION_OVERRIDE_FORBIDDEN!
    const repOver = join(workDir, 'rep-override.json');
    const overRes = runAcceptanceCli([
      '--snapshot', fx.snapshotDir,
      '--agent', fx.agent,
      '--reference', fx.referencePath,
      '--inventory', fx.inventoryPath,
      '--trust', fx.trustPath,
      '--offline', '--intercept-all', '--no-activation', '--assert-complete',
      '--now', NOW_ISO,
      '--free-gib-override', '48',
      '--report', repOver,
    ]);
    assert.notEqual(overRes.status, 0);
    const overRep = readReportSafe(repOver)!;
    assert.equal(overRep.readyForCompleteRetirement, false);
    assert.ok(overRep.blockers.some((b) => b.code === 'SIMULATION_OVERRIDE_FORBIDDEN'));

    // 2. Omitting --agent in protected mode MUST fail closed with AGENT_ARG_MISSING!
    const repNoAgent = join(workDir, 'rep-no-agent.json');
    const noAgentRes = runAcceptanceCli([
      '--snapshot', fx.snapshotDir,
      '--reference', fx.referencePath,
      '--inventory', fx.inventoryPath,
      '--trust', fx.trustPath,
      '--offline', '--intercept-all', '--no-activation', '--assert-complete',
      '--simulate', '--now', NOW_ISO, '--free-gib-override', '48',
      '--report', repNoAgent,
    ]);
    assert.notEqual(noAgentRes.status, 0);
    const noAgentRep = readReportSafe(repNoAgent)!;
    assert.equal(noAgentRep.readyForCompleteRetirement, false);
    assert.ok(noAgentRep.blockers.some((b) => b.code === 'AGENT_ARG_MISSING'));

    // 3. Missing ops_discord_positions table when activeDiscordPositions declared -> BASELINE_TABLE_MISSING!
    const snapMissingTbl = join(workDir, 'snap-missing-tbl');
    cpSync(fx.snapshotDir, snapMissingTbl, { recursive: true });
    {
      const db = new DatabaseSync(join(snapMissingTbl, 'sara.db'));
      try {
        db.exec('DROP TABLE ops_discord_positions');
      } finally {
        db.close();
      }
    }
    const repMissingTbl = join(workDir, 'rep-missing-tbl.json');
    const tblRes = runAcceptanceCli([
      '--snapshot', snapMissingTbl,
      '--agent', fx.agent,
      '--reference', fx.referencePath,
      '--inventory', fx.inventoryPath,
      '--trust', fx.trustPath,
      '--offline', '--intercept-all', '--no-activation', '--assert-complete',
      '--simulate', '--now', NOW_ISO, '--free-gib-override', '48',
      '--report', repMissingTbl,
    ]);
    assert.notEqual(tblRes.status, 0);
    const tblRep = readReportSafe(repMissingTbl)!;
    assert.ok(tblRep.blockers.some((b) => b.code === 'BASELINE_TABLE_MISSING'));

    // 4. Git-free export directory: valid build-provenance.json succeeds; missing or tampered build-provenance.json fails with BUILD_PROVENANCE_MISSING!
    const gitFreeRoot = join(workDir, 'git-free-export');
    mkdirSync(join(gitFreeRoot, 'src', 'preservation'), { recursive: true });
    mkdirSync(join(gitFreeRoot, 'scripts'), { recursive: true });
    for (const rel of [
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
    ]) {
      copyFileSync(join(ROOT, rel), join(gitFreeRoot, rel));
    }
    // Without build-provenance.json -> commitSha is null -> BUILD_PROVENANCE_MISSING!
    const noProvRep = verifyProtectedAcceptance({
      snapshotPath: fx.snapshotDir,
      referencePath: fx.referencePath,
      inventoryPath: fx.inventoryPath,
      trustPath: fx.trustPath,
      reportPath: join(workDir, 'rep-gitfree-missing.json'),
      expectedAgent: fx.agent,
      repoRoot: gitFreeRoot,
      allowSimulationOverrides: true,
      now: new Date(NOW_ISO),
      freeGiBOverride: 48,
    });
    assert.equal(noProvRep.readyForCompleteRetirement, false);
    assert.ok(noProvRep.blockers.some((b) => b.code === 'BUILD_PROVENANCE_MISSING'));

    // With genuine build-provenance.json matching live sourceTreeDigest -> PASSES!
    const realProv = resolveCurrentBuildProvenance(ROOT);
    const provFile: BuildProvenanceFile = {
      format: 'noetrel-build-provenance/1',
      version: realProv.version,
      commitSha: realProv.commitSha!,
      sourceTreeDigest: realProv.sourceTreeDigest,
    };
    writeFileSync(join(gitFreeRoot, 'build-provenance.json'), JSON.stringify(provFile, null, 2));
    const okProvRep = verifyProtectedAcceptance({
      snapshotPath: fx.snapshotDir,
      referencePath: fx.referencePath,
      inventoryPath: fx.inventoryPath,
      trustPath: fx.trustPath,
      reportPath: join(workDir, 'rep-gitfree-ok.json'),
      expectedAgent: fx.agent,
      repoRoot: gitFreeRoot,
      allowSimulationOverrides: true,
      now: new Date(NOW_ISO),
      freeGiBOverride: 48,
    });
    assert.equal(okProvRep.readyForCompleteRetirement, true);
    assert.equal(okProvRep.buildProvenance.source, 'build-provenance-file');

    // Genuine Git-free export against a trust bundle expecting a DIFFERENT commit MUST return BUILD_COMMIT_MISMATCH!
    const wrongCommitTrustPath = join(workDir, 'trust-wrong-commit.json');
    writeFileSync(
      wrongCommitTrustPath,
      JSON.stringify({ ...fx.trust, expectedCommitSha: '0'.repeat(40) }),
    );
    const wrongCommitRep = verifyProtectedAcceptance({
      snapshotPath: fx.snapshotDir,
      referencePath: fx.referencePath,
      inventoryPath: fx.inventoryPath,
      trustPath: wrongCommitTrustPath,
      reportPath: join(workDir, 'rep-gitfree-wrong-commit.json'),
      expectedAgent: fx.agent,
      repoRoot: gitFreeRoot,
      allowSimulationOverrides: true,
      now: new Date(NOW_ISO),
      freeGiBOverride: 48,
    });
    assert.equal(wrongCommitRep.readyForCompleteRetirement, false);
    assert.ok(wrongCommitRep.blockers.some((b) => b.code === 'BUILD_COMMIT_MISMATCH'));
    assert.equal(wrongCommitRep.blockers.some((b) => b.code === 'BUILD_PROVENANCE_MISSING'), false);

    // Tampering a tracked core file inside Git-free export invalidates build-provenance.json -> BUILD_PROVENANCE_MISSING!
    writeFileSync(join(gitFreeRoot, 'src', 'preservation', 'evidence.ts'), readFileSync(join(gitFreeRoot, 'src', 'preservation', 'evidence.ts'), 'utf8') + '\n// tamper\n');
    const tamperedProvRep = verifyProtectedAcceptance({
      snapshotPath: fx.snapshotDir,
      referencePath: fx.referencePath,
      inventoryPath: fx.inventoryPath,
      trustPath: fx.trustPath,
      reportPath: join(workDir, 'rep-gitfree-tampered.json'),
      expectedAgent: fx.agent,
      repoRoot: gitFreeRoot,
      allowSimulationOverrides: true,
      now: new Date(NOW_ISO),
      freeGiBOverride: 48,
    });
    assert.equal(tamperedProvRep.readyForCompleteRetirement, false);
    assert.ok(tamperedProvRep.blockers.some((b) => b.code === 'BUILD_PROVENANCE_MISSING'));
  } finally {
    fx.cleanup();
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('VER-END-TO-END-LEGACY-REHEARSAL: full offline path from encrypted legacy recovery set -> preflight -> prepare-candidate -> independent signing -> register-baseline -> real-clock protected verification (zero pre-populated DB)', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'ver-e2e-legacy-'));
  const agent = 'legacy-e2e';
  const recoveryPass = 'synthetic-recovery-pass-942!';
  const backupPass = 'synthetic-backup-pass-942!';
  try {
    const nowReal = new Date();
    const cutoffIso = new Date(nowReal.getTime() - 3_600_000).toISOString();
    const recoveryDir = join(workDir, 'readonly-recovery-set');
    const preflightOut = join(workDir, 'preflight-out');
    const candidateDir = join(workDir, 'disposable-candidate');
    const prepOut = join(workDir, 'prep-out');
    const evidenceDir = join(workDir, 'independent-evidence');
    const verifyOut = join(workDir, 'verify-out');
    mkdirSync(join(recoveryDir, 'recovery'), { recursive: true });
    mkdirSync(evidenceDir, { recursive: true });
    mkdirSync(verifyOut, { recursive: true });

    // 1. Independently create a synthetic legacy-format AES-256-GCM encrypted recovery set (NO pre-populated candidate DB!)
    const libDocBytes = Buffer.from(`Archive record for ${agent}\n`, 'utf8');
    const eligibleData = {
      memories: [{ id: 1, kind: 'fact', content: `${agent} keeps concise records`, happenedOn: '2026-12-28' }],
      conversations: [{ id: 'c1', title: 'General', private: false, partner: null, updatedAt: cutoffIso }],
      messages: [{ id: 1, conversationId: 'c1', role: 'user', content: 'Hello from legacy archive', createdAt: cutoffIso }],
      protectedRecords: [
        { id: 'prot-rec-1', payload: 'sealed-protected-entry-1' },
        { id: 'prot-rec-2', payload: 'sealed-protected-entry-2' },
      ],
      discordPositions: [
        { channelId: '120000000000000001', lastMessageId: '910000000000000001', suspended: false },
        { channelId: '120000000000000002', lastMessageId: '910000000000000002', suspended: false },
        { channelId: '120000000000000099', lastMessageId: '910000000000000099', suspended: true },
      ],
      failedDeliveries: [
        { recordId: 'hist-fail-01', channel: 'discord', payloadDigest: digest('legacy-fail-01'), recordedAt: nowReal.getTime() - 7_200_000 },
      ],
      pendingObservations: [
        { recordId: 'hist-pend-01', payloadDigest: digest('legacy-pend-01'), recordedAt: nowReal.getTime() - 7_200_000 },
      ],
      libraryFiles: [{ relPath: 'doc.txt', contentBase64: libDocBytes.toString('base64') }],
    };

    const encPayloadPath = join(recoveryDir, 'recovery', 'legacy-payload.enc');
    writeFileSync(encPayloadPath, encryptLegacyRecoveryBundle(eligibleData, recoveryPass));
    const srcArch1 = join(recoveryDir, 'recovery', 'legacy-memories.enc');
    writeFileSync(srcArch1, Buffer.from(`encrypted-legacy-mem-archive-${agent}\n`));
    const encSha = shaFile(encPayloadPath);
    const arch1Sha = shaFile(srcArch1);

    const fpLegacy = digest(`legacy-fp-${agent}-${encSha}`);
    const dcAccount = '881000000000000001';
    const dcGuild = '881000000000000002';
    const dcChan = '881000000000000003';
    const tgAccount = '999999';
    const tgChat = '44444';

    // Deliberately SHUFFLED old-format legacy job IDs (proving identity is NEVER array-positional!)
    const legacyJobs: LegacyRecoverySetManifest['legacyJobs'] = [
      {
        legacyJobId: 'legacy.hold.owner_mirror_01',
        name: 'Owner mirror',
        area: 'telegram-owner',
        revision: digest('leg-rev-hold-01'),
        scheduleKind: 'interval',
        minutes: 30,
        routeKind: 'telegram',
        route: { channel: 'telegram', account: tgAccount, recipient: tgChat },
        held: true,
        suggestedDisposition: 'intentionally-suspended',
      },
      {
        legacyJobId: 'legacy.notify.owner_tg_05',
        name: 'Owner notification',
        area: 'telegram-owner',
        revision: digest('leg-rev-tg-05'),
        scheduleKind: 'interval',
        minutes: 30,
        routeKind: 'telegram',
        route: { channel: 'telegram', account: tgAccount, recipient: tgChat },
        fixedNotice: 'Legacy owner Telegram summary ready.',
        suggestedDisposition: 'verified-independent-replacement',
      },
      {
        legacyJobId: 'legacy.ops.archive_idx_00',
        name: 'Archive integrity',
        area: 'archive-index',
        revision: digest('leg-rev-arch-00'),
        scheduleKind: 'interval',
        minutes: 30,
        routeKind: 'none',
        suggestedDisposition: 'verified-equivalent',
        hostPaths: ['/Users/example/legacy-host/scripts/archive.py'],
      },
      {
        legacyJobId: 'legacy.notify.weather_room_14',
        name: 'Weather warning',
        area: 'local-conditions',
        revision: digest('leg-rev-weather-14'),
        scheduleKind: 'interval',
        minutes: 15,
        routeKind: 'discord-room',
        route: { channel: 'discord-room', account: dcAccount, guild: dcGuild, recipient: dcChan },
        dynamicCategory: 'weather-warning',
        suggestedDisposition: 'verified-equivalent',
      },
      {
        legacyJobId: 'legacy.ops.recall_part_02',
        name: 'Recall partitions',
        area: 'recall-partition',
        revision: digest('leg-rev-recall-02'),
        scheduleKind: 'interval',
        minutes: 30,
        routeKind: 'none',
        suggestedDisposition: 'verified-equivalent',
      },
    ];

    const legacyManifest: LegacyRecoverySetManifest = {
      format: 'noetrel-legacy-recovery-set/1',
      sourceFingerprint: fpLegacy,
      snapshotCutoff: cutoffIso,
      sourceArchives: [
        { relPath: 'recovery/legacy-payload.enc', sha256: encSha, kind: 'source-archive' },
        { relPath: 'recovery/legacy-memories.enc', sha256: arch1Sha, kind: 'source-archive' },
      ],
      encryptedPayloadRelPath: 'recovery/legacy-payload.enc',
      legacyJobs,
    };
    writeFileSync(join(recoveryDir, 'legacy-manifest.json'), JSON.stringify(legacyManifest, null, 2));

    const jobMapPath = join(workDir, 'job-map.json');
    const jobMap: LegacyJobMappingFile = {
      format: 'noetrel-legacy-job-map/1',
      mappings: {
        'legacy.ops.archive_idx_00': { slotId: 'W00', programId: 'w00_leg' },
        'legacy.hold.owner_mirror_01': { slotId: 'W01', programId: 'w01_leg' },
        'legacy.ops.recall_part_02': { slotId: 'W02', programId: 'w02_leg' },
        'legacy.notify.owner_tg_05': { slotId: 'W05', programId: 'w05_leg' },
        'legacy.notify.weather_room_14': { slotId: 'W14', programId: 'w14_leg' },
      },
    };
    writeFileSync(jobMapPath, JSON.stringify(jobMap, null, 2));

    const provInputsPath = join(workDir, 'provider-inputs.json');
    const provInputs: OfflineProviderInputsFile = {
      format: 'noetrel-offline-provider-inputs/1',
      bySlotId: {
        W00: { processorParams: { relativeDirs: ['library'] } },
        W02: { processorParams: { partitionKey: 'part-W02', items: [{ id: 'm-W02', text: `Fact for ${agent} W02` }] } },
        W14: {
          dynamicInput: {
            category: 'weather-warning',
            sourceScope: 'offline:W14',
            params: {
              area: { latitude: 39.1, longitude: -94.58, radiusMeters: 50_000 },
              observations: [
                {
                  id: 'obs-W14',
                  sourceId: 'src-W14',
                  title: 'Weather warning active advisory',
                  latitude: 39.1,
                  longitude: -94.58,
                  active: true,
                  verified: true,
                  beginTime: nowReal.getTime() - 60_000,
                  endTime: nowReal.getTime() + 7_200_000,
                },
              ],
            },
          },
        },
      },
    };
    writeFileSync(provInputsPath, JSON.stringify(provInputs, null, 2));

    // 2. Step A — Run READ-ONLY preflight CLI
    const preRes = runAcceptanceCli([
      'preflight',
      '--recovery-set', recoveryDir,
      '--agent', agent,
      '--job-map', jobMapPath,
      '--out', preflightOut,
      '--min-free-gib', '1',
      '--offline',
      '--assert-complete',
    ]);
    assert.equal(preRes.status, 0, `preflight failed: ${preRes.stderr}`);
    const preRep = JSON.parse(readFileSync(join(preflightOut, 'preflight-report.json'), 'utf8')) as OfflinePreflightReport;
    assert.equal(preRep.readyForCandidatePreparation, true);
    assert.equal(preRep.archivesVerified, 2);
    assert.equal(preRep.resolvedJobs.length, 5);
    assert.equal(preRep.portabilityFindings.length, 1);
    assert.equal(preRep.portabilityFindings[0]!.slotId, 'W00');
    const preUnsigned = JSON.parse(readFileSync(preRep.unsignedReviewRequestsPath, 'utf8')) as UnsignedReviewRequests;
    assert.equal(preUnsigned.ownerApprovalRequests.length, 5, 'Preflight must emit unsigned review requests (never auto-approve)');
    assert.equal(preUnsigned.independentReferenceRequests.length, 4, 'All 4 active workflows need independent references');

    // 3. Step B — Run OFFLINE prepare-candidate CLI (zero pre-populated DB!)
    const prepRes = runAcceptanceCli(
      [
        'prepare-candidate',
        '--recovery-set', recoveryDir,
        '--candidate-dir', candidateDir,
        '--agent', agent,
        '--job-map', jobMapPath,
        '--provider-inputs', provInputsPath,
        '--recovery-passphrase-env', 'TEST_LEGACY_REC_PASS',
        '--backup-passphrase-env', 'TEST_LEGACY_BAK_PASS',
        '--out', prepOut,
        '--offline', '--intercept-all', '--no-activation',
      ],
      { TEST_LEGACY_REC_PASS: recoveryPass, TEST_LEGACY_BAK_PASS: backupPass },
    );
    assert.equal(prepRes.status, 0, `prepare-candidate failed: ${prepRes.stderr}`);
    const prepRep = JSON.parse(readFileSync(join(prepOut, 'preparation-report.json'), 'utf8')) as OfflineCandidatePrepReport;
    assert.equal(prepRep.activated, false);
    assert.equal(prepRep.liveMessagesSent, 0);
    assert.equal(prepRep.importedCounts.memories, 1);
    assert.equal(prepRep.importedCounts.protectedRecords, 2);
    assert.equal(prepRep.importedCounts.activeDiscordPositions, 2);
    assert.equal(prepRep.importedCounts.suspendedDiscordPositions, 1);
    assert.equal(prepRep.importedCounts.failedDeliveries, 1);
    assert.equal(prepRep.importedCounts.pendingObservations, 1);
    assert.equal(prepRep.replaySummary.activeReplayed, 4);
    assert.equal(prepRep.replaySummary.heldPreserved, 1);
    assert.equal(prepRep.replaySummary.observedOperationalExecutions, 2);
    assert.equal(prepRep.replaySummary.observedDeliveryReceipts, 2);
    assert.equal(prepRep.replaySummary.rollbackVerified, true);
    assert.equal(prepRep.replaySummary.postRollbackDeliveries, 0);
    assert.equal(prepRep.backupSummary.verifyPassed, true);
    assert.equal(prepRep.backupSummary.disposableRestorePassed, true);
    assert.equal(prepRep.backupSummary.restoredCandidateInactive, true);
    assert.equal(prepRep.transferAuthorization.authorized, false);

    // 4. Step C — Independent authorized signers review unsigned requests and sign with their own Ed25519 keys!
    const keys = { inventory: genKeyPair(), reference: genKeyPair(), approval: genKeyPair(), recovery: genKeyPair() };
    const realProv = resolveCurrentBuildProvenance(ROOT);
    const trust: AcceptanceTrustBundle = {
      format: 'noetrel-acceptance-trust/1',
      trustedKeys: {
        inventory: keys.inventory.pub,
        reference: keys.reference.pub,
        approval: keys.approval.pub,
        recovery: keys.recovery.pub,
      },
      expectedBuildVersion: realProv.version,
      expectedCommitSha: realProv.commitSha!,
      expectedSourceTreeDigest: realProv.sourceTreeDigest,
      maxEvidenceAgeHours: 24,
      minRequiredFreeGiB: 0.1,
    };

    const invPayload: SignedInventoryPayload = {
      format: 'noetrel-signed-inventory/1',
      agent,
      expectedCount: 5,
      sourceFingerprint: fpLegacy,
      snapshotCutoff: cutoffIso,
      jobs: preRep.resolvedJobs.map((rj) => ({
        slotId: rj.slotId,
        sourceId: rj.sourceId,
        revision: rj.revision,
        programId: rj.programId,
        area: rj.area,
        routeKind: rj.held ? 'none' : rj.routeKind,
        scheduleKind: rj.scheduleKind,
      })),
    };

    // Independently authored expected outcomes (NEVER read from candidate DB!)
    const docSha = createHash('sha256').update(libDocBytes).digest('hex');
    const expectedW00Outputs = {
      indexedFiles: 1,
      totalBytes: libDocBytes.length,
      skippedUnsafe: 0,
      indexDigest: digest(JSON.stringify([['library/doc.txt', docSha, libDocBytes.length]])),
    };
    const expectedW02Outputs = {
      partitionCounts: { recent: 1, archive: 0, 'kind:fact': 1 },
      totalActive: 1,
      checksum: digest(JSON.stringify({ recent: 1, archive: 0, 'kind:fact': 1 })),
    };

    const w05Route = { channel: 'telegram' as const, account: tgAccount, recipient: tgChat };
    const w14Route = { channel: 'discord-room' as const, account: dcAccount, guild: dcGuild, recipient: dcChan };
    const w05DestHash = digest(JSON.stringify([agent, w05Route]));
    const w14DestHash = digest(JSON.stringify([agent, w14Route]));

    const expectedSlots: IndependentExpectedSlot[] = [
      {
        slotId: 'W00',
        sourceId: stableSourceIdFromLegacy('legacy.ops.archive_idx_00'),
        programId: 'w00_leg',
        expectedRevision: digest('leg-rev-arch-00'),
        area: 'archive-index',
        expectedDisposition: 'verified-equivalent',
        expectedRouteKind: 'none',
        expectedOutputs: expectedW00Outputs,
        referenceSource: 'independent-legacy-spec:W00',
        evidenceId: digest(`e2e-ev-${agent}-W00`),
      },
      {
        slotId: 'W01',
        sourceId: stableSourceIdFromLegacy('legacy.hold.owner_mirror_01'),
        programId: 'w01_leg',
        expectedRevision: digest('leg-rev-hold-01'),
        area: 'telegram-owner',
        expectedDisposition: 'intentionally-suspended',
        expectedRouteKind: 'none',
        referenceSource: 'independent-legacy-spec:W01-hold',
        evidenceId: digest(`e2e-ev-${agent}-W01`),
      },
      {
        slotId: 'W02',
        sourceId: stableSourceIdFromLegacy('legacy.ops.recall_part_02'),
        programId: 'w02_leg',
        expectedRevision: digest('leg-rev-recall-02'),
        area: 'recall-partition',
        expectedDisposition: 'verified-equivalent',
        expectedRouteKind: 'none',
        expectedOutputs: expectedW02Outputs,
        referenceSource: 'independent-legacy-spec:W02',
        evidenceId: digest(`e2e-ev-${agent}-W02`),
      },
      {
        slotId: 'W05',
        sourceId: stableSourceIdFromLegacy('legacy.notify.owner_tg_05'),
        programId: 'w05_leg',
        expectedRevision: digest('leg-rev-tg-05'),
        area: 'telegram-owner',
        expectedDisposition: 'verified-independent-replacement',
        expectedRouteKind: 'telegram',
        expectedDestinationHash: w05DestHash,
        expectedRoute: w05Route,
        expectedDeliveryDigest: digest('Legacy owner Telegram summary ready.'),
        expectedDeliveryContains: 'Legacy owner Telegram summary ready.',
        referenceSource: 'independent-legacy-spec:W05',
        evidenceId: digest(`e2e-ev-${agent}-W05`),
      },
      {
        slotId: 'W14',
        sourceId: stableSourceIdFromLegacy('legacy.notify.weather_room_14'),
        programId: 'w14_leg',
        expectedRevision: digest('leg-rev-weather-14'),
        area: 'local-conditions',
        expectedDisposition: 'verified-equivalent',
        expectedRouteKind: 'discord-room',
        expectedDestinationHash: w14DestHash,
        expectedRoute: w14Route,
        expectedDeliveryContains: 'Weather warning active advisory',
        referenceSource: 'independent-legacy-spec:W14',
        evidenceId: digest(`e2e-ev-${agent}-W14`),
      },
    ];

    const approvalsPayload: SignedOwnerApprovalsPayload = {
      format: 'noetrel-owner-approvals/1',
      agent,
      sourceFingerprint: fpLegacy,
      approvedAt: new Date().toISOString(),
      approvals: expectedSlots.map((s) => ({
        slotId: s.slotId,
        sourceId: s.sourceId,
        revision: s.expectedRevision,
        disposition: s.expectedDisposition,
        ...(s.expectedDestinationHash ? { destinationHash: s.expectedDestinationHash } : {}),
        approved: true,
      })),
    };

    const offDevicePayload = {
      format: 'noetrel-off-device-recovery/1' as const,
      agent,
      mediaId: 'off-device-e2e-vol-01',
      verifiedAt: new Date().toISOString(),
      archiveSha256s: prepRep.sourceArchiveSha256s,
    };

    const recoveryPayload: SignedRecoveryManifestPayload = {
      format: 'noetrel-recovery-manifest/1',
      agent,
      sourceFingerprint: fpLegacy,
      snapshotCutoff: cutoffIso,
      candidateDbRelPath: 'sara.db',
      sourceArchives: [
        {
          relPath: prepRep.backupSummary.archiveRelPath,
          sha256: prepRep.backupSummary.archiveSha256,
          kind: 'native-backup-chain',
          backupAgentId: agent,
          passphraseEnv: 'TEST_LEGACY_BAK_PASS',
          expectedChainLength: 1,
        },
        { relPath: 'recovery/legacy-payload.enc', sha256: encSha, kind: 'source-archive' },
        { relPath: 'recovery/legacy-memories.enc', sha256: arch1Sha, kind: 'source-archive' },
      ],
      baselineCounts: {
        memories: 1,
        conversations: 1,
        messages: 1,
        protectedRecords: 2,
        activeDiscordPositions: 2,
        suspendedDiscordPositions: 1,
        failedDeliveries: 1,
        pendingObservations: 1,
        protectedRecordDigests: { '1': digest(`${agent} keeps concise records`) },
        discordPositionDigests: {
          '120000000000000001': { lastMessageId: '910000000000000001', suspended: false },
          '120000000000000002': { lastMessageId: '910000000000000002', suspended: false },
          '120000000000000099': { lastMessageId: '910000000000000099', suspended: true },
        },
        preservedDeliveryDigests: {
          'hist-fail-01': { status: 'failed', payloadDigest: digest('legacy-fail-01') },
        },
      },
      minRequiredFreeGiB: 0.1,
      offDeviceRecovery: {
        payload: offDevicePayload,
        signature: signAcceptancePayload('noetrel-off-device-recovery/1', offDevicePayload, keys.recovery.priv),
      },
    };

    const refPayload: SignedReferencePayload = {
      format: 'noetrel-acceptance-reference/1',
      agent,
      sourceFingerprint: fpLegacy,
      snapshotCutoff: cutoffIso,
      evidenceGeneratedAt: new Date().toISOString(),
      maxEvidenceAgeHours: 24,
      expectedCount: 5,
      slots: expectedSlots,
      ownerApprovals: {
        payload: approvalsPayload,
        signature: signAcceptancePayload('noetrel-owner-approvals/1', approvalsPayload, keys.approval.priv),
      },
      recoveryManifest: {
        payload: recoveryPayload,
        signature: signAcceptancePayload('noetrel-recovery-manifest/1', recoveryPayload, keys.recovery.priv),
      },
    };

    const trustPath = join(evidenceDir, 'trust.json');
    const invPath = join(evidenceDir, 'inventory.json');
    const refPath = join(evidenceDir, 'reference.json');
    writeFileSync(trustPath, JSON.stringify(trust, null, 2));
    writeFileSync(
      invPath,
      JSON.stringify({ payload: invPayload, signature: signAcceptancePayload('noetrel-signed-inventory/1', invPayload, keys.inventory.priv) }, null, 2),
    );
    writeFileSync(
      refPath,
      JSON.stringify({ payload: refPayload, signature: signAcceptancePayload('noetrel-acceptance-reference/1', refPayload, keys.reference.priv) }, null, 2),
    );

    // 5. Step D — Register authenticated baseline into candidate DB (NO --simulate!)
    const regRes = runAcceptanceCli([
      'register-baseline',
      '--agent-dir', candidateDir,
      '--agent', agent,
      '--inventory', invPath,
      '--reference', refPath,
      '--trust', trustPath,
      '--offline',
    ]);
    assert.equal(regRes.status, 0, `register-baseline failed: ${regRes.stderr}`);
    const regOut = JSON.parse(regRes.stdout) as { expectedWorkflows: number; fullyOperationalCount: number; readyForCompleteRetirement: boolean };
    assert.equal(regOut.expectedWorkflows, 5);
    assert.equal(regOut.fullyOperationalCount, 4);
    assert.equal(regOut.readyForCompleteRetirement, true);

    // 6. Step E — Run REAL protected acceptance CLI WITHOUT --simulate, WITHOUT --now, WITHOUT --free-gib-override!
    const finalReportPath = join(verifyOut, 'protected-report.json');
    const verRes = runAcceptanceCli(
      [
        '--snapshot', candidateDir,
        '--agent', agent,
        '--reference', refPath,
        '--inventory', invPath,
        '--trust', trustPath,
        '--offline', '--intercept-all', '--no-activation', '--assert-complete',
        '--report', finalReportPath,
      ],
      { TEST_LEGACY_BAK_PASS: backupPass },
    );
    assert.equal(verRes.status, 0, `Final real-clock protected verification failed: ${verRes.stderr}`);
    const finalRep = readReportSafe(finalReportPath)!;
    assert.equal(finalRep.mode, 'protected-offline-non-activating');
    assert.equal(finalRep.simulationOverridesUsed, false);
    const expectedRootProv = resolveCurrentBuildProvenance(ROOT);
    assert.ok(
      expectedRootProv.source === 'git-head' || expectedRootProv.source === 'build-provenance-file',
      `Unexpected root provenance source: ${expectedRootProv.source}`,
    );
    assert.equal(finalRep.buildProvenance.source, expectedRootProv.source);
    assert.equal(finalRep.buildProvenance.commitSha, expectedRootProv.commitSha);
    assert.equal(finalRep.buildProvenance.sourceTreeDigest, expectedRootProv.sourceTreeDigest);
    assert.equal(finalRep.readyForCompleteRetirement, true);
    assert.equal(finalRep.workflowParity.ready, true);
    assert.equal(finalRep.workflowParity.fullyOperationalCount, 4);
    assert.equal(finalRep.workflowParity.heldCount, 1);
    assert.equal(finalRep.recoveryReadiness.ready, true);
    assert.equal(finalRep.recoveryReadiness.archivesVerified, 3);
    assert.equal(finalRep.recoveryReadiness.disposableRestorePassed, true);
    assert.equal(finalRep.recoveryReadiness.restoredCandidateInactive, true);
    assert.equal(finalRep.recoveryReadiness.baselineVerified, true);
    assert.equal(finalRep.recoveryReadiness.offDeviceRecoveryVerified, true);
    assert.equal(finalRep.transferAuthorization.authorized, false);
    assert.equal(finalRep.transferAuthorization.liveMessagesSent, 0);
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5 });
  }
});
