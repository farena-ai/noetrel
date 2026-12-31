#!/usr/bin/env node
// Offline, non-activating Noetrel Migration Acceptance CLI.
// Supports FIVE explicit modes:
//   1) Synthetic acceptance mode (safe anywhere):
//      NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts --synthetic --agents 3 --slots 45 --offline --intercept-all --assert-complete
//   2) Read-only preflight over an approved legacy recovery set (produces unsigned review requests):
//      NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts preflight --recovery-set <dir> --agent <id> --out <dir> [--job-map <map>] [--inventory <inv>] [--reference <ref>] [--trust <trust>] --offline
//   3) Offline isolated candidate preparation (import, safe staged defaults, intercepted replay, rollback, .nbak + restore drill):
//      NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts prepare-candidate --recovery-set <dir> --candidate-dir <dir> --agent <id> --out <dir> [--job-map <map>] [--provider-inputs <inputs>] [--recovery-passphrase-env <ENV>] [--backup-passphrase-env <ENV>] --offline --intercept-all --no-activation
//   4) Offline authenticated baseline registration (clean production entry point — zero test-only DB insertion):
//      NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts register-baseline --agent-dir <dir> --agent <id> --inventory <signed-inv> --reference <signed-ref> --trust <trust> --offline
//   5) Protected Mac acceptance verification (fail-closed, real clock/disk/build provenance unless explicit --simulate):
//      NOETREL_STRICT_AGENTS=1 node scripts/migration-acceptance.ts --snapshot "$SNAPSHOT" --agent "$AGENT" --reference "$GOLDEN" --inventory "$SIGNED_INVENTORY" --trust "$TRUST" --offline --intercept-all --no-activation --assert-complete --report "$ENCRYPTED_REPORT"
//
// Safety invariants:
// - Refuses execution unless NOETREL_STRICT_AGENTS=1 and --offline are set (plus --intercept-all for assessment/replay runs).
// - Never defaults to a live installation or existing owner data directory.
// - Never trusts caller-supplied commit SHAs; independently measures build provenance.
// - Protects real wall clock and disk capacity from --now / --free-gib-override unless explicit --simulate is set.
// - Never mints private keys, owner approvals, independent references, off-device attestations, or fake receipts.
// - Never mutates original recovery sets/snapshots, never activates a target, never sends live messages.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setNetTransport, setPrivateLocal } from '../src/net-guard.ts';
import { MATRIX_SLOTS, runFullSyntheticAcceptance } from '../src/preservation/acceptance-matrix.ts';
import {
  assertSafeLocalPath,
  verifyProtectedAcceptance,
  type AcceptanceTrustBundle,
  type SignedInventoryArtifact,
  type SignedReferenceArtifact,
} from '../src/preservation/acceptance-verifier.ts';
import {
  convertLegacyLargeBackup,
  restoreCombinedAgentBackup,
  restoreLegacyLargeBackup,
  verifyLegacyLargeBackup,
} from '../src/preservation/agent-backup.ts';
import { registerAuthenticatedBaseline } from '../src/preservation/evidence.ts';
import { prepareOfflineCandidate, reconcilePreparedInputs, runOfflinePreflight } from '../src/preservation/offline-rehearsal.ts';

interface CliArgs {
  subcommand?:
    | 'register-baseline'
    | 'preflight'
    | 'prepare-candidate'
    | 'reconcile-inputs'
    | 'verify-legacy-backup'
    | 'recover-legacy-backup'
    | 'convert-legacy-backup'
    | 'restore-combined-backup';
  synthetic: boolean;
  agents: number;
  slots: number;
  offline: boolean;
  interceptAll: boolean;
  noActivation: boolean;
  assertComplete: boolean;
  simulate: boolean;
  snapshot?: string;
  reference?: string;
  inventory?: string;
  trust?: string;
  report?: string;
  agentDir?: string;
  agent?: string;
  recoverySet?: string;
  candidateDir?: string;
  outDir?: string;
  file?: string;
  baseFile?: string;
  archiveDir?: string;
  targetDir?: string;
  externalArchiveDir?: string;
  outBackupFile?: string;
  outExternalDir?: string;
  jobMap?: string;
  providerInputs?: string;
  recoveryPassphraseEnv?: string;
  backupPassphraseEnv?: string;
  writeBackupPassphraseFile: boolean;
  minFreeGiB?: number;
  freeGiBOverride?: number;
  nowIso?: string;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const out: CliArgs = {
    synthetic: false,
    agents: 3,
    slots: 45,
    offline: false,
    interceptAll: false,
    noActivation: false,
    assertComplete: false,
    simulate: false,
    writeBackupPassphraseFile: false,
  };
  let start = 0;
  if (
    argv[0] === 'register-baseline' ||
    argv[0] === 'preflight' ||
    argv[0] === 'prepare-candidate' ||
    argv[0] === 'reconcile-inputs' ||
    argv[0] === 'verify-legacy-backup' ||
    argv[0] === 'recover-legacy-backup' ||
    argv[0] === 'convert-legacy-backup' ||
    argv[0] === 'restore-combined-backup'
  ) {
    out.subcommand = argv[0];
    start = 1;
  }
  for (let i = start; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--synthetic':
        out.synthetic = true;
        break;
      case '--agents':
        out.agents = Number(argv[++i]);
        break;
      case '--slots':
        out.slots = Number(argv[++i]);
        break;
      case '--offline':
        out.offline = true;
        break;
      case '--intercept-all':
        out.interceptAll = true;
        break;
      case '--no-activation':
        out.noActivation = true;
        break;
      case '--assert-complete':
        out.assertComplete = true;
        break;
      case '--simulate':
        out.simulate = true;
        break;
      case '--snapshot':
        out.snapshot = argv[++i];
        break;
      case '--reference':
        out.reference = argv[++i];
        break;
      case '--inventory':
        out.inventory = argv[++i];
        break;
      case '--trust':
        out.trust = argv[++i];
        break;
      case '--report':
        out.report = argv[++i];
        break;
      case '--agent-dir':
        out.agentDir = argv[++i];
        break;
      case '--agent':
        out.agent = argv[++i];
        break;
      case '--recovery-set':
        out.recoverySet = argv[++i];
        break;
      case '--candidate-dir':
        out.candidateDir = argv[++i];
        break;
      case '--out':
        out.outDir = argv[++i];
        break;
      case '--file':
        out.file = argv[++i];
        break;
      case '--base-file':
        out.baseFile = argv[++i];
        break;
      case '--archive-dir':
        out.archiveDir = argv[++i];
        break;
      case '--target-dir':
        out.targetDir = argv[++i];
        break;
      case '--external-archive-dir':
        out.externalArchiveDir = argv[++i];
        break;
      case '--out-backup':
        out.outBackupFile = argv[++i];
        break;
      case '--out-external-dir':
        out.outExternalDir = argv[++i];
        break;
      case '--job-map':
        out.jobMap = argv[++i];
        break;
      case '--provider-inputs':
        out.providerInputs = argv[++i];
        break;
      case '--recovery-passphrase-env':
        out.recoveryPassphraseEnv = argv[++i];
        break;
      case '--backup-passphrase-env':
        out.backupPassphraseEnv = argv[++i];
        break;
      case '--write-backup-passphrase-file':
        out.writeBackupPassphraseFile = true;
        break;
      case '--min-free-gib':
        out.minFreeGiB = Number(argv[++i]);
        break;
      case '--free-gib-override':
        out.freeGiBOverride = Number(argv[++i]);
        break;
      case '--now':
        out.nowIso = argv[++i];
        break;
      default:
        throw Error(`Unknown argument: ${a}`);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (process.env.NOETREL_STRICT_AGENTS !== '1') {
    throw Error('Refusing acceptance run without NOETREL_STRICT_AGENTS=1');
  }
  if (!args.offline) {
    throw Error('Refusing acceptance run without --offline');
  }

  // Enforce strict offline transport interceptor globally (zero live network egress allowed!).
  setNetTransport(async (url) => {
    throw Error(`Offline acceptance runner blocked external transport attempt: ${String(url)}`);
  });

  try {
    // Bounded-memory legacy >1.5 GiB v1 backup verification / restoration / conversion & combined recovery
    if (args.subcommand === 'verify-legacy-backup') {
      const pass = args.backupPassphraseEnv ? process.env[args.backupPassphraseEnv] : undefined;
      if (!args.file || !args.agent || !pass) {
        throw Error('verify-legacy-backup requires --file, --agent, --backup-passphrase-env, and --offline');
      }
      const res = await verifyLegacyLargeBackup({
        file: assertSafeLocalPath(args.file, '--file'),
        expectedAgentId: args.agent,
        passphrase: pass,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (args.subcommand === 'recover-legacy-backup') {
      const pass = args.backupPassphraseEnv ? process.env[args.backupPassphraseEnv] : undefined;
      if (!args.file || !args.targetDir || !args.agent || !pass) {
        throw Error('recover-legacy-backup requires --file, --target-dir, --agent, --backup-passphrase-env, and --offline');
      }
      const res = await restoreLegacyLargeBackup({
        file: assertSafeLocalPath(args.file, '--file'),
        ...(args.baseFile ? { baseFile: assertSafeLocalPath(args.baseFile, '--base-file') } : {}),
        ...(args.archiveDir ? { archiveDir: assertSafeLocalPath(args.archiveDir, '--archive-dir') } : {}),
        targetDir: assertSafeLocalPath(args.targetDir, '--target-dir'),
        expectedAgentId: args.agent,
        passphrase: pass,
        ...(args.externalArchiveDir ? { externalArchiveDir: assertSafeLocalPath(args.externalArchiveDir, '--external-archive-dir') } : {}),
        requireCompleteRecovery: args.assertComplete,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (args.subcommand === 'convert-legacy-backup') {
      const pass = args.backupPassphraseEnv ? process.env[args.backupPassphraseEnv] : undefined;
      if (!args.file || !args.outBackupFile || !args.outExternalDir || !args.agent || !pass) {
        throw Error('convert-legacy-backup requires --file, --out-backup, --out-external-dir, --agent, --backup-passphrase-env, and --offline');
      }
      const res = await convertLegacyLargeBackup({
        file: assertSafeLocalPath(args.file, '--file'),
        ...(args.baseFile ? { baseFile: assertSafeLocalPath(args.baseFile, '--base-file') } : {}),
        ...(args.archiveDir ? { archiveDir: assertSafeLocalPath(args.archiveDir, '--archive-dir') } : {}),
        outBackupFile: assertSafeLocalPath(args.outBackupFile, '--out-backup'),
        outExternalDir: assertSafeLocalPath(args.outExternalDir, '--out-external-dir'),
        expectedAgentId: args.agent,
        passphrase: pass,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (args.subcommand === 'restore-combined-backup') {
      const pass = args.backupPassphraseEnv ? process.env[args.backupPassphraseEnv] : undefined;
      if (!args.file || !args.targetDir || !args.agent || !pass) {
        throw Error('restore-combined-backup requires --file, --target-dir, --agent, --backup-passphrase-env, and --offline');
      }
      const res = restoreCombinedAgentBackup({
        file: assertSafeLocalPath(args.file, '--file'),
        ...(args.baseFile ? { baseFile: assertSafeLocalPath(args.baseFile, '--base-file') } : {}),
        ...(args.archiveDir ? { archiveDir: assertSafeLocalPath(args.archiveDir, '--archive-dir') } : {}),
        targetDir: assertSafeLocalPath(args.targetDir, '--target-dir'),
        expectedAgentId: args.agent,
        passphrase: pass,
        ...(args.externalArchiveDir ? { externalArchiveDir: assertSafeLocalPath(args.externalArchiveDir, '--external-archive-dir') } : {}),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    // Mode 1: Read-only preflight over an approved legacy recovery set
    if (args.subcommand === 'preflight') {
      setPrivateLocal(true);
      if (!args.recoverySet || !args.agent || !args.outDir) {
        throw Error('preflight requires --recovery-set, --agent, --out, and --offline');
      }
      if ((args.nowIso || args.freeGiBOverride !== undefined) && !args.simulate) {
        throw Error('Refusing --now or --free-gib-override in preflight without explicit --simulate');
      }
      const rep = runOfflinePreflight({
        recoverySetDir: args.recoverySet,
        agent: args.agent,
        outDir: args.outDir,
        ...(args.jobMap ? { jobMapPath: args.jobMap } : {}),
        ...(args.inventory ? { inventoryPath: args.inventory } : {}),
        ...(args.reference ? { referencePath: args.reference } : {}),
        ...(args.trust ? { trustPath: args.trust } : {}),
        ...(args.minFreeGiB !== undefined ? { minRequiredFreeGiB: args.minFreeGiB } : {}),
        allowSimulationOverrides: args.simulate,
        ...(args.nowIso ? { now: new Date(args.nowIso) } : {}),
        ...(args.freeGiBOverride !== undefined ? { freeGiBOverride: args.freeGiBOverride } : {}),
      });
      console.log(JSON.stringify(rep, null, 2));
      if (args.assertComplete && !rep.readyForCandidatePreparation) {
        throw Error(`Preflight blocked: ${rep.archiveErrors.join(' | ') || 'insufficient disk headroom'}`);
      }
      return;
    }

    // Mode 2: Offline isolated candidate preparation (import, replay, rollback, .nbak & disposable restore)
    if (args.subcommand === 'prepare-candidate') {
      if (!args.interceptAll) throw Error('prepare-candidate requires --intercept-all');
      if (!args.noActivation) throw Error('prepare-candidate requires --no-activation');
      if (!args.recoverySet || !args.candidateDir || !args.agent || !args.outDir) {
        throw Error('prepare-candidate requires --recovery-set, --candidate-dir, --agent, --out, --offline, --intercept-all, and --no-activation');
      }
      if (args.nowIso && !args.simulate) {
        throw Error('Refusing --now in prepare-candidate without explicit --simulate');
      }
      const recPass = args.recoveryPassphraseEnv ? process.env[args.recoveryPassphraseEnv] : undefined;
      const bakPass = args.backupPassphraseEnv ? process.env[args.backupPassphraseEnv] : undefined;
      const rep = await prepareOfflineCandidate({
        recoverySetDir: args.recoverySet,
        candidateDir: args.candidateDir,
        agent: args.agent,
        outDir: args.outDir,
        ...(args.jobMap ? { jobMapPath: args.jobMap } : {}),
        ...(args.providerInputs ? { providerInputsPath: args.providerInputs } : {}),
        ...(args.inventory ? { inventoryPath: args.inventory } : {}),
        ...(args.reference ? { referencePath: args.reference } : {}),
        ...(args.trust ? { trustPath: args.trust } : {}),
        ...(recPass ? { recoveryPassphrase: recPass } : {}),
        ...(bakPass ? { backupPassphrase: bakPass } : {}),
        writeBackupPassphraseFile: args.writeBackupPassphraseFile,
        allowSimulationOverrides: args.simulate,
        ...(args.nowIso ? { now: new Date(args.nowIso) } : {}),
      });
      console.log(JSON.stringify(rep, null, 2));
      if (args.assertComplete && !rep.replaySummary.complete) {
        const bad = rep.slotResults
          .filter((s) => s.status === 'blocked' || s.status === 'missing-input' || s.status === 'incomplete' || s.status === 'failed')
          .map((s) => `${s.slotId}:${s.status}${s.reason ? ` (${s.reason})` : ''}`);
        throw Error(`Candidate preparation incomplete (${bad.length} unresolved slot(s)): ${bad.join(' | ')}`);
      }
      return;
    }

    // Mode 2b: Offline non-destructive compatibility reconciliation for previously prepared inputs
    if (args.subcommand === 'reconcile-inputs') {
      setPrivateLocal(true);
      if (!args.recoverySet || !args.agent || !args.outDir) {
        throw Error('reconcile-inputs requires --recovery-set, --agent, --out, and --offline');
      }
      const rep = reconcilePreparedInputs({
        recoverySetDir: args.recoverySet,
        agent: args.agent,
        outDir: args.outDir,
        ...(args.jobMap ? { jobMapPath: args.jobMap } : {}),
        ...(args.providerInputs ? { providerInputsPath: args.providerInputs } : {}),
        ...(args.inventory ? { priorInventoryPath: args.inventory } : {}),
        ...(args.reference ? { priorReferencePath: args.reference } : {}),
        ...(args.candidateDir ? { candidateDir: args.candidateDir } : {}),
      });
      console.log(JSON.stringify(rep, null, 2));
      if (args.assertComplete && !rep.summary.compatible) {
        throw Error(`Compatibility reconciliation found ${rep.summary.totalFindings} issue(s) needing update/review`);
      }
      return;
    }

    // Mode 3: Supported offline baseline registration entry point
    if (args.subcommand === 'register-baseline') {
      setPrivateLocal(true);
      if (!args.agentDir || !args.agent || !args.inventory || !args.reference) {
        throw Error('register-baseline requires --agent-dir, --agent, --inventory, --reference, and --trust');
      }
      if (args.nowIso && !args.simulate) {
        throw Error('Refusing --now in register-baseline without explicit --simulate');
      }
      const trustPath = args.trust ?? process.env.NOETREL_ACCEPTANCE_TRUST;
      if (!trustPath) throw Error('register-baseline requires --trust (or NOETREL_ACCEPTANCE_TRUST)');
      const agentDir = assertSafeLocalPath(args.agentDir, '--agent-dir');
      const invPath = assertSafeLocalPath(args.inventory, '--inventory');
      const refPath = assertSafeLocalPath(args.reference, '--reference');
      const trPath = assertSafeLocalPath(trustPath, '--trust');
      const inv = JSON.parse(readFileSync(invPath, 'utf8')) as SignedInventoryArtifact;
      const ref = JSON.parse(readFileSync(refPath, 'utf8')) as SignedReferenceArtifact;
      const trust = JSON.parse(readFileSync(trPath, 'utf8')) as AcceptanceTrustBundle;
      const db = new DatabaseSync(join(agentDir, 'sara.db'));
      try {
        const rep = registerAuthenticatedBaseline(db, args.agent, agentDir, {
          inventory: inv,
          reference: ref,
          trust,
          ...(args.simulate && args.nowIso ? { now: new Date(args.nowIso) } : {}),
        });
        console.log(
          JSON.stringify(
            {
              format: 'noetrel-baseline-registered/1',
              agent: args.agent,
              expectedWorkflows: rep?.totalWorkflows ?? 0,
              fullyOperationalCount: rep?.fullyOperationalCount ?? 0,
              readyForCompleteRetirement: rep?.readyForCompleteRetirement ?? false,
              blockers: rep?.blockers.length ?? 0,
            },
            null,
            2,
          ),
        );
      } finally {
        db.close();
      }
      return;
    }

    if (!args.interceptAll) {
      throw Error('Refusing acceptance run without --intercept-all');
    }

    // Mode 4: Offline synthetic 3-agent × 45-slot × 7-case acceptance matrix
    if (args.synthetic) {
      if (!Number.isInteger(args.agents) || args.agents < 1 || args.agents > 10) throw Error('Invalid --agents count');
      if (!Number.isInteger(args.slots) || args.slots < 1 || args.slots > MATRIX_SLOTS.length) throw Error('Invalid --slots count');
      const res = await runFullSyntheticAcceptance({ agents: args.agents, slots: args.slots });
      const summary = {
        format: 'noetrel-synthetic-acceptance/2',
        mode: 'synthetic-offline-intercepted',
        strictIsolation: true,
        offline: true,
        interceptAll: true,
        activated: false,
        liveMessagesSent: 0,
        ...res,
        verdicts: {
          engineering: res.failedCases === 0 ? 'READY FOR INDEPENDENT MAC ACCEPTANCE' : 'BLOCKED',
          transfer: 'DO NOT MOVE (synthetic-only acceptance cannot clear transfer; separately authorized Mac protected acceptance required)',
        },
      };
      console.log(JSON.stringify(summary, null, 2));
      if (args.assertComplete && (res.failedCases > 0 || res.totalCases !== args.agents * args.slots * 7)) {
        throw Error(`Synthetic acceptance incomplete: passed ${res.passedCases}/${res.totalCases}, failed ${res.failedCases}`);
      }
      return;
    }

    // Mode 5: Fail-closed protected acceptance verification
    setPrivateLocal(true);
    if (!args.noActivation) {
      throw Error('Protected acceptance requires --no-activation');
    }
    if (!args.snapshot || !args.reference || !args.inventory || !args.report) {
      throw Error('Protected acceptance requires explicit --snapshot, --reference, --inventory, and --report paths (never defaults to live installations)');
    }
    const trustPath = args.trust ?? process.env.NOETREL_ACCEPTANCE_TRUST;
    const report = verifyProtectedAcceptance({
      snapshotPath: args.snapshot,
      referencePath: args.reference,
      inventoryPath: args.inventory,
      ...(trustPath ? { trustPath } : {}),
      reportPath: args.report,
      ...(args.agent ? { expectedAgent: args.agent } : {}),
      allowSimulationOverrides: args.simulate,
      ...(args.nowIso ? { now: new Date(args.nowIso) } : {}),
      ...(args.freeGiBOverride !== undefined ? { freeGiBOverride: args.freeGiBOverride } : {}),
    });
    console.log(JSON.stringify(report, null, 2));
    if (args.assertComplete && !report.readyForCompleteRetirement) {
      const reasons = report.blockers.slice(0, 5).map((b) => `${b.code}: ${b.reason}`).join(' | ');
      throw Error(`Protected acceptance rejected (${report.blockers.length} blocker(s)): ${reasons}`);
    }
  } finally {
    setNetTransport();
    setPrivateLocal(false);
  }
}

main()
  .then(() => {
    // Explicit exit prevents any imported module handle from stalling subprocess invocations.
    process.exit(0);
  })
  .catch((err) => {
    console.error(`migration-acceptance error: ${(err as Error).message}`);
    process.exit(1);
  });
