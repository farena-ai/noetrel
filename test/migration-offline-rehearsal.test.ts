// Comprehensive Offline Rehearsal, Projected-Schedule Separation, Preserved Checkpoint Isolation,
// 45-Slot Multi-Agent Pipeline & Large-File (>2 GiB) Regression Suite.
// Strictly synthetic, strictly offline, non-activating, zero live endpoints or private data.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { closeSync, cpSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { independentExpectedForSlot, MATRIX_SLOTS, sampleProcessorParams } from '../src/preservation/acceptance-matrix.ts';
import {
  resolveCurrentBuildProvenance,
  sha256FileBounded,
  signAcceptancePayload,
  type AcceptanceTrustBundle,
  type IndependentExpectedSlot,
  type ProtectedAcceptanceReport,
  type SignedInventoryArtifact,
  type SignedInventoryPayload,
  type SignedOwnerApprovalItem,
  type SignedOwnerApprovalsPayload,
  type SignedRecoveryManifestPayload,
  type SignedReferenceArtifact,
  type SignedReferencePayload,
} from '../src/preservation/acceptance-verifier.ts';
import { createAgentBackup } from '../src/preservation/agent-backup.ts';
import { calendarNext } from '../src/preservation/automation.ts';
import {
  encryptLegacyRecoveryBundle,
  prepareOfflineCandidate,
  runOfflinePreflight,
  stableSourceIdFromLegacy,
  type LegacyJobMappingFile,
  type LegacyRecoverySetManifest,
  type OfflineCandidatePrepReport,
  type OfflinePreflightReport,
  type OfflineProviderInputsFile,
  type UnsignedReviewRequests,
} from '../src/preservation/offline-rehearsal.ts';
import { deterministicSyntheticEmbedding } from '../src/preservation/processors.ts';
import { digest } from '../src/preservation/vault.ts';
import { ROOT } from './helpers.ts';

function genKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    pub: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function runCli(args: string[], extraEnv?: Record<string, string>, timeoutMs = 60_000) {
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
      `Rehearsal CLI subprocess stalled or terminated abnormally (timeoutMs=${timeoutMs}, signal=${String(res.signal)}, error=${res.error?.message ?? 'none'}): args=${JSON.stringify(args)} | stderr_tail=${String(res.stderr ?? '').slice(-400)} | stdout_tail=${String(res.stdout ?? '').slice(-400)}`,
    );
  }
  return res;
}

function readJson<T>(p: string): T {
  return JSON.parse(readFileSync(p, 'utf8')) as T;
}

test('REH-01: real-clock interval + calendar + DST + mixed-order CLI rehearsal separates observation time from projected schedule and enforces strict verification', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'reh-calendar-'));
  const agent = 'reh-cal-a';
  const bakPass = 'Synthetic-Reh-Cal-Backup-Pass-2026!';
  try {
    // Verify DST spring-forward (2026-03-08 America/Chicago) and fall-back (2026-11-01 America/Chicago) calendarNext stability
    const springDue = calendarNext({ expr: '30 2 * * *', zone: 'America/Chicago' }, Date.UTC(2026, 2, 8, 7, 0, 0));
    assert.ok(springDue > Date.UTC(2026, 2, 8, 7, 0, 0), 'DST spring-forward resolves deterministically');
    const fallDue = calendarNext({ expr: '30 1 * * *', zone: 'America/Chicago' }, Date.UTC(2026, 10, 1, 5, 0, 0));
    assert.ok(fallDue > Date.UTC(2026, 10, 1, 5, 0, 0), 'DST fall-back resolves deterministically');

    const nowMs = Date.now();
    const cutoffIso = new Date(nowMs - 3_600_000).toISOString();
    const plus1h = new Date(nowMs + 3_600_000);
    const cal1h = { expr: `${plus1h.getUTCMinutes()} ${plus1h.getUTCHours()} * * *`, zone: 'UTC' };
    // Pick a weekly weekday strictly 3 days from now (>1 day ahead!)
    const plus3d = new Date(nowMs + 3 * 86_400_000);
    const calWeekly = { expr: `${plus3d.getUTCMinutes()} ${plus3d.getUTCHours()} * * ${plus3d.getUTCDay()}`, zone: 'UTC' };

    const recDir = join(workDir, 'recovery-set');
    const candDir = join(workDir, 'candidate');
    const prepOut = join(workDir, 'prep-out');
    const evDir = join(workDir, 'evidence');
    const verOut = join(workDir, 'verify-out');
    mkdirSync(join(recDir, 'recovery'), { recursive: true });
    mkdirSync(evDir, { recursive: true });
    mkdirSync(verOut, { recursive: true });

    const srcBin = join(recDir, 'recovery', 'source.bin');
    writeFileSync(srcBin, Buffer.from('synthetic-source-archive\n'));
    const srcSha = sha256FileBounded(srcBin);
    const fp = digest(`reh-cal-fp-${srcSha}`);
    const tgRoute = { channel: 'telegram' as const, account: '999999', recipient: '44444' };

    // Deliberately mixed sequence: weekly (>1d ahead) BEFORE +1h BEFORE immediately eligible interval!
    const legacyJobs: LegacyRecoverySetManifest['legacyJobs'] = [
      {
        legacyJobId: 'job.weekly.monitor',
        name: 'Weekly monitor',
        area: 'health-integrity',
        revision: digest('rev-weekly'),
        scheduleKind: 'calendar',
        calendar: calWeekly,
        routeKind: 'none',
      },
      {
        legacyJobId: 'job.plus1h.notify',
        name: 'Hourly notify',
        area: 'telegram-owner',
        revision: digest('rev-plus1h'),
        scheduleKind: 'calendar',
        calendar: cal1h,
        routeKind: 'telegram',
        route: tgRoute,
        fixedNotice: 'Projected hourly notice.',
      },
      {
        legacyJobId: 'job.immediate.interval',
        name: 'Immediate interval',
        area: 'recall-partition',
        revision: digest('rev-imm'),
        scheduleKind: 'interval',
        minutes: 15,
        routeKind: 'none',
      },
    ];

    const manifest: LegacyRecoverySetManifest = {
      format: 'noetrel-legacy-recovery-set/1',
      sourceFingerprint: fp,
      snapshotCutoff: cutoffIso,
      sourceArchives: [{ relPath: 'recovery/source.bin', sha256: srcSha, kind: 'source-archive' }],
      eligibleData: {
        memories: [{ id: 1, kind: 'fact', content: `${agent} concise baseline`, happenedOn: '2026-12-28' }],
        conversations: [{ id: 'c1', title: 'Main', updatedAt: cutoffIso }],
        messages: [{ id: 1, conversationId: 'c1', role: 'user', content: 'Hi', createdAt: cutoffIso }],
        protectedRecords: [{ id: 'p1', payload: 'sealed' }],
        discordPositions: [
          { channelId: '710000000000000001', lastMessageId: '800', suspended: false },
          { channelId: '710000000000000002', lastMessageId: '900', suspended: true },
        ],
        failedDeliveries: [],
        pendingObservations: [],
      },
      legacyJobs,
    };
    writeFileSync(join(recDir, 'legacy-manifest.json'), JSON.stringify(manifest, null, 2));

    const jobMapPath = join(workDir, 'map.json');
    const jobMap: LegacyJobMappingFile = {
      format: 'noetrel-legacy-job-map/1',
      mappings: {
        'job.weekly.monitor': { slotId: 'C01', programId: 'c01_wk' },
        'job.plus1h.notify': { slotId: 'C02', programId: 'c02_1h' },
        'job.immediate.interval': { slotId: 'C03', programId: 'c03_imm' },
      },
    };
    writeFileSync(jobMapPath, JSON.stringify(jobMap, null, 2));

    const provPath = join(workDir, 'prov.json');
    writeFileSync(
      provPath,
      JSON.stringify({
        format: 'noetrel-offline-provider-inputs/1',
        bySlotId: {
          C01: { processorParams: { minFreeBytes: 64 * 1024 * 1024 } },
          C03: { processorParams: { partitionKey: 'part-C03', items: [{ id: 'm1', text: 'Immediate fact' }] } },
        },
      } satisfies OfflineProviderInputsFile),
    );

    // Run REAL prepare-candidate CLI with NO --now, NO --simulate, NO --free-gib-override!
    const prepRes = runCli(
      [
        'prepare-candidate',
        '--recovery-set', recDir,
        '--candidate-dir', candDir,
        '--agent', agent,
        '--job-map', jobMapPath,
        '--provider-inputs', provPath,
        '--backup-passphrase-env', 'REH_BAK_PASS',
        '--out', prepOut,
        '--offline', '--intercept-all', '--no-activation', '--assert-complete',
      ],
      { REH_BAK_PASS: bakPass },
    );
    assert.equal(prepRes.status, 0, `prepare-candidate failed: ${prepRes.stderr}`);
    const prepRep = readJson<OfflineCandidatePrepReport>(join(prepOut, 'preparation-report.json'));
    assert.equal(prepRep.replaySummary.complete, true);
    assert.equal(prepRep.replaySummary.projectedSchedules, 2, 'Weekly + 1h calendar slots marked projected-schedule');
    assert.equal(prepRep.replaySummary.activeReplayed, 3);
    assert.equal(prepRep.replaySummary.rollbackVerified, true);
    assert.equal(prepRep.replaySummary.postRollbackDeliveries, 0);

    // Inspect ACTUAL SQLite rows: ZERO genuine observation timestamps may exceed wall time + 5 min!
    const wallAfter = Date.now();
    const ro = new DatabaseSync(join(candDir, 'sara.db'), { readOnly: true });
    try {
      const execRows = ro.prepare('SELECT program_id, due, executed_at, execution_mode FROM ops_execution_history').all() as {
        program_id: string;
        due: number;
        executed_at: number;
        execution_mode: string;
      }[];
      const delRows = ro.prepare('SELECT program_id, due, executed_at, execution_mode FROM ops_delivery_evidence').all() as {
        program_id: string;
        due: number;
        executed_at: number;
        execution_mode: string;
      }[];
      assert.equal(execRows.length, 2);
      assert.equal(delRows.length, 1);
      for (const r of [...execRows, ...delRows]) {
        assert.ok(r.executed_at <= wallAfter + 300_000, `Observation timestamp must never exceed wall time + 5m: ${JSON.stringify(r)}`);
        assert.ok(r.executed_at >= nowMs - 60_000, `Observation timestamp must not be backdated: ${JSON.stringify(r)}`);
      }
      const wk = execRows.find((r) => r.program_id === 'c01_wk')!;
      const imm = execRows.find((r) => r.program_id === 'c03_imm')!;
      const h1 = delRows.find((r) => r.program_id === 'c02_1h')!;
      assert.equal(wk.execution_mode, 'projected-schedule');
      assert.ok(wk.due > wallAfter + 86_400_000, 'Weekly due stays projected >1 day ahead');
      assert.equal(h1.execution_mode, 'projected-schedule');
      assert.ok(h1.due > wallAfter + 1_800_000, 'Hourly calendar due stays projected ~1h ahead');
      assert.equal(imm.execution_mode, 'live-window');
      assert.ok(imm.due <= wallAfter + 300_000);
    } finally {
      ro.close();
    }

    // Now test protected verification:
    // (A) WITHOUT explicit allowProjectedScheduleEvidence -> MUST FAIL with PROJECTED_SCHEDULE_UNQUALIFIED!
    const keys = { inventory: genKeyPair(), reference: genKeyPair(), approval: genKeyPair(), recovery: genKeyPair() };
    const prov = resolveCurrentBuildProvenance(ROOT);
    const trust: AcceptanceTrustBundle = {
      format: 'noetrel-acceptance-trust/1',
      trustedKeys: { inventory: keys.inventory.pub, reference: keys.reference.pub, approval: keys.approval.pub, recovery: keys.recovery.pub },
      expectedBuildVersion: prov.version,
      ...(prov.commitSha ? { expectedCommitSha: prov.commitSha } : {}),
      expectedSourceTreeDigest: prov.sourceTreeDigest,
      maxEvidenceAgeHours: 24,
      minRequiredFreeGiB: 0.1,
    };

    const invPayload: SignedInventoryPayload = {
      format: 'noetrel-signed-inventory/1',
      agent,
      expectedCount: 3,
      sourceFingerprint: fp,
      snapshotCutoff: cutoffIso,
      jobs: [
        { slotId: 'C01', sourceId: stableSourceIdFromLegacy('job.weekly.monitor'), revision: digest('rev-weekly'), programId: 'c01_wk', area: 'health-integrity', routeKind: 'none', scheduleKind: 'calendar' },
        { slotId: 'C02', sourceId: stableSourceIdFromLegacy('job.plus1h.notify'), revision: digest('rev-plus1h'), programId: 'c02_1h', area: 'telegram-owner', routeKind: 'telegram', scheduleKind: 'calendar' },
        { slotId: 'C03', sourceId: stableSourceIdFromLegacy('job.immediate.interval'), revision: digest('rev-imm'), programId: 'c03_imm', area: 'recall-partition', routeKind: 'none', scheduleKind: 'interval' },
      ],
    };

    const tgDestHash = digest(JSON.stringify([agent, tgRoute]));
    const c03Counts = { recent: 1, archive: 0, 'kind:fact': 1 };
    const buildRefAndSign = (allowProjected: boolean, omitExternal = false) => {
      const slots: IndependentExpectedSlot[] = [
        {
          slotId: 'C01',
          sourceId: stableSourceIdFromLegacy('job.weekly.monitor'),
          programId: 'c01_wk',
          expectedRevision: digest('rev-weekly'),
          area: 'health-integrity',
          expectedDisposition: 'verified-equivalent',
          expectedRouteKind: 'none',
          ...(allowProjected ? { allowProjectedScheduleEvidence: true } : {}),
          expectedOutputDigest: digest('health-invariant-ok'),
          referenceSource: 'ind-spec:C01',
          evidenceId: digest('ev-C01'),
        },
        {
          slotId: 'C02',
          sourceId: stableSourceIdFromLegacy('job.plus1h.notify'),
          programId: 'c02_1h',
          expectedRevision: digest('rev-plus1h'),
          area: 'telegram-owner',
          expectedDisposition: 'verified-independent-replacement',
          expectedRouteKind: 'telegram',
          expectedDestinationHash: tgDestHash,
          expectedRoute: tgRoute,
          ...(allowProjected ? { allowProjectedScheduleEvidence: true } : {}),
          expectedDeliveryDigest: digest('Projected hourly notice.'),
          expectedDeliveryContains: 'Projected hourly notice.',
          referenceSource: 'ind-spec:C02',
          evidenceId: digest('ev-C02'),
        },
        {
          slotId: 'C03',
          sourceId: stableSourceIdFromLegacy('job.immediate.interval'),
          programId: 'c03_imm',
          expectedRevision: digest('rev-imm'),
          area: 'recall-partition',
          expectedDisposition: 'verified-equivalent',
          expectedRouteKind: 'none',
          expectedOutputs: { partitionCounts: c03Counts, totalActive: 1, checksum: digest(JSON.stringify(c03Counts)) },
          referenceSource: 'ind-spec:C03',
          evidenceId: digest('ev-C03'),
        },
      ];
      const approvals: SignedOwnerApprovalsPayload = {
        format: 'noetrel-owner-approvals/1',
        agent,
        sourceFingerprint: fp,
        approvedAt: new Date().toISOString(),
        approvals: slots.map((s) => ({
          slotId: s.slotId,
          sourceId: s.sourceId,
          revision: s.expectedRevision,
          disposition: s.expectedDisposition,
          ...(s.expectedDestinationHash ? { destinationHash: s.expectedDestinationHash } : {}),
          ...(allowProjected && s.allowProjectedScheduleEvidence ? { allowProjectedScheduleEvidence: true } : {}),
          approved: true,
        })),
      };
      const offDev = {
        format: 'noetrel-off-device-recovery/1' as const,
        agent,
        mediaId: 'offdev-cal-01',
        verifiedAt: new Date().toISOString(),
        archiveSha256s: omitExternal
          ? { [prepRep.backupSummary.archiveRelPath]: prepRep.backupSummary.archiveSha256 }
          : prepRep.sourceArchiveSha256s,
      };
      const recMan: SignedRecoveryManifestPayload = {
        format: 'noetrel-recovery-manifest/1',
        agent,
        sourceFingerprint: fp,
        snapshotCutoff: cutoffIso,
        candidateDbRelPath: 'sara.db',
        sourceArchives: [
          { relPath: prepRep.backupSummary.archiveRelPath, sha256: prepRep.backupSummary.archiveSha256, kind: 'native-backup-chain', backupAgentId: agent, passphraseEnv: 'REH_BAK_PASS', expectedChainLength: 1 },
          ...(omitExternal ? [] : [{ relPath: 'recovery/source.bin', sha256: srcSha, kind: 'source-archive' as const }]),
        ],
        baselineCounts: {
          memories: 1,
          conversations: 1,
          messages: 1,
          protectedRecords: 1,
          activeDiscordPositions: 1,
          suspendedDiscordPositions: 1,
          failedDeliveries: 0,
          pendingObservations: 0,
          discordPositionDigests: {
            '710000000000000001': { lastMessageId: '800', suspended: false },
            '710000000000000002': { lastMessageId: '900', suspended: true },
          },
        },
        minRequiredFreeGiB: 0.1,
        offDeviceRecovery: {
          payload: offDev,
          signature: signAcceptancePayload('noetrel-off-device-recovery/1', offDev, keys.recovery.priv),
        },
      };
      const refPayload: SignedReferencePayload = {
        format: 'noetrel-acceptance-reference/1',
        agent,
        sourceFingerprint: fp,
        snapshotCutoff: cutoffIso,
        evidenceGeneratedAt: new Date().toISOString(),
        maxEvidenceAgeHours: 24,
        expectedCount: 3,
        slots,
        ownerApprovals: { payload: approvals, signature: signAcceptancePayload('noetrel-owner-approvals/1', approvals, keys.approval.priv) },
        recoveryManifest: { payload: recMan, signature: signAcceptancePayload('noetrel-recovery-manifest/1', recMan, keys.recovery.priv) },
      };
      return {
        payload: refPayload,
        signature: signAcceptancePayload('noetrel-acceptance-reference/1', refPayload, keys.reference.priv),
      } satisfies SignedReferenceArtifact;
    };

    const trustPath = join(evDir, 'trust.json');
    const invPath = join(evDir, 'inv.json');
    writeFileSync(trustPath, JSON.stringify(trust, null, 2));
    writeFileSync(invPath, JSON.stringify({ payload: invPayload, signature: signAcceptancePayload('noetrel-signed-inventory/1', invPayload, keys.inventory.priv) } satisfies SignedInventoryArtifact, null, 2));

    // (A) Unqualified projection rejected!
    const refUnqualPath = join(evDir, 'ref-unqual.json');
    writeFileSync(refUnqualPath, JSON.stringify(buildRefAndSign(false), null, 2));
    const repUnqual = join(verOut, 'rep-unqual.json');
    const rUnqual = runCli(
      ['--snapshot', candDir, '--agent', agent, '--inventory', invPath, '--reference', refUnqualPath, '--trust', trustPath, '--offline', '--intercept-all', '--no-activation', '--assert-complete', '--report', repUnqual],
      { REH_BAK_PASS: bakPass },
    );
    assert.notEqual(rUnqual.status, 0, 'Unqualified projected schedule must NOT pass protected acceptance');
    const parsedUnqual = readJson<ProtectedAcceptanceReport>(repUnqual);
    assert.equal(parsedUnqual.readyForCompleteRetirement, false);
    assert.ok(parsedUnqual.blockers.some((b) => b.code === 'PROJECTED_SCHEDULE_UNQUALIFIED'));

    // (B) Explicitly reviewed & signed projected-schedule evidence PASSES real-clock verification (NO --simulate / --now / --free-gib-override)!
    const refQualPath = join(evDir, 'ref-qual.json');
    writeFileSync(refQualPath, JSON.stringify(buildRefAndSign(true), null, 2));
    const repQual = join(verOut, 'rep-qual.json');
    const rQual = runCli(
      ['--snapshot', candDir, '--agent', agent, '--inventory', invPath, '--reference', refQualPath, '--trust', trustPath, '--offline', '--intercept-all', '--no-activation', '--assert-complete', '--report', repQual],
      { REH_BAK_PASS: bakPass },
    );
    assert.equal(rQual.status, 0, `Reviewed projected schedule failed: ${rQual.stderr}`);
    const parsedQual = readJson<ProtectedAcceptanceReport>(repQual);
    assert.equal(parsedQual.mode, 'protected-offline-non-activating');
    assert.equal(parsedQual.simulationOverridesUsed, false);
    assert.equal(parsedQual.readyForCompleteRetirement, true);
    assert.equal(parsedQual.workflowParity.projectedScheduleCount, 2);
    assert.equal(parsedQual.transferAuthorization.authorized, false);

    // A native backup's external inventory must still be satisfied when a checklist is incomplete.
    const incomplete = join(workDir, 'incomplete');
    cpSync(candDir, incomplete, { recursive: true, filter: (path) => !path.endsWith('source.bin') });
    const omittedRef = join(evDir, 'omitted.json');
    writeFileSync(omittedRef, JSON.stringify(buildRefAndSign(true, true)));
    for (const [label, snapshot, reference] of [
      ['missing-file', incomplete, refQualPath],
      ['missing-both', incomplete, omittedRef],
      ['missing-declaration', candDir, omittedRef],
    ] as const) {
      const out = join(verOut, label + '.json');
      const result = runCli(
        ['--snapshot', snapshot, '--agent', agent, '--inventory', invPath, '--reference', reference,
         '--trust', trustPath, '--offline', '--intercept-all', '--no-activation', '--assert-complete', '--report', out],
        { REH_BAK_PASS: bakPass },
      );
      const report = readJson<ProtectedAcceptanceReport>(out);
      assert.notEqual(result.status, 0, label);
      assert.equal(report.readyForCompleteRetirement, false, label);
      assert.equal(report.recoveryReadiness.disposableRestorePassed, false, label);
      assert.ok(report.blockers.some((b) => b.code === 'DISPOSABLE_RESTORE_FAILED'), label);
    }

    // (C) Verify negative mutations on real-clock fixture STILL fail closed!
    const mutateAndAssert = (label: string, fn: (mCand: string, mTrust: string, mInv: string, extra: string[]) => void, expectedCode: string) => {
      const mDir = mkdtempSync(join(tmpdir(), `reh-mut-${label}-`));
      try {
        const mCand = join(mDir, 'cand');
        cpSync(candDir, mCand, { recursive: true });
        const mTrust = join(mDir, 'trust.json');
        const mInv = join(mDir, 'inv.json');
        writeFileSync(mTrust, readFileSync(trustPath));
        writeFileSync(mInv, readFileSync(invPath));
        const extra: string[] = [];
        fn(mCand, mTrust, mInv, extra);
        const mRep = join(mDir, 'rep.json');
        const agentArgs = extra.includes('--agent') ? [] : ['--agent', agent];
        const res = runCli(
          ['--snapshot', mCand, ...agentArgs, '--inventory', mInv, '--reference', refQualPath, '--trust', mTrust, '--offline', '--intercept-all', '--no-activation', '--assert-complete', ...extra, '--report', mRep],
          { REH_BAK_PASS: bakPass },
        );
        assert.notEqual(res.status, 0, `${label} must fail`);
        const rep = readJson<ProtectedAcceptanceReport>(mRep);
        assert.ok(rep.blockers.some((b) => b.code === expectedCode), `${label} expected ${expectedCode}, got ${JSON.stringify(rep.blockers.map((b) => b.code))}`);
      } finally {
        rmSync(mDir, { recursive: true, force: true, maxRetries: 5 });
      }
    };

    mutateAndAssert('bad-occ', (c) => { const d = new DatabaseSync(join(c, 'sara.db')); d.prepare("UPDATE ops_delivery_evidence SET due=1 WHERE program_id='c02_1h'").run(); d.close(); }, 'OCCURRENCE_MISMATCH');
    mutateAndAssert('bad-time', (c) => { const d = new DatabaseSync(join(c, 'sara.db')); d.prepare("UPDATE ops_execution_history SET executed_at=1 WHERE program_id='c03_imm'").run(); d.close(); }, 'EXECUTION_STALE');
    mutateAndAssert('bad-out', (c) => { const d = new DatabaseSync(join(c, 'sara.db')); d.prepare(`UPDATE ops_execution_history SET output_json='{"tampered":true}' WHERE program_id='c03_imm'`).run(); d.close(); }, 'OUTPUT_DATA_DIGEST_MISMATCH');
    mutateAndAssert('bad-recip', (c) => { const d = new DatabaseSync(join(c, 'sara.db')); d.prepare("UPDATE ops_delivery_evidence SET recipient='99999' WHERE program_id='c02_1h'").run(); d.close(); }, 'DELIVERY_RECIPIENT_MISMATCH');
    mutateAndAssert('bad-text', (c) => { const d = new DatabaseSync(join(c, 'sara.db')); d.prepare("UPDATE ops_delivery_evidence SET payload_text='tampered' WHERE program_id='c02_1h'").run(); d.close(); }, 'DELIVERY_PAYLOAD_DIGEST_MISMATCH');
    mutateAndAssert('bad-commit', (_c, mt) => { const t = readJson<AcceptanceTrustBundle>(mt); t.expectedCommitSha = 'dead'.repeat(10); writeFileSync(mt, JSON.stringify(t)); }, 'BUILD_COMMIT_MISMATCH');
    mutateAndAssert('bad-agent', (_c, _mt, _mi, ex) => { ex.push('--agent', 'wrong-agent'); }, 'CLI_AGENT_MISMATCH');
    mutateAndAssert('bad-inv-size', (_c, _mt, mi) => {
      const ip = JSON.parse(JSON.stringify(invPayload)) as SignedInventoryPayload;
      ip.jobs.pop();
      writeFileSync(mi, JSON.stringify({ payload: ip, signature: signAcceptancePayload('noetrel-signed-inventory/1', ip, keys.inventory.priv) }));
    }, 'INVENTORY_COUNT_MISMATCH');
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('REH-02: preserved Discord checkpoints stay 100% isolated from synthetic provider mutations (extra channel, active advance, suspended advance, foreign companion, count-matching swap)', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'reh-discord-iso-'));
  const prevStrict = process.env.NOETREL_STRICT_AGENTS;
  process.env.NOETREL_STRICT_AGENTS = '1';
  const bakPass = 'Synthetic-Discord-Iso-Pass-2026!';
  try {
    const recDir = join(workDir, 'rec');
    const candA = join(workDir, 'cand-a');
    const candB = join(workDir, 'cand-b');
    const outA = join(workDir, 'out-a');
    const outB = join(workDir, 'out-b');
    mkdirSync(join(recDir, 'recovery'), { recursive: true });
    writeFileSync(join(recDir, 'recovery', 'a.bin'), 'arch');
    const sha = sha256FileBounded(join(recDir, 'recovery', 'a.bin'));
    const cutoffIso = new Date(Date.now() - 3_600_000).toISOString();
    const fp = digest(`disc-iso-fp-${sha}`);

    const origPositions = [
      { channelId: '710000000000000001', lastMessageId: '800', suspended: false },
      { channelId: '710000000000000002', lastMessageId: '900', suspended: true },
    ];
    writeFileSync(
      join(recDir, 'legacy-manifest.json'),
      JSON.stringify({
        format: 'noetrel-legacy-recovery-set/1',
        sourceFingerprint: fp,
        snapshotCutoff: cutoffIso,
        sourceArchives: [{ relPath: 'recovery/a.bin', sha256: sha, kind: 'source-archive' }],
        eligibleData: {
          memories: [],
          conversations: [],
          messages: [],
          protectedRecords: [],
          discordPositions: origPositions,
          failedDeliveries: [],
          pendingObservations: [],
        },
        legacyJobs: [
          {
            legacyJobId: 'disc.mon',
            name: 'Discord monitor',
            area: 'discord-mentions',
            revision: digest('rev-disc'),
            scheduleKind: 'interval',
            minutes: 15,
            routeKind: 'none',
          },
        ],
      } satisfies LegacyRecoverySetManifest),
    );
    const mapPath = join(workDir, 'map.json');
    writeFileSync(mapPath, JSON.stringify({ format: 'noetrel-legacy-job-map/1', mappings: { 'disc.mon': { slotId: 'D01', programId: 'd01_mon' } } }));

    // Synthetic provider tries ALL THREE contaminations: extra channel, active advance (800->950), suspended advance (900->999)!
    const provPath = join(workDir, 'prov.json');
    writeFileSync(
      provPath,
      JSON.stringify({
        format: 'noetrel-offline-provider-inputs/1',
        bySlotId: {
          D01: {
            processorParams: {
              positions: [
                { channelId: '710000000000000001', lastMessageId: '800', suspended: false },
                { channelId: '710000000000000002', lastMessageId: '900', suspended: true },
                { channelId: '710000000000000003', lastMessageId: '100', suspended: false }, // extra synthetic channel!
              ],
              incoming: [
                { channelId: '710000000000000001', messageId: '950', mentionsBot: true }, // attempts to advance active channel!
                { channelId: '710000000000000002', messageId: '999', mentionsBot: true }, // attempts to advance suspended channel!
              ],
            },
          },
        },
      } satisfies OfflineProviderInputsFile),
    );

    // Prepare TWO independent companions with colliding channel IDs!
    const prepA = await prepareOfflineCandidate({ recoverySetDir: recDir, candidateDir: candA, agent: 'comp-alpha', outDir: outA, jobMapPath: mapPath, providerInputsPath: provPath, backupPassphrase: bakPass });
    const prepB = await prepareOfflineCandidate({ recoverySetDir: recDir, candidateDir: candB, agent: 'comp-beta', outDir: outB, jobMapPath: mapPath, providerInputsPath: provPath, backupPassphrase: bakPass });
    assert.equal(prepA.preservedStateVerified.exactDiscordPositionsMatchPostRollback, true);
    assert.equal(prepA.preservedStateVerified.exactDiscordPositionsMatchPostRestore, true);
    assert.equal(prepB.preservedStateVerified.exactDiscordPositionsMatchPostRollback, true);
    assert.equal(prepB.preservedStateVerified.exactDiscordPositionsMatchPostRestore, true);

    // Verify exact SQLite rows for comp-alpha (no extra channel, no active advance, no suspended advance, no comp-beta rows!)
    const dbA = new DatabaseSync(join(candA, 'sara.db'), { readOnly: true });
    try {
      const rows = dbA.prepare('SELECT agent, channel_id, last_message_id, suspended FROM ops_discord_positions ORDER BY agent, channel_id').all();
      assert.deepEqual(
        rows.map((r) => [r.agent, r.channel_id, r.last_message_id, r.suspended]),
        [
          ['comp-alpha', '710000000000000001', '800', 0],
          ['comp-alpha', '710000000000000002', '900', 1],
        ],
      );
    } finally {
      dbA.close();
    }

    // Build signed valid bundle for comp-alpha and prove count-matching channel swap + extra channel + foreign agent ALL fail protected verification!
    const keys = { inventory: genKeyPair(), reference: genKeyPair(), approval: genKeyPair(), recovery: genKeyPair() };
    const prov = resolveCurrentBuildProvenance(ROOT);
    const trust: AcceptanceTrustBundle = {
      format: 'noetrel-acceptance-trust/1',
      trustedKeys: { inventory: keys.inventory.pub, reference: keys.reference.pub, approval: keys.approval.pub, recovery: keys.recovery.pub },
      expectedBuildVersion: prov.version,
      ...(prov.commitSha ? { expectedCommitSha: prov.commitSha } : {}),
      expectedSourceTreeDigest: prov.sourceTreeDigest,
      maxEvidenceAgeHours: 24,
      minRequiredFreeGiB: 0.1,
    };
    const invPayload: SignedInventoryPayload = {
      format: 'noetrel-signed-inventory/1',
      agent: 'comp-alpha',
      expectedCount: 1,
      sourceFingerprint: fp,
      snapshotCutoff: cutoffIso,
      jobs: [{ slotId: 'D01', sourceId: stableSourceIdFromLegacy('disc.mon'), revision: digest('rev-disc'), programId: 'd01_mon', area: 'discord-mentions', routeKind: 'none', scheduleKind: 'interval' }],
    };
    const expectedOutputs = {
      activeChannels: 2,
      suspendedPreserved: 1,
      newMentions: [{ channelId: '710000000000000001', messageId: '950' }],
      preservedFailures: 0,
      preservedPending: 0,
      replayedFailures: 0,
    };
    const appPayload: SignedOwnerApprovalsPayload = {
      format: 'noetrel-owner-approvals/1',
      agent: 'comp-alpha',
      sourceFingerprint: fp,
      approvedAt: new Date().toISOString(),
      approvals: [{ slotId: 'D01', sourceId: stableSourceIdFromLegacy('disc.mon'), revision: digest('rev-disc'), disposition: 'verified-equivalent', approved: true }],
    };
    const offDev = { format: 'noetrel-off-device-recovery/1' as const, agent: 'comp-alpha', mediaId: 'm1', verifiedAt: new Date().toISOString(), archiveSha256s: prepA.sourceArchiveSha256s };
    const recMan: SignedRecoveryManifestPayload = {
      format: 'noetrel-recovery-manifest/1',
      agent: 'comp-alpha',
      sourceFingerprint: fp,
      snapshotCutoff: cutoffIso,
      candidateDbRelPath: 'sara.db',
      sourceArchives: [
        { relPath: prepA.backupSummary.archiveRelPath, sha256: prepA.backupSummary.archiveSha256, kind: 'native-backup-chain', backupAgentId: 'comp-alpha', passphraseEnv: 'ISO_BAK_PASS', expectedChainLength: 1 },
        { relPath: 'recovery/a.bin', sha256: sha, kind: 'source-archive' },
      ],
      baselineCounts: {
        activeDiscordPositions: 1,
        suspendedDiscordPositions: 1,
        discordPositionDigests: {
          '710000000000000001': { lastMessageId: '800', suspended: false },
          '710000000000000002': { lastMessageId: '900', suspended: true },
        },
      },
      minRequiredFreeGiB: 0.1,
      offDeviceRecovery: { payload: offDev, signature: signAcceptancePayload('noetrel-off-device-recovery/1', offDev, keys.recovery.priv) },
    };
    const refPayload: SignedReferencePayload = {
      format: 'noetrel-acceptance-reference/1',
      agent: 'comp-alpha',
      sourceFingerprint: fp,
      snapshotCutoff: cutoffIso,
      evidenceGeneratedAt: new Date().toISOString(),
      maxEvidenceAgeHours: 24,
      expectedCount: 1,
      slots: [{
        slotId: 'D01',
        sourceId: stableSourceIdFromLegacy('disc.mon'),
        programId: 'd01_mon',
        expectedRevision: digest('rev-disc'),
        area: 'discord-mentions',
        expectedDisposition: 'verified-equivalent',
        expectedRouteKind: 'none',
        expectedOutputs,
        referenceSource: 'ind:D01',
        evidenceId: digest('ev-D01'),
      }],
      ownerApprovals: { payload: appPayload, signature: signAcceptancePayload('noetrel-owner-approvals/1', appPayload, keys.approval.priv) },
      recoveryManifest: { payload: recMan, signature: signAcceptancePayload('noetrel-recovery-manifest/1', recMan, keys.recovery.priv) },
    };
    const trustP = join(workDir, 'trust.json');
    const invP = join(workDir, 'inv.json');
    const refP = join(workDir, 'ref.json');
    writeFileSync(trustP, JSON.stringify(trust));
    writeFileSync(invP, JSON.stringify({ payload: invPayload, signature: signAcceptancePayload('noetrel-signed-inventory/1', invPayload, keys.inventory.priv) }));
    writeFileSync(refP, JSON.stringify({ payload: refPayload, signature: signAcceptancePayload('noetrel-acceptance-reference/1', refPayload, keys.reference.priv) }));

    // Positive pass first
    const okRes = runCli(['--snapshot', candA, '--agent', 'comp-alpha', '--inventory', invP, '--reference', refP, '--trust', trustP, '--offline', '--intercept-all', '--no-activation', '--assert-complete', '--report', join(workDir, 'rep-ok.json')], { ISO_BAK_PASS: bakPass });
    assert.equal(okRes.status, 0, `comp-alpha baseline failed: ${okRes.stderr}`);

    // Count-matching channel swap (still 1 active + 1 suspended, but channel 710...001 swapped to 710...099) -> MUST FAIL BASELINE_RECORD_MISMATCH!
    const swapCand = join(workDir, 'cand-swap');
    cpSync(candA, swapCand, { recursive: true });
    {
      const d = new DatabaseSync(join(swapCand, 'sara.db'));
      d.prepare("UPDATE ops_discord_positions SET channel_id='710000000000000099' WHERE channel_id='710000000000000001'").run();
      d.close();
    }
    const swapRep = join(workDir, 'rep-swap.json');
    const swapRes = runCli(['--snapshot', swapCand, '--agent', 'comp-alpha', '--inventory', invP, '--reference', refP, '--trust', trustP, '--offline', '--intercept-all', '--no-activation', '--assert-complete', '--report', swapRep], { ISO_BAK_PASS: bakPass });
    assert.notEqual(swapRes.status, 0);
    assert.ok(readJson<ProtectedAcceptanceReport>(swapRep).blockers.some((b) => b.code === 'BASELINE_RECORD_MISMATCH'));

    // Foreign companion row in ops_discord_positions -> MUST FAIL DB_AGENT_MISMATCH!
    const foreignCand = join(workDir, 'cand-foreign');
    cpSync(candA, foreignCand, { recursive: true });
    {
      const d = new DatabaseSync(join(foreignCand, 'sara.db'));
      d.prepare("INSERT INTO ops_discord_positions VALUES('comp-beta','710000000000000001','800',0,1)").run();
      d.close();
    }
    const foreignRep = join(workDir, 'rep-foreign.json');
    const foreignRes = runCli(['--snapshot', foreignCand, '--agent', 'comp-alpha', '--inventory', invP, '--reference', refP, '--trust', trustP, '--offline', '--intercept-all', '--no-activation', '--assert-complete', '--report', foreignRep], { ISO_BAK_PASS: bakPass });
    assert.notEqual(foreignRes.status, 0);
    assert.ok(readJson<ProtectedAcceptanceReport>(foreignRep).blockers.some((b) => b.code === 'DB_AGENT_MISMATCH'));
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5 });
    if (prevStrict === undefined) delete process.env.NOETREL_STRICT_AGENTS;
    else process.env.NOETREL_STRICT_AGENTS = prevStrict;
  }
});

test('REH-03: 45-slot (33 selected + 12 held) real-clock CLI pipeline across 3 isolated agents + missing dynamic input, stale signature non-suppression, host-path review, missing media attestation & held send rejection', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'reh-45-3agents-'));
  const bakPass = 'Synthetic-45Slot-Backup-Pass-2026!';
  try {
    const nowMs = Date.now();
    const cutoffIso = new Date(nowMs - 3_600_000).toISOString();
    const prov = resolveCurrentBuildProvenance(ROOT);
    const agents = ['iso-agent-a', 'iso-agent-b', 'iso-agent-c'] as const;

    for (const [aIdx, agent] of agents.entries()) {
      const aDir = join(workDir, agent);
      const recDir = join(aDir, 'recovery-set');
      const preOut = join(aDir, 'preflight-out');
      const candDir = join(aDir, 'candidate');
      const prepOut = join(aDir, 'prep-out');
      const evDir = join(aDir, 'evidence');
      const verOut = join(aDir, 'verify-out');
      mkdirSync(join(recDir, 'recovery'), { recursive: true });
      mkdirSync(evDir, { recursive: true });
      mkdirSync(verOut, { recursive: true });

      const libBytes = Buffer.from(`Archive record for ${agent}\n`, 'utf8');
      mkdirSync(join(aDir, 'bindings'), { recursive: true });
      writeFileSync(join(aDir, 'bindings', 'python3-synthetic'), `synthetic-interpreter-${agent}\n`);
      writeFileSync(join(aDir, 'bindings', 'source-inspect.py'), `# synthetic source inspect ${agent}\n`);
      writeFileSync(join(aDir, 'bindings', 'service-check-util'), `synthetic-utility-${agent}\n`);
      const srcArch = join(recDir, 'recovery', 'source.enc');
      writeFileSync(srcArch, Buffer.from(`source-${agent}\n`));
      const srcSha = sha256FileBounded(srcArch);
      const fp = digest(`fp45-${agent}-${srcSha}`);

      const dcAccount = `88${aIdx}000000000000001`;
      const dcGuild = `88${aIdx}000000000000002`;
      const dcChan = `88${aIdx}000000000000003`;
      const tgAcc = `99999${aIdx}`;
      const tgChat = `4444${aIdx}`;
      const dmUser = `3333${aIdx}`;

      const legacyJobs: LegacyRecoverySetManifest['legacyJobs'] = [];
      const mappings: LegacyJobMappingFile['mappings'] = {};
      const bySlotId: OfflineProviderInputsFile['bySlotId'] = {};

      for (const s of MATRIX_SLOTS) {
        const legacyId = `legacy.${agent}.${s.code}`;
        const rev = digest(`rev45-${agent}-${s.code}`);
        const isDel = s.route !== 'none' && !s.heldInDefault;
        const route = isDel
          ? s.route === 'telegram'
            ? { channel: 'telegram' as const, account: tgAcc, recipient: tgChat }
            : s.route === 'discord-dm'
              ? { channel: 'discord' as const, account: dcAccount, recipient: dmUser }
              : s.route === 'discord-gateway'
                ? { channel: 'discord-gateway' as const, account: dcAccount, guild: dcGuild, recipient: dcChan }
                : { channel: 'discord-room' as const, account: dcAccount, guild: dcGuild, recipient: dcChan }
          : undefined;
        legacyJobs.push({
          legacyJobId: legacyId,
          name: s.name,
          area: s.area,
          revision: rev,
          scheduleKind: s.schedule,
          ...(s.calendar ? { calendar: s.calendar } : { minutes: s.minutes ?? 30 }),
          routeKind: isDel ? s.route : 'none',
          ...(route ? { route } : {}),
          ...(s.dynamicCategory ? { dynamicCategory: s.dynamicCategory } : {}),
          ...(s.fixedNotice ? { fixedNotice: s.fixedNotice } : {}),
          held: s.heldInDefault,
          suggestedDisposition: s.disposition,
          ...(s.code === 'W04' ? { hostPaths: ['/opt/legacy-host/w04.py'] } : {}),
        });
        mappings[legacyId] = { slotId: s.code, programId: `p${String(s.index).padStart(2, '0')}_${aIdx}` };
        const slotDue = s.schedule === 'calendar' && s.calendar ? calendarNext(s.calendar, nowMs - 60_000) : nowMs;
        const params =
          s.area === 'scheduled-backup'
            ? { executeBackup: true }
            : s.area === 'reminder-eligibility'
              ? { quietNow: false, unansweredThresholdMs: 1_800_000 }
              : s.area === 'telegram-owner'
                ? {
                    ...sampleProcessorParams(s, slotDue, agent, aDir),
                    verifiedOwnerChatId: tgChat,
                    approvedOwnerChatId: tgChat,
                    botAccountId: tgAcc,
                    approvedBotAccountId: tgAcc,
                  }
                : sampleProcessorParams(s, slotDue, agent, aDir);
        if (isDel && s.route === 'discord-gateway') {
          bySlotId[s.code] = {
            gatewayEvent: {
              messageId: `910${aIdx}000000000000001`,
              channelId: dcChan,
              guildId: dcGuild,
              authorId: `60${aIdx}000000000000001`,
              authorUsername: 'member',
              content: `<@${dcAccount}> check mention status`,
              mentionsBot: true,
              replyText: s.fixedNotice ?? 'Gateway mention acknowledged in originating channel.',
            },
          };
        } else if (isDel && s.dynamicCategory) {
          bySlotId[s.code] = { dynamicInput: { category: s.dynamicCategory, sourceScope: `scope:${s.code}`, params, expiresInMs: 7_200_000 } };
        } else if (!isDel && s.area === 'embedding-index') {
          // Real isolated local synthetic embedding worker fixture (no fabricated vectors or metadata-only claims).
          bySlotId[s.code] = {
            embeddingFixture: {
              providerId: `offline-embed-${agent}`,
              model: 'nomic-embed-text',
              dimensions: 4,
              mode: 'deterministic-synthetic',
            },
          };
        } else if (!isDel) {
          bySlotId[s.code] = { processorParams: params };
        }
      }

      const c1UpdatedAt = new Date(nowMs - 6 * 3_600_000).toISOString();
      const c1CreatedAt = new Date(nowMs - 7 * 3_600_000).toISOString();
      const encBytes = encryptLegacyRecoveryBundle(
        {
          memories: [{ id: 1, kind: 'fact', content: `${agent} keeps concise records`, happenedOn: new Date(nowMs - 24 * 3_600_000).toISOString().slice(0, 10) }],
          conversations: [{ id: 'c1', title: 'Main', private: false, partner: null, updatedAt: c1UpdatedAt }],
          messages: [{ id: 1, conversationId: 'c1', role: 'user', content: `Hello ${agent}`, createdAt: c1CreatedAt }],
          protectedRecords: [{ id: `prot-${agent}`, payload: 'sealed' }],
          discordPositions: [
            { channelId: `71${aIdx}000000000000001`, lastMessageId: '100', suspended: false },
            { channelId: `71${aIdx}000000000000002`, lastMessageId: '200', suspended: true },
          ],
          failedDeliveries: [{ recordId: `fail-${agent}`, channel: 'discord', payloadDigest: digest(`f-${agent}`), recordedAt: nowMs - 7_200_000 }],
          pendingObservations: [{ recordId: `pend-${agent}`, payloadDigest: digest(`p-${agent}`), recordedAt: nowMs - 7_200_000 }],
          libraryFiles: [{ relPath: 'doc.txt', contentBase64: libBytes.toString('base64') }],
        },
        bakPass,
      );
      const encPath = join(recDir, 'recovery', 'payload.enc');
      writeFileSync(encPath, encBytes);
      const encSha = sha256FileBounded(encPath);

      writeFileSync(
        join(recDir, 'legacy-manifest.json'),
        JSON.stringify({
          format: 'noetrel-legacy-recovery-set/1',
          sourceFingerprint: fp,
          snapshotCutoff: cutoffIso,
          sourceArchives: [
            { relPath: 'recovery/payload.enc', sha256: encSha, kind: 'source-archive' },
            { relPath: 'recovery/source.enc', sha256: srcSha, kind: 'source-archive' },
          ],
          encryptedPayloadRelPath: 'recovery/payload.enc',
          legacyJobs,
        } satisfies LegacyRecoverySetManifest),
      );
      const mapPath = join(aDir, 'map.json');
      const provPath = join(aDir, 'prov.json');
      writeFileSync(mapPath, JSON.stringify({ format: 'noetrel-legacy-job-map/1', mappings } satisfies LegacyJobMappingFile));
      writeFileSync(provPath, JSON.stringify({ format: 'noetrel-offline-provider-inputs/1', bySlotId } satisfies OfflineProviderInputsFile));

      // 1. Preflight — verify unresolvedHostPathReviews & capacity vs transfer readiness separation
      const preRes = runCli(['preflight', '--recovery-set', recDir, '--agent', agent, '--job-map', mapPath, '--out', preOut, '--min-free-gib', '0.1', '--offline', '--assert-complete']);
      assert.equal(preRes.status, 0, `preflight ${agent} failed: ${preRes.stderr}`);
      const preRep = readJson<OfflinePreflightReport>(join(preOut, 'preflight-report.json'));
      assert.equal(preRep.readiness.capacitySufficientToPrepare, true);
      assert.equal(preRep.readiness.readyForTransfer, false);
      assert.equal(preRep.unresolvedHostPathReviews.length, 1);
      assert.equal(preRep.unresolvedHostPathReviews[0]!.slotId, 'W04');
      const preReqs = readJson<UnsignedReviewRequests>(preRep.unsignedReviewRequestsPath);
      assert.equal(preReqs.unresolvedHostPathReviews.length, 1);
      assert.equal(preReqs.ownerApprovalRequests.length, 45);
      assert.equal(preReqs.independentReferenceRequests.length, 33);

      // 2. Prepare candidate (--assert-complete!)
      const prepRes = runCli(
        ['prepare-candidate', '--recovery-set', recDir, '--candidate-dir', candDir, '--agent', agent, '--job-map', mapPath, '--provider-inputs', provPath, '--recovery-passphrase-env', 'P45_PASS', '--backup-passphrase-env', 'P45_PASS', '--out', prepOut, '--offline', '--intercept-all', '--no-activation', '--assert-complete'],
        { P45_PASS: bakPass },
      );
      assert.equal(prepRes.status, 0, `prepare-candidate ${agent} failed: ${prepRes.stderr}`);
      const prepRep = readJson<OfflineCandidatePrepReport>(join(prepOut, 'preparation-report.json'));
      assert.equal(prepRep.replaySummary.totalJobs, 45);
      assert.equal(prepRep.replaySummary.scheduled, 33);
      assert.equal(prepRep.replaySummary.activeReplayed, 33);
      assert.equal(prepRep.replaySummary.suspended, 12);
      assert.equal(prepRep.replaySummary.blocked, 0);
      assert.equal(prepRep.replaySummary.missingInputs, 0);
      assert.equal(prepRep.replaySummary.complete, true);
      assert.equal(prepRep.preservedStateVerified.exactDiscordPositionsMatchPostRollback, true);
      assert.equal(prepRep.preservedStateVerified.exactDiscordPositionsMatchPostRestore, true);

      // 3. Independent signing + register-baseline + REAL-CLOCK protected verification (NO --simulate!)
      const keys = { inventory: genKeyPair(), reference: genKeyPair(), approval: genKeyPair(), recovery: genKeyPair() };
      const trust: AcceptanceTrustBundle = {
        format: 'noetrel-acceptance-trust/1',
        trustedKeys: { inventory: keys.inventory.pub, reference: keys.reference.pub, approval: keys.approval.pub, recovery: keys.recovery.pub },
        expectedBuildVersion: prov.version,
        ...(prov.commitSha ? { expectedCommitSha: prov.commitSha } : {}),
        expectedSourceTreeDigest: prov.sourceTreeDigest,
        maxEvidenceAgeHours: 24,
        minRequiredFreeGiB: 0.1,
      };
      const resultBySlot = new Map(prepRep.slotResults.map((r) => [r.slotId, r]));
      const invPayload: SignedInventoryPayload = {
        format: 'noetrel-signed-inventory/1',
        agent,
        expectedCount: 45,
        sourceFingerprint: fp,
        snapshotCutoff: cutoffIso,
        jobs: MATRIX_SLOTS.map((s) => ({
          slotId: s.code,
          sourceId: stableSourceIdFromLegacy(`legacy.${agent}.${s.code}`),
          revision: digest(`rev45-${agent}-${s.code}`),
          programId: `p${String(s.index).padStart(2, '0')}_${aIdx}`,
          area: s.area,
          routeKind: s.route !== 'none' && !s.heldInDefault ? s.route : 'none',
          scheduleKind: s.schedule,
        })),
      };
      const slots: IndependentExpectedSlot[] = [];
      const approvals: SignedOwnerApprovalItem[] = [];
      for (const s of MATRIX_SLOTS) {
        const sr = resultBySlot.get(s.code)!;
        const isDel = s.route !== 'none' && !s.heldInDefault;
        const route = isDel
          ? s.route === 'telegram'
            ? { channel: 'telegram' as const, account: tgAcc, recipient: tgChat }
            : s.route === 'discord-dm'
              ? { channel: 'discord' as const, account: dcAccount, recipient: dmUser }
              : s.route === 'discord-gateway'
                ? { channel: 'discord-gateway' as const, account: dcAccount, guild: dcGuild, recipient: dcChan }
                : { channel: 'discord-room' as const, account: dcAccount, guild: dcGuild, recipient: dcChan }
          : undefined;
        const destHash = route ? digest(JSON.stringify([agent, route])) : undefined;
        const baseExp = independentExpectedForSlot(s, sr.due, agent);
        const exp =
          s.area === 'session-window'
            ? (() => {
                const sessions = [{ id: 'c1', messages: 1, updatedAt: c1UpdatedAt }];
                const expectedOutputs = { windowCount: 1, messageCount: 1, sessions, checksum: digest(JSON.stringify(sessions)) };
                return {
                  ...baseExp,
                  expectedOutputs,
                  expectedOutputDigest: digest(JSON.stringify({ area: 'session-window', agent, outputs: expectedOutputs })),
                };
              })()
            : s.code === 'W09'
            ? {
                ...baseExp,
                expectedOutputs: {
                  inserted: 1,
                  deduped: 0,
                  expired: 0,
                  activeCount: 1,
                  nextCursor: (bySlotId.W09!.processorParams!.events as { observedAt: number }[])[0]!.observedAt,
                },
              }
            : s.code === 'W12'
              ? {
                  ...baseExp,
                  expectedOutputs: {
                    dueReminders: [],
                    unansweredConversations: ['c1'],
                    quietSuppressed: false,
                  },
                }
              : s.code === 'W22'
                ? (() => {
                    const model = 'nomic-embed-text';
                    const baseUrl = `http://127.0.0.1/offline-embed-${agent}/v1`;
                    const scope = createHash('sha256').update(JSON.stringify([`offline-embed-${agent}`, 'openai-compatible', baseUrl, model])).digest('hex').slice(0, 24);
                    const memText = `${agent} keeps concise records`;
                    const sig = `${scope}:${createHash('sha256').update(memText).digest('hex').slice(0, 24)}`;
                    const vecArr = Float32Array.from(deterministicSyntheticEmbedding(agent, model, `search_document: ${memText}`, 4));
                    let normSq = 0;
                    for (const x of vecArr) normSq += x * x;
                    const norm = Math.sqrt(normSq) || 1;
                    for (let i = 0; i < vecArr.length; i++) vecArr[i] /= norm;
                    const vecSha = createHash('sha256').update(new Uint8Array(vecArr.buffer)).digest('hex');
                    const memorySetDigest = digest(JSON.stringify([[1, 'fact', createHash('sha256').update(memText).digest('hex')]]));
                    const vectorsDigest = digest(JSON.stringify([[1, model, sig, vecSha]]));
                    const summary = {
                      complete: true,
                      status: 'indexed',
                      model,
                      scope,
                      indexedCount: 1,
                      totalCandidates: 1,
                      pendingCount: 0,
                      staleCount: 0,
                      invalidVectorCount: 0,
                      excludedSuperseded: 0,
                      workerScheduled: true,
                      workerVerified: true,
                      executionOrigin: 'synthetic-local-fixture',
                      dimensions: 4,
                      memorySetDigest,
                      vectorsDigest,
                    };
                    const expectedOutputs = { ...summary, checksum: digest(JSON.stringify(summary)) };
                    return {
                      ...baseExp,
                      expectedOutputs,
                      expectedOutputDigest: digest(JSON.stringify({ area: 'embedding-index', agent, outputs: expectedOutputs })),
                    };
                  })()
                : baseExp;
        const allowProj = sr.executionMode === 'projected-schedule';
        slots.push({
          slotId: s.code,
          sourceId: stableSourceIdFromLegacy(`legacy.${agent}.${s.code}`),
          programId: sr.programId,
          expectedRevision: digest(`rev45-${agent}-${s.code}`),
          area: s.area,
          expectedDisposition: s.disposition,
          expectedRouteKind: isDel ? s.route : 'none',
          ...(destHash ? { expectedDestinationHash: destHash } : {}),
          ...(route ? { expectedRoute: route } : {}),
          ...(allowProj ? { allowProjectedScheduleEvidence: true } : {}),
          ...(exp.expectedOutputs ? { expectedOutputs: exp.expectedOutputs } : {}),
          ...(exp.expectedOutputDigest ? { expectedOutputDigest: exp.expectedOutputDigest } : {}),
          ...(exp.expectedDeliveryDigest ? { expectedDeliveryDigest: exp.expectedDeliveryDigest } : {}),
          ...(exp.expectedDeliveryContains ? { expectedDeliveryContains: exp.expectedDeliveryContains } : {}),
          referenceSource: exp.referenceSource,
          evidenceId: digest(`ev45-${agent}-${s.code}`),
        });
        approvals.push({
          slotId: s.code,
          sourceId: stableSourceIdFromLegacy(`legacy.${agent}.${s.code}`),
          revision: digest(`rev45-${agent}-${s.code}`),
          disposition: s.disposition,
          ...(destHash ? { destinationHash: destHash } : {}),
          ...(allowProj ? { allowProjectedScheduleEvidence: true } : {}),
          approved: true,
        });
      }
      const appPayload: SignedOwnerApprovalsPayload = { format: 'noetrel-owner-approvals/1', agent, sourceFingerprint: fp, approvedAt: new Date().toISOString(), approvals };
      const offDev = { format: 'noetrel-off-device-recovery/1' as const, agent, mediaId: `media-${agent}`, verifiedAt: new Date().toISOString(), archiveSha256s: prepRep.sourceArchiveSha256s };
      const recMan: SignedRecoveryManifestPayload = {
        format: 'noetrel-recovery-manifest/1',
        agent,
        sourceFingerprint: fp,
        snapshotCutoff: cutoffIso,
        candidateDbRelPath: 'sara.db',
        sourceArchives: [
          { relPath: prepRep.backupSummary.archiveRelPath, sha256: prepRep.backupSummary.archiveSha256, kind: 'native-backup-chain', backupAgentId: agent, passphraseEnv: 'P45_PASS', expectedChainLength: 1 },
          { relPath: 'recovery/payload.enc', sha256: encSha, kind: 'source-archive' },
          { relPath: 'recovery/source.enc', sha256: srcSha, kind: 'source-archive' },
        ],
        baselineCounts: {
          memories: 1,
          conversations: 1,
          messages: 1,
          protectedRecords: 1,
          activeDiscordPositions: 1,
          suspendedDiscordPositions: 1,
          failedDeliveries: 1,
          pendingObservations: 1,
          discordPositionDigests: {
            [`71${aIdx}000000000000001`]: { lastMessageId: '100', suspended: false },
            [`71${aIdx}000000000000002`]: { lastMessageId: '200', suspended: true },
          },
          preservedDeliveryDigests: {
            [`fail-${agent}`]: { status: 'failed', payloadDigest: digest(`f-${agent}`) },
          },
        },
        minRequiredFreeGiB: 0.1,
        offDeviceRecovery: { payload: offDev, signature: signAcceptancePayload('noetrel-off-device-recovery/1', offDev, keys.recovery.priv) },
      };
      const refPayload: SignedReferencePayload = {
        format: 'noetrel-acceptance-reference/1',
        agent,
        sourceFingerprint: fp,
        snapshotCutoff: cutoffIso,
        evidenceGeneratedAt: new Date().toISOString(),
        maxEvidenceAgeHours: 24,
        expectedCount: 45,
        slots,
        ownerApprovals: { payload: appPayload, signature: signAcceptancePayload('noetrel-owner-approvals/1', appPayload, keys.approval.priv) },
        recoveryManifest: { payload: recMan, signature: signAcceptancePayload('noetrel-recovery-manifest/1', recMan, keys.recovery.priv) },
      };
      const trustP = join(evDir, 'trust.json');
      const invP = join(evDir, 'inv.json');
      const refP = join(evDir, 'ref.json');
      writeFileSync(trustP, JSON.stringify(trust));
      writeFileSync(invP, JSON.stringify({ payload: invPayload, signature: signAcceptancePayload('noetrel-signed-inventory/1', invPayload, keys.inventory.priv) }));
      writeFileSync(refP, JSON.stringify({ payload: refPayload, signature: signAcceptancePayload('noetrel-acceptance-reference/1', refPayload, keys.reference.priv) }));

      const regRes = runCli(['register-baseline', '--agent-dir', candDir, '--agent', agent, '--inventory', invP, '--reference', refP, '--trust', trustP, '--offline']);
      assert.equal(regRes.status, 0, `register-baseline ${agent} failed: ${regRes.stderr}`);

      const repPath = join(verOut, 'rep.json');
      const verRes = runCli(
        ['--snapshot', candDir, '--agent', agent, '--inventory', invP, '--reference', refP, '--trust', trustP, '--offline', '--intercept-all', '--no-activation', '--assert-complete', '--report', repPath],
        { P45_PASS: bakPass },
      );
      const rep = readJson<ProtectedAcceptanceReport>(repPath);
      assert.equal(verRes.status, 0, `Protected verification ${agent} failed: ${JSON.stringify(rep.blockers)}`);
      assert.equal(rep.readyForCompleteRetirement, true);
      assert.equal(rep.workflowParity.fullyOperationalCount, 33);
      assert.equal(rep.workflowParity.heldCount, 12);
      assert.equal(rep.transferAuthorization.authorized, false);

      // Run the 5 negative variants on agent 0 only (missing dynamic input, wrong-agent/stale signature in preflight, host-path unresolved, missing media attestation, held slot send)!
      if (aIdx === 0) {
        // (1) Missing dynamic input -> prepare-candidate --assert-complete exits nonzero & still emits unsigned-review-requests.json!
        const missProv = JSON.parse(JSON.stringify(bySlotId)) as OfflineProviderInputsFile['bySlotId'];
        delete missProv.W14;
        const missProvPath = join(aDir, 'prov-miss.json');
        writeFileSync(missProvPath, JSON.stringify({ format: 'noetrel-offline-provider-inputs/1', bySlotId: missProv }));
        const missCand = join(aDir, 'cand-miss');
        const missOut = join(aDir, 'prep-miss');
        const missRes = runCli(
          ['prepare-candidate', '--recovery-set', recDir, '--candidate-dir', missCand, '--agent', agent, '--job-map', mapPath, '--provider-inputs', missProvPath, '--recovery-passphrase-env', 'P45_PASS', '--backup-passphrase-env', 'P45_PASS', '--out', missOut, '--offline', '--intercept-all', '--no-activation', '--assert-complete'],
          { P45_PASS: bakPass },
        );
        assert.notEqual(missRes.status, 0, 'Missing dynamic input must fail prepare-candidate --assert-complete');
        const missRep = readJson<OfflineCandidatePrepReport>(join(missOut, 'preparation-report.json'));
        assert.equal(missRep.replaySummary.complete, false);
        assert.equal(missRep.replaySummary.missingInputs, 1);
        assert.equal(missRep.replaySummary.activeReplayed, 32, 'Blocked/missing-input slot never counted as activeReplayed');
        assert.ok(readJson<UnsignedReviewRequests>(missRep.unsignedReviewRequestsPath).ownerApprovalRequests.length === 45);

        // (2) Wrong-build / wrong-agent signatures MUST NOT suppress preflight unsigned requests!
        const badTrust: AcceptanceTrustBundle = { ...trust, expectedCommitSha: '0000'.repeat(10) };
        const badTrustP = join(aDir, 'bad-trust.json');
        writeFileSync(badTrustP, JSON.stringify(badTrust));
        const badPreOut = join(aDir, 'pre-bad-trust');
        const badPre = runOfflinePreflight({ recoverySetDir: recDir, agent, outDir: badPreOut, jobMapPath: mapPath, inventoryPath: invP, referencePath: refP, trustPath: badTrustP, minRequiredFreeGiB: 0.1 });
        const badPreReqs = readJson<UnsignedReviewRequests>(badPre.unsignedReviewRequestsPath);
        assert.equal(badPreReqs.ownerApprovalRequests.length, 45, 'Wrong-build trust must never suppress owner approval requests');
        assert.equal(badPreReqs.independentReferenceRequests.length, 33, 'Wrong-build trust must never suppress reference requests');

        // (3) Unresolved host-path in signed inventory -> HOST_PATH_UNRESOLVED!
        const hpInv = JSON.parse(JSON.stringify(invPayload)) as SignedInventoryPayload;
        hpInv.jobs.find((j) => j.slotId === 'W04')!.unresolvedHostPaths = ['/opt/legacy-host/w04.py'];
        const hpInvP = join(aDir, 'inv-hp.json');
        writeFileSync(hpInvP, JSON.stringify({ payload: hpInv, signature: signAcceptancePayload('noetrel-signed-inventory/1', hpInv, keys.inventory.priv) }));
        const hpRep = join(verOut, 'rep-hp.json');
        const hpRes = runCli(['--snapshot', candDir, '--agent', agent, '--inventory', hpInvP, '--reference', refP, '--trust', trustP, '--offline', '--intercept-all', '--no-activation', '--assert-complete', '--report', hpRep], { P45_PASS: bakPass });
        assert.notEqual(hpRes.status, 0);
        assert.ok(readJson<ProtectedAcceptanceReport>(hpRep).blockers.some((b) => b.code === 'HOST_PATH_UNRESOLVED'));

        // (4) Missing off-device media attestation -> OFF_DEVICE_UNATTESTED!
        const noOffRef = JSON.parse(JSON.stringify(refPayload)) as SignedReferencePayload;
        (noOffRef.recoveryManifest.payload as unknown as Record<string, unknown>).offDeviceRecovery = undefined;
        noOffRef.recoveryManifest.signature = signAcceptancePayload('noetrel-recovery-manifest/1', noOffRef.recoveryManifest.payload, keys.recovery.priv);
        const noOffRefP = join(aDir, 'ref-no-off.json');
        writeFileSync(noOffRefP, JSON.stringify({ payload: noOffRef, signature: signAcceptancePayload('noetrel-acceptance-reference/1', noOffRef, keys.reference.priv) }));
        const noOffRep = join(verOut, 'rep-no-off.json');
        const noOffRes = runCli(['--snapshot', candDir, '--agent', agent, '--inventory', invP, '--reference', noOffRefP, '--trust', trustP, '--offline', '--intercept-all', '--no-activation', '--assert-complete', '--report', noOffRep], { P45_PASS: bakPass });
        assert.notEqual(noOffRes.status, 0);
        assert.ok(readJson<ProtectedAcceptanceReport>(noOffRep).blockers.some((b) => b.code === 'OFF_DEVICE_UNATTESTED'));

        // (5) Held slot attempting to deliver (unauthorized delivery receipt inserted on W01) -> HELD_WORKFLOW_DELIVERED!
        const heldCand = join(aDir, 'cand-held-send');
        cpSync(candDir, heldCand, { recursive: true });
        {
          const d = new DatabaseSync(join(heldCand, 'sara.db'));
          d.prepare("INSERT INTO ops_delivery_evidence(agent,program_id,version,source_digest,due,route_hash,channel,account,guild,recipient,payload_digest,payload_text,status,executed_at,execution_mode) VALUES(?,'p01_0',1,?,?,?,'telegram','999990',NULL,'44440',?, 'unauthorized', 'acknowledged', ?, 'live-window')")
            .run(agent, digest(`rev45-${agent}-W01`), nowMs, digest('r'), digest('unauthorized'), nowMs);
          d.close();
        }
        const heldRep = join(verOut, 'rep-held-send.json');
        const heldRes = runCli(['--snapshot', heldCand, '--agent', agent, '--inventory', invP, '--reference', refP, '--trust', trustP, '--offline', '--intercept-all', '--no-activation', '--assert-complete', '--report', heldRep], { P45_PASS: bakPass });
        assert.notEqual(heldRes.status, 0);
        assert.ok(readJson<ProtectedAcceptanceReport>(heldRep).blockers.some((b) => b.code === 'HELD_WORKFLOW_DELIVERED'));
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('REH-04: large-file handling (>2 GiB sparse archive bounded-memory SHA-256 + preflight & .nbak v1 early cap enforcement with lossless instructions)', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'reh-large-'));
  try {
    const recDir = join(workDir, 'large-rec');
    const preOut = join(workDir, 'pre-out');
    mkdirSync(join(recDir, 'recovery'), { recursive: true });

    // 1. Create a real 2.15 GiB sparse archive (> 2 GiB - 1 byte Node readFileSync cap!)
    const sparsePath = join(recDir, 'recovery', 'big-sparse.bin');
    const SPARSE_BYTES = 2_300_000_000; // ~2.14 GiB (> 2,147,483,647)
    const fd = openSync(sparsePath, 'w');
    try {
      ftruncateSync(fd, SPARSE_BYTES);
    } finally {
      closeSync(fd);
    }
    const bigSha = sha256FileBounded(sparsePath);
    assert.match(bigSha, /^[0-9a-f]{64}$/);

    const cutoffIso = new Date(Date.now() - 3_600_000).toISOString();
    writeFileSync(
      join(recDir, 'legacy-manifest.json'),
      JSON.stringify({
        format: 'noetrel-legacy-recovery-set/1',
        sourceFingerprint: digest(`big-fp-${bigSha}`),
        snapshotCutoff: cutoffIso,
        sourceArchives: [{ relPath: 'recovery/big-sparse.bin', sha256: bigSha, kind: 'source-archive' }],
        eligibleData: { memories: [], conversations: [], messages: [], protectedRecords: [], discordPositions: [], failedDeliveries: [], pendingObservations: [] },
        legacyJobs: [{ legacyJobId: 'big.job', name: 'Big job', area: 'health-integrity', revision: digest('big-rev'), scheduleKind: 'interval', minutes: 30, routeKind: 'none' }],
      } satisfies LegacyRecoverySetManifest),
    );

    // Preflight hashes >2 GiB sparse archive cleanly in constant 4 MiB RAM and emits guidance!
    const preRep = runOfflinePreflight({ recoverySetDir: recDir, agent: 'large-test', outDir: preOut, minRequiredFreeGiB: 0.1 });
    assert.equal(preRep.archivesVerified, 1);
    assert.equal(preRep.largeFileAssessment.boundedChecksumUsed, true);
    assert.equal(preRep.largeFileAssessment.maxSingleArchiveBytes, SPARSE_BYTES);
    assert.equal(preRep.largeFileAssessment.exceedsNodeReadFileCap, true);
    assert.ok(preRep.largeFileAssessment.packagingGuidance.length > 0);
    assert.equal(preRep.readiness.readyForCandidatePreparation, true);

    // 2. Oversized encrypted JSON payload (>512 MiB sparse) fails preflight early with precise limit + lossless packaging instructions!
    const bigJsonPath = join(recDir, 'recovery', 'oversized-payload.enc');
    const fd2 = openSync(bigJsonPath, 'w');
    try {
      ftruncateSync(fd2, 600 * 1024 * 1024);
    } finally {
      closeSync(fd2);
    }
    const bigJsonSha = sha256FileBounded(bigJsonPath);
    writeFileSync(
      join(recDir, 'legacy-manifest.json'),
      JSON.stringify({
        format: 'noetrel-legacy-recovery-set/1',
        sourceFingerprint: digest(`big-json-fp-${bigJsonSha}`),
        snapshotCutoff: cutoffIso,
        sourceArchives: [{ relPath: 'recovery/oversized-payload.enc', sha256: bigJsonSha, kind: 'source-archive' }],
        encryptedPayloadRelPath: 'recovery/oversized-payload.enc',
        legacyJobs: [{ legacyJobId: 'big.job', name: 'Big job', area: 'health-integrity', revision: digest('big-rev'), scheduleKind: 'interval', minutes: 30, routeKind: 'none' }],
      } satisfies LegacyRecoverySetManifest),
    );
    const badPre = runOfflinePreflight({ recoverySetDir: recDir, agent: 'large-test', outDir: join(workDir, 'pre-bad'), minRequiredFreeGiB: 0.1 });
    assert.equal(badPre.readiness.largeFileCompatible, false);
    assert.equal(badPre.readyForCandidatePreparation, false);
    assert.ok(badPre.archiveErrors.some((e) => e.includes('512 MiB') && e.includes('losslessly')));

    // 3. Oversized candidate file (>1 GiB) inside agentDir fails createAgentBackup early BEFORE readFileSync with precise limit + lossless instructions!
    const agentDir = join(workDir, 'agent-big');
    mkdirSync(join(agentDir, 'library'), { recursive: true });
    const hugeLib = join(agentDir, 'library', 'huge.bin');
    const fd3 = openSync(hugeLib, 'w');
    try {
      ftruncateSync(fd3, 1_200_000_000);
    } finally {
      closeSync(fd3);
    }
    assert.throws(
      () =>
        createAgentBackup({
          agentId: 'large-test',
          agentDir,
          outFile: join(agentDir, 'agent-backups', 'out.nbak'),
          passphrase: 'Strong-Large-File-Test-Passphrase-2026!',
          availableBytesProbe: () => 50_000_000_000,
        }),
      /exceeds \.nbak v1 single-file creation limit.*1 GiB.*recovery\//i,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5 });
  }
});
