// Noetrel 9.4.2: Comprehensive verification of:
// - Priority 3: Production per-agent AES-256-GCM encrypted backup & independent restoration
//   (missing/short/wrong keys, insufficient disk capacity, interrupted backup preserving prior valid backup,
//   corrupted archive rejection, cross-agent restoration rejection, incremental/differential backup & restore,
//   WAL-aware SQLite snapshot, retention off by default & never deleting last verified backup, zero cross-agent bleed)
// - Priority 5: Generic migration readiness & CutoverController
//   (staged-inactive default, exclusive writer epoch fencing, rollback preserving post-cutover records,
//   revocation floor blocking resurrection of revoked permissions, monotonic confirmed-delivery watermark,
//   unsupported material preservation, and 3+ concurrent isolated synthetic companions via real HTTP API)
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import { CompanionManager, CompanionSettings, MAIN_ID, type Companion } from '../src/companions.ts';
import { CompanionHub, EventHub } from '../src/events.ts';
import { loadPersona } from '../src/persona.ts';
import {
  AGENT_BACKUPS_DIR,
  applyAgentBackupRetention,
  createAgentBackup,
  DEFAULT_AGENT_BACKUP_CONFIG,
  getAgentBackupStatus,
  readAgentBackupState,
  restoreAgentBackup,
  verifyAgentBackup,
  verifyAgentBackupRestore,
  writeAgentBackupState,
} from '../src/preservation/agent-backup.ts';
import { buildMigrationReadiness, CutoverController } from '../src/preservation/cutover.ts';
import { digest } from '../src/preservation/vault.ts';
import { createSaraServer, pickCompanion } from '../src/server.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { makeApp, ROOT, tempDir, type TestApp } from './helpers.ts';

const PASS = 'synthetic-recovery-passphrase-2026-942!';
const WRONG_PASS = 'wrong-recovery-passphrase-2026-942-xxx!';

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
// PRIORITY 3: PER-AGENT ENCRYPTED BACKUP & RESTORATION FAILURE MATRIX
// ============================================================================
test('9.4.2 Priority 3: encrypted per-agent backup, WAL-aware SQLite, incremental restore, failure modes & cross-agent rejection', () => {
  const src = tempDir();
  const restoreDir = tempDir();
  const incRestoreDir = tempDir();
  try {
    const agentId = 'birch';
    const agentDir = src.dir;
    // Populate realistic agent state + WAL-mode SQLite DB + sibling companion dir that MUST be excluded
    writeFileSync(join(agentDir, 'persona.json'), JSON.stringify({ name: 'Birch', traits: { warmth: 7 } }));
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ ownerName: 'Owner', memory: { enabled: true } }));
    mkdirSync(join(agentDir, 'skills-private'), { recursive: true });
    writeFileSync(join(agentDir, 'skills-private/custom.md'), '# Private skill\n');
    mkdirSync(join(agentDir, 'uploads'), { recursive: true });
    writeFileSync(join(agentDir, 'uploads/doc.txt'), 'Important attachment bytes');
    mkdirSync(join(agentDir, 'private-records'), { recursive: true });
    writeFileSync(join(agentDir, 'private-records/master.key'), 'SUPER_SECRET_RAW_KEY_DO_NOT_LEAK');
    // Sibling companion + shared community.db that MUST NEVER enter birch's backup
    mkdirSync(join(agentDir, 'companions/other-agent'), { recursive: true });
    writeFileSync(join(agentDir, 'companions/other-agent/secret.txt'), 'OTHER_AGENT_PRIVATE_DATA');
    writeFileSync(join(agentDir, 'community.db'), 'SHARED_COMMUNITY_EXCLUDED');

    const db = new DatabaseSync(join(agentDir, 'sara.db'));
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE conversations(id TEXT PRIMARY KEY); CREATE TABLE messages(id INTEGER PRIMARY KEY, body TEXT); CREATE TABLE memories(id INTEGER PRIMARY KEY, content TEXT);');
    db.prepare("INSERT INTO conversations VALUES('conv1')").run();
    db.prepare("INSERT INTO messages VALUES(1,'hello from wal')").run();
    db.prepare("INSERT INTO memories VALUES(1,'remembered fact')").run();

    try {
      const bakDir = join(agentDir, AGENT_BACKUPS_DIR);
      const fullPath = join(bakDir, 'full-1.nbak');

      // 1. Missing or short key refused
      assert.throws(() => createAgentBackup({ agentId, agentDir, outFile: fullPath, passphrase: '' }), /key missing or too short/);
      assert.throws(() => createAgentBackup({ agentId, agentDir, outFile: fullPath, passphrase: 'too-short' }), /key missing or too short/);

      // 2. Insufficient disk capacity refused BEFORE writing
      assert.throws(
        () => createAgentBackup({ agentId, agentDir, outFile: fullPath, passphrase: PASS, availableBytesProbe: () => 1024 }),
        /Insufficient disk capacity/,
      );
      assert.equal(existsSync(fullPath), false);

      // 3. Successful full encrypted backup (credentials excluded by default; zero plaintext secrets in manifest)
      const fullManifest = createAgentBackup({
        agentId,
        agentDir,
        outFile: fullPath,
        passphrase: PASS,
        saraVersion: '9.4.2',
        availableBytesProbe: () => 4 * 1024 ** 3,
      });
      assert.equal(fullManifest.agentId, agentId);
      assert.equal(fullManifest.kind, 'full');
      assert.equal(fullManifest.includesCredentials, false);
      assert.equal(fullManifest.dbCounts.conversations, 1);
      assert.equal(fullManifest.dbCounts.messages, 1);
      assert.equal(fullManifest.dbCounts.memories, 1);
      assert.equal(Object.keys(fullManifest.sums).some((k) => k.includes('companions/') || k === 'community.db'), false, 'sibling companions & community.db excluded');
      assert.equal(Object.keys(fullManifest.sums).some((k) => k.includes('master.key')), false, 'master.key excluded unless opted in');
      assert.ok(!JSON.stringify(fullManifest).includes('SUPER_SECRET_RAW_KEY'));

      // 4. Interrupted backup write cleans up .partial and preserves previous valid full backup untouched!
      const beforeBytes = readFileSync(fullPath);
      assert.throws(
        () =>
          createAgentBackup({
            agentId,
            agentDir,
            outFile: fullPath,
            passphrase: PASS,
            availableBytesProbe: () => 4 * 1024 ** 3,
            simulateInterruptAfterHeader: true,
          }),
        /Simulated interrupted backup write/,
      );
      assert.equal(existsSync(`${fullPath}.partial`), false, 'partial file cleaned up');
      assert.equal(readFileSync(fullPath).equals(beforeBytes), true, 'previous valid backup preserved byte-for-byte');

      // 5. Wrong key, corrupted ciphertext, and cross-agent restoration ALL rejected!
      assert.throws(() => verifyAgentBackup({ file: fullPath, expectedAgentId: agentId, passphrase: WRONG_PASS }), /authentication failed/);
      assert.throws(() => verifyAgentBackup({ file: fullPath, expectedAgentId: 'other-agent', passphrase: PASS }), /authentication failed/);
      const corruptPath = join(bakDir, 'corrupt.nbak');
      const mutated = Buffer.from(beforeBytes);
      mutated[mutated.length - 25] ^= 0xff;
      writeFileSync(corruptPath, mutated);
      assert.throws(() => verifyAgentBackup({ file: corruptPath, expectedAgentId: agentId, passphrase: PASS }), /authentication failed/);

      // 6. Read-only verification + disposable independent restore drill pass!
      const drill = verifyAgentBackupRestore({ file: fullPath, expectedAgentId: agentId, passphrase: PASS });
      assert.equal(drill.ok, true);
      assert.equal(drill.sqliteIntegrityOk, true);

      // 7. Incremental/differential backup deduplicates unchanged attachments & restores cleanly from base + incremental!
      writeFileSync(join(agentDir, 'uploads/doc2.txt'), 'Brand new second file');
      const incPath = join(bakDir, 'inc-2.nbak');
      const incManifest = createAgentBackup({
        agentId,
        agentDir,
        outFile: incPath,
        passphrase: PASS,
        baseManifest: fullManifest,
        availableBytesProbe: () => 4 * 1024 ** 3,
      });
      assert.equal(incManifest.kind, 'incremental');
      assert.equal(incManifest.baseBackupId, fullManifest.backupId);
      assert.ok((incManifest.unchangedRefs ?? {})['uploads/doc.txt'], 'unchanged doc deduplicated by hash ref');
      const restoredInc = restoreAgentBackup({
        file: incPath,
        baseFile: fullPath,
        targetDir: join(incRestoreDir.dir, 'out'),
        expectedAgentId: agentId,
        passphrase: PASS,
      });
      assert.equal(restoredInc.sqliteIntegrityOk, true);
      assert.equal(readFileSync(join(incRestoreDir.dir, 'out', 'uploads/doc.txt'), 'utf8'), 'Important attachment bytes');
      assert.equal(readFileSync(join(incRestoreDir.dir, 'out', 'uploads/doc2.txt'), 'utf8'), 'Brand new second file');

      // 8. Retention policy: destructive pruning OFF by default; when enabled, NEVER deletes last verified backup
      const retOff = applyAgentBackupRetention(agentDir, { ...DEFAULT_AGENT_BACKUP_CONFIG, autoPrune: false, keepCount: 1 }, 'full-1.nbak');
      assert.equal(retOff.removed.length, 0);
      const retOn = applyAgentBackupRetention(agentDir, { ...DEFAULT_AGENT_BACKUP_CONFIG, autoPrune: true, keepCount: 1 }, 'full-1.nbak');
      assert.ok(retOn.kept.includes('full-1.nbak'), 'last verified backup must never be pruned');
    } finally {
      db.close();
    }
  } finally {
    src.cleanup();
    restoreDir.cleanup();
    incRestoreDir.cleanup();
  }
});

// ============================================================================
// PRIORITY 5: CUTOVER, EXCLUSIVE WRITER, REVOCATION FLOOR, ROLLBACK & 3+ AGENTS
// ============================================================================
test('9.4.2 Priority 5: exclusive writer handover, rollback preserving post-cutover records, revocation floor & monotonic delivery watermark', () => {
  const { dir, cleanup } = tempDir();
  const db = new DatabaseSync(join(dir, 'sara.db'));
  try {
    const ctrl = new CutoverController('willow', db);
    const srcFp = digest('source-v1');

    // 1. Staged import starts strictly inactive with source as exclusive writer (never auto-activates)
    const staged = ctrl.stageImport(srcFp);
    assert.equal(staged.phase, 'staged-inactive');
    assert.equal(staged.holder, 'source');
    assert.equal(staged.epoch, 1);

    // 2. Unsupported material preserved visibly with explicit disposition
    ctrl.preserveUnsupported({
      id: 'legacy-script-99',
      kind: 'custom-binary',
      sourceDigest: digest('bin99'),
      disposition: 'preserved-unsupported',
      reason: 'Requires separate native adapter review',
    });
    assert.equal(ctrl.listUnsupported().length, 1);

    // 3. Revocation floor prevents an older archive from resurrecting a revoked permission
    ctrl.revokePermission('discord:channel:111');
    const restoredPerms = ctrl.applyRestoredPermissions({ 'discord:channel:111': true, 'telegram:owner': true });
    assert.equal(restoredPerms.applied['discord:channel:111'], false);
    assert.equal(restoredPerms.applied['telegram:owner'], true);
    assert.deepEqual(restoredPerms.blockedRevoked, ['discord:channel:111']);

    // 4. Monotonic confirmed-delivery watermark prevents older cursor from overwriting confirmed delivery
    assert.equal(ctrl.recordConfirmedDelivery('discord:111', 'msg-200', 200).accepted, true);
    const olderAttempt = ctrl.recordConfirmedDelivery('discord:111', 'msg-150', 150);
    assert.equal(olderAttempt.accepted, false);
    assert.equal(olderAttempt.currentCursor, 'msg-200');
    assert.equal(olderAttempt.currentSeq, 200);

    // 5. Exclusive writer handover requires paused source + matching epoch + quiescence proof + final delta digest
    assert.throws(
      () => ctrl.handoverToCandidate({ expectedEpoch: 1, sourcePausedConfirmed: false, finalDeltaDigest: digest('delta'), sourceQuiescenceDigest: digest('quiescence') }),
      /paused before handover/,
    );
    assert.throws(
      () => ctrl.handoverToCandidate({ expectedEpoch: 1, sourcePausedConfirmed: true, finalDeltaDigest: digest('delta') }),
      /quiescence/,
    );
    assert.throws(
      () => ctrl.handoverToCandidate({ expectedEpoch: 99, sourcePausedConfirmed: true, finalDeltaDigest: digest('delta'), sourceQuiescenceDigest: digest('quiescence') }),
      /Stale writer epoch/,
    );
    const activeLease = ctrl.handoverToCandidate({ expectedEpoch: 1, sourcePausedConfirmed: true, finalDeltaDigest: digest('delta'), sourceQuiescenceDigest: digest('quiescence') });
    assert.equal(activeLease.holder, 'candidate');
    assert.equal(activeLease.epoch, 2);
    assert.equal(activeLease.phase, 'cutover-active');

    // Split-brain write from stale source writer is rejected immediately
    assert.throws(() => ctrl.assertExclusiveWriter('source', 1), /Split-brain write rejected/);

    // 6. New records created after cutover are preserved on rollback (zero data loss!)
    ctrl.recordPostCutoverData({ epoch: 2, recordId: 'post-1', kind: 'memory', payload: { text: 'New fact after cutover' } });
    ctrl.recordPostCutoverData({ epoch: 2, recordId: 'post-2', kind: 'message', payload: { text: 'Owner reply after cutover' } });
    const rolled = ctrl.rollbackToSource({ expectedEpoch: 2 });
    assert.equal(rolled.lease.holder, 'source');
    assert.equal(rolled.lease.epoch, 3);
    assert.equal(rolled.lease.phase, 'rolled-back');
    assert.equal(rolled.preservedPostCutover.length, 2);
    assert.match(rolled.deltaDigest, /^[0-9a-f]{64}$/);
    // Stale candidate writer at epoch 2 can no longer write after rollback
    assert.throws(() => ctrl.recordPostCutoverData({ epoch: 2, recordId: 'post-3', kind: 'memory', payload: {} }), /Split-brain write rejected/);

    // 7. Database restart recovery preserves lease, revocation floor, watermarks & post-cutover records
    db.close();
    const db2 = new DatabaseSync(join(dir, 'sara.db'));
    try {
      const ctrl2 = new CutoverController('willow', db2);
      assert.equal(ctrl2.lease().epoch, 3);
      assert.equal(ctrl2.isPermissionRevoked('discord:channel:111'), true);
      assert.equal(ctrl2.recordConfirmedDelivery('discord:111', 'msg-199', 199).accepted, false);
      assert.equal(ctrl2.listUnsupported().length, 1);
    } finally {
      db2.close();
    }
  } finally {
    cleanup();
  }
});

test('9.4.2 Priority 3 & 5: three isolated synthetic companions concurrently use readiness and backup endpoints under NOETREL_STRICT_AGENTS=1', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const clock = { now: new Date('2026-12-29T02:00:00Z') };
    const auth = new OwnerAuth(dir, () => clock.now);
    const token = auth.newToken!;
    const hub = new EventHub();
    const companions = new CompanionManager(dir);
    const mainApp = makeApp(dir, clock);

    function build(id: string, cdir: string): Companion {
      const app: TestApp = id === MAIN_ID ? mainApp : makeApp(cdir, clock);
      if (id !== MAIN_ID) {
        app.settings = new CompanionSettings(cdir, mainApp.settings);
        app.tools = new ToolRegistry();
        app.persona = loadPersona(join(cdir, 'persona.json'));
        app.vault = mainApp.vault;
        app.providerFactory = mainApp.providerFactory;
      }
      app.rootDir = dir;
      app.companionId = id;
      app.companions = companions;
      app.events = new CompanionHub(hub, id);
      return { id, app, server: createSaraServer({ app, auth, webDir: join(ROOT, 'web'), companions }), start() {}, async stop() {} };
    }

    companions.build = build;
    companions.add(build(MAIN_ID, dir));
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
      const call = (path: string, opts: { method?: string; body?: unknown; companion?: string } = {}) =>
        fetch(base + path, {
          method: opts.method ?? 'GET',
          headers: {
            authorization: `Bearer ${token}`,
            ...(opts.companion ? { 'x-sara-companion': opts.companion } : {}),
            ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });

      const comp2 = ((await (await call('/api/companions', { method: 'POST', body: { name: 'AgentTwo', pronouns: 'she' } })).json()) as { id: string }).id;
      const comp3 = ((await (await call('/api/companions', { method: 'POST', body: { name: 'AgentThree', pronouns: 'he' } })).json()) as { id: string }).id;

      // Configure distinct backup settings on comp2 only; verify main & comp3 remain untouched and scheduledEnabled stays false by default!
      const put2 = await call('/api/workflows/backup-config', {
        method: 'PUT',
        companion: comp2,
        body: { intervalHours: 12, keepCount: 5, preferIncremental: true, scheduledEnabled: false },
      });
      assert.equal(put2.status, 200);
      const bMain = (await (await call('/api/workflows/backup-status')).json()) as { agentId: string; config: { intervalHours: number; scheduledEnabled: boolean } };
      const b2 = (await (await call('/api/workflows/backup-status', { companion: comp2 })).json()) as { agentId: string; config: { intervalHours: number; preferIncremental: boolean; scheduledEnabled: boolean } };
      const b3 = (await (await call('/api/workflows/backup-status', { companion: comp3 })).json()) as { agentId: string; config: { intervalHours: number; scheduledEnabled: boolean } };
      assert.equal(bMain.agentId, MAIN_ID);
      assert.equal(bMain.config.intervalHours, 24);
      assert.equal(bMain.config.scheduledEnabled, false);
      assert.equal(b2.agentId, comp2);
      assert.equal(b2.config.intervalHours, 12);
      assert.equal(b2.config.preferIncremental, true);
      assert.equal(b2.config.scheduledEnabled, false);
      assert.equal(b3.agentId, comp3);
      assert.equal(b3.config.intervalHours, 24);

      // Concurrent readiness queries for all 3 agents remain strictly isolated
      const [r1, r2, r3] = await Promise.all([
        call('/api/workflows/readiness').then((r) => r.json() as Promise<ReturnType<typeof buildMigrationReadiness>>),
        call('/api/workflows/readiness', { companion: comp2 }).then((r) => r.json() as Promise<ReturnType<typeof buildMigrationReadiness>>),
        call('/api/workflows/readiness', { companion: comp3 }).then((r) => r.json() as Promise<ReturnType<typeof buildMigrationReadiness>>),
      ]);
      assert.equal(r1.agent, MAIN_ID);
      assert.equal(r2.agent, comp2);
      assert.equal(r3.agent, comp3);
      assert.equal(r1.strictIsolation, true);
      assert.equal(r2.autoActivatedOnImport, false);
      assert.equal(r3.autoActivatedOnImport, false);

      // Verify state persisted independently per agent directory
      assert.equal(readAgentBackupState(companions.get(comp2)!.app.dataDir).config.intervalHours, 12);
      assert.equal(readAgentBackupState(companions.get(comp3)!.app.dataDir).config.intervalHours, 24);
      writeAgentBackupState(companions.get(comp3)!.app.dataDir, { ...readAgentBackupState(companions.get(comp3)!.app.dataDir), lastError: null });
    } finally {
      front.close();
      for (const c of companions.all()) c.app.store.close();
      cleanup();
    }
  });
});
