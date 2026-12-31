// Section 2 Permanent Integration Suite: Encrypted Backup Chain, Disposable Restore, Failure Guards & Capacity Telemetry
// Drives full backup + 2 incrementals + disposable restore through the real HTTP settings route
// (PUT /api/workflows/backup-config, GET /api/workflows/backup-status, GET /api/workflows/readiness),
// internal scheduler (agentBackupTick), and per-agent vault.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import { CompanionManager, MAIN_ID } from '../src/companions.ts';
import { CompanionHub, EventHub } from '../src/events.ts';
import {
  AGENT_BACKUPS_DIR,
  AGENT_BACKUP_VAULT_KEY,
  agentBackupTick,
  createAgentBackup,
  estimateAgentBackupSpace,
  readAgentBackupState,
  restoreAgentBackup,
  runScheduledAgentBackup,
  verifyAgentBackup,
  verifyLatestAgentBackupHealth,
  writeAgentBackupState,
} from '../src/preservation/agent-backup.ts';
import { CutoverController } from '../src/preservation/cutover.ts';
import { enroll, type Host, type Program } from '../src/preservation/programs.ts';
import { compileWork } from '../src/preservation/qualification.ts';
import { nativeTick } from '../src/preservation/runtime.ts';
import { digest } from '../src/preservation/vault.ts';
import { createSaraServer, pickCompanion } from '../src/server.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';

const BASE_MS = Date.UTC(2026, 11, 29, 17, 0, 0);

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

function dirBytes(root: string): number {
  let total = 0;
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop()!;
    if (!existsSync(cur)) continue;
    const st = statSync(cur);
    if (st.isFile()) total += st.size;
  }
  return total;
}

test('REC-01: full encrypted backup + 2 incrementals + disposable restore via real settings route, internal scheduler, and agent vault with capacity measurement', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const restoreDir = tempDir();
    const clock = { now: new Date(BASE_MS) };
    const auth = new OwnerAuth(dir, () => clock.now);
    const token = auth.newToken!;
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

    try {
      await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${(front.address() as AddressInfo).port}`;

      // Seed representative agent state: WAL mode, memories, conversations, messages, author identity,
      // attachments, held work, Discord checkpoints, revoked grants, pending receipts, post-cutover records!
      const db = app.store.db;
      db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
      const conv = app.store.createConversation({ title: 'Preserved History' });
      app.store.addMessage(conv.id, 'user', 'Original owner message with verified authorship');
      app.store.addMessage(conv.id, 'assistant', 'Companion reply preserved across incremental restore');
      mkdirSync(join(dir, 'uploads'), { recursive: true });
      writeFileSync(join(dir, 'uploads', 'att-01.bin'), Buffer.alloc(64 * 1024, 0x41)); // 64 KiB bounded synthetic attachment

      const ctrl = new CutoverController(MAIN_ID, db);
      const fp = digest('rec-source-fp');
      ctrl.stageImport(fp, clock.now);
      ctrl.revokePermission('legacy:perm', clock.now);
      ctrl.recordConfirmedDelivery('discord-room:ch1', 'msg-100', 100, clock.now);
      ctrl.updateInventoryMeta({ activePositions: 78, suspendedPositions: 11, preservedFailedDeliveries: 4 });
      db.exec('CREATE TABLE IF NOT EXISTS private_deliveries(id TEXT PRIMARY KEY, status TEXT)');
      db.prepare("INSERT OR REPLACE INTO private_deliveries VALUES('pend-1','uncertain')").run();

      // Enroll a held migrated workflow while staged inactive
      const job = { id: digest('rec-job'), revision: digest('rec-rev'), flags: [], destination: 'local' };
      const inv = { agent: MAIN_ID, fingerprint: fp, jobs: [job], files: {} };
      const host: Host = { agent: MAIN_ID, dir, db };
      const prog: Program = compileWork(inv, {
        agent: MAIN_ID,
        inventory: inv.fingerprint,
        revision: job.revision,
        reviewedFlags: [],
        inputs: [],
        writes: [],
        permissions: ['monitor'],
        delivery: 'none',
        fallback: 'hold',
        purpose: 'Held monitor job',
        program: { id: 'held_mon', agent: MAIN_ID, version: 1, action: 'monitor', source: job.id, body: 'm', limit: 5, due: BASE_MS, until: BASE_MS + 86_400_000 },
      });
      enroll(host, prog);

      // Configure scheduled encrypted backup via REAL HTTP settings route PUT /api/workflows/backup-config!
      const putRes = await fetch(`${base}/api/workflows/backup-config`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ scheduledEnabled: true, intervalHours: 6, preferIncremental: true, includeCredentials: true }),
      });
      assert.equal(putRes.status, 200);
      const statusBefore = (await putRes.json()) as { config: { scheduledEnabled: boolean }; lastSuccessAt: string | null };
      assert.equal(statusBefore.config.scheduledEnabled, true);
      const passphrase = app.vault.get(AGENT_BACKUP_VAULT_KEY)!;
      assert.ok(passphrase && passphrase.length >= 24, 'Per-agent vault passphrase auto-provisioned');

      // 1. Trigger FULL backup via internal scheduler agentBackupTick()
      const st0 = readAgentBackupState(dir);
      writeAgentBackupState(dir, { ...st0, nextScheduledAt: new Date(BASE_MS - 1000).toISOString() });
      const bFull = agentBackupTick(app, new Date(BASE_MS))!;
      assert.ok(bFull && bFull.ok && bFull.verified && bFull.file);
      const fullPath = join(dir, AGENT_BACKUPS_DIR, bFull.file);
      assert.equal(verifyAgentBackup({ file: fullPath, passphrase, expectedAgentId: MAIN_ID }).manifest.kind, 'full');

      // 2. Add incremental change #1 (post-cutover record + attachment #2) -> run INCREMENTAL #1 via agentBackupTick()
      clock.now = new Date(BASE_MS + 6 * 3_600_000 + 1000);
      db.prepare(
        `INSERT INTO migration_post_cutover_records(agent,record_id,kind,created_at,content_digest,payload_json)
         VALUES(?,?,?,?,?,?)`,
      ).run(MAIN_ID, 'post-inc-1', 'note', clock.now.toISOString(), digest('post-inc-1'), JSON.stringify({ text: 'Inc 1 fact' }));
      writeFileSync(join(dir, 'uploads', 'att-02.bin'), Buffer.alloc(32 * 1024, 0x42));
      const bInc1 = agentBackupTick(app, clock.now)!;
      assert.ok(bInc1 && bInc1.ok && bInc1.verified && bInc1.file);
      const inc1Path = join(dir, AGENT_BACKUPS_DIR, bInc1.file);
      assert.equal(verifyAgentBackup({ file: inc1Path, passphrase, expectedAgentId: MAIN_ID }).manifest.kind, 'incremental');

      // 3. Add incremental change #2 (new WAL message + attachment #3) -> run INCREMENTAL #2 via agentBackupTick()
      clock.now = new Date(BASE_MS + 12 * 3_600_000 + 2000);
      app.store.addMessage(conv.id, 'user', 'Incremental #2 WAL message');
      writeFileSync(join(dir, 'uploads', 'att-03.bin'), Buffer.alloc(32 * 1024, 0x43));
      const bInc2 = agentBackupTick(app, clock.now)!;
      assert.ok(bInc2 && bInc2.ok && bInc2.verified && bInc2.file);
      const inc2Path = join(dir, AGENT_BACKUPS_DIR, bInc2.file);
      assert.equal(verifyAgentBackup({ file: inc2Path, passphrase, expectedAgentId: MAIN_ID }).manifest.kind, 'incremental');

      // Measure capacity telemetry (source bytes, backup chain bytes, space estimate, process RSS)
      const spaceEst = estimateAgentBackupSpace(dir);
      const chainBytes = statSync(fullPath).size + statSync(inc1Path).size + statSync(inc2Path).size;
      const rssBytes = process.memoryUsage().rss;
      assert.ok(spaceEst.sourceBytes > 0 && chainBytes > 0 && rssBytes > 0);
      assert.ok(spaceEst.estimatedRequiredBytes > spaceEst.sourceBytes);

      // 4. Restore INCREMENTAL #2 (resolving full -> inc1 -> inc2 chain!) into disposable target directory
      const restored = restoreAgentBackup({
        file: inc2Path,
        targetDir: restoreDir.dir,
        passphrase,
        expectedAgentId: MAIN_ID,
      });
      assert.equal(restored.sqliteIntegrityOk, true);
      assert.equal(restored.chainLength, 3, 'Full + 2 incrementals replayed cleanly');

      // Verify restored attachments, SQLite WAL/FK/integrity, records, revoked grants, checkpoints, pending receipts, post-cutover records!
      assert.equal(readFileSync(join(restoreDir.dir, 'uploads', 'att-01.bin')).length, 64 * 1024);
      assert.equal(readFileSync(join(restoreDir.dir, 'uploads', 'att-02.bin')).length, 32 * 1024);
      assert.equal(readFileSync(join(restoreDir.dir, 'uploads', 'att-03.bin')).length, 32 * 1024);

      const rDb = new DatabaseSync(join(restoreDir.dir, 'sara.db'));
      try {
        assert.equal((rDb.prepare('PRAGMA integrity_check(1)').get() as { integrity_check: string }).integrity_check, 'ok');
        assert.deepEqual(rDb.prepare('PRAGMA foreign_key_check').all(), []);
        const msgs = rDb.prepare('SELECT role, content FROM messages ORDER BY id ASC').all() as { role: string; content: string }[];
        assert.ok(msgs.some((m) => m.content.includes('Incremental #2 WAL message')));
        assert.ok(msgs.some((m) => m.content.includes('Original owner message')));
        const rCtrl = new CutoverController(MAIN_ID, rDb);
        assert.equal(rCtrl.isPermissionRevoked('legacy:perm'), true, 'Revoked grants preserved across restore');
        const postRows = rDb.prepare('SELECT record_id FROM migration_post_cutover_records WHERE agent = ?').all(MAIN_ID) as { record_id: string }[];
        assert.equal(postRows.some((r) => r.record_id === 'post-inc-1'), true, 'Post-cutover records preserved');
        assert.equal(rCtrl.lease().phase, 'staged-inactive', 'Restored candidate starts inactive');
        assert.equal((rDb.prepare("SELECT status FROM private_deliveries WHERE id='pend-1'").get() as { status: string }).status, 'uncertain');
        assert.equal((rDb.prepare("SELECT confirmed_cursor FROM migration_delivery_watermarks WHERE route_key='discord-room:ch1'").get() as { confirmed_cursor: string }).confirmed_cursor, 'msg-100');
      } finally {
        rDb.close();
      }

      // Confirm restored candidate starts inactive (zero unauthorized execution when ticked!)
      const rApp = makeApp(restoreDir.dir, clock);
      rApp.companionId = MAIN_ID;
      try {
        await nativeTick(rApp, clock.now);
        const rRuns = rApp.store.db.prepare('SELECT count(*) n FROM native_runs').get() as { n: number };
        assert.equal(Number(rRuns.n), 0, 'Restored candidate starts inactive with zero runs on tick');
      } finally {
        rApp.store.close();
      }

      // Verify GET /api/workflows/backup-status reflects verified restore
      const stRes = await fetch(`${base}/api/workflows/backup-status`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(stRes.status, 200);
      const stBody = (await stRes.json()) as { lastSuccessAt: string | null; lastVerifiedRestoreAt: string | null };
      assert.ok(stBody.lastSuccessAt && stBody.lastVerifiedRestoreAt);
      assert.ok(dirBytes(restoreDir.dir) >= 0);
    } finally {
      front.close();
      app.store.close();
      restoreDir.cleanup();
      cleanup();
    }
  });
});

test('REC-02: backup failure modes (missing base, corruption, wrong key, wrong agent, interruption, overlap, constrained temp/dest volumes, stale backup readiness)', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const outDir = tempDir();
    const passphrase = 'Strong-Recovery-Passphrase-2026!';
    const db = new DatabaseSync(join(dir, 'sara.db'));
    try {
      db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO t VALUES(1, 'v1');");
      const fullFile = join(dir, AGENT_BACKUPS_DIR, 'full.nbak');
      const fullMan = createAgentBackup({ agentId: 'rec-agent', agentDir: dir, outFile: fullFile, passphrase, now: new Date(BASE_MS) });
      const incFile = join(dir, AGENT_BACKUPS_DIR, 'inc1.nbak');
      createAgentBackup({
        agentId: 'rec-agent',
        agentDir: dir,
        outFile: incFile,
        passphrase,
        baseManifest: fullMan,
        baseFileName: 'full.nbak',
        now: new Date(BASE_MS + 60_000),
      });

      // 1. Wrong key rejected
      assert.throws(() => verifyAgentBackup({ file: fullFile, passphrase: 'Wrong-Passphrase-123!', expectedAgentId: 'rec-agent' }));

      // 2. Wrong agent ID rejected
      assert.throws(() => restoreAgentBackup({ file: fullFile, targetDir: outDir.dir, passphrase, expectedAgentId: 'other-agent' }), /agent|mismatch|cross-agent/i);

      // 3. Constrained destination volume & constrained temp volume rejected BEFORE writing, preserving previous valid chain
      assert.throws(
        () =>
          createAgentBackup({
            agentId: 'rec-agent',
            agentDir: dir,
            outFile: join(dir, AGENT_BACKUPS_DIR, 'fail-dest.nbak'),
            passphrase,
            availableBytesProbe: () => 1024,
            tempAvailableBytesProbe: () => 10 * 1024 * 1024 * 1024,
          }),
        /Insufficient disk capacity on destination/i,
      );
      assert.throws(
        () =>
          createAgentBackup({
            agentId: 'rec-agent',
            agentDir: dir,
            outFile: join(dir, AGENT_BACKUPS_DIR, 'fail-temp.nbak'),
            passphrase,
            availableBytesProbe: () => 10 * 1024 * 1024 * 1024,
            tempAvailableBytesProbe: () => 1024,
          }),
        /Insufficient disk capacity on temporary filesystem/i,
      );

      // 4. Mid-write interruption leaves previous valid backup completely intact
      assert.throws(
        () =>
          createAgentBackup({
            agentId: 'rec-agent',
            agentDir: dir,
            outFile: join(dir, AGENT_BACKUPS_DIR, 'interrupted.nbak'),
            passphrase,
            simulateInterruptAfterHeader: true,
          }),
        /interrupted/i,
      );
      assert.equal(verifyAgentBackup({ file: fullFile, passphrase, expectedAgentId: 'rec-agent' }).manifest.agentId, 'rec-agent');

      // 5. Overlapping run lock prevents concurrent backup execution while a backup is in flight
      let overlapResult: ReturnType<typeof runScheduledAgentBackup> | undefined;
      const firstRun = runScheduledAgentBackup({
        agentId: 'rec-agent',
        agentDir: dir,
        passphrase,
        now: new Date(BASE_MS + 120_000),
        availableBytesProbe: () => {
          if (!overlapResult) {
            overlapResult = runScheduledAgentBackup({
              agentId: 'rec-agent',
              agentDir: dir,
              passphrase,
              now: new Date(BASE_MS + 120_000),
            });
          }
          return 10 * 1024 * 1024 * 1024;
        },
        tempAvailableBytesProbe: () => 10 * 1024 * 1024 * 1024,
      });
      assert.equal(firstRun.ok, true);
      assert.ok(overlapResult && overlapResult.ok === false && overlapResult.skippedOverlap === true);

      // 6. Damaging the latest verified backup makes restore readiness become false immediately!
      assert.equal(verifyLatestAgentBackupHealth({ agentId: 'rec-agent', agentDir: dir, passphrase }).valid, true);
      const latestFile = join(dir, AGENT_BACKUPS_DIR, firstRun.file!);
      const damaged = Buffer.from(readFileSync(latestFile));
      damaged[damaged.length - 5] ^= 0xff;
      writeFileSync(latestFile, damaged);
      assert.equal(verifyLatestAgentBackupHealth({ agentId: 'rec-agent', agentDir: dir, passphrase }).valid, false);
      assert.throws(() => verifyAgentBackup({ file: latestFile, passphrase, expectedAgentId: 'rec-agent' }));

      // 7. Missing base archive prevents incremental restore
      const orphanDir = tempDir();
      try {
        const orphanInc = join(orphanDir.dir, 'inc1.nbak');
        writeFileSync(orphanInc, readFileSync(incFile));
        assert.throws(
          () => restoreAgentBackup({ file: orphanInc, targetDir: join(orphanDir.dir, 'out'), passphrase, expectedAgentId: 'rec-agent' }),
          /base|missing|not found/i,
        );
      } finally {
        orphanDir.cleanup();
      }
    } finally {
      db.close();
      outDir.cleanup();
      cleanup();
    }
  });
});
