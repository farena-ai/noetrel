// Section 2 Permanent Integration Suite: Automatic 8-State Evidence Engine & GET /api/workflows/readiness
// Exercises automatic report construction/persistence from expected inventory + real execution history +
// independent golden reference outputs via GET /api/workflows/readiness with NO manually supplied report.
import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import { CompanionManager, MAIN_ID } from '../src/companions.ts';
import { CompanionHub, EventHub } from '../src/events.ts';
import { CutoverController } from '../src/preservation/cutover.ts';
import {
  recordIndependentReferenceOutput,
  refreshOperationalReadiness,
  registerExpectedWorkflowInventory,
  revokeWorkflowSlotApproval,
  type ExpectedInventorySlot,
} from '../src/preservation/evidence.ts';
import {
  recordOperationalExecution,
  runOperationalProcessor,
  type OperationalArea,
} from '../src/preservation/processors.ts';
import {
  ALL_CLASSIFICATIONS,
  buildOperationalReadinessReport,
  type OperationalClassification,
} from '../src/preservation/readiness-report.ts';
import { digest } from '../src/preservation/vault.ts';
import { createSaraServer, pickCompanion } from '../src/server.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';

const BASE_MS = Date.UTC(2026, 11, 29, 16, 0, 0);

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

function setupCleanBaseline(
  db: DatabaseSync,
  agent: string,
  dataDir: string,
  nowMs: number,
): { fp: string; slots: ExpectedInventorySlot[] } {
  const fp = digest('ev-suite-source-fp');
  const slots: ExpectedInventorySlot[] = [
    {
      slotId: 'slot-00',
      programId: 'op_recall',
      sourceDigest: digest('rev-slot-00'),
      area: 'recall-partition',
      disposition: 'verified-equivalent',
      ownerReviewed: true,
    },
    {
      slotId: 'slot-01',
      programId: 'op_events',
      sourceDigest: digest('rev-slot-01'),
      area: 'event-collection',
      disposition: 'verified-independent-replacement',
      ownerReviewed: true,
    },
    {
      slotId: 'slot-02',
      programId: 'op_reduced',
      sourceDigest: digest('rev-slot-02'),
      area: 'usage-summary',
      disposition: 'reviewed-reduced-replacement',
      ownerReviewed: true,
    },
    {
      slotId: 'slot-03',
      programId: 'op_review_only',
      sourceDigest: digest('rev-slot-03'),
      area: 'identity-proposal',
      disposition: 'review-only',
      ownerReviewed: true,
    },
    {
      slotId: 'slot-04',
      programId: 'op_suspended',
      sourceDigest: digest('rev-slot-04'),
      area: 'website-monitor',
      disposition: 'intentionally-suspended',
      ownerReviewed: true,
    },
  ];
  registerExpectedWorkflowInventory(db, agent, dataDir, { sourceFingerprint: fp, slots }, new Date(nowMs));

  // Establish independent golden references in a completely separate sandbox DB
  const goldenDir = tempDir();
  const goldenDb = new DatabaseSync(join(goldenDir.dir, 'g.db'));
  try {
    const cases: Array<{ slotId: string; programId: string; rev: string; area: OperationalArea; params: Record<string, unknown> }> = [
      {
        slotId: 'slot-00',
        programId: 'op_recall',
        rev: slots[0].sourceDigest,
        area: 'recall-partition',
        params: { partitionKey: 'main-part', items: [{ id: 'r1', text: 'Verified memory fact' }] },
      },
      {
        slotId: 'slot-01',
        programId: 'op_events',
        rev: slots[1].sourceDigest,
        area: 'event-collection',
        params: { events: [{ id: 'ev-1', observedAt: nowMs, ttlMs: 3_600_000, body: { title: 'Verified Event' } }] },
      },
    ];
    for (const c of cases) {
      const gRes = runOperationalProcessor(
        { agent, dataDir: goldenDir.dir, db: goldenDb, nowMs, freeBytesProbe: () => 30_000_000_000 },
        { area: c.area, params: c.params },
      );
      recordIndependentReferenceOutput(
        db,
        agent,
        { slotId: c.slotId, sourceDigest: c.rev, area: c.area, expectedOutputs: gRes.outputs, referenceSource: `golden-${c.slotId}` },
        new Date(nowMs),
      );
      const actual = runOperationalProcessor(
        { agent, dataDir, db, nowMs, freeBytesProbe: () => 30_000_000_000 },
        { area: c.area, params: c.params },
      );
      recordOperationalExecution(db, {
        agent,
        programId: c.programId,
        area: c.area,
        version: 1,
        sourceDigest: c.rev,
        due: nowMs,
        status: 'completed',
        outputDigest: actual.outputDigest,
        outputs: actual.outputs,
        executedAt: nowMs,
      });
    }
  } finally {
    goldenDb.close();
    goldenDir.cleanup();
  }
  return { fp, slots };
}

test('EVID-01: GET /api/workflows/readiness automatically builds & persists honest 8-state report with no manually supplied report, survives restart, and covers all 8 states', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const clock = { now: new Date(BASE_MS) };
    let savedToken = '';
    const startServer = async () => {
      const auth = new OwnerAuth(dir, () => clock.now);
      if (auth.newToken) savedToken = auth.newToken;
      const token = savedToken;
      const hub = new EventHub();
      const companions = new CompanionManager(dir);
      const app = makeApp(dir, clock);
      app.rootDir = dir;
      app.companionId = MAIN_ID;
      app.companions = companions;
      app.events = new CompanionHub(hub, MAIN_ID);
      const server = createSaraServer({ app, auth, webDir: join(ROOT, 'web'), companions });
      companions.add({ id: MAIN_ID, app, server, start() {}, async stop() {} });
      const front: Server = createServer((req, res) => void pickCompanion(companions, req).server.emit('request', req, res));
      await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${(front.address() as AddressInfo).port}`;
      return { app, front, base, token };
    };

    let srv = await startServer();
    try {
      const { fp } = setupCleanBaseline(srv.app.store.db, MAIN_ID, dir, BASE_MS);
      const ctrl = new CutoverController(MAIN_ID, srv.app.store.db);
      ctrl.stageImport(fp, clock.now);

      // Call GET /api/workflows/readiness with ZERO manually supplied report!
      const res1 = await fetch(`${srv.base}/api/workflows/readiness`, {
        headers: { authorization: `Bearer ${srv.token}` },
      });
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as {
        workflows: {
          operationalSummary: Record<OperationalClassification, number> | null;
          fullyOperationalCount: number;
          readyForCompleteRetirement: boolean;
        };
      };
      assert.ok(body1.workflows.operationalSummary, 'Readiness route must automatically compute operationalSummary');
      assert.equal(body1.workflows.fullyOperationalCount, 2);
      assert.equal(body1.workflows.readyForCompleteRetirement, true);

      // Restart app and query GET /api/workflows/readiness again — persisted evidence still verifies cleanly!
      srv.front.close();
      srv.app.store.close();
      srv = await startServer();
      const res2 = await fetch(`${srv.base}/api/workflows/readiness`, {
        headers: { authorization: `Bearer ${srv.token}` },
      });
      assert.equal(res2.status, 200);
      const body2 = (await res2.json()) as typeof body1;
      assert.equal(body2.workflows.readyForCompleteRetirement, true);
      assert.equal(body2.workflows.fullyOperationalCount, 2);

      // Verify all 8 states are cleanly distinguished by buildOperationalReadinessReport
      const eightEntries = ALL_CLASSIFICATIONS.map((c: OperationalClassification, i: number) => ({
        slotId: `state-${i}`,
        agent: MAIN_ID,
        sourceDigest: digest(`eight-${i}`),
        approvedSourceDigest: digest(`eight-${i}`),
        area: 'recall-partition' as OperationalArea,
        classification: c,
        ownerReviewed: true,
        ...(c === 'verified-equivalent' || c === 'verified-independent-replacement'
          ? {
              equivalence: {
                expectedDigest: digest(`real-output-${i}`),
                actualDigest: digest(`real-output-${i}`),
                fixtureTested: true,
                agent: MAIN_ID,
                slotId: `state-${i}`,
                sourceDigest: digest(`eight-${i}`),
                evidenceId: `ev-eight-${i}`,
              },
            }
          : {}),
      }));
      const eightReport = buildOperationalReadinessReport(MAIN_ID, eightEntries, clock.now);
      for (const c of ALL_CLASSIFICATIONS) {
        assert.equal(eightReport.counts[c], 1, `Classification ${c} counted accurately`);
      }
      assert.equal(eightReport.fullyOperationalCount, 2);
      assert.equal(eightReport.accountedForCount, 5);
      assert.equal(eightReport.readyForCompleteRetirement, false, 'Missing/unverified/unsupported block retirement');
    } finally {
      srv.front.close();
      srv.app.store.close();
      cleanup();
    }
  });
});

test('EVID-02: every tampering, drift, replay, root-swap, revocation, expiry, older-DB-restore, and self-certification vector prevents a false green', async () => {
  await withStrict(async () => {
    const withFreshDb = (fn: (db: DatabaseSync, dir: string, dbPath: string) => void) => {
      const { dir, cleanup } = tempDir();
      const dbPath = join(dir, 'ev.db');
      const db = new DatabaseSync(dbPath);
      try {
        setupCleanBaseline(db, 'agent-ev', dir, BASE_MS);
        const baseline = refreshOperationalReadiness(db, 'agent-ev', dir, new Date(BASE_MS))!;
        assert.equal(baseline.readyForCompleteRetirement, true, 'Baseline starts green');
        fn(db, dir, dbPath);
      } finally {
        db.close();
        cleanup();
      }
    };

    // 1. Remove a slot
    withFreshDb((db, dir) => {
      db.prepare("DELETE FROM migration_expected_inventory WHERE agent='agent-ev' AND slot_id='slot-00'").run();
      const rep = refreshOperationalReadiness(db, 'agent-ev', dir, new Date(BASE_MS))!;
      assert.equal(rep.readyForCompleteRetirement, false, 'Removing a slot invalidates readiness');
      assert.ok(rep.blockers.some((b) => b.slotId === 'slot-00'));
    });

    // 2. Duplicate a slot (rejected directly by registerExpectedWorkflowInventory & buildOperationalReadinessReport)
    withFreshDb((db, dir) => {
      assert.throws(
        () =>
          registerExpectedWorkflowInventory(db, 'agent-ev', dir, {
            sourceFingerprint: digest('dup'),
            slots: [
              { slotId: 'slot-dup', programId: 'p1', sourceDigest: digest('d1'), disposition: 'review-only', ownerReviewed: true },
              { slotId: 'slot-dup', programId: 'p2', sourceDigest: digest('d2'), disposition: 'review-only', ownerReviewed: true },
            ],
          }),
        /Duplicate/i,
      );
    });

    // 3. Add a foreign slot
    withFreshDb((db, dir) => {
      db.prepare(
        `INSERT INTO migration_expected_inventory(agent,slot_id,program_id,source_digest,approved_source_digest,source_fingerprint,area,disposition,owner_reviewed,approval_revoked,updated_at)
         VALUES('agent-ev','slot-foreign','op_foreign',?,?,?,'recall-partition','review-only',1,0,?)`,
      ).run(digest('for-rev'), digest('for-rev'), digest('ev-suite-source-fp'), BASE_MS);
      const rep = refreshOperationalReadiness(db, 'agent-ev', dir, new Date(BASE_MS))!;
      assert.equal(rep.readyForCompleteRetirement, false, 'Foreign slot prevents false green');
    });

    // 4. Change one source revision
    withFreshDb((db, dir) => {
      db.prepare("UPDATE migration_expected_inventory SET source_digest=? WHERE agent='agent-ev' AND slot_id='slot-00'").run(digest('changed-rev-00'));
      const rep = refreshOperationalReadiness(db, 'agent-ev', dir, new Date(BASE_MS))!;
      assert.equal(rep.readyForCompleteRetirement, false, 'Changed source revision invalidates equivalence');
    });

    // 5. Alter one observed output
    withFreshDb((db, dir) => {
      db.prepare("UPDATE ops_execution_history SET output_digest=? WHERE agent='agent-ev' AND program_id='op_recall'").run(digest('tampered-output'));
      const rep = refreshOperationalReadiness(db, 'agent-ev', dir, new Date(BASE_MS))!;
      assert.equal(rep.readyForCompleteRetirement, false, 'Altered observed output prevents false green');
    });

    // 6. Reuse one evidence ID across two slots
    withFreshDb((db, dir) => {
      const ev0 = (db.prepare("SELECT evidence_id FROM migration_reference_outputs WHERE slot_id='slot-00'").get() as { evidence_id: string }).evidence_id;
      db.prepare("UPDATE migration_reference_outputs SET evidence_id=? WHERE slot_id='slot-01'").run(ev0);
      const rep = refreshOperationalReadiness(db, 'agent-ev', dir, new Date(BASE_MS))!;
      assert.equal(rep.readyForCompleteRetirement, false, 'Reused evidence ID across slots is rejected');
    });

    // 7. Swap agents
    withFreshDb((db, dir) => {
      db.prepare("UPDATE ops_execution_history SET agent='other-agent' WHERE program_id='op_recall'").run();
      const rep = refreshOperationalReadiness(db, 'agent-ev', dir, new Date(BASE_MS))!;
      assert.equal(rep.readyForCompleteRetirement, false, 'Swapped agent invalidates equivalence');
    });

    // 8. Swap storage roots
    withFreshDb((db) => {
      const otherRoot = tempDir();
      try {
        const rep = refreshOperationalReadiness(db, 'agent-ev', otherRoot.dir, new Date(BASE_MS))!;
        assert.equal(rep.readyForCompleteRetirement, false, 'Swapped storage root invalidates all evidence');
      } finally {
        otherRoot.cleanup();
      }
    });

    // 9. Revoke approval (and verify refresh after re-approving)
    withFreshDb((db, dir) => {
      revokeWorkflowSlotApproval(db, 'agent-ev', dir, 'slot-00', new Date(BASE_MS + 1000));
      const rep1 = refreshOperationalReadiness(db, 'agent-ev', dir, new Date(BASE_MS + 1000))!;
      assert.equal(rep1.readyForCompleteRetirement, false, 'Revoked approval blocks retirement');
      // Re-approve cleanly and refresh -> recovers!
      db.prepare("UPDATE migration_expected_inventory SET approval_revoked=0, owner_reviewed=1 WHERE agent='agent-ev' AND slot_id='slot-00'").run();
      const rep2 = refreshOperationalReadiness(db, 'agent-ev', dir, new Date(BASE_MS + 2000))!;
      assert.equal(rep2.readyForCompleteRetirement, true, 'Refresh recovers cleanly once corrected');
    });

    // 10. Corrupt metadata
    withFreshDb((db, dir) => {
      db.prepare("UPDATE migration_evidence_meta SET meta_json='{corrupt' WHERE agent='agent-ev'").run();
      const rep = refreshOperationalReadiness(db, 'agent-ev', dir, new Date(BASE_MS))!;
      assert.equal(rep.readyForCompleteRetirement, false, 'Corrupt metadata blocks retirement');
    });

    // 11. Expire a dependency
    withFreshDb((db, dir) => {
      db.prepare("UPDATE migration_expected_inventory SET dependency_expires_at=? WHERE agent='agent-ev' AND slot_id='slot-00'").run(BASE_MS - 1);
      const rep = refreshOperationalReadiness(db, 'agent-ev', dir, new Date(BASE_MS))!;
      assert.equal(rep.readyForCompleteRetirement, false, 'Expired dependency invalidates slot');
    });

    // 12. Restore an older DB snapshot after a revocation (vault epoch floor > DB db_epoch!)
    {
      const { dir, cleanup } = tempDir();
      const dbPath = join(dir, 'older.db');
      const snapPath = join(dir, 'older-backup.db');
      let db = new DatabaseSync(dbPath);
      try {
        setupCleanBaseline(db, 'agent-ev', dir, BASE_MS);
        assert.equal(refreshOperationalReadiness(db, 'agent-ev', dir, new Date(BASE_MS))!.readyForCompleteRetirement, true);
        db.close();
        // Copy pre-revocation DB snapshot
        copyFileSync(dbPath, snapPath);
        db = new DatabaseSync(dbPath);
        // Revoke approval -> bumps sealed control-vault epoch floor!
        revokeWorkflowSlotApproval(db, 'agent-ev', dir, 'slot-00', new Date(BASE_MS + 5000));
        db.close();
        // Restore older DB file over current DB -> vault epoch floor catches rollback!
        copyFileSync(snapPath, dbPath);
        db = new DatabaseSync(dbPath);
        const rep = refreshOperationalReadiness(db, 'agent-ev', dir, new Date(BASE_MS + 6000))!;
        assert.equal(rep.readyForCompleteRetirement, false, 'Restoring older DB must not resurrect green readiness');
      } finally {
        db.close();
        cleanup();
      }
    }

    // 13. Omit report (no expected inventory) returns null and never fabricates green;
    //     empty observed output, slot-label digest, and self-certified fixtureTested=true are ALL rejected!
    {
      const { dir, cleanup } = tempDir();
      const db = new DatabaseSync(join(dir, 'empty.db'));
      try {
        assert.equal(refreshOperationalReadiness(db, 'agent-none', dir, new Date(BASE_MS)), null);
        assert.throws(
          () =>
            recordIndependentReferenceOutput(db, 'agent-none', {
              slotId: 'slot-label',
              sourceDigest: digest('r'),
              area: 'recall-partition',
              expectedDigest: digest('slot-label'),
              referenceSource: 'bad-label',
            }),
          /Slot-label digest/i,
        );
        assert.throws(
          () =>
            recordIndependentReferenceOutput(db, 'agent-none', {
              slotId: 'slot-empty',
              sourceDigest: digest('r'),
              area: 'recall-partition',
              expectedOutputs: {},
              referenceSource: 'bad-empty',
            }),
          /Empty expectedOutputs/i,
        );
        const labelRep = buildOperationalReadinessReport('agent-none', [
          {
            slotId: 'slot-label',
            agent: 'agent-none',
            sourceDigest: digest('r'),
            approvedSourceDigest: digest('r'),
            area: 'recall-partition',
            classification: 'verified-equivalent',
            ownerReviewed: true,
            equivalence: {
              expectedDigest: digest('slot-label'),
              actualDigest: digest('slot-label'),
              fixtureTested: true,
              agent: 'agent-none',
              slotId: 'slot-label',
              sourceDigest: digest('r'),
              evidenceId: 'ev-label',
            },
          },
        ]);
        assert.equal(labelRep.readyForCompleteRetirement, false, 'Slot-label digest rejected by report builder');
      } finally {
        db.close();
        cleanup();
      }
    }
  });
});
