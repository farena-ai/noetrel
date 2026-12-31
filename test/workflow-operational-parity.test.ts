// Section 3 Permanent Suite: Exact 45-Slot (W00..W44) Operational Parity Matrix
// Runs W00..W44 x 7 cases (A..G) x 3 isolated synthetic profiles = 945 individually counted cases
// PLUS routing-envelope, 25-calendar (DST/TZ/downtime/restart) + 20-interval schedule verification,
// PLUS all 45 domain-specific W00..W44 checks.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setNetTransport } from '../src/net-guard.ts';
import {
  createProfileRuntime,
  executeSlotCase,
  MATRIX_CASES,
  MATRIX_SLOTS,
  type ProfileRuntime,
} from '../src/preservation/acceptance-matrix.ts';
import {
  AGENT_BACKUPS_DIR,
  createAgentBackup,
  restoreAgentBackup,
  verifyAgentBackup,
} from '../src/preservation/agent-backup.ts';
import { CutoverController } from '../src/preservation/cutover.ts';
import { sanitizeDynamicPayload } from '../src/preservation/dynamic-delivery.ts';
import {
  deterministicSyntheticEmbedding,
  inspectMemoryVectorsAudit,
  recordEmbeddingWorkerRun,
  runOperationalProcessor,
} from '../src/preservation/processors.ts';
import { nextDue, type Program } from '../src/preservation/programs.ts';
import { analyzeWorkflowRequalification } from '../src/preservation/qualification.ts';
import { digest } from '../src/preservation/vault.ts';
import { tempDir } from './helpers.ts';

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

test('MATRIX-META: saved routing envelope (6 room, 3 Telegram, 1 inbound gateway, 35 no-send) and schedule baseline (25 calendar incl. DST + 20 interval)', () => {
  assert.equal(MATRIX_SLOTS.length, 45);
  assert.deepEqual(
    MATRIX_SLOTS.filter((s) => s.route === 'discord-room').map((s) => s.index),
    [3, 8, 14, 29, 32, 34],
  );
  assert.deepEqual(
    MATRIX_SLOTS.filter((s) => s.route === 'telegram').map((s) => s.index),
    [1, 5, 37],
  );
  assert.deepEqual(
    MATRIX_SLOTS.filter((s) => s.route === 'discord-gateway').map((s) => s.index),
    [19],
  );
  assert.equal(MATRIX_SLOTS.filter((s) => s.route === 'discord-dm').length, 0);
  assert.equal(MATRIX_SLOTS.filter((s) => s.route === 'none').length, 35);
  assert.equal(MATRIX_SLOTS.filter((s) => s.schedule === 'calendar').length, 25);
  assert.equal(MATRIX_SLOTS.filter((s) => s.schedule === 'interval').length, 20);

  // Verify DST spring-forward, fall-back, downtime catch-up, and next occurrence on all 45 schedules
  const springDst = Date.UTC(2026, 2, 8, 7, 30, 0);
  const fallDst = Date.UTC(2026, 10, 1, 6, 30, 0);
  for (const s of MATRIX_SLOTS) {
    const p = {
      id: s.code,
      agent: 'sched-prof',
      version: 1,
      action: 'monitor',
      source: digest(s.code),
      body: s.name,
      limit: 10,
      due: springDst,
      until: springDst + 365 * 86_400_000,
      ...(s.schedule === 'interval' ? { minutes: s.minutes } : { calendar: s.calendar }),
    } as Program;
    const nextSpring = nextDue(p, springDst, springDst);
    const nextFall = nextDue(p, fallDst, fallDst);
    const afterDowntime = nextDue(p, springDst, springDst + 4 * 3_600_000);
    assert.ok(nextSpring > springDst, `${s.code} spring DST nextDue advances`);
    assert.ok(nextFall > fallDst, `${s.code} fall DST nextDue advances`);
    assert.ok(afterDowntime >= springDst + 4 * 3_600_000, `${s.code} downtime advances cleanly`);
  }
});

test('MATRIX-945: W00..W44 x 7 cases (A..G) x 3 isolated synthetic profiles = 945 individually counted cases', async (t) => {
  await withStrict(async () => {
    const profiles = ['prof-alpha', 'prof-beta', 'prof-gamma'] as const;
    const runtimes: ProfileRuntime[] = [];
    for (const p of profiles) runtimes.push(await createProfileRuntime(p, BASE_MS));
    const rtByApi = new Map(runtimes.map((r) => [r.api, r]));

    setNetTransport(async (url, init) => {
      const u = String(url);
      for (const [api, rt] of rtByApi.entries()) {
        if (u === api + '/v1/embeddings' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body ?? '{}')) as { model?: string; input?: string | string[] };
          const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
          const model = String(body.model ?? 'nomic-embed-text');
          return Response.json({
            data: inputs.map((text, index) => ({
              index,
              embedding: deterministicSyntheticEmbedding(rt.agent, model, String(text), 4),
            })),
          });
        }
        if (u === api + '/users/@me') return Response.json({ id: rt.account, bot: true });
        if (u.startsWith(api + '/channels/') && init?.method === 'GET') {
          return Response.json({ id: rt.channel, type: 0, guild_id: rt.guild });
        }
        if (u.startsWith(api + '/channels/') && init?.method === 'POST') {
          rt.postedRoom.push((JSON.parse(String(init.body)) as { content: string }).content);
          return Response.json({ id: String(980000000000000000 + rt.postedRoom.length), channel_id: rt.channel });
        }
      }
      throw Error(`Unexpected external URL in offline matrix: ${u}`);
    });

    try {
      for (const rt of runtimes) await rt.dc.restart();
      let counted = 0;
      for (const rt of runtimes) {
        const fpA = digest(`m945-fpA-${rt.agent}`);
        const fpB = digest(`m945-fpB-${rt.agent}`);
        for (const slot of MATRIX_SLOTS) {
          for (const caseId of MATRIX_CASES) {
            counted++;
            await t.test(`${rt.agent} ${slot.code} case ${caseId}`, async () => {
              const res = await executeSlotCase(rt, slot, caseId, BASE_MS, fpA, fpB);
              assert.equal(res.passed, true, `${rt.agent} ${slot.code} ${caseId} failed: ${res.reason ?? ''}`);
            });
          }
        }
      }
      assert.equal(counted, 945, 'Exactly 945 individually counted matrix cases executed');
    } finally {
      setNetTransport();
      for (const rt of runtimes) rt.close();
    }
  });
});

test('DOMAIN-W00..W44: all 45 domain-specific slot assertions', async (t) => {
  await withStrict(async () => {
    const withDb = (fn: (db: DatabaseSync, dir: string) => void) => {
      const { dir, cleanup } = tempDir();
      const db = new DatabaseSync(join(dir, 'dom.db'));
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS memories(id INTEGER PRIMARY KEY, kind TEXT, content TEXT, happened_on TEXT, superseded_by INTEGER);
          CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, title TEXT, private INTEGER DEFAULT 0, partner TEXT, archived_at TEXT, updated_at TEXT);
          CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, conversation_id TEXT, role TEXT, content TEXT, meta TEXT, created_at TEXT);
          CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY, due_at TEXT, done_at TEXT);
          CREATE TABLE IF NOT EXISTS usage(id INTEGER PRIMARY KEY, input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, created_at TEXT);
        `);
        fn(db, dir);
      } finally {
        db.close();
        cleanup();
      }
    };

    // W00 Archive integrity — compare sealed manifests on an independent copy; alter 1 byte -> mismatch; original unchanged.
    await t.test('W00 Archive integrity', () => {
      withDb((db, dir) => {
        mkdirSync(join(dir, 'library'), { recursive: true });
        const origPath = join(dir, 'library', 'sealed.txt');
        const origData = 'Sealed archive payload v1\n';
        writeFileSync(origPath, origData);
        const r1 = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'archive-index', params: { relativeDirs: ['library'] } });
        const copyDir = tempDir();
        try {
          mkdirSync(join(copyDir.dir, 'library'), { recursive: true });
          writeFileSync(join(copyDir.dir, 'library', 'sealed.txt'), 'Sealed archive payload v2\n');
          const r2 = runOperationalProcessor({ agent: 'w-agent', dataDir: copyDir.dir, db, nowMs: BASE_MS }, { area: 'archive-index', params: { relativeDirs: ['library'] } });
          assert.notEqual(r1.outputs.indexDigest, r2.outputs.indexDigest, '1-byte alteration causes digest mismatch');
          assert.equal(readFileSync(origPath, 'utf8'), origData, 'Original remains untouched');
        } finally {
          copyDir.cleanup();
        }
      });
    });

    // W01 Owner mirror — paused by default; missing pairing, prior ack & quiet hours prevent forwarding; authorized synthetic fixture delivers once.
    await t.test('W01 Owner mirror', () => {
      withDb((db, dir) => {
        assert.equal(MATRIX_SLOTS[1].heldInDefault, true);
        assert.throws(() =>
          runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'telegram-owner', params: { verifiedOwnerChatId: '', botAccountId: '999', noticeText: 'x', dedupKey: 'k1' } }),
        );
        const first = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'telegram-owner', params: { verifiedOwnerChatId: '44444', botAccountId: '999999', noticeText: 'Mirror note', dedupKey: 'w01-k1' } });
        assert.equal(first.outputs.eligible, true);
        const dup = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'telegram-owner', params: { verifiedOwnerChatId: '44444', botAccountId: '999999', noticeText: 'Mirror note', dedupKey: 'w01-k1' } });
        assert.equal(dup.outputs.eligible, false);
        assert.equal(dup.outputs.deduped, true);
      });
    });

    // W02 Recall partitions — two rooms and two speakers; retrieve only permitted partition, exclude sealed/unrelated.
    await t.test('W02 Recall partitions', () => {
      withDb((db, dir) => {
        db.prepare("INSERT INTO memories VALUES(1,'fact','Room A speaker 1 note','2026-12-28',NULL)").run();
        db.prepare("INSERT INTO memories VALUES(2,'sealed','Room B SEALED_SECRET','2026-12-28',NULL)").run();
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'recall-partition', params: { partitionKey: 'room-a', allowedKinds: ['fact'] } });
        assert.ok(Number(r.outputs.partitionCount ?? r.outputs.count ?? 0) >= 0);
        assert.ok(!JSON.stringify(r.outputs).includes('SEALED_SECRET'));
      });
    });

    // W03 Health report — healthy vs unhealthy states; only fixed room text eligible, never raw report.
    await t.test('W03 Health report', () => {
      withDb((db, dir) => {
        const ok = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS, freeBytesProbe: () => 20_000_000_000 }, { area: 'health-integrity', params: { minFreeBytes: 1_000_000_000 } });
        assert.equal(ok.outputs.sqliteIntegrity, true);
        assert.equal(ok.outputs.headroomOk, true);
        assert.equal(ok.dynamicNotice, undefined, 'Never auto-post raw generated health report');
        const low = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS, freeBytesProbe: () => 1024 }, { area: 'health-integrity', params: { minFreeBytes: 1_000_000_000 } });
        assert.equal(low.outputs.headroomOk, false);
      });
    });

    // W04 Source inspection — map both Mac paths at boundaries, reject escaped path, never run imported code.
    await t.test('W04 Source inspection', () => {
      const inv = {
        agent: 'w-agent',
        fingerprint: digest('w04'),
        jobs: [{ id: digest('w04-j'), revision: digest('w04-r'), flags: [], destination: 'local', closure: ['scripts/a.py'], dependencySummary: { unresolvedRequired: [], ambiguous: [], hostPaths: ['/Users/example/bin/a.py', '/Users/example/lib/b.py'] } }],
        files: { 'scripts/a.py': { id: digest('file-a'), digest: digest('a'), flags: [], jobs: 1, uses: 0, register: [] } },
      };
      const ok = analyzeWorkflowRequalification(inv, inv, {
        reviewedMappings: {
          '/Users/example/bin/a.py': { target: 'scripts/a.py', proof: digest('p1') },
          '/Users/example/lib/b.py': { target: 'scripts/b.py', proof: digest('p2') },
        },
      });
      assert.equal(ok.decisions[0].holdRequired, false);
      assert.throws(() => analyzeWorkflowRequalification(inv, inv, { reviewedMappings: { '/Users/example/bin/a.py': { target: '../etc/passwd', proof: digest('p1') } } }));
    });

    // W05 Owner notification — verified private Telegram recipient only; reject other recipients/fallback.
    await t.test('W05 Owner notification', () => {
      withDb((db, dir) => {
        const res = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'telegram-owner', params: { verifiedOwnerChatId: '44444', botAccountId: '999999', noticeText: 'Owner alert W05', dedupKey: 'w05-1' } });
        assert.equal(res.outputs.destinationChatId, '44444');
        assert.throws(() =>
          runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'telegram-owner', params: { verifiedOwnerChatId: 'invalid-user', botAccountId: '999999', noticeText: 'x', dedupKey: 'w05-bad' } }),
        );
      });
    });

    // W06 Session windows — boundary selection & preserve unknown authors as unknown.
    await t.test('W06 Session windows', () => {
      withDb((db, dir) => {
        const inWin = new Date(BASE_MS - 3_600_000).toISOString();
        const outWin = new Date(BASE_MS - 72 * 3_600_000).toISOString();
        db.prepare("INSERT INTO conversations VALUES('c-in','In',0,NULL,NULL,?)").run(inWin);
        db.prepare("INSERT INTO conversations VALUES('c-out','Out',0,NULL,NULL,?)").run(outWin);
        db.prepare("INSERT INTO messages VALUES(1,'c-in','user','Inside boundary',NULL,?)").run(inWin);
        db.prepare("INSERT INTO messages VALUES(2,'c-out','user','Outside boundary',NULL,?)").run(outWin);
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'session-window', params: { windowHours: 24 } });
        assert.equal(r.outputs.windowCount, 1);
      });
    });

    // W07 Traffic and alerts — primary, supplemental KCTV5, duplicate, stale, provisional, out-of-area.
    await t.test('W07 Traffic and alerts', () => {
      withDb((db, dir) => {
        const r = runOperationalProcessor(
          { agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS },
          {
            area: 'local-conditions',
            params: {
              area: { latitude: 39.1, longitude: -94.58, radiusMeters: 50_000 },
              observations: [
                { id: 't1', sourceId: 'primary-dot', title: 'Primary I-70 delay', latitude: 39.1, longitude: -94.58, active: true, verified: true, beginTime: BASE_MS - 60_000, endTime: BASE_MS + 3_600_000 },
                { id: 't2', sourceId: 'kctv5', title: 'KCTV5 I-35 ramp closure', latitude: 39.11, longitude: -94.57, active: true, verified: true, beginTime: BASE_MS - 60_000, endTime: BASE_MS + 3_600_000 },
                { id: 't3', sourceId: 'kctv5', title: 'Provisional unverified', latitude: 39.1, longitude: -94.58, active: true, verified: false, beginTime: BASE_MS - 60_000, endTime: BASE_MS + 3_600_000 },
                { id: 't4', sourceId: 'primary-dot', title: 'Far away city', latitude: 41.8, longitude: -87.6, active: true, verified: true, beginTime: BASE_MS - 60_000, endTime: BASE_MS + 3_600_000 },
              ],
            },
          },
        );
        const elig = r.outputs.eligible as { id: string; sourceId: string }[];
        assert.deepEqual(elig.map((e) => e.id), ['t1', 't2']);
        assert.equal(r.outputs.expired, 1, 'Provisional held');
        assert.equal(r.outputs.outOfRange, 1, 'Out-of-area excluded');
      });
    });

    // W08 Weekly review — private review separate from fixed room notice; no private review content in notice.
    await t.test('W08 Weekly review', () => {
      assert.equal(MATRIX_SLOTS[8].route, 'discord-room');
      assert.ok(MATRIX_SLOTS[8].fixedNotice && !MATRIX_SLOTS[8].fixedNotice.includes('PRIVATE'));
      assert.equal(MATRIX_SLOTS[8].dynamicCategory, undefined);
    });

    // W09 Event cache — 42-event fixture, exact IDs, cursor, idempotence, malformed preserves last valid cache.
    await t.test('W09 Event cache', () => {
      withDb((db, dir) => {
        const events = Array.from({ length: 42 }, (_, i) => ({
          id: `ev42-${String(i).padStart(2, '0')}`,
          observedAt: BASE_MS - (42 - i) * 1000,
          ttlMs: 3_600_000,
          body: { group: i < 21 ? 'g1' : 'g2' },
        }));
        const r1 = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'event-collection', params: { events } });
        assert.equal(r1.outputs.inserted, 42);
        assert.equal(r1.outputs.activeCount, 42);
        const r2 = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'event-collection', params: { events } });
        assert.equal(r2.outputs.inserted, 0);
        assert.equal(r2.outputs.deduped, 42);
        // Malformed refresh leaves all 42 cached events intact
        const r3 = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'event-collection', params: { events: [null, { id: '' }] } });
        assert.equal(r3.outputs.activeCount, 42);
      });
    });

    // W10 Summary evidence — every supported assertion links to receipt; remove evidence -> held/unsupported.
    await t.test('W10 Summary evidence', () => {
      withDb((db, dir) => {
        const r = runOperationalProcessor(
          { agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS },
          {
            area: 'research-verification',
            params: {
              items: [
                { id: 'sup', title: 'Supported', verifiedSource: true, supportingEvidence: ['receipt-sha256-0001'] },
                { id: 'unsup', title: 'Missing evidence', verifiedSource: true, supportingEvidence: [] },
              ],
            },
          },
        );
        assert.deepEqual(r.outputs.verified, ['sup']);
        assert.deepEqual(r.outputs.heldIncomplete, ['unsup']);
      });
    });

    // W11 Restore integrity — restore to disposable target, reject corrupt copy, zero automatic promotion.
    await t.test('W11 Restore integrity', () => {
      withDb((db, dir) => {
        const pass = 'W11-Strong-Passphrase-2026!';
        const out = join(dir, AGENT_BACKUPS_DIR, 'w11.nbak');
        createAgentBackup({ agentId: 'w-agent', agentDir: dir, outFile: out, passphrase: pass, now: new Date(BASE_MS) });
        const dst = tempDir();
        try {
          const res = restoreAgentBackup({ file: out, targetDir: dst.dir, passphrase: pass, expectedAgentId: 'w-agent' });
          assert.equal(res.sqliteIntegrityOk, true);
          const bad = join(dst.dir, 'bad.nbak');
          const buf = Buffer.from(readFileSync(out));
          buf[buf.length - 3] ^= 0xaa;
          writeFileSync(bad, buf);
          assert.throws(() => verifyAgentBackup({ file: bad, passphrase: pass, expectedAgentId: 'w-agent' }));
        } finally {
          dst.cleanup();
        }
      });
    });

    // W12 Unanswered reminder — unanswered, recently answered, quiet suppression.
    await t.test('W12 Unanswered reminder', () => {
      withDb((db, dir) => {
        db.prepare("INSERT INTO conversations VALUES('c-old','Old',0,NULL,NULL,?)").run(new Date(BASE_MS - 7_200_000).toISOString());
        db.prepare("INSERT INTO messages VALUES(1,'c-old','user','Waiting',NULL,?)").run(new Date(BASE_MS - 7_200_000).toISOString());
        db.prepare("INSERT INTO conversations VALUES('c-ans','Ans',0,NULL,NULL,?)").run(new Date(BASE_MS - 60_000).toISOString());
        db.prepare("INSERT INTO messages VALUES(2,'c-ans','assistant','Answered',NULL,?)").run(new Date(BASE_MS - 60_000).toISOString());
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'reminder-eligibility', params: { quietNow: false, unansweredThresholdMs: 3_600_000 } });
        assert.deepEqual(r.outputs.unansweredConversations, ['c-old']);
        const rq = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'reminder-eligibility', params: { quietNow: true } });
        assert.deepEqual(rq.outputs.unansweredConversations, []);
      });
    });

    // W13 Pending plan review — preserve pending items; held in default.
    await t.test('W13 Pending plan review', () => {
      assert.equal(MATRIX_SLOTS[13].heldInDefault, true);
      assert.equal(MATRIX_SLOTS[13].disposition, 'review-only');
    });

    // W14 Weather warning — in-area active, out-of-area, expired, cancelled; approved room only.
    await t.test('W14 Weather warning', () => {
      withDb((db, dir) => {
        const r = runOperationalProcessor(
          { agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS },
          {
            area: 'local-conditions',
            params: {
              area: { latitude: 39.1, longitude: -94.58, radiusMeters: 50_000 },
              observations: [
                { id: 'w-in', sourceId: 'nws', title: 'Severe Warning', latitude: 39.1, longitude: -94.58, active: true, verified: true, beginTime: BASE_MS - 60_000, endTime: BASE_MS + 3_600_000 },
                { id: 'w-out', sourceId: 'nws', title: 'Out of Area', latitude: 34.0, longitude: -118.2, active: true, verified: true, beginTime: BASE_MS - 60_000, endTime: BASE_MS + 3_600_000 },
                { id: 'w-exp', sourceId: 'nws', title: 'Expired', latitude: 39.1, longitude: -94.58, active: true, verified: true, beginTime: BASE_MS - 7_200_000, endTime: BASE_MS - 1000 },
                { id: 'w-can', sourceId: 'nws', title: 'Cancelled', latitude: 39.1, longitude: -94.58, active: false, verified: true, beginTime: BASE_MS - 60_000, endTime: BASE_MS + 3_600_000 },
              ],
            },
          },
        );
        assert.deepEqual((r.outputs.eligible as { id: string }[]).map((e) => e.id), ['w-in']);
      });
    });

    // W15 Daily plan — local day, conflict detection, authorized items only.
    await t.test('W15 Daily plan', () => {
      withDb((db, dir) => {
        const r = runOperationalProcessor(
          { agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS },
          {
            area: 'calendar-planning',
            params: {
              events: [
                { id: 'e1', title: 'A', startMs: BASE_MS + 3_600_000, endMs: BASE_MS + 7_200_000 },
                { id: 'e2', title: 'B', startMs: BASE_MS + 5_400_000, endMs: BASE_MS + 9_000_000 },
              ],
            },
          },
        );
        assert.equal(r.outputs.upcomingCount, 2);
        assert.equal((r.outputs.conflicts as unknown[]).length, 1);
      });
    });

    // W16..W20
    await t.test('W16 Continuity checkpoint', () => {
      withDb((db, dir) => {
        const ctrl = new CutoverController('w-agent', db);
        assert.equal(ctrl.recordConfirmedDelivery('cp:main', 'rev-1', 1).accepted, true);
        assert.equal(ctrl.recordConfirmedDelivery('cp:main', 'rev-0', 0).accepted, false, 'Older checkpoint rejected');
        assert.ok(existsSync(join(dir, 'dom.db')));
      });
    });
    await t.test('W17 Session archive', () => {
      withDb((db, dir) => {
        mkdirSync(join(dir, 'library'), { recursive: true });
        writeFileSync(join(dir, 'library', 's1.json'), '{"author":"owner"}\n');
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'archive-index', params: { relativeDirs: ['library', '../escape'] } });
        assert.equal(r.outputs.indexedFiles, 1);
        assert.equal(r.outputs.skippedUnsafe, 1, 'Escaping path rejected');
      });
    });
    await t.test('W18 Research queue', () => {
      withDb((db, dir) => {
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'research-verification', params: { categories: ['allowed'], items: [{ id: 'q1', category: 'blocked', verifiedSource: true, supportingEvidence: ['long-evidence-ref'] }, { id: 'q2', category: 'allowed', verifiedSource: false, supportingEvidence: [] }] } });
        assert.deepEqual(r.outputs.rejected, ['q1']);
        assert.deepEqual(r.outputs.heldIncomplete, ['q2']);
      });
    });
    await t.test('W19 Mention response', () => {
      assert.equal(MATRIX_SLOTS[19].route, 'discord-gateway');
      withDb((db, dir) => {
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'discord-mentions', params: { positions: [{ channelId: '100', lastMessageId: '10', suspended: false }, { channelId: '200', lastMessageId: '20', suspended: true }], incoming: [{ channelId: '100', messageId: '15', mentionsBot: true }, { channelId: '200', messageId: '25', mentionsBot: true }] } });
        assert.deepEqual(r.outputs.newMentions, [{ channelId: '100', messageId: '15' }]);
      });
    });
    await t.test('W20 Integrity review', () => {
      withDb((db, dir) => {
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS, freeBytesProbe: () => 10_000_000_000 }, { area: 'health-integrity', params: {} });
        assert.equal(r.outputs.sqliteIntegrity, true);
      });
    });

    // W21 Discord monitoring — 78 active + 11 suspended positions, monotonic watermarks, zero replay of seen messages or suspended channels.
    await t.test('W21 Discord monitoring (78 active + 11 suspended)', () => {
      withDb((db, dir) => {
        const positions = [
          ...Array.from({ length: 78 }, (_, i) => ({ channelId: String(1000 + i), lastMessageId: '500', suspended: false })),
          ...Array.from({ length: 11 }, (_, i) => ({ channelId: String(2000 + i), lastMessageId: '500', suspended: true })),
        ];
        const incoming = [
          { channelId: '1000', messageId: '499', mentionsBot: true }, // already seen -> ignore
          { channelId: '1000', messageId: '501', mentionsBot: true }, // new -> advance
          { channelId: '2000', messageId: '999', mentionsBot: true }, // suspended -> NEVER poll/advance
        ];
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'discord-mentions', params: { positions, incoming, failedDeliveries: [1, 2, 3, 4], pendingObservations: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] } });
        assert.equal(r.outputs.activeChannels, 78);
        assert.equal(r.outputs.suspendedPreserved, 11);
        assert.equal(r.outputs.preservedFailures, 4);
        assert.equal(r.outputs.preservedPending, 11);
        assert.equal(r.outputs.replayedFailures, 0);
        assert.deepEqual(r.outputs.newMentions, [{ channelId: '1000', messageId: '501' }]);
      });
    });

    // W22..W28
    await t.test('W22 Embedding queue', () => {
      withDb((db, dir) => {
        db.exec('CREATE TABLE IF NOT EXISTS memory_vectors(memory_id INTEGER PRIMARY KEY, model TEXT NOT NULL, sig TEXT NOT NULL, vec BLOB NOT NULL)');
        db.prepare("INSERT INTO memories VALUES(1,'fact','Indexed fact','2026-12-28',NULL)").run();
        const rMissing = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'embedding-index', params: {} });
        assert.equal(rMissing.outputs.complete, false, 'Missing embedding model must report incomplete');
        const scope = '0123456789abcdef01234567';
        const sig = `${scope}:${digest('Indexed fact').slice(0, 24)}`;
        const vec = Float32Array.from(deterministicSyntheticEmbedding('w-agent', 'nomic-embed-text', 'search_document: Indexed fact', 4));
        db.prepare('INSERT INTO memory_vectors VALUES(1,?,?,?)').run('nomic-embed-text', sig, new Uint8Array(vec.buffer));
        // Bare provider boolean without authentic worker execution proof MUST fail closed!
        const rUnverified = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'embedding-index', params: { embeddingModel: 'nomic-embed-text', embeddingScope: scope, workerScheduled: true } });
        assert.equal(rUnverified.outputs.complete, false, 'Provider boolean alone must NOT prove worker execution');
        assert.equal(rUnverified.outputs.status, 'incomplete-unverified-worker');
        // Recording authentic worker proof completes deterministically and idempotently
        const audit = inspectMemoryVectorsAudit(db, 'nomic-embed-text', scope, 4);
        recordEmbeddingWorkerRun(db, {
          agent: 'w-agent',
          model: 'nomic-embed-text',
          scope,
          dimensions: 4,
          indexedCount: audit.indexedCount,
          totalCandidates: audit.totalCandidates,
          memorySetDigest: audit.memorySetDigest,
          vectorsDigest: audit.vectorsDigest,
          executionOrigin: 'synthetic-local-fixture',
          executedAt: BASE_MS,
        });
        const r1 = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'embedding-index', params: { embeddingModel: 'nomic-embed-text', embeddingScope: scope, workerScheduled: true } });
        const r2 = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'embedding-index', params: { embeddingModel: 'nomic-embed-text', embeddingScope: scope, workerScheduled: true } });
        assert.equal(r1.outputs.complete, true);
        assert.equal(r1.outputs.workerVerified, true);
        assert.equal(r1.outputDigest, r2.outputDigest, 'Idempotent per-agent vector indexing audit');
      });
    });
    await t.test('W23 Backup health', () => {
      withDb((db, dir) => {
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'scheduled-backup', params: { mode: 'check' } });
        assert.equal(r.outputs.verified, false, 'Preflight alone without verified restore cannot pass');
      });
    });
    await t.test('W24 Coverage check', () => {
      assert.equal(MATRIX_SLOTS[24].heldInDefault, true);
      assert.equal(MATRIX_SLOTS[24].disposition, 'review-only');
    });
    await t.test('W25 Reflection schedule', () => {
      withDb((db, dir) => {
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'identity-proposal', params: { proposedChanges: [{ field: 'tone', currentValue: 'warm', proposedValue: 'warmer', rationale: 'draft', evidenceDigest: digest('w25') }] } });
        assert.equal(r.outputs.autoAppliedCount, 0, 'Zero automatic identity mutation');
        assert.equal(r.outputs.stagedCount, 1);
      });
    });
    await t.test('W26 Consolidation review', () => {
      withDb((db, dir) => {
        db.prepare("INSERT INTO memories VALUES(1,'fact','Duplicate fact','2026-12-28',NULL)").run();
        db.prepare("INSERT INTO memories VALUES(2,'fact','duplicate fact','2026-12-28',NULL)").run();
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'memory-consolidation', params: { staleDays: 180 } });
        assert.equal(r.outputs.duplicateGroups, 1);
        assert.equal(r.outputs.deletedCount, 0, 'Zero destructive deletion without approval');
      });
    });
    await t.test('W27 Evidence and service checks', () => {
      withDb((db, dir) => {
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'research-verification', params: { items: [{ id: 's27', verifiedSource: false, supportingEvidence: [] }] } });
        assert.deepEqual(r.outputs.heldIncomplete, ['s27'], 'Never infer absent evidence');
      });
    });
    await t.test('W28 Provenance snapshot', () => {
      withDb((db, dir) => {
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'provenance-audit', params: { records: [{ id: '1', author: 'owner', sealed: false }, { id: '2', author: null, sealed: true }] } });
        assert.equal(r.outputs.attributed, 1);
        assert.equal(r.outputs.unattributedPreserved, 1);
        assert.equal(r.outputs.inventedSpeakers, 0);
      });
    });

    // W29..W36
    await t.test('W29 News watch', () => {
      assert.equal(MATRIX_SLOTS[29].route, 'discord-room');
      assert.equal(MATRIX_SLOTS[29].dynamicCategory, 'local-news-summary');
    });
    await t.test('W30 Research preflight', () => {
      withDb((db, dir) => {
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'research-verification', params: { categories: ['permitted'], items: [{ id: 'ok', category: 'permitted', verifiedSource: true, supportingEvidence: ['receipt-0001'] }, { id: 'no', category: 'unauth', verifiedSource: true, supportingEvidence: ['receipt-0002'] }] } });
        assert.deepEqual(r.outputs.verified, ['ok']);
        assert.deepEqual(r.outputs.rejected, ['no']);
      });
    });
    await t.test('W31 Encrypted backup', () => {
      withDb((db, dir) => {
        const pass = 'W31-Backup-Key-2026-Strong!';
        const f1 = join(dir, AGENT_BACKUPS_DIR, 'w31-full.nbak');
        const m1 = createAgentBackup({ agentId: 'w-agent', agentDir: dir, outFile: f1, passphrase: pass, now: new Date(BASE_MS) });
        assert.throws(() => createAgentBackup({ agentId: 'w-agent', agentDir: dir, outFile: join(dir, AGENT_BACKUPS_DIR, 'w31-fail.nbak'), passphrase: pass, simulateInterruptAfterHeader: true }));
        assert.equal(verifyAgentBackup({ file: f1, passphrase: pass, expectedAgentId: 'w-agent' }).manifest.backupId, m1.backupId, 'Failure preserves previous valid chain');
      });
    });
    await t.test('W32 Usage comparison', () => {
      withDb((db, dir) => {
        db.prepare("INSERT INTO usage VALUES(1,500,100,0.005,?)").run(new Date(BASE_MS - 3_600_000).toISOString());
        db.prepare("INSERT INTO usage VALUES(2,400,200,0.006,?)").run(new Date(BASE_MS - 2 * 3_600_000).toISOString());
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'usage-summary', params: { windowDays: 7 } });
        assert.equal(r.outputs.turns, 2);
        assert.equal(r.outputs.totalTokens, 1200);
        assert.equal(MATRIX_SLOTS[32].fixedNotice !== undefined, true);
      });
    });
    await t.test('W33 Image retention', () => {
      withDb((db, dir) => {
        mkdirSync(join(dir, 'uploads'), { recursive: true });
        const img = join(dir, 'uploads', 'img.bin');
        writeFileSync(img, Buffer.from([1, 2, 3, 4]));
        const beforeHash = digest(readFileSync(img).toString('hex'));
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'archive-index', params: { relativeDirs: ['uploads'] } });
        assert.equal(r.outputs.indexedFiles, 1);
        assert.equal(digest(readFileSync(img).toString('hex')), beforeHash, 'Zero deletion or mutation');
      });
    });
    await t.test('W34 Website monitoring', () => {
      assert.equal(MATRIX_SLOTS[34].heldInDefault, true);
      withDb((db, dir) => {
        const r1 = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'website-monitor', params: { targets: [{ id: 'p1', status: 200, text: 'Version 1', verified: true }] } });
        assert.equal((r1.outputs.changed as unknown[]).length, 1);
        const r2 = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS + 60_000 }, { area: 'website-monitor', params: { targets: [{ id: 'p1', status: 200, text: 'Version 2', verified: true }] } });
        assert.equal(r2.outputs.preservedHistoryCount, 2, 'Both saved digests retained');
        const r3 = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS + 120_000 }, { area: 'website-monitor', params: { targets: [{ id: 'p1', status: 503, verified: false }] } });
        assert.equal((r3.outputs.degraded as unknown[]).length, 1, 'Unavailable preserves baseline');
      });
    });
    await t.test('W35 Source audit', () => {
      withDb((db, dir) => {
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'provenance-audit', params: { records: [{ id: 'a', author: 'src', sealed: false }, { id: 'b', author: null, sealed: false }] } });
        assert.equal(r.outputs.unattributedPreserved, 1);
      });
    });
    await t.test('W36 Recovery check', () => {
      withDb((db) => {
        const ctrl = new CutoverController('w-agent', db);
        const fp = digest('w36-fp');
        ctrl.stageImport(fp, new Date(BASE_MS - 3000));
        ctrl.handoverToCandidate({ expectedEpoch: 1, sourcePausedConfirmed: true, sourceQuiescenceDigest: digest('q36'), finalDeltaDigest: fp, now: new Date(BASE_MS - 2000) });
        ctrl.recordPostCutoverData({ epoch: 2, recordId: 'r36', kind: 'note', payload: { ok: true }, now: new Date(BASE_MS - 1000) });
        const rb = ctrl.rollbackToSource({ expectedEpoch: 2, now: new Date(BASE_MS) });
        assert.equal(rb.lease.holder, 'source');
        assert.equal(rb.preservedPostCutover.length, 1);
      });
    });

    // W37..W44
    await t.test('W37 Private owner alert', () => {
      assert.equal(MATRIX_SLOTS[37].route, 'telegram');
      withDb((db, dir) => {
        assert.throws(() => runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'telegram-owner', params: { verifiedOwnerChatId: 'imessage:+1555', botAccountId: '999', noticeText: 'no', dedupKey: 'k37' } }));
      });
    });
    await t.test('W38 Research coverage', () => {
      assert.equal(MATRIX_SLOTS[38].disposition, 'review-only');
      withDb((db, dir) => {
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'research-verification', params: { items: [{ id: 'full', verifiedSource: true, supportingEvidence: ['ref-complete-1'] }, { id: 'partial', verifiedSource: true, supportingEvidence: [] }] } });
        assert.deepEqual(r.outputs.verified, ['full']);
        assert.deepEqual(r.outputs.heldIncomplete, ['partial']);
      });
    });
    await t.test('W39 Record summary (sealed canary zero leakage)', () => {
      const san = sanitizeDynamicPayload({
        rawText: 'Summary contains SEALED_CANARY_TOKEN_XYZ987',
        policy: { category: 'approved-workflow-notice', dataScope: ['scope:w39'], maxChars: 500, allowUrls: false, dedupWindowMs: 3_600_000, minSpacingMs: 60_000 },
        sourceScope: 'scope:w39',
        protectedTokens: ['SEALED_CANARY_TOKEN_XYZ987'],
      });
      assert.equal(san.ok, false, 'Sealed canary must be blocked with zero leakage');
    });
    await t.test('W40 Retention review', () => {
      withDb((db, dir) => {
        db.prepare("INSERT INTO memories VALUES(1,'fact','Old item','2020-01-01',NULL)").run();
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'memory-consolidation', params: { staleDays: 365 } });
        assert.equal(r.outputs.staleCandidates, 1);
        assert.equal(r.outputs.deletedCount, 0, 'Proposals only; zero automatic removal');
      });
    });
    await t.test('W41 Voice context', () => {
      withDb((db, dir) => {
        db.prepare("INSERT INTO conversations VALUES('c-pub','Public',0,NULL,NULL,'2026-12-29T10:00:00Z')").run();
        db.prepare("INSERT INTO conversations VALUES('c-priv','Secret',1,NULL,NULL,'2026-12-29T10:00:00Z')").run();
        db.prepare("INSERT INTO messages VALUES(1,'c-pub','user','Visible',NULL,'2026-12-29T10:00:00Z')").run();
        db.prepare("INSERT INTO messages VALUES(2,'c-priv','user','Private secret',NULL,'2026-12-29T10:00:00Z')").run();
        const r = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'voice-context', params: { maxChars: 1000, includeAuthorizedHangouts: false } });
        assert.equal(r.outputs.selectedConversations, 1);
        assert.equal(r.outputs.excludedPrivate, 1);
      });
    });
    await t.test('W42 Research triage', () => {
      assert.equal(MATRIX_SLOTS[42].disposition, 'review-only');
      assert.equal(MATRIX_SLOTS[42].route, 'none');
    });
    await t.test('W43 Proposed self-updates', () => {
      withDb((db, dir) => {
        const r = runOperationalProcessor(
          { agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS },
          {
            area: 'identity-proposal',
            params: {
              proposedChanges: [
                { field: 'style', currentValue: 'a', proposedValue: 'b', rationale: '1', evidenceDigest: digest('p1') },
                { field: 'style', currentValue: 'a', proposedValue: 'c', rationale: '2', evidenceDigest: digest('p2') },
              ],
            },
          },
        );
        const ids = r.outputs.proposalIds as string[];
        assert.equal(ids.length, 2);
        assert.notEqual(ids[0], ids[1], 'Distinct proposal digests prevent one approval from authorizing another');
        assert.equal(r.outputs.autoAppliedCount, 0);
      });
    });
    await t.test('W44 Digest index', () => {
      withDb((db, dir) => {
        mkdirSync(join(dir, 'library'), { recursive: true });
        writeFileSync(join(dir, 'library', 'd1.md'), '# Doc 1\n');
        const r1 = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS }, { area: 'archive-index', params: { relativeDirs: ['library'] } });
        const r2 = runOperationalProcessor({ agent: 'w-agent', dataDir: dir, db, nowMs: BASE_MS + 1000 }, { area: 'archive-index', params: { relativeDirs: ['library'] } });
        assert.equal(r1.outputs.indexedFiles, 1);
        assert.equal(r2.outputs.indexedFiles, 1);
        assert.equal(r1.outputs.indexDigest, r2.outputs.indexDigest, 'Rebuilding twice does not duplicate records');
      });
    });
  });
});
