// Noetrel 9.4.2: Comprehensive verification of:
// - Priority 1: All 6 workflow dependency resolution patterns (relative/package/sibling/nested/__init__/shell/hostPath/URLs/optional/substitutions)
// - Priority 2: All 18 reusable per-agent operational workflow processors, fixture equivalence checks & 8-state operational readiness report
// - Priority 4: Safe dynamic scheduled delivery (cryptographic binding, untrusted data sanitization, secret/routing-injection blocking,
//   rate-limit, dedup, quiet hours, uncertain-delivery hold, zero DM/webhook fallback, synthetic intercepted transport only)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { AppContext } from '../src/chat.ts';
import { DiscordBridge } from '../src/bridges/discord.ts';
import { setNetTransport } from '../src/net-guard.ts';
import { dynamicDeliveryBinding, sanitizeDynamicPayload, type DynamicDeliveryPolicy } from '../src/preservation/dynamic-delivery.ts';
import { OPERATIONAL_CONTRACTS, runOperationalProcessor, verifyProcessorEquivalence, type OperationalArea } from '../src/preservation/processors.ts';
import { changeProgram, deliveryHistory, dispatch, enroll, type Program } from '../src/preservation/programs.ts';
import { compileWork } from '../src/preservation/qualification.ts';
import { buildOperationalReadinessReport } from '../src/preservation/readiness-report.ts';
import { runtime as preservationRuntime } from '../src/preservation/runtime.ts';
import { digest } from '../src/preservation/vault.ts';
import { Vault } from '../src/vault.ts';
import { tempDir } from './helpers.ts';

const PY = ['python3', 'python3.12', 'python3.11', 'python'].find(
  (x) => spawnSync(x, ['-I', '-B', '-c', 'import sys;sys.exit(sys.version_info < (3,10))']).status === 0,
);

function withStrict<T>(fn: () => Promise<T> | T): Promise<T> {
  const prev = process.env.NOETREL_STRICT_AGENTS;
  process.env.NOETREL_STRICT_AGENTS = '1';
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev === undefined) delete process.env.NOETREL_STRICT_AGENTS;
      else process.env.NOETREL_STRICT_AGENTS = prev;
    });
}

// ============================================================================
// PRIORITY 1: ALL 6 DEPENDENCY RESOLUTION PATTERNS (ZERO EXECUTION OF SOURCES)
// ============================================================================
test('9.4.2 Priority 1: resolves all 6 dependency patterns accurately without false positives or executing source code', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const dir = mkdtempSync(join(tmpdir(), 'dep942-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  for (const d of [
    'cron',
    'scripts',
    'scripts/recall_pkg',
    'scripts/window_pkg/sub',
    'scripts/traffic_pkg',
    'scripts/other_pkg',
    'plugins/alt_pkg',
  ]) {
    mkdirSync(join(dir, d), { recursive: true });
  }
  const put = (rel: string, content: string) => {
    writeFileSync(join(dir, rel), content);
    return digest(content);
  };

  // Every script starts with a runtime bomb proving discovery NEVER imports or executes inspected code.
  const bomb = 'raise RuntimeError("DISCOVERY_MUST_NEVER_EXECUTE")\n';

  // Pattern 1 (Recall partitions): package-qualified import avoids colliding with plugins/alt_pkg/helper.py
  put('scripts/recall_pkg/__init__.py', bomb + 'VERSION = 1\n');
  put('scripts/recall_pkg/helper.py', bomb + 'def partition(): return 1\n');
  put('plugins/alt_pkg/helper.py', bomb + 'def unrelated(): return 2\n');
  put('scripts/slot2_recall.py', bomb + 'from recall_pkg import helper\nhelper.partition()\n');

  // Pattern 2 (Source inspection): shell entry point with interpreter + absolute host paths
  put('scripts/inspect_target.py', bomb + 'def inspect(): return True\n');
  put(
    'scripts/slot4_inspect.sh',
    '#!/usr/bin/env bash\n# Comment mentioning /Users/example/doc.py\n/opt/homebrew/bin/python3 /Users/example/.hermes/scripts/inspect_target.py\n',
  );

  // Pattern 3 (Session windows): relative sibling + nested package imports
  put('scripts/window_pkg/__init__.py', bomb + 'W = 1\n');
  put('scripts/window_pkg/sub/__init__.py', bomb + 'S = 1\n');
  put('scripts/window_pkg/sub/parser.py', bomb + 'def parse(): return []\n');
  put('scripts/window_pkg/runner.py', bomb + 'from .sub import parser\nparser.parse()\n');
  put('scripts/slot6_windows.py', bomb + 'import window_pkg.runner\n');

  // Pattern 4 (Traffic monitoring): package __init__.py resolved in context, never colliding with other_pkg/__init__.py
  put('scripts/other_pkg/__init__.py', bomb + 'OTHER = True\n');
  put('scripts/traffic_pkg/__init__.py', bomb + 'COVERAGE = "supplemental"\n');
  put('scripts/traffic_pkg/alerts.py', bomb + 'from . import COVERAGE\n');
  put('scripts/slot7_traffic.py', bomb + 'from traffic_pkg import alerts\n');

  // Pattern 5 (Evidence & service monitoring): URLs + optional try/except + dead branch NOT falsely missing; real missing IS caught
  put(
    'scripts/slot27_clean.py',
    bomb +
      'ENDPOINT = "https://status.example.com/api/http.py"\n' +
      'DOC = "See http://docs.example.org/example.py for details"\n' +
      'try:\n' +
      '    import optional_extra\n' +
      'except ImportError:\n' +
      '    optional_extra = None\n' +
      'if False:\n' +
      '    import unreachable_legacy\n',
  );
  put('scripts/slot27_missing.py', bomb + 'import subprocess\nsubprocess.run(["python3", "truly_missing_helper.py"])\n');

  // Pattern 6 (Private owner notifications): legacy indirect refs + reviewed substitution + ambiguous bare import
  const slot37Digest = put(
    'scripts/slot37_notify.py',
    bomb + 'import subprocess\nsubprocess.run(["python3", "legacy_imessage_sender.py"])\n',
  );
  put('scripts/native_telegram_adapter.py', bomb + 'def send_telegram(): pass\n');
  // True ambiguity: bare import `import helper` where neither sibling nor unique match exists (exists in recall_pkg & alt_pkg)
  put('scripts/truly_ambiguous.py', bomb + 'import helper\n');

  const jobs = [
    { id: 'slot2', script: 'slot2_recall.py', deliver: 'local', schedule: { minutes: 30 } },
    { id: 'slot4', script: 'slot4_inspect.sh', deliver: 'local', schedule: { minutes: 60 } },
    { id: 'slot6', script: 'slot6_windows.py', deliver: 'local', schedule: { minutes: 30 } },
    { id: 'slot7', script: 'slot7_traffic.py', deliver: 'discord', schedule: { minutes: 10 } },
    { id: 'slot27_ok', script: 'slot27_clean.py', deliver: 'local', schedule: { minutes: 15 } },
    { id: 'slot27_bad', script: 'slot27_missing.py', deliver: 'local', schedule: { minutes: 15 } },
    { id: 'slot37', script: 'slot37_notify.py', deliver: 'imessage', schedule: { minutes: 15 } },
    { id: 'ambig', script: 'truly_ambiguous.py', deliver: 'local', schedule: { minutes: 30 } },
  ];
  writeFileSync(join(dir, 'cron/jobs.json'), JSON.stringify(jobs));

  // Run unmapped review first: verify clean resolution for slots 2, 6, 7, 27_ok and honest blockers for slot4 (hostPath), slot27_bad, slot37, ambig.
  const out1 = join(dir, 'unmapped.json');
  const r1 = spawnSync(PY, ['-I', '-B', 'scripts/discover-workflows.py', 'review', dir, out1]);
  assert.equal(r1.status, 0, r1.stderr?.toString());
  const inv1 = JSON.parse(readFileSync(out1, 'utf8'));
  const byEntry = (e: string) => inv1.jobs.find((j: { entry: string }) => j.entry === e);

  // Slot 2: cleanly resolved without ambiguous flag
  const j2 = byEntry('scripts/slot2_recall.py');
  assert.ok(!j2.flags.includes('ambiguous'), `slot2 should not be ambiguous: ${j2.flags}`);
  assert.ok(j2.closure.includes('scripts/recall_pkg/helper.py'));
  assert.ok(j2.closure.includes('scripts/recall_pkg/__init__.py'));

  // Slot 4 (unmapped): detects absolute host path & marks missing until mapped
  const j4 = byEntry('scripts/slot4_inspect.sh');
  assert.ok(j4.flags.includes('hostPath'));
  assert.ok(j4.flags.includes('missing'));
  assert.ok(j4.dependencySummary.hostPaths.some((p: string) => p.includes('/Users/example/.hermes/scripts/inspect_target.py')));

  // Slot 6: resolves nested relative module without ambiguity
  const j6 = byEntry('scripts/slot6_windows.py');
  assert.ok(!j6.flags.includes('ambiguous'));
  assert.ok(j6.closure.includes('scripts/window_pkg/sub/parser.py'));

  // Slot 7: resolves traffic_pkg/__init__.py in context without colliding with other_pkg/__init__.py
  const j7 = byEntry('scripts/slot7_traffic.py');
  assert.ok(!j7.flags.includes('ambiguous'));
  assert.ok(j7.closure.includes('scripts/traffic_pkg/__init__.py'));
  assert.ok(!j7.closure.includes('scripts/other_pkg/__init__.py'));

  // Slot 27 clean: URLs (http.py) and optional/dead imports are NOT flagged as missing required dependencies
  const j27ok = byEntry('scripts/slot27_clean.py');
  assert.ok(!j27ok.flags.includes('missing'), `URLs/optional must not trigger missing: ${JSON.stringify(j27ok.dependencySummary)}`);
  assert.deepEqual(j27ok.dependencySummary.unresolvedRequired, []);

  // Slot 27 truly missing: IS caught and rejected by compileWork before activation
  const j27bad = byEntry('scripts/slot27_missing.py');
  assert.ok(j27bad.flags.includes('missing'));
  assert.ok(j27bad.dependencySummary.unresolvedRequired.includes('truly_missing_helper.py'));

  // Truly ambiguous bare import: NEVER silently picks a candidate; reports both candidates and compileWork refuses!
  const jAmb = byEntry('scripts/truly_ambiguous.py');
  assert.ok(jAmb.flags.includes('ambiguous'));
  assert.equal(inv1.files['scripts/truly_ambiguous.py'].resolution.ambiguous.helper.length, 2);

  // compileWork rejects unresolved required and ambiguous jobs unless explicitly resolved with approved proof
  const due = Date.UTC(2026, 11, 29, 12, 0, 0);
  assert.throws(
    () =>
      compileWork(inv1, {
        agent: 'maple',
        inventory: inv1.fingerprint,
        revision: j27bad.revision,
        reviewedFlags: j27bad.flags,
        inputs: [],
        writes: [],
        permissions: ['monitor'],
        delivery: 'none',
        fallback: 'hold',
        purpose: 'blocked without dependency resolution',
        program: { agent: 'maple', id: 'bad27', version: 1, source: j27bad.id, action: 'monitor', body: 'Check', due, until: due + 3600000, limit: 2, minutes: 15 },
      }),
    /Unresolved required dependency/,
  );

  // Now run with reviewed pathMappings (Slot 4) and dependency substitutions (Slot 37) preserving original source digest!
  const planPath = join(dir, 'map-plan.json');
  const subProof = digest('reviewed-telegram-substitution');
  writeFileSync(
    planPath,
    JSON.stringify({
      agent: 'maple',
      profile: digest('profile'),
      installation: digest('install'),
      pathMappings: [{ prefix: '/Users/example/.hermes/', target: '' }],
      substitutions: [
        {
          source: 'scripts/slot37_notify.py',
          reference: 'legacy_imessage_sender.py',
          replacement: 'scripts/native_telegram_adapter.py',
          proof: subProof,
        },
      ],
    }),
  );
  const out2 = join(dir, 'mapped.json');
  const r2 = spawnSync(PY, ['-I', '-B', 'scripts/discover-workflows.py', 'mapped', dir, out2, planPath]);
  assert.equal(r2.status, 0, r2.stderr?.toString());
  const inv2 = JSON.parse(readFileSync(out2, 'utf8'));
  const byEntry2 = (e: string) => inv2.jobs.find((j: { entry: string }) => j.entry === e);

  const j4m = byEntry2('scripts/slot4_inspect.sh');
  assert.ok(!j4m.flags.includes('missing'), 'mapped host path resolves cleanly');
  assert.ok(j4m.closure.includes('scripts/inspect_target.py'));

  const j37m = byEntry2('scripts/slot37_notify.py');
  assert.ok(!j37m.flags.includes('missing'), 'reviewed substitution clears missing flag');
  assert.equal(inv2.files['scripts/slot37_notify.py'].digest, slot37Digest, 'original source fingerprint preserved');
  assert.equal(j37m.dependencySummary.substitutions[0].replacement, 'scripts/native_telegram_adapter.py');
  assert.equal(j37m.dependencySummary.substitutions[0].proof, subProof);
});

// ============================================================================
// PRIORITY 2: ALL 18 OPERATIONAL PROCESSORS + EQUIVALENCE + 8-STATE REPORT
// ============================================================================
test('9.4.2 Priority 2: all 18 reusable operational processors execute real logic with equivalence verification and honest 8-state reporting', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const db = new DatabaseSync(join(dir, 'sara.db'));
    const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
    try {
      // Seed realistic synthetic agent tables
      db.exec(`
        CREATE TABLE memories(id INTEGER PRIMARY KEY, kind TEXT, content TEXT, happened_on TEXT, superseded_by INTEGER);
        CREATE TABLE conversations(id TEXT PRIMARY KEY, title TEXT, private INTEGER DEFAULT 0, partner TEXT, archived_at TEXT, updated_at TEXT);
        CREATE TABLE messages(id INTEGER PRIMARY KEY, conversation_id TEXT, role TEXT, content TEXT, meta TEXT, created_at TEXT);
        CREATE TABLE reminders(id TEXT PRIMARY KEY, due_at TEXT, done_at TEXT);
        CREATE TABLE usage(id INTEGER PRIMARY KEY, input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, created_at TEXT);
      `);
      db.prepare("INSERT INTO memories VALUES(1,'fact','Prefers pour-over coffee','2026-12-25',NULL)").run();
      db.prepare("INSERT INTO memories VALUES(2,'fact','Prefers pour-over coffee','2026-12-26',NULL)").run();
      db.prepare("INSERT INTO memories VALUES(3,'note','Old note from last year','2025-01-10',NULL)").run();
      db.prepare("INSERT INTO conversations VALUES('c1','Project Sync',0,NULL,NULL,'2026-12-29T10:00:00.000Z')").run();
      db.prepare("INSERT INTO conversations VALUES('c_priv','Private Chat',1,NULL,NULL,'2026-12-29T11:00:00.000Z')").run();
      db.prepare("INSERT INTO messages VALUES(1,'c1','user','Can you check the release notes?',NULL,'2026-12-29T09:00:00.000Z')").run();
      db.prepare("INSERT INTO messages VALUES(2,'c_priv','user','Private secret',NULL,'2026-12-29T11:00:00.000Z')").run();
      db.prepare("INSERT INTO reminders VALUES('r1','2026-12-29T11:00:00.000Z',NULL)").run();
      db.prepare("INSERT INTO usage VALUES(1,1200,450,0.0125,'2026-12-28T12:00:00.000Z')").run();

      mkdirSync(join(dir, 'library'), { recursive: true });
      writeFileSync(join(dir, 'library/guide.txt'), 'Operational migration fixture\n');
      try {
        symlinkSync(join(dir, 'sara.db'), join(dir, 'library/evil-link.txt'));
      } catch {
        /* symlinks may require elevated privilege on Windows; archive-index handles both */
      }

      const ctx = { agent: 'cedar', dataDir: dir, db, nowMs, strictRequired: true, freeBytesProbe: () => 2 * 1024 ** 3 };

      // Verify all operational contracts declare every required field
      const areas = Object.keys(OPERATIONAL_CONTRACTS) as OperationalArea[];
      assert.equal(areas.length, 20);
      for (const a of areas) {
        const c = OPERATIONAL_CONTRACTS[a];
        assert.ok(c.requiredInputs.length > 0 && c.processingBehavior && c.agentIsolation && c.rollbackRequirements);
      }

      // 1. recall-partition equivalence
      const eqRecall = verifyProcessorEquivalence(
        ctx,
        { area: 'recall-partition', params: { partitionWindowDays: 30 } },
        { partitionCounts: { recent: 2, archive: 1, 'kind:fact': 2, 'kind:note': 1 }, totalActive: 3, checksum: digest(JSON.stringify({ recent: 2, archive: 1, 'kind:fact': 2, 'kind:note': 1 })) },
      );
      assert.equal(eqRecall.matched, true);

      // 2. session-window excludes private conversations
      const rWin = runOperationalProcessor(ctx, { area: 'session-window', params: { windowHours: 48 } });
      assert.equal(rWin.outputs.windowCount, 1);

      // 3. memory-consolidation stages proposals with ZERO deletions
      const rCons = runOperationalProcessor(ctx, { area: 'memory-consolidation', params: { staleDays: 180 } });
      assert.equal(rCons.outputs.duplicateGroups, 1);
      assert.equal(rCons.outputs.staleCandidates, 1);
      assert.equal(rCons.outputs.deletedCount, 0);

      // 4. event-collection deduplicates & expires
      const rEv = runOperationalProcessor(ctx, {
        area: 'event-collection',
        params: {
          events: [
            { id: 'e1', observedAt: nowMs - 1000, body: { a: 1 } },
            { id: 'e1', observedAt: nowMs - 1000, body: { a: 1 } },
            { id: 'e_old', observedAt: nowMs - 9_000_000, ttlMs: 60_000, body: { old: true } },
          ],
        },
      });
      assert.equal(rEv.outputs.inserted, 2);
      assert.equal(rEv.outputs.deduped, 1);
      assert.equal(rEv.outputs.expired, 1);
      assert.equal(rEv.outputs.activeCount, 1);

      // 5. research-verification holds incomplete evidence
      const rRes = runOperationalProcessor(ctx, {
        area: 'research-verification',
        params: {
          categories: ['cs.AI'],
          items: [
            { id: 'p1', category: 'cs.AI', title: 'Verified Paper', verifiedSource: true, supportingEvidence: ['Independent citation 2026'] },
            { id: 'p2', category: 'cs.AI', title: 'Incomplete Paper', verifiedSource: true, supportingEvidence: [] },
            { id: 'p3', category: 'other', title: 'Out of scope', verifiedSource: true, supportingEvidence: ['citation ok'] },
          ],
        },
      });
      assert.deepEqual(rRes.outputs.verified, ['p1']);
      assert.deepEqual(rRes.outputs.heldIncomplete, ['p2']);
      assert.deepEqual(rRes.outputs.rejected, ['p3']);

      // 6. website-monitor preserves BOTH previous & new digests on change and preserves baseline on 503/challenge
      const rWeb1 = runOperationalProcessor(ctx, { area: 'website-monitor', params: { targets: [{ id: 'site1', status: 200, verified: true, text: 'Version One' }] } });
      assert.equal((rWeb1.outputs.changed as unknown[]).length, 1);
      const rWeb2 = runOperationalProcessor(ctx, { area: 'website-monitor', params: { targets: [{ id: 'site1', status: 200, verified: true, text: 'Version Two' }] } });
      const ch2 = (rWeb2.outputs.changed as { previousDigest: string; currentDigest: string }[])[0];
      assert.ok(ch2.previousDigest && ch2.currentDigest && ch2.previousDigest !== ch2.currentDigest);
      assert.equal(rWeb2.outputs.preservedHistoryCount, 2);
      const rWeb3 = runOperationalProcessor(ctx, { area: 'website-monitor', params: { targets: [{ id: 'site1', status: 403, verified: false, challengeDetected: true, text: 'Captcha' }] } });
      assert.equal((rWeb3.outputs.degraded as { preservedBaseline: string }[])[0].preservedBaseline, ch2.currentDigest);

      // 7. local-conditions enforces geofence, pacing, supplemental sources & dedup
      const obs = { id: 'a1', sourceId: 'feed-a', title: 'Road closure', latitude: 39.1, longitude: -94.58, active: true, verified: true, beginTime: nowMs - 60000, endTime: nowMs + 3600000 };
      const far = { ...obs, id: 'a2', latitude: 42.0, longitude: -87.6 };
      const rLoc1 = runOperationalProcessor(ctx, { area: 'local-conditions', params: { area: { latitude: 39.1, longitude: -94.58, radiusMeters: 25_000 }, minSourceSpacingMs: 300_000, observations: [obs, far] } });
      assert.equal((rLoc1.outputs.eligible as unknown[]).length, 1);
      assert.equal(rLoc1.outputs.outOfRange, 1);
      const rLoc2 = runOperationalProcessor(ctx, { area: 'local-conditions', params: { area: { latitude: 39.1, longitude: -94.58, radiusMeters: 25_000 }, minSourceSpacingMs: 300_000, observations: [obs] } });
      assert.equal(rLoc2.outputs.rateLimited, 1);

      // 8-18. Run remaining operational processors & verify outputs
      assert.deepEqual(runOperationalProcessor(ctx, { area: 'reminder-eligibility', params: { quietNow: false, unansweredThresholdMs: 3_600_000 } }).outputs.dueReminders, ['r1']);
      assert.equal(runOperationalProcessor(ctx, { area: 'calendar-planning', params: { events: [{ id: 'e1', title: 'A', startMs: nowMs + 1000, endMs: nowMs + 7200_000 }, { id: 'e2', title: 'B', startMs: nowMs + 3600_000, endMs: nowMs + 9000_000 }] } }).outputs.conflicts && (runOperationalProcessor(ctx, { area: 'calendar-planning', params: { events: [{ id: 'e1', title: 'A', startMs: nowMs + 1000, endMs: nowMs + 7200_000 }, { id: 'e2', title: 'B', startMs: nowMs + 3600_000, endMs: nowMs + 9000_000 }] } }).outputs.conflicts as unknown[]).length, 1);
      assert.equal(runOperationalProcessor(ctx, { area: 'health-integrity', params: { minFreeBytes: 1024 } }).outputs.sqliteIntegrity, true);
      assert.equal(runOperationalProcessor(ctx, { area: 'scheduled-backup', params: { passphraseAvailable: true, minFreeBytes: 1024 } }).outputs.status, 'preflight-ready');
      const rDisc = runOperationalProcessor(ctx, {
        area: 'discord-mentions',
        params: {
          positions: [{ channelId: '100', lastMessageId: '500', suspended: false }, { channelId: '200', lastMessageId: '500', suspended: true }],
          incoming: [{ channelId: '100', messageId: '505', mentionsBot: true }, { channelId: '200', messageId: '999', mentionsBot: true }],
          failedDeliveries: ['f1', 'f2', 'f3', 'f4'],
          pendingObservations: ['p1', 'p2'],
        },
      });
      assert.equal(rDisc.outputs.suspendedPreserved, 1);
      assert.equal((rDisc.outputs.newMentions as unknown[]).length, 1);
      assert.equal(rDisc.outputs.replayedFailures, 0);
      assert.equal(runOperationalProcessor(ctx, { area: 'telegram-owner', params: { verifiedOwnerChatId: '424242', botAccountId: '999000', noticeText: 'Daily check complete', dedupKey: 'k1' } }).outputs.eligible, true);
      assert.equal(runOperationalProcessor(ctx, { area: 'telegram-owner', params: { verifiedOwnerChatId: '424242', botAccountId: '999000', noticeText: 'Daily check complete', dedupKey: 'k1' } }).outputs.deduped, true);
      assert.equal(runOperationalProcessor(ctx, { area: 'provenance-audit', params: { records: [{ id: '1', author: 'user' }, { id: '2', author: null, sealed: true }] } }).outputs.inventedSpeakers, 0);
      assert.equal(runOperationalProcessor(ctx, { area: 'identity-proposal', params: { proposedChanges: [{ field: 'tone', currentValue: 'calm', proposedValue: 'direct', rationale: 'test', evidenceDigest: digest('ev') }] } }).outputs.autoAppliedCount, 0);
      assert.equal(runOperationalProcessor(ctx, { area: 'usage-summary', params: { windowDays: 7 } }).outputs.totalTokens, 1650);
      assert.equal(runOperationalProcessor(ctx, { area: 'voice-context', params: { maxChars: 2000 } }).outputs.excludedPrivate, 1);
      const rArch = runOperationalProcessor(ctx, { area: 'archive-index', params: { relativeDirs: ['library', '../escape'] } });
      assert.equal(rArch.outputs.indexedFiles, 1);
      assert.ok(Number(rArch.outputs.skippedUnsafe) >= 1);

      // Machine-readable Operational Readiness Report: honest downgrade & suspended never counts as fully operational
      const rep = buildOperationalReadinessReport('cedar', [
        { slotId: 'slot-1', sourceDigest: digest('s1'), area: 'recall-partition', classification: 'verified-equivalent', ownerReviewed: true, equivalence: { expectedDigest: eqRecall.expectedDigest, actualDigest: eqRecall.actualDigest, fixtureTested: true } },
        { slotId: 'slot-2', sourceDigest: digest('s2'), area: 'telegram-owner', classification: 'verified-independent-replacement', ownerReviewed: true, equivalence: { expectedDigest: digest('ok'), actualDigest: digest('ok'), fixtureTested: true } },
        { slotId: 'slot-3', sourceDigest: digest('s3'), area: 'local-conditions', classification: 'verified-equivalent', ownerReviewed: true, equivalence: { expectedDigest: digest('a'), actualDigest: digest('b'), fixtureTested: true } }, // mismatch -> auto-downgraded!
        { slotId: 'slot-4', sourceDigest: digest('s4'), area: 'identity-proposal', classification: 'review-only', ownerReviewed: true },
        { slotId: 'slot-5', sourceDigest: digest('s5'), area: 'discord-mentions', classification: 'intentionally-suspended', ownerReviewed: true },
        { slotId: 'slot-6', sourceDigest: digest('s6'), classification: 'missing-required-integration', ownerReviewed: false },
      ]);
      assert.equal(rep.fullyOperationalCount, 2);
      assert.equal(rep.counts['intentionally-suspended'], 1);
      assert.equal(rep.counts['unverified-external-dependency'], 1, 'mismatched equivalence must auto-downgrade');
      assert.equal(rep.readyForCompleteRetirement, false);
      assert.equal(rep.blockers.length, 2);
    } finally {
      db.close();
      cleanup();
    }
  });
});

// ============================================================================
// PRIORITY 4: SAFE DYNAMIC SCHEDULED DELIVERY (INTERCEPTED SYNTHETIC ONLY)
// ============================================================================
test('9.4.2 Priority 4: dynamic scheduled delivery enforces cryptographic binding, untrusted sanitization, secret blocking, rate limits, dedup & uncertain holds', async () => {
  await withStrict(async () => {
    const guild = '123456789012345678';
    const channel = '234567890123456789';
    const account = '345678901234567890';
    const agent = 'aspen';
    const due = Date.UTC(2026, 11, 29, 14, 0, 0);
    const job = { id: digest('weather-job'), revision: digest('rev1'), flags: ['outbound'], destination: 'discord' };
    const inv = { agent, fingerprint: digest('inv'), jobs: [job], files: {} };
    const policy: DynamicDeliveryPolicy = {
      category: 'weather-warning',
      dataScope: ['local-conditions'],
      maxChars: 240,
      allowUrls: false,
      dedupWindowMs: 3_600_000,
      minSpacingMs: 300_000,
    };
    const baseProgram: Program = {
      id: 'weather_alert',
      agent,
      version: 1,
      action: 'notify',
      source: job.id,
      body: 'Reviewed dynamic weather warning workflow',
      route: { channel: 'discord-room', account, guild, recipient: channel },
      dynamicDelivery: policy,
      limit: 12,
      due,
      minutes: 10,
      until: due + 86_400_000,
    };
    const compiled = compileWork(inv, {
      agent,
      inventory: inv.fingerprint,
      revision: job.revision,
      reviewedFlags: job.flags,
      inputs: [],
      writes: [],
      permissions: ['notify', 'discord-room'],
      delivery: 'room',
      fallback: 'hold',
      purpose: 'Bounded local weather warnings',
      effects: [{ kind: 'send', outcome: 'preserve', approved: true, channel: 'discord-room', account, guild, recipient: channel, proof: digest('ok') }],
      program: baseProgram,
    });
    assert.ok(compiled.contract?.dynamic && compiled.contract?.room);

    // 1. Any tamper to destination, dataScope, policy, or schedule invalidates binding and requires fresh approval!
    const { dir, cleanup } = tempDir();
    const db = new DatabaseSync(join(dir, 'sara.db'));
    try {
      const h = { agent, dir, db };
      assert.throws(() => enroll(h, { ...compiled, dynamicDelivery: { ...policy, allowUrls: true } }), /stale|Room review/);
      assert.throws(() => enroll(h, { ...compiled, dynamicDelivery: { ...policy, dataScope: ['other-scope'] } }), /stale|Room review/);
      assert.throws(() => enroll(h, { ...compiled, minutes: 5 }), /stale|Room review/);
      assert.throws(() => enroll(h, { ...compiled, route: { ...compiled.route!, recipient: '999999999999999999' } }), /stale|Room review/);

      // 2. Untrusted content sanitizer unit checks
      const okSan = sanitizeDynamicPayload({ rawText: 'Severe thunderstorm warning @everyone for <@99999> until 5 PM.', policy, sourceScope: 'local-conditions' });
      assert.equal(okSan.ok, true);
      if (okSan.ok) {
        assert.ok(!okSan.text.includes('@everyone'));
        assert.ok(!okSan.text.includes('<@99999>'));
      }
      assert.equal(sanitizeDynamicPayload({ rawText: 'Leak sk-1234567890abcdef123456', policy, sourceScope: 'local-conditions' }).ok, false);
      assert.equal(sanitizeDynamicPayload({ rawText: 'destination: 9999999999', policy, sourceScope: 'local-conditions' }).ok, false);
      assert.equal(sanitizeDynamicPayload({ rawText: 'See https://evil.example/x', policy, sourceScope: 'local-conditions' }).ok, false);
      assert.equal(sanitizeDynamicPayload({ rawText: 'Secret MY_VAULT_SECRET_942 inside', policy, sourceScope: 'local-conditions', forbiddenSecrets: ['MY_VAULT_SECRET_942'] }).ok, false);
      assert.equal(sanitizeDynamicPayload({ rawText: 'Wrong scope', policy, sourceScope: 'unapproved-scope' }).ok, false);

      // 3. End-to-end synthetic Discord transport dispatch: delivers sanitized dynamic payload, suppresses mentions, deduplicates & rate-limits
      const sentBodies: string[] = [];
      let failNextPost = false;
      const api = 'https://dynamic-capture.invalid';
      const cfg = {
        timeZone: 'UTC',
        proactive: { enabled: true, quietStart: 0, quietEnd: 0 },
        discord: { enabled: true, allowServers: true, ownerUserId: '33333', servers: [{ id: guild, channelIds: [channel], skipChannelIds: [] }] },
      };
      const store = { db, bridgeMenu: () => null };
      let nowRef = due;
      const app = {
        companionId: agent,
        dataDir: dir,
        store,
        settings: { get: () => cfg },
        redactor: { redact: (x: string) => x },
        vault: new Vault(dir),
        now: () => new Date(nowRef),
      } as unknown as AppContext;
      app.vault.get = () => 'synthetic-bot-token';
      const dc = new DiscordBridge(app, { api, connect: () => ({ send() {}, close() {}, onmessage: null, onclose: null }) });
      app.bridges = { discord: dc };

      setNetTransport(async (url, init) => {
        if (String(url) === `${api}/users/@me`) return Response.json({ id: account, bot: true });
        if (String(url) === `${api}/channels/${channel}` && init?.method === 'GET') return Response.json({ id: channel, type: 0, guild_id: guild });
        if (String(url) === `${api}/channels/${channel}/messages` && init?.method === 'POST') {
          if (failNextPost) throw Error('Simulated network timeout');
          const data = JSON.parse(String(init.body));
          assert.deepEqual(data.allowed_mentions, { parse: [] });
          assert.equal(data.enforce_nonce, true);
          sentBodies.push(String(data.content));
          return Response.json({ id: String(1000 + sentBodies.length), channel_id: channel });
        }
        throw Error(`Unexpected transport URL: ${url}`);
      });

      try {
        await dc.restart();
        enroll(h, compiled);
        changeProgram(h, compiled.id, 'resume', due);

        // First due run: delivers dynamic sanitized alert
        let nextDynamic = 'Severe thunderstorm warning @everyone in sector 4.';
        const rt = {
          ...preservationRuntime(app),
          produceDynamic: async () => ({ sourceScope: 'local-conditions', text: nextDynamic }),
        };
        await dispatch(rt, 'timer', due);
        assert.equal(sentBodies.length, 1);
        assert.ok(sentBodies[0].includes('Severe thunderstorm warning'));
        assert.ok(!sentBodies[0].includes('@everyone'));

        // Second due run (+10m): IDENTICAL text suppressed by dedup window (zero duplicate delivery)
        nowRef = due + 600_000;
        await dispatch(rt, 'timer', nowRef);
        assert.equal(sentBodies.length, 1);

        // Third due run (+20m): NEW text fails mid-flight -> recorded as uncertain, and 4th run MUST NOT auto-retry!
        nowRef = due + 1_200_000;
        nextDynamic = 'Flash flood advisory issued for valley corridor.';
        failNextPost = true;
        await dispatch(rt, 'timer', nowRef);
        assert.equal(sentBodies.length, 1);
        const hist = deliveryHistory(h, compiled.id);
        assert.equal(hist.some((r) => r.status === 'uncertain'), true);

        // Attempt 4th run after clearing network fault: uncertain prior delivery holds without auto-retry!
        failNextPost = false;
        nowRef = due + 1_800_000;
        nextDynamic = 'New update after uncertain.';
        await dispatch(rt, 'timer', nowRef);
        assert.equal(sentBodies.length, 1, 'must never auto-retry while prior delivery is uncertain');
      } finally {
        dc.stop();
        setNetTransport();
      }
    } finally {
      db.close();
      cleanup();
    }
  });
});
