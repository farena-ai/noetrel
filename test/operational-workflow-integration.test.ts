// Blocker 3 Permanent Integration Suite: OPS-01 through OPS-30
// Executes ALL 18 operational workflow processors through the REAL production path:
// synthetic workflow definition -> compileWork -> enroll -> changeProgram('resume') -> nativeTick (production scheduler)!
// NEVER calls runOperationalProcessor() directly as a substitute for OPS-01..OPS-18.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import type { AppContext } from '../src/chat.ts';
import { CompanionManager, CompanionSettings, MAIN_ID, type Companion } from '../src/companions.ts';
import { CompanionHub, EventHub } from '../src/events.ts';
import { loadPersona } from '../src/persona.ts';
import { AGENT_BACKUP_VAULT_KEY } from '../src/preservation/agent-backup.ts';
import { buildMigrationReadiness, CutoverController } from '../src/preservation/cutover.ts';
import {
  listOperationalExecutions,
  OPERATIONAL_CONTRACTS,
  stageOperationalParams,
  type OperationalArea,
} from '../src/preservation/processors.ts';
import { changeProgram, enroll, reviewState, type Host, type Program } from '../src/preservation/programs.ts';
import { compileWork } from '../src/preservation/qualification.ts';
import {
  ALL_CLASSIFICATIONS,
  buildOperationalReadinessReport,
  type OperationalClassification,
  type WorkflowOperationalEntry,
} from '../src/preservation/readiness-report.ts';
import { nativeTick } from '../src/preservation/runtime.ts';
import { digest } from '../src/preservation/vault.ts';
import { createSaraServer, pickCompanion } from '../src/server.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { Vault } from '../src/vault.ts';
import { makeApp, ROOT, tempDir, type TestApp } from './helpers.ts';

const BASE_DUE = Date.UTC(2026, 11, 29, 12, 0, 0);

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

function seedAgentTables(db: DatabaseSync, dir: string, label: string) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories(id INTEGER PRIMARY KEY, kind TEXT, content TEXT, happened_on TEXT, superseded_by INTEGER);
    CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, title TEXT, private INTEGER DEFAULT 0, partner TEXT, archived_at TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, conversation_id TEXT, role TEXT, content TEXT, meta TEXT, created_at TEXT);
    CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY, due_at TEXT, done_at TEXT);
    CREATE TABLE IF NOT EXISTS usage(id INTEGER PRIMARY KEY, input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, created_at TEXT);
  `);
  db.prepare("INSERT OR REPLACE INTO memories VALUES(1,'fact',?,'2026-12-25',NULL)").run(`${label} prefers pour-over coffee`);
  db.prepare("INSERT OR REPLACE INTO memories VALUES(2,'fact',?,'2026-12-26',NULL)").run(`${label} prefers pour-over coffee`);
  db.prepare("INSERT OR REPLACE INTO memories VALUES(3,'note',?,'2025-01-10',NULL)").run(`${label} older note`);
  db.prepare("INSERT OR REPLACE INTO conversations VALUES('c1','Sync',0,NULL,NULL,'2026-12-29T10:00:00.000Z')").run();
  db.prepare("INSERT OR REPLACE INTO conversations VALUES('c_priv','Private',1,NULL,NULL,'2026-12-29T11:00:00.000Z')").run();
  db.prepare("INSERT OR REPLACE INTO messages VALUES(1,'c1','user',?,NULL,'2026-12-29T09:00:00.000Z')").run(`${label} asks about release status`);
  db.prepare("INSERT OR REPLACE INTO messages VALUES(2,'c_priv','user',?,NULL,'2026-12-29T11:00:00.000Z')").run(`${label} private secret`);
  db.prepare("INSERT OR REPLACE INTO reminders VALUES('r1','2026-12-29T11:00:00.000Z',NULL)").run();
  db.prepare("INSERT OR REPLACE INTO usage VALUES(1,1200,450,0.0125,'2026-12-28T12:00:00.000Z')").run();
  mkdirSync(join(dir, 'library'), { recursive: true });
  writeFileSync(join(dir, 'library', `${label}.txt`), `Archive document for ${label}\n`);
}

function makeOpsHarness(agent: string, dir: string, dbPath: string, nowRef: { ms: number }) {
  const db = new DatabaseSync(dbPath);
  seedAgentTables(db, dir, agent);
  const vault = new Vault(dir);
  vault.set(AGENT_BACKUP_VAULT_KEY, `Passphrase-For-${agent}-Strong-2026!`);
  const cfg = { timeZone: 'UTC', proactive: { enabled: true, quietStart: 0, quietEnd: 0 } };
  const store = { db, bridgeMenu: () => null };
  const app = {
    companionId: agent,
    dataDir: dir,
    store,
    settings: { get: () => cfg },
    redactor: { redact: (x: string) => x },
    vault,
    now: () => new Date(nowRef.ms),
  } as unknown as AppContext;
  const host: Host = { agent, dir, db };
  return {
    app,
    host,
    reopen() {
      host.db.close();
      host.db = new DatabaseSync(dbPath);
      store.db = host.db;
    },
    close() {
      host.db.close();
    },
  };
}

function enrollOperationalWorkflow(
  host: Host,
  id: string,
  area: OperationalArea,
  due: number,
  params: Record<string, unknown>,
  opts?: { minutes?: number; resume?: boolean },
) {
  const job = { id: digest(`ops-src-${host.agent}-${id}`), revision: digest(`ops-rev-${host.agent}-${id}`), flags: [], destination: 'local' };
  const inv = { agent: host.agent, fingerprint: digest(`ops-inv-${host.agent}-${id}`), jobs: [job], files: {} };
  const program: Program = {
    id,
    agent: host.agent,
    version: 1,
    action: 'monitor',
    source: job.id,
    body: `Operational ${area}`,
    due,
    until: due + 86_400_000,
    limit: 10,
    ...(opts?.minutes ? { minutes: opts.minutes } : {}),
    operation: { area, params },
  };
  const compiled = compileWork(inv, {
    agent: host.agent,
    inventory: inv.fingerprint,
    revision: job.revision,
    reviewedFlags: [],
    inputs: [],
    writes: ['ops_execution_history'],
    permissions: ['monitor'],
    delivery: 'none',
    fallback: 'hold',
    purpose: `Operational workflow for ${area}`,
    program,
  });
  enroll(host, compiled);
  if (opts?.resume !== false) changeProgram(host, id, 'resume', due);
  return { inv, job, compiled };
}

const PROCESSOR_CASES: Array<{
  testId: string;
  area: OperationalArea;
  params: Record<string, unknown>;
  assertOutputs: (out: Record<string, unknown>, db: DatabaseSync) => void;
}> = [
  {
    testId: 'OPS-01',
    area: 'recall-partition',
    params: { partitionWindowDays: 7 },
    assertOutputs: (o) => {
      assert.equal(o.totalActive, 3);
      const pc = o.partitionCounts as Record<string, number>;
      assert.equal(pc.recent, 2);
      assert.equal(pc.archive, 1);
    },
  },
  {
    testId: 'OPS-02',
    area: 'session-window',
    params: { windowHours: 24 },
    assertOutputs: (o) => {
      assert.equal(o.windowCount, 1);
      assert.equal(o.messageCount, 1);
    },
  },
  {
    testId: 'OPS-03',
    area: 'memory-consolidation',
    params: {},
    assertOutputs: (o) => {
      assert.equal(o.duplicateGroups, 1);
      assert.ok(Number(o.stagedProposals) >= 1);
      assert.equal(o.deletedCount, 0);
    },
  },
  {
    testId: 'OPS-04',
    area: 'event-collection',
    params: { events: [{ id: 'ev1', observedAt: BASE_DUE, body: { title: 'Community Meeting' } }, { id: 'ev2', observedAt: BASE_DUE, body: { title: 'Park Cleanup' } }] },
    assertOutputs: (o, db) => {
      assert.equal(o.inserted, 2);
      assert.equal(Number((db.prepare('SELECT count(*) n FROM ops_event_cache').get() as { n: number }).n), 2);
    },
  },
  {
    testId: 'OPS-05',
    area: 'research-verification',
    params: {
      items: [
        { id: 'r1', title: 'Verified claim', verifiedSource: true, supportingEvidence: ['Independent source verification A'] },
        { id: 'r2', title: 'Incomplete claim', verifiedSource: false, supportingEvidence: [] },
      ],
    },
    assertOutputs: (o) => {
      assert.deepEqual(o.verified, ['r1']);
      assert.deepEqual(o.heldIncomplete, ['r2']);
    },
  },
  {
    testId: 'OPS-06',
    area: 'website-monitor',
    params: { targets: [{ id: 'status-page', status: 200, text: 'Status OK v1', verified: true }] },
    assertOutputs: (o, db) => {
      assert.equal((o.changed as unknown[]).length, 1);
      assert.equal(o.preservedHistoryCount, 1);
      assert.equal(Number((db.prepare('SELECT count(*) n FROM ops_website_digests').get() as { n: number }).n), 1);
    },
  },
  {
    testId: 'OPS-07',
    area: 'local-conditions',
    params: {
      area: { latitude: 39.1, longitude: -94.58, radiusMeters: 50_000 },
      observations: [
        { id: 't1', sourceId: 'kctv5', title: 'I-70 Delay', latitude: 39.1, longitude: -94.58, active: true, verified: true, beginTime: BASE_DUE - 60_000, endTime: BASE_DUE + 3_600_000 },
        { id: 't2', sourceId: 'nws', title: 'Out of range', latitude: 42.0, longitude: -90.0, active: true, verified: true, beginTime: BASE_DUE - 60_000, endTime: BASE_DUE + 3_600_000 },
      ],
    },
    assertOutputs: (o) => {
      assert.equal((o.eligible as unknown[]).length, 1);
      assert.equal(o.outOfRange, 1);
    },
  },
  {
    testId: 'OPS-08',
    area: 'reminder-eligibility',
    params: { unansweredThresholdMs: 1_800_000 },
    assertOutputs: (o) => {
      assert.deepEqual(o.dueReminders, ['r1']);
      assert.deepEqual(o.unansweredConversations, ['c1']);
    },
  },
  {
    testId: 'OPS-09',
    area: 'calendar-planning',
    params: { events: [{ id: 'cal1', title: 'Team Standup', startMs: BASE_DUE + 3_600_000, endMs: BASE_DUE + 5_400_000 }] },
    assertOutputs: (o) => {
      assert.equal(o.upcomingCount, 1);
    },
  },
  {
    testId: 'OPS-10',
    area: 'health-integrity',
    params: {},
    assertOutputs: (o) => {
      assert.equal(o.sqliteIntegrity, true);
    },
  },
  {
    testId: 'OPS-11',
    area: 'scheduled-backup',
    params: {},
    assertOutputs: (o) => {
      // Real encrypted backup + disposable restore verification executed through production scheduler!
      assert.equal(o.verified, true);
      assert.equal(o.status, 'verified');
      assert.ok(typeof o.file === 'string' && String(o.file).endsWith('.nbak'));
    },
  },
  {
    testId: 'OPS-12',
    area: 'discord-mentions',
    params: {
      positions: [{ channelId: 'ch1', lastMessageId: '100', suspended: false }, { channelId: 'ch_susp', lastMessageId: '50', suspended: true }],
      incoming: [{ channelId: 'ch1', messageId: '101', mentionsBot: true }, { channelId: 'ch_susp', messageId: '51', mentionsBot: true }],
    },
    assertOutputs: (o, db) => {
      assert.equal((o.newMentions as unknown[]).length, 1);
      assert.equal(o.suspendedPreserved, 1);
      assert.equal(Number((db.prepare('SELECT count(*) n FROM ops_discord_positions').get() as { n: number }).n), 2);
    },
  },
  {
    testId: 'OPS-13',
    area: 'telegram-owner',
    params: { verifiedOwnerChatId: '44444', botAccountId: '99999', noticeText: 'Scheduled owner summary', dedupKey: 'tg-ops-13' },
    assertOutputs: (o) => {
      assert.equal(o.eligible, true);
      assert.equal(o.destinationChatId, '44444');
    },
  },
  {
    testId: 'OPS-14',
    area: 'provenance-audit',
    params: {
      records: [
        { id: 'p1', author: 'owner' },
        { id: 'p2', author: null, sealed: true },
      ],
    },
    assertOutputs: (o) => {
      assert.equal(o.attributed, 1);
      assert.equal(o.unattributedPreserved, 1);
      assert.equal(o.sealedPreserved, 1);
      assert.equal(o.inventedSpeakers, 0);
    },
  },
  {
    testId: 'OPS-15',
    area: 'identity-proposal',
    params: {
      proposedChanges: [
        { field: 'greeting', currentValue: 'Hi', proposedValue: 'Hello there', rationale: 'warmer tone', evidenceDigest: digest('proposal-src') },
      ],
    },
    assertOutputs: (o, db) => {
      assert.equal(o.autoAppliedCount, 0);
      assert.equal(o.stagedCount, 1);
      assert.equal(Number((db.prepare("SELECT count(*) n FROM ops_identity_proposals WHERE status='pending' AND applied=0").get() as { n: number }).n), 1);
    },
  },
  {
    testId: 'OPS-16',
    area: 'usage-summary',
    params: { windowDays: 7 },
    assertOutputs: (o) => {
      assert.equal(o.totalTokens, 1650);
      assert.equal(o.turns, 1);
    },
  },
  {
    testId: 'OPS-17',
    area: 'voice-context',
    params: { maxChars: 2000 },
    assertOutputs: (o) => {
      assert.equal(o.selectedConversations, 1);
      assert.equal(o.excludedPrivate, 1);
    },
  },
  {
    testId: 'OPS-18',
    area: 'archive-index',
    params: { relativeDirs: ['library'] },
    assertOutputs: (o, db) => {
      assert.equal(o.indexedFiles, 1);
      assert.equal(o.skippedUnsafe, 0);
      assert.equal(Number((db.prepare('SELECT count(*) n FROM ops_archive_index').get() as { n: number }).n), 1);
    },
  },
];

// OPS-01 through OPS-18: Individual production-path integration tests for EVERY ONE of the 18 processors
for (const tc of PROCESSOR_CASES) {
  test(`${tc.testId}: ${tc.area} executes end-to-end via compileWork -> enroll -> nativeTick production scheduler`, async () => {
    await withStrict(async () => {
      const { dir, cleanup } = tempDir();
      const nowRef = { ms: BASE_DUE };
      const h = makeOpsHarness('maple', dir, join(dir, 's.db'), nowRef);
      try {
        const ctrl = new CutoverController('maple', h.host.db);
        ctrl.stageImport(digest(`stage-${tc.testId}`));
        ctrl.handoverToCandidate({
          expectedEpoch: 1,
          sourcePausedConfirmed: true,
          sourceQuiescenceDigest: digest(`q-${tc.testId}`),
          finalDeltaDigest: digest(`d-${tc.testId}`),
        });

        const progId = `op_${tc.area.replace(/-/g, '_')}`;
        enrollOperationalWorkflow(h.host, progId, tc.area, BASE_DUE, tc.params);

        // Execute through the REAL production scheduler (nativeTick)!
        await nativeTick(h.app, new Date(BASE_DUE));

        const execs = listOperationalExecutions(h.host.db, 'maple', progId);
        assert.equal(execs.length, 1, `${tc.testId} must record exactly one production execution`);
        assert.equal(execs[0].area, tc.area);
        assert.equal(execs[0].status, 'completed');
        assert.match(execs[0].outputDigest, /^[0-9a-f]{64}$/);
        tc.assertOutputs(execs[0].outputs, h.host.db);
      } finally {
        h.close();
        cleanup();
      }
    });
  });
}

test('OPS-19, OPS-20, OPS-21, OPS-22, OPS-25: synthetic 45-workflow inventory report, missing slot, stale revision, invalid evidence, and all 8 classifications', () => {
  const areas = Object.keys(OPERATIONAL_CONTRACTS) as OperationalArea[];
  const expectedInventory: Record<string, string> = {};
  const entries: WorkflowOperationalEntry[] = [];

  for (let i = 0; i < 45; i++) {
    const slotId = `slot-${String(i + 1).padStart(2, '0')}`;
    const srcDig = digest(`wf45-src-${i}`);
    expectedInventory[slotId] = srcDig;
    const area = areas[i % areas.length];
    const eqDig = digest(`wf45-eq-${i}`);

    let classification: OperationalClassification;
    if (i < 24) classification = 'verified-equivalent';
    else if (i < 34) classification = 'verified-independent-replacement';
    else if (i < 38) classification = 'reviewed-reduced-replacement';
    else if (i < 42) classification = 'review-only';
    else classification = 'intentionally-suspended';

    entries.push({
      slotId,
      agent: 'maple',
      sourceDigest: srcDig,
      approvedSourceDigest: srcDig,
      area,
      classification,
      ownerReviewed: true,
      ...(classification === 'verified-equivalent' || classification === 'verified-independent-replacement'
        ? {
            equivalence: {
              expectedDigest: eqDig,
              actualDigest: eqDig,
              fixtureTested: true,
              agent: 'maple',
              slotId,
              sourceDigest: srcDig,
              evidenceId: `ev-${slotId}`,
            },
          }
        : {}),
    });
  }

  // OPS-19: All 45 entries represented exactly once, readyForCompleteRetirement=true when all accounted for
  const report45 = buildOperationalReadinessReport('maple', entries, new Date(BASE_DUE), {
    expectedInventory,
    sourceFingerprint: digest('inv-45-v1'),
  });
  assert.equal(report45.totalWorkflows, 45);
  assert.equal(new Set(report45.workflows.map((w) => w.slotId)).size, 45);
  assert.equal(report45.fullyOperationalCount, 34);
  assert.equal(report45.accountedForCount, 45);
  assert.equal(report45.blockers.length, 0);
  assert.equal(report45.readyForCompleteRetirement, true);

  // OPS-20: Remove one required workflow from evidence -> readyForCompleteRetirement MUST be false
  const missingOne = buildOperationalReadinessReport('maple', entries.slice(0, 44), new Date(BASE_DUE), { expectedInventory });
  assert.equal(missingOne.readyForCompleteRetirement, false);
  assert.ok(missingOne.blockers.some((b) => b.slotId === 'slot-45' && b.classification === 'missing-required-integration'));

  // OPS-21: Change source revision in expectedInventory without updating approval evidence -> previous verification invalidated!
  const changedInv = { ...expectedInventory, 'slot-01': digest('wf45-src-0-CHANGED') };
  const staleRev = buildOperationalReadinessReport('maple', entries, new Date(BASE_DUE), { expectedInventory: changedInv });
  assert.equal(staleRev.readyForCompleteRetirement, false);
  assert.equal(staleRev.workflows.find((w) => w.slotId === 'slot-01')!.effectiveClassification, 'unverified-external-dependency');
  assert.equal(staleRev.workflows.find((w) => w.slotId === 'slot-01')!.fullyOperational, false);

  // OPS-22: Missing, mismatched, replayed, and wrong-agent equivalence claims are rejected/downgraded
  const badEvidence = buildOperationalReadinessReport('maple', [
    { slotId: 'bad-missing', sourceDigest: digest('b1'), area: 'recall-partition', classification: 'verified-equivalent', ownerReviewed: true },
    { slotId: 'bad-mismatch', sourceDigest: digest('b2'), area: 'recall-partition', classification: 'verified-equivalent', ownerReviewed: true, equivalence: { expectedDigest: digest('x'), actualDigest: digest('y'), fixtureTested: true } },
    { slotId: 'bad-agent', agent: 'willow', sourceDigest: digest('b3'), area: 'recall-partition', classification: 'verified-equivalent', ownerReviewed: true, equivalence: { expectedDigest: digest('z'), actualDigest: digest('z'), fixtureTested: true, agent: 'willow' } },
    { slotId: 'replay-a', sourceDigest: digest('b4'), area: 'recall-partition', classification: 'verified-equivalent', ownerReviewed: true, equivalence: { expectedDigest: digest('r'), actualDigest: digest('r'), fixtureTested: true, evidenceId: 'dup-ev-1' } },
    { slotId: 'replay-b', sourceDigest: digest('b5'), area: 'recall-partition', classification: 'verified-equivalent', ownerReviewed: true, equivalence: { expectedDigest: digest('r'), actualDigest: digest('r'), fixtureTested: true, evidenceId: 'dup-ev-1' } },
  ]);
  assert.equal(badEvidence.readyForCompleteRetirement, false);
  assert.equal(badEvidence.workflows.find((w) => w.slotId === 'bad-missing')!.fullyOperational, false);
  assert.equal(badEvidence.workflows.find((w) => w.slotId === 'bad-mismatch')!.fullyOperational, false);
  assert.equal(badEvidence.workflows.find((w) => w.slotId === 'bad-agent')!.fullyOperational, false);
  assert.equal(badEvidence.workflows.find((w) => w.slotId === 'replay-b')!.fullyOperational, false);

  // OPS-25: All 8 classifications verified; non-operational states NEVER count as fullyOperational
  const allEight = buildOperationalReadinessReport(
    'maple',
    ALL_CLASSIFICATIONS.map((c, idx) => ({
      slotId: `c-${idx}`,
      sourceDigest: digest(`c-${idx}`),
      area: 'health-integrity',
      classification: c,
      ownerReviewed: true,
      ...(c === 'verified-equivalent' || c === 'verified-independent-replacement'
        ? { equivalence: { expectedDigest: digest(`ok-${idx}`), actualDigest: digest(`ok-${idx}`), fixtureTested: true } }
        : {}),
    })),
  );
  assert.equal(allEight.fullyOperationalCount, 2);
  assert.equal(allEight.accountedForCount, 5);
  assert.equal(allEight.blockers.length, 3);
  assert.equal(allEight.readyForCompleteRetirement, false);
});

test('OPS-23: all 18 operational areas run across 3 isolated synthetic agents with zero cross-agent contamination', async () => {
  await withStrict(async () => {
    const t1 = tempDir(), t2 = tempDir(), t3 = tempDir();
    const nowRef = { ms: BASE_DUE };
    const agents = [
      makeOpsHarness('alpha-one', t1.dir, join(t1.dir, 's.db'), nowRef),
      makeOpsHarness('beta-two', t2.dir, join(t2.dir, 's.db'), nowRef),
      makeOpsHarness('gamma-three', t3.dir, join(t3.dir, 's.db'), nowRef),
    ];
    try {
      for (const h of agents) {
        for (const tc of PROCESSOR_CASES) {
          enrollOperationalWorkflow(h.host, `op_${tc.area.replace(/-/g, '_')}`, tc.area, BASE_DUE, tc.params);
        }
      }
      await Promise.all(agents.map((h) => nativeTick(h.app, new Date(BASE_DUE))));

      for (const h of agents) {
        const execs = listOperationalExecutions(h.host.db, h.host.agent);
        assert.equal(execs.length, 18, `${h.host.agent} executed all 18 operational areas`);
        const indexedRows = h.host.db.prepare('SELECT rel_path FROM ops_archive_index WHERE agent = ?').all(h.host.agent) as { rel_path: string }[];
        assert.equal(indexedRows.length, 1);
        assert.ok(indexedRows[0].rel_path.includes(h.host.agent), 'archive-index strictly scoped to own agent');
        assert.ok(execs.every((e) => e.agent === h.host.agent), 'execution history strictly scoped to own agent');
      }
    } finally {
      agents.forEach((h) => h.close());
      t1.cleanup(); t2.cleanup(); t3.cleanup();
    }
  });
});

test('OPS-24 & OPS-30: restart after partially completed work preserves completed effects, avoids duplication, and remains functional after restart', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 'persist.db');
    const nowRef = { ms: BASE_DUE };
    const h = makeOpsHarness('maple', dir, dbPath, nowRef);
    try {
      enrollOperationalWorkflow(h.host, 'ev_job', 'event-collection', BASE_DUE, {
        events: [{ id: 'ev-persist-1', observedAt: BASE_DUE, body: { title: 'Initial Event' } }],
      }, { minutes: 10 });
      enrollOperationalWorkflow(h.host, 'health_job', 'health-integrity', BASE_DUE + 600_000, {}, { minutes: 10 });

      // First tick executes only ev_job (health_job is due later)
      await nativeTick(h.app, new Date(BASE_DUE));
      assert.equal(listOperationalExecutions(h.host.db, 'maple', 'ev_job').length, 1);
      assert.equal(listOperationalExecutions(h.host.db, 'maple', 'health_job').length, 0);

      // Restart application (close and reopen SQLite)
      h.reopen();
      // Re-tick at same timestamp: ev_job must NOT duplicate!
      await nativeTick(h.app, new Date(BASE_DUE));
      assert.equal(listOperationalExecutions(h.host.db, 'maple', 'ev_job').length, 1, 'no duplicate execution after restart');

      // Advance clock +10 min: both ev_job (next interval with new staged params) and health_job execute cleanly!
      nowRef.ms = BASE_DUE + 600_000;
      stageOperationalParams(h.host.db, 'maple', 'ev_job', {
        events: [
          { id: 'ev-persist-1', observedAt: BASE_DUE, body: { title: 'Initial Event' } },
          { id: 'ev-persist-2', observedAt: nowRef.ms, body: { title: 'Second Event' } },
        ],
      }, nowRef.ms);
      await nativeTick(h.app, new Date(nowRef.ms));
      const evExecs = listOperationalExecutions(h.host.db, 'maple', 'ev_job');
      assert.equal(evExecs.length, 2);
      assert.equal(evExecs[0].outputs.inserted, 1, 'checkpoint deduplicated ev-persist-1 and inserted only ev-persist-2');
      assert.equal(evExecs[0].outputs.deduped, 1);
      assert.equal(listOperationalExecutions(h.host.db, 'maple', 'health_job').length, 1);
    } finally {
      h.close();
      cleanup();
    }
  });
});

test('OPS-26: GET /api/workflows/readiness accurately reports before init, during staging, after verification, after revision change, and after rollback', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const clock = { now: new Date(BASE_DUE) };
    const auth = new OwnerAuth(dir, () => clock.now);
    const token = auth.newToken!;
    const hub = new EventHub();
    const companions = new CompanionManager(dir);
    const mainApp = makeApp(dir, clock);
    mainApp.rootDir = dir;
    mainApp.companionId = MAIN_ID;
    mainApp.companions = companions;
    mainApp.events = new CompanionHub(hub, MAIN_ID);
    const server = createSaraServer({ app: mainApp, auth, webDir: join(ROOT, 'web'), companions });
    companions.add({ id: MAIN_ID, app: mainApp, server, start() {}, async stop() {} });
    const front: Server = createServer((req, res) => void pickCompanion(companions, req).server.emit('request', req, res));

    try {
      mainApp.settings.update({
        providers: [{ id: 'p', label: 'P', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', local: true }],
        defaultProviderId: 'p',
        defaultModel: 'm',
        ownerName: 'Alex',
        disclosureAcceptedAt: clock.now.toISOString(),
        setupDone: true,
      });
      await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${(front.address() as AddressInfo).port}`;
      const getRdy = async () =>
        (await fetch(`${base}/api/workflows/readiness`, { headers: { authorization: `Bearer ${token}` } })).json() as Promise<ReturnType<typeof buildMigrationReadiness>>;

      // 1. Before initialization: uninitialized, missing operational report -> blocker present, readyForCompleteRetirement=false
      const r0 = await getRdy();
      assert.equal(r0.sourceInventory.phase, 'uninitialized');
      assert.equal(r0.workflows.readyForCompleteRetirement, false);
      assert.ok(r0.blockers.some((b) => /operational.*missing/i.test(b)));

      // 2. During staging: source owns lease, staged-inactive
      const ctrl = new CutoverController(MAIN_ID, mainApp.store.db);
      const fp1 = digest('inv-v1');
      ctrl.stageImport(fp1, clock.now);
      const r1 = await getRdy();
      assert.equal(r1.sourceInventory.phase, 'staged-inactive');
      assert.equal(r1.exclusiveWriter.holder, 'source');

      // 3. After valid verification + handover
      const opOk = buildOperationalReadinessReport(
        MAIN_ID,
        [{ slotId: 's1', sourceDigest: digest('s1'), area: 'health-integrity', classification: 'verified-equivalent', ownerReviewed: true, equivalence: { expectedDigest: digest('eq1'), actualDigest: digest('eq1'), fixtureTested: true } }],
        clock.now,
        { sourceFingerprint: fp1 },
      );
      ctrl.updateInventoryMeta({ operationalReport: opOk });
      ctrl.handoverToCandidate({ expectedEpoch: 1, sourcePausedConfirmed: true, sourceQuiescenceDigest: digest('q1'), finalDeltaDigest: fp1 });
      const r2 = await getRdy();
      assert.equal(r2.exclusiveWriter.holder, 'candidate');
      assert.equal(r2.workflows.readyForCompleteRetirement, true);

      // 4. Following a revision change (lease source_fingerprint updated without re-verifying operationalReport) -> stale!
      mainApp.store.db.prepare('UPDATE migration_lease SET source_fingerprint = ? WHERE agent = ?').run(digest('inv-v2-changed'), MAIN_ID);
      const r3 = await getRdy();
      assert.equal(r3.workflows.readyForCompleteRetirement, false);
      assert.ok(r3.blockers.some((b) => /stale/i.test(b)));

      // 5. Following rollback -> source owns lease, rolled-back phase
      ctrl.rollbackToSource({ expectedEpoch: 2 });
      const r4 = await getRdy();
      assert.equal(r4.sourceInventory.phase, 'rolled-back');
      assert.equal(r4.exclusiveWriter.holder, 'source');
    } finally {
      front.close();
      mainApp.store.close();
      cleanup();
    }
  });
});

test('OPS-27, OPS-28, OPS-29: identity-proposal stays review-only, unsupported/sealed records preserved without activation, and independent fixture verification', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const nowRef = { ms: BASE_DUE };
    const h = makeOpsHarness('maple', dir, join(dir, 's.db'), nowRef);
    try {
      const memCountBefore = Number((h.host.db.prepare('SELECT count(*) n FROM memories').get() as { n: number }).n);
      enrollOperationalWorkflow(h.host, 'id_prop', 'identity-proposal', BASE_DUE, {
        proposedChanges: [{ field: 'tone', currentValue: 'warm', proposedValue: 'formal', rationale: 'test', evidenceDigest: digest('id-ref') }],
      });
      enrollOperationalWorkflow(h.host, 'recall_ref', 'recall-partition', BASE_DUE, { partitionWindowDays: 7 });

      // OPS-28: Preserve unsupported material visibly with explicit disposition (never silently omitted or activated)
      const ctrl = new CutoverController('maple', h.host.db);
      ctrl.preserveUnsupported({
        id: 'legacy-apple-shortcut',
        kind: 'applescript',
        sourceDigest: digest('scpt-1'),
        disposition: 'preserved-unsupported',
        reason: 'macOS-only legacy script',
      });
      assert.equal(ctrl.listUnsupported().length, 1);

      await nativeTick(h.app, new Date(BASE_DUE));

      // OPS-27: Identity proposal remained strictly review-only; memories/identity untouched!
      const memCountAfter = Number((h.host.db.prepare('SELECT count(*) n FROM memories').get() as { n: number }).n);
      assert.equal(memCountAfter, memCountBefore);
      const idExec = listOperationalExecutions(h.host.db, 'maple', 'id_prop')[0];
      assert.equal(idExec.outputs.autoAppliedCount, 0);
      assert.equal(idExec.outputs.stagedCount, 1);

      // OPS-29: Compare production scheduler output against independently defined reference values (NOT generated by calling the processor!)
      const expectedPartitionCounts = { recent: 2, archive: 1, 'kind:fact': 2, 'kind:note': 1 };
      const actualRecall = listOperationalExecutions(h.host.db, 'maple', 'recall_ref')[0].outputs;
      assert.equal(actualRecall.totalActive, 3);
      assert.deepEqual(actualRecall.partitionCounts, expectedPartitionCounts);
      assert.equal(reviewState(h.host).length, 2);
    } finally {
      h.close();
      cleanup();
    }
  });
});
