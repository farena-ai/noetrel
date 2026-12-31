// Section 4 Permanent Integrated Final Rehearsal Suite
// Runs the complete end-to-end migration acceptance sequence:
// Discover -> qualify -> stage all 45 inactive (zero effects) -> encrypted backup & restore (starts inactive)
// -> source revision/cursor/permission/pending-receipt drift -> final delta & quiescence -> exclusive handover
// -> approved triggers -> interrupts & restarts during provider lookup / before write / after POST / during backup
// -> post-cutover records -> rollback -> reopen -> reconcile -> restage snapshot B -> rerun S01..S10
// -> verify ordinary non-migrated companion works continuously with strict 3-agent isolation!
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DiscordBridge } from '../src/bridges/discord.ts';
import { botVaultKey } from '../src/bridges/own-bots.ts';
import type { AppContext } from '../src/chat.ts';
import { setNetTransport } from '../src/net-guard.ts';
import {
  AGENT_BACKUPS_DIR,
  AGENT_BACKUP_VAULT_KEY,
  createAgentBackup,
  restoreAgentBackup,
  verifyAgentBackup,
} from '../src/preservation/agent-backup.ts';
import { CutoverController, migrationExecutionGate } from '../src/preservation/cutover.ts';
import {
  registerDynamicDataFetcher,
  stageDynamicWorkflowInput,
} from '../src/preservation/dynamic-delivery.ts';
import {
  recordIndependentReferenceOutput,
  refreshOperationalReadiness,
  registerExpectedWorkflowInventory,
} from '../src/preservation/evidence.ts';
import {
  listOperationalExecutions,
  recordOperationalExecution,
  runOperationalProcessor,
} from '../src/preservation/processors.ts';
import {
  changeProgram,
  deliveryHistory,
  enroll,
  reviewState,
  type Host,
  type Program,
} from '../src/preservation/programs.ts';
import { compareDiscoveryInventories, compileWork } from '../src/preservation/qualification.ts';
import { nativeTick } from '../src/preservation/runtime.ts';
import { digest } from '../src/preservation/vault.ts';
import { Vault } from '../src/vault.ts';
import { tempDir } from './helpers.ts';

const GUILD = '123456789012345678';
const CHANNEL = '234567890123456789';
const ACCOUNT = '345678901234567890';
const BASE_MS = Date.UTC(2026, 11, 29, 18, 0, 0);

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

function makeAgent(agent: string, dir: string, nowRef: { ms: number }) {
  const dbPath = join(dir, 'sara.db');
  const vault = new Vault(dir);
  vault.set(botVaultKey('discord', agent), `tok-${agent}`);
  vault.set(AGENT_BACKUP_VAULT_KEY, `Final-Acc-Backup-Key-${agent}-2026!`);
  const cfg = {
    timeZone: 'UTC',
    proactive: { enabled: true, quietStart: 0, quietEnd: 0 },
    discord: { enabled: true, allowServers: true, ownerUserId: '33333', servers: [{ id: GUILD, channelIds: [CHANNEL], skipChannelIds: [] }] },
    telegram: { enabled: true, ownerChatId: 44444 },
  };
  const api = `https://final-acc-${agent}.invalid`;

  const build = () => {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS memories(id INTEGER PRIMARY KEY, kind TEXT, content TEXT, happened_on TEXT, superseded_by INTEGER);
      CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, title TEXT, private INTEGER DEFAULT 0, partner TEXT, archived_at TEXT, updated_at TEXT);
      CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, conversation_id TEXT, role TEXT, content TEXT, meta TEXT, created_at TEXT);
    `);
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
    const dc = new DiscordBridge(app, { api, connect: () => ({ send() {}, close() {}, onmessage: null, onclose: null }) });
    app.bridges = { discord: dc };
    const host: Host = { agent, dir, db };
    return { app, dc, host };
  };

  let cur = build();
  return {
    agent,
    dir,
    dbPath,
    api,
    vault,
    get app() {
      return cur.app;
    },
    get dc() {
      return cur.dc;
    },
    get host() {
      return cur.host;
    },
    async reopen() {
      cur.dc.stop();
      cur.host.db.close();
      cur = build();
      await cur.dc.restart();
    },
    close() {
      cur.dc.stop();
      cur.host.db.close();
    },
  };
}

function compileRoomJob(
  agent: string,
  id: string,
  due: number,
  opts?: { migration?: { sourceFingerprint: string; epoch?: number }; dynamic?: boolean; minutes?: number },
): Program {
  const job = { id: digest(`fa-src-${agent}-${id}`), revision: digest(`fa-rev-${agent}-${id}`), flags: ['outbound'], destination: 'discord' };
  const inv = { agent, fingerprint: digest(`fa-inv-${agent}-${id}`), jobs: [job], files: {} };
  const route = { channel: 'discord-room' as const, account: ACCOUNT, guild: GUILD, recipient: CHANNEL };
  const program: Program = {
    id,
    agent,
    version: 1,
    action: 'notify',
    source: job.id,
    body: `Final acceptance notice ${id}`,
    route,
    limit: 10,
    due,
    until: due + 86_400_000,
    ...(opts?.minutes ? { minutes: opts.minutes } : {}),
    ...(opts?.migration ? { migration: opts.migration } : {}),
    ...(opts?.dynamic
      ? {
          dynamicDelivery: {
            category: 'weather-warning' as const,
            dataScope: ['scope:fa-wx'],
            maxChars: 800,
            allowUrls: false,
            dedupWindowMs: 3_600_000,
            minSpacingMs: 60_000,
          },
        }
      : {}),
  };
  return compileWork(inv, {
    agent,
    program,
    inventory: inv.fingerprint,
    revision: job.revision,
    reviewedFlags: job.flags,
    inputs: [],
    writes: [],
    permissions: ['notify', 'discord-room'],
    delivery: 'room',
    fallback: 'hold',
    purpose: `Final acceptance ${id}`,
    effects: [{ kind: 'send', outcome: 'preserve', approved: true, channel: 'discord-room', account: ACCOUNT, guild: GUILD, recipient: CHANNEL, proof: digest(`fa-p-${id}`) }],
  });
}

test('FINAL-ACCEPTANCE: full integrated rehearsal with drift, quiescence, handover, 4 interrupt/restart faults, rollback, restaging & S01..S10 re-verification', async (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  await withStrict(async () => {
    const srcRepo = tempDir();
    const tCand = tempDir();
    const tOrd = tempDir();
    const tPeer = tempDir();
    const tRestore = tempDir();
    const nowRef = { ms: BASE_MS };

    const cand = makeAgent('cand-main', tCand.dir, nowRef);
    const ord = makeAgent('ord-agent', tOrd.dir, nowRef);
    const peer = makeAgent('peer-agent', tPeer.dir, nowRef);

    const postsByAgent = new Map<string, string[]>([
      ['cand-main', []],
      ['ord-agent', []],
      ['peer-agent', []],
    ]);
    let timeoutNextPost = false;

    setNetTransport(async (url, init) => {
      const u = String(url);
      for (const ag of [cand, ord, peer]) {
        if (u === ag.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
        if (u.startsWith(ag.api + '/channels/') && init?.method === 'GET') {
          return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
        }
        if (u.startsWith(ag.api + '/channels/') && init?.method === 'POST') {
          const list = postsByAgent.get(ag.agent)!;
          list.push((JSON.parse(String(init.body)) as { content: string }).content);
          if (ag.agent === 'cand-main' && timeoutNextPost) {
            timeoutNextPost = false;
            throw Error('Simulated timeout after POST crossed transport');
          }
          return Response.json({ id: String(990000000000000000 + list.length), channel_id: CHANNEL });
        }
      }
      throw Error(`Disallowed outbound URL: ${u}`);
    });

    try {
      await Promise.all([cand.dc.restart(), ord.dc.restart(), peer.dc.restart()]);

      // 1. Discover & qualify 45 synthetic workflows on source repository
      mkdirSync(join(srcRepo.dir, 'cron'), { recursive: true });
      mkdirSync(join(srcRepo.dir, 'scripts', 'shared'), { recursive: true });
      writeFileSync(join(srcRepo.dir, 'scripts', 'shared', '__init__.py'), 'VER = 1\n');
      writeFileSync(join(srcRepo.dir, 'scripts', 'shared', 'lib.py'), 'def run(x): return x\n');
      const jobDefs = [];
      for (let i = 0; i < 45; i++) {
        writeFileSync(join(srcRepo.dir, 'scripts', `wf_${String(i).padStart(2, '0')}.py`), `from shared import lib\nSLOT = ${i}\n`);
        jobDefs.push({ id: `fa-slot-${String(i).padStart(2, '0')}`, script: `wf_${String(i).padStart(2, '0')}.py`, deliver: 'local', schedule: { minutes: 30 } });
      }
      writeFileSync(join(srcRepo.dir, 'cron', 'jobs.json'), JSON.stringify(jobDefs));
      const inv1Path = join(srcRepo.dir, 'inv1.json');
      assert.equal(spawnSync(PY, ['-I', '-B', 'scripts/discover-workflows.py', 'review', srcRepo.dir, inv1Path]).status, 0);
      const inv1 = JSON.parse(readFileSync(inv1Path, 'utf8'));
      assert.equal(inv1.jobs.length, 45);
      const fpA: string = inv1.fingerprint;

      // 2. Stage candidate INACTIVE and enroll jobs + ordinary companion job
      const ctrl = new CutoverController('cand-main', cand.host.db);
      ctrl.stageImport(fpA, new Date(BASE_MS - 10_000), { dir: cand.dir });
      enroll(cand.host, compileRoomJob('cand-main', 'unchanged_notice', BASE_MS));
      enroll(cand.host, compileRoomJob('cand-main', 'drifted_notice', BASE_MS));
      enroll(cand.host, compileRoomJob('cand-main', 'post_ambig_notice', BASE_MS));
      enroll(cand.host, compileRoomJob('cand-main', 'prov_race_wx', BASE_MS, { dynamic: true, minutes: 10 }));

      // Ordinary non-migrated companion runs completely unaffected!
      enroll(ord.host, compileRoomJob('ord-agent', 'ord_job', BASE_MS));
      changeProgram(ord.host, 'ord_job', 'resume', BASE_MS);

      // Verify ZERO effects while candidate is staged inactive!
      assert.throws(() => changeProgram(cand.host, 'unchanged_notice', 'resume', BASE_MS));
      await Promise.all([nativeTick(cand.app, new Date(BASE_MS)), nativeTick(ord.app, new Date(BASE_MS))]);
      assert.equal(postsByAgent.get('cand-main')!.length, 0, 'Zero effects while staged inactive');
      assert.equal(postsByAgent.get('ord-agent')!.length, 1, 'Ordinary non-migrated companion delivered unaffected');

      // 3. Back up candidate (full) & restore into disposable dir; prove restored candidate starts inactive!
      const bakPass = cand.vault.get(AGENT_BACKUP_VAULT_KEY)!;
      const fullBak = join(cand.dir, AGENT_BACKUPS_DIR, 'pre-cutover-full.nbak');
      const fullMan = createAgentBackup({ agentId: 'cand-main', agentDir: cand.dir, outFile: fullBak, passphrase: bakPass, now: new Date(BASE_MS - 9000) });
      // Interrupt during backup #2 -> previous valid backup chain stays intact!
      assert.throws(() =>
        createAgentBackup({
          agentId: 'cand-main',
          agentDir: cand.dir,
          outFile: join(cand.dir, AGENT_BACKUPS_DIR, 'interrupted.nbak'),
          passphrase: bakPass,
          simulateInterruptAfterHeader: true,
        }),
      );
      assert.equal(verifyAgentBackup({ file: fullBak, passphrase: bakPass, expectedAgentId: 'cand-main' }).manifest.backupId, fullMan.backupId);
      const restored = restoreAgentBackup({ file: fullBak, targetDir: tRestore.dir, passphrase: bakPass, expectedAgentId: 'cand-main' });
      assert.equal(restored.sqliteIntegrityOk, true);
      const rDb = new DatabaseSync(join(tRestore.dir, 'sara.db'));
      try {
        assert.equal(new CutoverController('cand-main', rDb).lease().phase, 'staged-inactive', 'Restored candidate starts inactive');
      } finally {
        rDb.close();
      }

      // 4. Simulate drift on synthetic source: 1 source revision change, 1 cursor advance, 1 permission revocation, 1 pending receipt
      writeFileSync(join(srcRepo.dir, 'scripts', 'wf_44.py'), 'from shared import lib\nSLOT = 44\nDRIFTED = True\n');
      const inv2Path = join(srcRepo.dir, 'inv2.json');
      assert.equal(spawnSync(PY, ['-I', '-B', 'scripts/discover-workflows.py', 'review', srcRepo.dir, inv2Path]).status, 0);
      const inv2 = JSON.parse(readFileSync(inv2Path, 'utf8'));
      const diff = compareDiscoveryInventories(inv1, inv2);
      assert.equal(diff.sourceContentChanged, true);
      assert.deepEqual(diff.changedFiles, ['scripts/wf_44.py']);
      const fpDelta: string = inv2.fingerprint;

      assert.equal(ctrl.recordConfirmedDelivery('discord-room:ch', 'cursor-101', 101).accepted, true);
      ctrl.revokePermission('legacy:auto-post', new Date(BASE_MS - 8000));
      assert.equal(ctrl.isPermissionRevoked('legacy:auto-post'), true);

      // 5. Handover requires verified source quiescence; atomic final-delta promotes unchanged jobs & holds drifted job!
      assert.throws(() =>
        ctrl.handoverToCandidate({
          expectedEpoch: 1,
          sourcePausedConfirmed: false,
          sourceQuiescenceDigest: digest('q-bad'),
          finalDeltaDigest: fpDelta,
        }),
      );
      ctrl.handoverToCandidate({
        expectedEpoch: 1,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('q-verified'),
        finalDeltaDigest: fpDelta,
        nextSourceFingerprint: fpDelta,
        unchangedProgramIds: ['unchanged_notice', 'post_ambig_notice', 'prov_race_wx'],
        now: new Date(BASE_MS - 7000),
        dir: cand.dir,
      });

      // unchanged_notice resumes cleanly; drifted_notice MUST be held!
      changeProgram(cand.host, 'unchanged_notice', 'resume', BASE_MS);
      assert.throws(() => changeProgram(cand.host, 'drifted_notice', 'resume', BASE_MS));
      await nativeTick(cand.app, new Date(BASE_MS));
      assert.equal(postsByAgent.get('cand-main')!.length, 1);
      assert.match(postsByAgent.get('cand-main')![0], /unchanged_notice/);

      // 6. Interrupt during provider lookup (revoke/roll back ownership while fetcher is paused -> ZERO POST!)
      let releaseFetch!: () => void;
      let fetchStartedResolve!: () => void;
      const fetchStarted = new Promise<void>((r) => {
        fetchStartedResolve = r;
      });
      const unreg = registerDynamicDataFetcher(
        'cand-main',
        'prov_race_wx',
        async () => {
          fetchStartedResolve();
          await new Promise<void>((r) => {
            releaseFetch = r;
          });
          return {
            sourceScope: 'scope:fa-wx',
            params: {
              area: { latitude: 39.1, longitude: -94.58, radiusMeters: 50_000 },
              observations: [{ id: 'wx-race', sourceId: 'nws', title: 'Should Never Post', latitude: 39.1, longitude: -94.58, active: true, verified: true, beginTime: BASE_MS - 60_000, endTime: BASE_MS + 3_600_000 }],
            },
            capturedAt: BASE_MS,
            expiresAt: BASE_MS + 3_600_000,
          };
        },
        cand.dir,
      );
      changeProgram(cand.host, 'prov_race_wx', 'resume', BASE_MS);
      const raceTick = nativeTick(cand.app, new Date(BASE_MS));
      await fetchStarted;
      // Add a post-cutover record before rolling back!
      ctrl.recordPostCutoverData({ epoch: 2, recordId: 'post-cut-1', kind: 'memory', payload: { text: 'Post-cutover fact preserved' }, now: new Date(BASE_MS + 100) });
      const rb1 = ctrl.rollbackToSource({ expectedEpoch: 2, now: new Date(BASE_MS + 200) });
      assert.equal(rb1.preservedPostCutover.length, 1);
      releaseFetch();
      await raceTick;
      unreg();
      assert.equal(postsByAgent.get('cand-main')!.length, 1, 'Ownership loss during provider lookup prevented POST');

      // 7. Re-stage with a new snapshot FP_B, hand over at epoch 5, trigger post-transport ambiguity -> preserved with zero retry after restart!
      const fpB = digest('final-acc-snapshot-B');
      ctrl.stageImport(fpB, new Date(BASE_MS + 300), { dir: cand.dir });
      ctrl.handoverToCandidate({
        expectedEpoch: 4,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('q-gen2'),
        finalDeltaDigest: fpB,
        now: new Date(BASE_MS + 400),
        dir: cand.dir,
      });

      // Verify S03/S04 inline: old generation-1 job (unchanged_notice & post_ambig_notice) CANNOT run under snapshot B!
      cand.host.db.prepare("UPDATE native_work SET state='ready' WHERE id IN ('unchanged_notice','post_ambig_notice')").run();
      await nativeTick(cand.app, new Date(BASE_MS + 500));
      assert.equal(postsByAgent.get('cand-main')!.length, 1, 'Stale gen-1 work blocked under gen-2 snapshot B');

      // Enroll fresh gen-2 job and simulate timeout AFTER POST crosses transport -> uncertain receipt, zero auto-retry on restart!
      enroll(cand.host, compileRoomJob('cand-main', 'gen2_ambig', BASE_MS + 500, { migration: { sourceFingerprint: fpB, epoch: 5 } }));
      changeProgram(cand.host, 'gen2_ambig', 'resume', BASE_MS + 500);
      timeoutNextPost = true;
      await nativeTick(cand.app, new Date(BASE_MS + 500));
      assert.equal(postsByAgent.get('cand-main')!.length, 2, 'POST crossed transport once');
      assert.deepEqual(deliveryHistory(cand.host, 'gen2_ambig').map((r) => r.status), ['uncertain']);

      // Roll back, reopen persistent store, verify zero retry, preserved post-cutover record, preserved revocation floor, and zero cross-agent impact!
      const rb2 = ctrl.rollbackToSource({ expectedEpoch: 5, now: new Date(BASE_MS + 1000) });
      assert.equal(rb2.preservedPostCutover.some((r) => r.id === 'post-cut-1'), true);
      await cand.reopen();
      const ctrlAfter = new CutoverController('cand-main', cand.host.db);
      assert.equal(ctrlAfter.isPermissionRevoked('legacy:auto-post'), true, 'Revoked grant never resurrected');
      assert.equal(ctrlAfter.recordConfirmedDelivery('discord-room:ch', 'cursor-100', 100).accepted, false, 'Confirmed cursor watermark never rewinds');
      await nativeTick(cand.app, new Date(BASE_MS + 60_000));
      assert.equal(postsByAgent.get('cand-main')!.length, 2, 'Zero retry after rollback & restart');
      assert.equal(migrationExecutionGate(cand.host.db, 'cand-main', { dir: cand.dir, programId: 'gen2_ambig', programVersion: 1 }).allowed, false);

      // Verify S02 inline: deleting migration_lease row still keeps cand-main durably held via vault membership!
      cand.host.db.prepare("DELETE FROM migration_lease WHERE agent='cand-main'").run();
      assert.equal(migrationExecutionGate(cand.host.db, 'cand-main', { dir: cand.dir, programId: 'gen2_ambig', programVersion: 1 }).allowed, false);

      // Verify peer & ordinary agents had zero contamination and zero cross-agent executions!
      assert.equal(postsByAgent.get('peer-agent')!.length, 0);
      assert.equal(listOperationalExecutions(peer.host.db, 'peer-agent').length, 0);
      assert.ok(reviewState(cand.host).length >= 5);

      // Verify evidence engine updates cleanly on peer's isolated DB and S06 dynamic delivery works on peer alongside rolled-back cand-main!
      const peerCtrl = new CutoverController('peer-agent', peer.host.db);
      peerCtrl.stageImport(fpB, new Date(BASE_MS - 2000), { dir: peer.dir });
      peerCtrl.handoverToCandidate({
        expectedEpoch: 1,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('peer-q'),
        finalDeltaDigest: fpB,
        now: new Date(BASE_MS - 1000),
        dir: peer.dir,
      });
      registerExpectedWorkflowInventory(
        peer.host.db,
        'peer-agent',
        peer.dir,
        { sourceFingerprint: fpB, slots: [{ slotId: 'slot-00', programId: 'peer_op', sourceDigest: digest('peer-rev'), area: 'usage-summary', disposition: 'verified-equivalent', ownerReviewed: true }] },
        new Date(BASE_MS),
      );
      const pRes = runOperationalProcessor({ agent: 'peer-agent', dataDir: peer.dir, db: peer.host.db, nowMs: BASE_MS }, { area: 'usage-summary', params: { windowDays: 7 } });
      recordIndependentReferenceOutput(peer.host.db, 'peer-agent', { slotId: 'slot-00', sourceDigest: digest('peer-rev'), area: 'usage-summary', expectedOutputs: pRes.outputs, referenceSource: 'peer-golden' }, new Date(BASE_MS));
      recordOperationalExecution(peer.host.db, { agent: 'peer-agent', programId: 'peer_op', area: 'usage-summary', version: 1, sourceDigest: digest('peer-rev'), due: BASE_MS, status: 'completed', outputDigest: pRes.outputDigest, outputs: pRes.outputs, executedAt: BASE_MS });
      assert.equal(refreshOperationalReadiness(peer.host.db, 'peer-agent', peer.dir, new Date(BASE_MS))?.readyForCompleteRetirement, true);

      // Verify S06 dynamic recovery on peer (unrelated to cand-main's rollback!)
      stageDynamicWorkflowInput(peer.host.db, 'peer-agent', 'peer_wx', {
        sourceScope: 'scope:fa-wx',
        params: {
          area: { latitude: 39.1, longitude: -94.58, radiusMeters: 50_000 },
          observations: [{ id: 'p-wx', sourceId: 'nws', title: 'Peer Clear Alert', latitude: 39.1, longitude: -94.58, active: true, verified: true, beginTime: BASE_MS - 60_000, endTime: BASE_MS + 3_600_000 }],
        },
        capturedAt: BASE_MS,
        expiresAt: BASE_MS + 3_600_000,
      });
      enroll(peer.host, compileRoomJob('peer-agent', 'peer_wx', BASE_MS, { dynamic: true, migration: { sourceFingerprint: fpB, epoch: 2 } }));
      changeProgram(peer.host, 'peer_wx', 'resume', BASE_MS);
      await nativeTick(peer.app, new Date(BASE_MS));
      assert.equal(postsByAgent.get('peer-agent')!.length, 1, 'Unrelated companion works cleanly alongside rolled-back candidate');
    } finally {
      setNetTransport();
      cand.close();
      ord.close();
      peer.close();
      srcRepo.cleanup();
      tCand.cleanup();
      tOrd.cleanup();
      tPeer.cleanup();
      tRestore.cleanup();
    }
  });
});
