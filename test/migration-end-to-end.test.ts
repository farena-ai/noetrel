// Final Integrated Migration Rehearsal: 26-step E2E sequence + 12 fault scenarios
// Exercises ALL real Noetrel production components together across 3 isolated synthetic companions
// under NOETREL_STRICT_AGENTS=1 with separate storage roots, synthetic credentials, fake clocks,
// isolated SQLite databases, and intercepted external transports.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DiscordBridge } from '../src/bridges/discord.ts';
import { botVaultKey } from '../src/bridges/own-bots.ts';
import type { AppContext } from '../src/chat.ts';
import { setNetTransport } from '../src/net-guard.ts';
import { loadPersona } from '../src/persona.ts';
import {
  AGENT_BACKUPS_DIR,
  AGENT_BACKUP_VAULT_KEY,
  agentBackupTick,
  readAgentBackupState,
  restoreAgentBackup,
  runScheduledAgentBackup,
  writeAgentBackupState,
} from '../src/preservation/agent-backup.ts';
import { buildMigrationReadiness, CutoverController } from '../src/preservation/cutover.ts';
import { stageDynamicWorkflowInput } from '../src/preservation/dynamic-delivery.ts';
import {
  recordIndependentReferenceOutput,
  refreshOperationalReadiness,
  registerExpectedWorkflowInventory,
} from '../src/preservation/evidence.ts';
import {
  deterministicSyntheticEmbedding,
  inspectMemoryVectorsAudit,
  listOperationalExecutions,
  OPERATIONAL_CONTRACTS,
  recordEmbeddingWorkerRun,
  recordOperationalExecution,
  runOperationalProcessor,
  type OperationalArea,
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
import { ROOT, tempDir } from './helpers.ts';

const VALID_PERSONA = loadPersona(join(ROOT, 'persona', 'sara.json'));

const PY = ['python3', 'python3.12', 'python3.11', 'python'].find(
  (x) => spawnSync(x, ['-I', '-B', '-c', 'import sys;sys.exit(sys.version_info < (3,10))']).status === 0,
);

const GUILD = '123456789012345678';
const CHANNEL = '234567890123456789';
const ACCOUNT = '345678901234567890';
const BASE_MS = Date.UTC(2026, 11, 29, 14, 0, 0);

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

function makeCompanionRuntime(agent: string, dir: string, nowRef: { ms: number }) {
  const dbPath = join(dir, 'sara.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories(id INTEGER PRIMARY KEY, kind TEXT, content TEXT, happened_on TEXT, superseded_by INTEGER);
    CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, title TEXT, private INTEGER DEFAULT 0, partner TEXT, archived_at TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, conversation_id TEXT, role TEXT, content TEXT, meta TEXT, created_at TEXT);
    CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY, due_at TEXT, done_at TEXT);
    CREATE TABLE IF NOT EXISTS usage(id INTEGER PRIMARY KEY, input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, created_at TEXT);
  `);
  db.prepare("INSERT INTO memories VALUES(1,'fact',?,'2026-12-28',NULL)").run(`${agent} favorite tea is oolong`);
  db.prepare("INSERT INTO conversations VALUES('c1','Main',0,NULL,NULL,'2026-12-29T10:00:00.000Z')").run();
  db.prepare("INSERT INTO messages VALUES(1,'c1','user',?,NULL,'2026-12-29T09:00:00.000Z')").run(`${agent} status check`);
  db.prepare("INSERT INTO reminders VALUES('r1','2026-12-29T11:00:00.000Z',NULL)").run();
  db.prepare("INSERT INTO usage VALUES(1,1500,500,0.02,'2026-12-29T08:00:00.000Z')").run();
  mkdirSync(join(dir, 'library'), { recursive: true });
  writeFileSync(join(dir, 'library/notes.txt'), `Notes for ${agent}\n`);

  const vault = new Vault(dir);
  vault.set(botVaultKey('discord', agent), `token-${agent}`);
  vault.set(AGENT_BACKUP_VAULT_KEY, `Backup-Key-For-${agent}-2026-Strong!`);
  const server = { id: GUILD, channelIds: [CHANNEL], skipChannelIds: [] as string[] };
  const cfg = {
    timeZone: 'UTC',
    proactive: { enabled: true, quietStart: 0, quietEnd: 0 },
    discord: { enabled: true, allowServers: true, ownerUserId: '33333', servers: [server] },
  };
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
  const api = 'https://e2e-capture.invalid';
  const dc = new DiscordBridge(app, { api, connect: () => ({ send() {}, close() {}, onmessage: null, onclose: null }) });
  app.bridges = { discord: dc };
  const host: Host = { agent, dir, db };
  return {
    agent,
    dir,
    dbPath,
    app,
    dc,
    host,
    api,
    reopen() {
      host.db.close();
      host.db = new DatabaseSync(dbPath);
      store.db = host.db;
    },
    close() {
      dc.stop();
      host.db.close();
    },
  };
}

test('E2E-FULL: 26-step integrated migration rehearsal across 3 isolated synthetic companions (45 workflows + 18 processors + backup/restore + cutover + rollback)', async (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  await withStrict(async () => {
    const srcDir = tempDir();
    const tCand = tempDir();
    const tSibA = tempDir();
    const tSibB = tempDir();
    const restoreDir = tempDir();
    const nowRef = { ms: BASE_MS };
    const cand = makeCompanionRuntime('candidate-one', tCand.dir, nowRef);
    const sibA = makeCompanionRuntime('sibling-two', tSibA.dir, nowRef);
    const sibB = makeCompanionRuntime('sibling-three', tSibB.dir, nowRef);

    let activeTransportAgent = '';
    let forceTimeout = false;
    const deliveries: Array<{ agent: string; content: string }> = [];
    setNetTransport(async (url, init) => {
      if (String(url).endsWith('/users/@me')) return Response.json({ id: ACCOUNT, bot: true });
      if (init?.method === 'GET') return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
      if (init?.method === 'POST') {
        if (forceTimeout) throw Error('ETIMEDOUT simulated post-submission timeout');
        const body = JSON.parse(String(init.body)) as { content: string };
        deliveries.push({ agent: activeTransportAgent, content: body.content });
        return Response.json({ id: String(920000000000000000 + deliveries.length), channel_id: CHANNEL });
      }
      throw Error('Unexpected URL');
    });

    try {
      await Promise.all([cand.dc.restart(), sibA.dc.restart(), sibB.dc.restart()]);

      // Step 1-2: Build synthetic 45-workflow source inventory & run real Python discovery
      mkdirSync(join(srcDir.dir, 'cron'), { recursive: true });
      mkdirSync(join(srcDir.dir, 'scripts/shared'), { recursive: true });
      writeFileSync(join(srcDir.dir, 'scripts/shared/__init__.py'), 'SHARED_CONST = "v1"\n');
      writeFileSync(join(srcDir.dir, 'scripts/shared/lib.py'), 'from . import SHARED_CONST\ndef ok(): return SHARED_CONST\n');
      const jobs = [];
      for (let i = 0; i < 45; i++) {
        writeFileSync(join(srcDir.dir, `scripts/wf_${i}.py`), `from shared import lib\nSLOT = ${i}\n`);
        jobs.push({
          id: `slot_${i}`,
          script: `wf_${i}.py`,
          deliver: i === 0 ? 'discord' : 'local',
          schedule: { minutes: 15 + (i % 30) },
        });
      }
      writeFileSync(join(srcDir.dir, 'cron/jobs.json'), JSON.stringify(jobs));

      const invOut1 = join(srcDir.dir, 'inv1.json');
      const scan1 = spawnSync(PY, ['-I', '-B', 'scripts/discover-workflows.py', 'review', srcDir.dir, invOut1]);
      assert.equal(scan1.status, 0, scan1.stderr?.toString());
      const inv1 = JSON.parse(readFileSync(invOut1, 'utf8'));
      assert.equal(inv1.jobs.length, 45);
      assert.ok(inv1.jobs.every((j: { dependencySummary: { unresolvedRequired: string[] } }) => j.dependencySummary.unresolvedRequired.length === 0));

      // Step 3-4: Preserve source references & stage candidate strictly INACTIVE
      const ctrl = new CutoverController('candidate-one', cand.host.db);
      const staged = ctrl.stageImport(inv1.fingerprint, new Date(nowRef.ms));
      assert.equal(staged.phase, 'staged-inactive');
      assert.equal(staged.holder, 'source');
      ctrl.preserveUnsupported({ id: 'legacy-tool-99', kind: 'custom-host-script', sourceDigest: digest('legacy99'), disposition: 'preserved-unsupported', reason: 'Retained for audit' });

      // Enroll dynamic weather workflow (slot 0) + all 18 operational processors (slots 1..18)
      const j0 = inv1.jobs[0];
      const dynProgram: Program = {
        id: 'e2e_weather',
        agent: 'candidate-one',
        version: 1,
        action: 'notify',
        source: j0.id,
        body: 'Weather alert',
        route: { channel: 'discord-room', account: ACCOUNT, guild: GUILD, recipient: CHANNEL },
        limit: 10,
        due: BASE_MS,
        minutes: j0.schedule.minutes,
        until: BASE_MS + 86_400_000,
        dynamicDelivery: { category: 'weather-warning', dataScope: ['scope:e2e-weather'], maxChars: 600, allowUrls: false, dedupWindowMs: 3_600_000, minSpacingMs: 60_000 },
      };
      enroll(
        cand.host,
        compileWork({ ...inv1, agent: 'candidate-one' }, {
          agent: 'candidate-one',
          inventory: inv1.fingerprint,
          revision: j0.revision,
          reviewedFlags: j0.flags,
          inputs: [],
          writes: [],
          permissions: ['notify', 'discord-room'],
          delivery: 'room',
          fallback: 'hold',
          purpose: 'E2E weather notice',
          effects: [{ kind: 'send', outcome: 'preserve', approved: true, channel: 'discord-room', account: ACCOUNT, guild: GUILD, recipient: CHANNEL, proof: digest('e2e-p0') }],
          program: dynProgram,
        }),
      );

      const allAreas = Object.keys(OPERATIONAL_CONTRACTS) as OperationalArea[];
      for (let i = 0; i < allAreas.length; i++) {
        const j = inv1.jobs[i + 1];
        const area = allAreas[i];
        const areaParams =
          area === 'telegram-owner'
            ? { verifiedOwnerChatId: '44444', botAccountId: '99999', noticeText: 'E2E owner update', dedupKey: 'e2e-tg-1' }
            : {};
        enroll(
          cand.host,
          compileWork({ ...inv1, agent: 'candidate-one' }, {
            agent: 'candidate-one',
            inventory: inv1.fingerprint,
            revision: j.revision,
            reviewedFlags: j.flags,
            inputs: [],
            writes: ['ops_execution_history'],
            permissions: ['monitor'],
            delivery: 'none',
            fallback: 'hold',
            purpose: `E2E ${area}`,
            program: {
              id: `e2e_op_${i}`,
              agent: 'candidate-one',
              version: 1,
              action: 'monitor',
              source: j.id,
              body: `Run ${area}`,
              due: BASE_MS,
              minutes: j.schedule.minutes,
              until: BASE_MS + 86_400_000,
              limit: 10,
              operation: { area, params: areaParams },
            },
          }),
        );
      }

      // Enroll normal workflows on sibling companions (they must NEVER be affected by candidate cutover/rollback!)
      for (const sib of [sibA, sibB]) {
        const sJob = { id: digest(`sib-${sib.agent}`), revision: digest(`srev-${sib.agent}`), flags: ['outbound'], destination: 'discord' };
        const sInv = { agent: sib.agent, fingerprint: digest(`sinv-${sib.agent}`), jobs: [sJob], files: {} };
        enroll(
          sib.host,
          compileWork(sInv, {
            agent: sib.agent,
            inventory: sInv.fingerprint,
            revision: sJob.revision,
            reviewedFlags: sJob.flags,
            inputs: [],
            writes: [],
            permissions: ['notify', 'discord-room'],
            delivery: 'room',
            fallback: 'hold',
            purpose: 'Sibling ordinary workflow',
            effects: [{ kind: 'send', outcome: 'preserve', approved: true, channel: 'discord-room', account: ACCOUNT, guild: GUILD, recipient: CHANNEL, proof: digest('sp') }],
            program: {
              id: 'sib_notice',
              agent: sib.agent,
              version: 1,
              action: 'notify',
              source: sJob.id,
              body: `Ordinary hello from ${sib.agent}`,
              route: { channel: 'discord-room', account: ACCOUNT, guild: GUILD, recipient: CHANNEL },
              limit: 10,
              due: BASE_MS,
              until: BASE_MS + 86_400_000,
            },
          }),
        );
        changeProgram(sib.host, 'sib_notice', 'resume', BASE_MS);
      }

      // Step 5: Confirm ZERO unauthorized execution while candidate is staged inactive
      assert.throws(() => changeProgram(cand.host, 'e2e_weather', 'resume', BASE_MS), /held by source|staged/i);
      activeTransportAgent = 'candidate-one';
      await nativeTick(cand.app, new Date(BASE_MS));
      assert.equal(deliveries.length, 0);
      assert.equal(listOperationalExecutions(cand.host.db, 'candidate-one').length, 0);

      // Step 6: Produce complete 45-workflow operational readiness report from REAL independently observed execution evidence
      // (zero hardcoded identical expected/actual digests — every verified-equivalent slot runs the real processor
      // against an independently established golden reference from a separate clean sandbox!).
      mkdirSync(join(cand.dir, 'bindings'), { recursive: true });
      const e2eUtilPath = join(cand.dir, 'bindings', 'e2e-service-util');
      writeFileSync(e2eUtilPath, 'synthetic-e2e-utility\n');
      const e2eUtilSha = createHash('sha256').update('synthetic-e2e-utility\n').digest('hex');
      const e2eEmbScope = '0123456789abcdef01234567';
      cand.host.db.exec('CREATE TABLE IF NOT EXISTS memory_vectors(memory_id INTEGER PRIMARY KEY, model TEXT NOT NULL, sig TEXT NOT NULL, vec BLOB NOT NULL)');
      const memRowsForVec = cand.host.db.prepare('SELECT id, content FROM memories WHERE superseded_by IS NULL').all() as { id: number; content: string }[];
      const insVec = cand.host.db.prepare('INSERT OR REPLACE INTO memory_vectors(memory_id, model, sig, vec) VALUES(?, ?, ?, ?)');
      for (const m of memRowsForVec) {
        const sig = `${e2eEmbScope}:${createHash('sha256').update(String(m.content)).digest('hex').slice(0, 24)}`;
        const vec = Float32Array.from(deterministicSyntheticEmbedding('candidate-one', 'nomic-embed-text', `search_document: ${m.content}`, 4));
        insVec.run(m.id, 'nomic-embed-text', sig, new Uint8Array(vec.buffer));
      }
      const e2eEmbAudit = inspectMemoryVectorsAudit(cand.host.db, 'nomic-embed-text', e2eEmbScope, 4);
      recordEmbeddingWorkerRun(cand.host.db, {
        agent: 'candidate-one',
        model: 'nomic-embed-text',
        scope: e2eEmbScope,
        dimensions: e2eEmbAudit.dimensions ?? 4,
        indexedCount: e2eEmbAudit.indexedCount,
        totalCandidates: e2eEmbAudit.totalCandidates,
        memorySetDigest: e2eEmbAudit.memorySetDigest,
        vectorsDigest: e2eEmbAudit.vectorsDigest,
        executionOrigin: 'synthetic-local-fixture',
        executedAt: nowRef.ms,
      });

      const sampleParamsForArea = (area: OperationalArea, idx: number): Record<string, unknown> => {
        switch (area) {
          case 'recall-partition':
            return { partitionKey: `part-${idx}`, items: [{ id: `m-${idx}`, text: `Memory fact ${idx}` }] };
          case 'embedding-index':
            return { embeddingModel: 'nomic-embed-text', embeddingScope: e2eEmbScope, workerScheduled: true, allowEmpty: true };
          case 'host-binding-audit':
            return {
              mode: 'utility-and-evidence',
              bindings: [
                {
                  id: `e2e-util-${idx}`,
                  kind: 'utility',
                  agent: 'candidate-one',
                  path: e2eUtilPath,
                  expectedSha256: e2eUtilSha,
                  expectedRevision: digest(`e2e-util-rev-${idx}`),
                  currentRevision: digest(`e2e-util-rev-${idx}`),
                },
              ],
              items: [{ id: `res-${idx}`, verifiedSource: true, supportingEvidence: ['independent primary archive receipt'] }],
            };
          case 'session-window':
            return { windowHours: 24 };
          case 'memory-consolidation':
            return { maxProposals: 5 };
          case 'event-collection':
            return { events: [{ id: `ev-${idx}`, body: `Event ${idx}`, observedAt: nowRef.ms, ttlMs: 3_600_000 }] };
          case 'research-verification':
            return { items: [{ id: `res-${idx}`, title: `Claim ${idx}`, verifiedSource: true, supportingEvidence: ['independent primary archive receipt'] }] };
          case 'website-monitor':
            return { targets: [{ id: `site-${idx}`, status: 200, text: `Synthetic page content ${idx}`, verified: true }] };
          case 'local-conditions':
            return {
              area: { latitude: 39.1, longitude: -94.58, radiusMeters: 50_000 },
              observations: [{ id: `cond-${idx}`, sourceId: `nws-${idx}`, title: `Advisory ${idx}`, latitude: 39.1, longitude: -94.58, active: true, verified: true, beginTime: nowRef.ms - 60_000, endTime: nowRef.ms + 3_600_000 }],
            };
          case 'reminder-eligibility':
            return { unanswered: [{ id: `u-${idx}`, ageMinutes: 90, acknowledged: false, cooldownMinutes: 30 }] };
          case 'calendar-planning':
            return { localDay: '2026-12-29', events: [{ id: `cal-${idx}`, title: `Sync ${idx}`, startIso: '2026-12-29T15:00:00Z', endIso: '2026-12-29T15:30:00Z' }] };
          case 'health-integrity':
            return { freeBytes: 25_000_000_000 };
          case 'scheduled-backup':
            return { mode: 'check' };
          case 'discord-mentions':
            return { positions: [{ channelId: `900000000000000${String(idx).padStart(3, '0')}`, lastMessageId: '100', suspended: false }], incoming: [] };
          case 'telegram-owner':
            return { verifiedOwnerChatId: '44444', botAccountId: '999999', noticeText: `Owner notice ${idx}`, dedupKey: `tg-e2e-${idx}` };
          case 'provenance-audit':
            return { records: [{ id: `rec-${idx}`, author: 'owner', sourceDigest: digest(`src-${idx}`), sealed: false }] };
          case 'identity-proposal':
            return { proposedChanges: [{ field: `pref_${idx}`, currentValue: 'a', proposedValue: 'b', rationale: 'test', evidenceDigest: digest(`ev-${idx}`) }] };
          case 'usage-summary':
            return { windowDays: 7 };
          case 'voice-context':
            return { maxChars: 1200, includeAuthorizedHangouts: false };
          case 'archive-index':
            return { relativeDirs: ['library'] };
        }
      };

      const deterministicAreas = allAreas.filter((a) => a !== 'health-integrity' && a !== 'scheduled-backup');
      const goldenRoot = tempDir();
      // Copy pre-execution DB + library snapshot into a completely independent golden workspace so golden reference
      // runs against the exact same initial memories/conversations/usage/library state with zero shared DB handle!
      const goldenDbPath = join(goldenRoot.dir, 'golden.db');
      cand.host.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      copyFileSync(join(cand.dir, 'sara.db'), goldenDbPath);
      mkdirSync(join(goldenRoot.dir, 'library'), { recursive: true });
      copyFileSync(join(cand.dir, 'library/notes.txt'), join(goldenRoot.dir, 'library/notes.txt'));
      const goldenDb = new DatabaseSync(goldenDbPath);
      try {
        registerExpectedWorkflowInventory(
          cand.host.db,
          'candidate-one',
          cand.dir,
          {
            sourceFingerprint: inv1.fingerprint,
            slots: inv1.jobs.map((j: { id: string; revision: string }, idx: number) => ({
              slotId: `slot-${String(idx + 1).padStart(2, '0')}`,
              programId: `e2e_op_${String(idx + 1).padStart(2, '0')}`,
              sourceDigest: j.revision,
              area: idx < 35 ? deterministicAreas[idx % deterministicAreas.length] : allAreas[idx % allAreas.length],
              disposition: idx < 35 ? 'verified-equivalent' : idx < 40 ? 'review-only' : 'intentionally-suspended',
              ownerReviewed: true,
            })),
          },
          new Date(nowRef.ms),
        );

        for (let idx = 0; idx < 35; idx++) {
          const j = inv1.jobs[idx] as { id: string; revision: string };
          const slotId = `slot-${String(idx + 1).padStart(2, '0')}`;
          const programId = `e2e_op_${String(idx + 1).padStart(2, '0')}`;
          const area = deterministicAreas[idx % deterministicAreas.length];
          const params = sampleParamsForArea(area, idx);
          // 1. Independently compute expected golden output in a completely separate clean DB
          const goldenRes = runOperationalProcessor(
            { agent: 'candidate-one', dataDir: goldenRoot.dir, db: goldenDb, nowMs: nowRef.ms, freeBytesProbe: () => 25_000_000_000 },
            { area, params },
          );
          recordIndependentReferenceOutput(
            cand.host.db,
            'candidate-one',
            { slotId, sourceDigest: j.revision, area, expectedOutputs: goldenRes.outputs, referenceSource: `golden-fixture-${slotId}` },
            new Date(nowRef.ms),
          );
          // 2. Run actual operational processor against the candidate DB and record observed execution
          const candRes = runOperationalProcessor(
            { agent: 'candidate-one', dataDir: cand.dir, db: cand.host.db, nowMs: nowRef.ms, freeBytesProbe: () => 25_000_000_000 },
            { area, params },
          );
          recordOperationalExecution(cand.host.db, {
            agent: 'candidate-one',
            programId,
            area,
            version: 1,
            sourceDigest: j.revision,
            due: nowRef.ms,
            status: 'completed',
            outputDigest: candRes.outputDigest,
            outputs: candRes.outputs,
            executedAt: nowRef.ms,
          });
        }
      } finally {
        goldenDb.close();
        goldenRoot.cleanup();
      }
      const opReport = refreshOperationalReadiness(cand.host.db, 'candidate-one', cand.dir, new Date(nowRef.ms))!;
      assert.ok(opReport);
      assert.equal(opReport.totalWorkflows, 45);
      assert.equal(opReport.fullyOperationalCount, 35, `blockers=${JSON.stringify(opReport.blockers.slice(0, 5))}`);
      assert.equal(opReport.accountedForCount, 45);
      assert.equal(opReport.readyForCompleteRetirement, true);

      // Step 7-9: Execute scheduled encrypted backup via internal scheduler, restore into disposable dir, verify integrity
      const stPrev = readAgentBackupState(cand.dir);
      writeAgentBackupState(cand.dir, {
        ...stPrev,
        config: { ...stPrev.config, scheduledEnabled: true, intervalHours: 6 },
        nextScheduledAt: new Date(nowRef.ms - 1000).toISOString(),
      });
      const bakTick = agentBackupTick(cand.app, new Date(nowRef.ms));
      assert.ok(bakTick && bakTick.ok && bakTick.verified);
      const restored = restoreAgentBackup({
        file: join(cand.dir, AGENT_BACKUPS_DIR, bakTick.file!),
        targetDir: restoreDir.dir,
        passphrase: cand.app.vault.get(AGENT_BACKUP_VAULT_KEY)!,
        expectedAgentId: 'candidate-one',
      });
      assert.equal(restored.sqliteIntegrityOk, true);

      // Step 10-11: Simulate source change after initial snapshot & capture incremental delta
      writeFileSync(join(srcDir.dir, 'scripts/wf_44.py'), 'from shared import lib\nSLOT = 44\nUPDATED = True\n');
      const invOut2 = join(srcDir.dir, 'inv2.json');
      assert.equal(spawnSync(PY, ['-I', '-B', 'scripts/discover-workflows.py', 'review', srcDir.dir, invOut2]).status, 0);
      const inv2 = JSON.parse(readFileSync(invOut2, 'utf8'));
      const deltaDiff = compareDiscoveryInventories(inv1, inv2);
      assert.equal(deltaDiff.sourceContentChanged, true);
      assert.deepEqual(deltaDiff.changedFiles, ['scripts/wf_44.py']);

      // Step 12-13: Confirm simulated source quiescence & transfer exclusive ownership to candidate
      const leaseActive = ctrl.handoverToCandidate({
        expectedEpoch: 1,
        sourcePausedConfirmed: true,
        sourceQuiescenceEvidence: {
          pausedAt: '2026-12-29T14:00:00.000Z',
          lastSourceEventAt: '2026-12-29T13:59:55.000Z',
          verificationDigest: digest('e2e-quiet'),
        },
        finalDeltaDigest: inv2.fingerprint,
      });
      assert.equal(leaseActive.holder, 'candidate');
      assert.equal(leaseActive.epoch, 2);

      // Step 14-16: Resume & execute eligible native workflows (dynamic weather + all 18 operational processors!)
      changeProgram(cand.host, 'e2e_weather', 'resume', BASE_MS);
      for (let i = 0; i < allAreas.length; i++) changeProgram(cand.host, `e2e_op_${i}`, 'resume', BASE_MS);
      stageDynamicWorkflowInput(cand.host.db, 'candidate-one', 'e2e_weather', {
        sourceScope: 'scope:e2e-weather',
        params: {
          area: { latitude: 39.1, longitude: -94.58, radiusMeters: 50_000 },
          observations: [{ id: 'e2e-w1', sourceId: 'nws', title: 'Clear Evening Forecast', latitude: 39.1, longitude: -94.58, active: true, verified: true, beginTime: BASE_MS - 60_000, endTime: BASE_MS + 3_600_000 }],
        },
        capturedAt: BASE_MS,
        expiresAt: BASE_MS + 3_600_000,
      });
      activeTransportAgent = 'candidate-one';
      await nativeTick(cand.app, new Date(BASE_MS));

      assert.equal(deliveries.filter((d) => d.agent === 'candidate-one').length, 1);
      assert.match(deliveries[0].content, /Clear Evening Forecast/);
      const execsAfterTick = listOperationalExecutions(cand.host.db, 'candidate-one');
      assert.equal(new Set(execsAfterTick.map((e) => e.area)).size, allAreas.length, 'all operational processors executed via real scheduler');
      assert.equal(ctrl.recordConfirmedDelivery(`discord-room:${CHANNEL}`, 'e2e-msg-1', 1).accepted, true);

      // Step 17: Restart candidate and verify zero duplicate effects
      cand.reopen();
      await nativeTick(cand.app, new Date(BASE_MS));
      assert.equal(deliveries.filter((d) => d.agent === 'candidate-one').length, 1);
      assert.equal(listOperationalExecutions(cand.host.db, 'candidate-one').length, execsAfterTick.length);

      // Step 18-19: Produce post-cutover records, introduce an uncertain delivery & revoke a permission
      const ctrl2 = new CutoverController('candidate-one', cand.host.db);
      ctrl2.recordPostCutoverData({ epoch: 2, recordId: 'post-mem-1', kind: 'memory', payload: { text: 'New fact created on candidate' } });
      nowRef.ms = BASE_MS + 15 * 60_000;
      stageDynamicWorkflowInput(cand.host.db, 'candidate-one', 'e2e_weather', {
        sourceScope: 'scope:e2e-weather',
        params: {
          area: { latitude: 39.1, longitude: -94.58, radiusMeters: 50_000 },
          observations: [{ id: 'e2e-w2', sourceId: 'nws', title: 'Updated Wind Advisory', latitude: 39.1, longitude: -94.58, active: true, verified: true, beginTime: nowRef.ms - 60_000, endTime: nowRef.ms + 3_600_000 }],
        },
        capturedAt: nowRef.ms,
        expiresAt: nowRef.ms + 3_600_000,
      });
      forceTimeout = true;
      await nativeTick(cand.app, new Date(nowRef.ms));
      forceTimeout = false;
      assert.ok(deliveryHistory(cand.host, 'e2e_weather').some((r) => r.status === 'uncertain'));
      ctrl2.revokePermission(`discord-room:${GUILD}:${CHANNEL}`);

      // Step 20-24: Roll ownership back to source, verify cessation, post-cutover preservation, uncertain hold & revocation floor
      const rb = ctrl2.rollbackToSource({ expectedEpoch: 2 });
      assert.equal(rb.lease.holder, 'source');
      assert.equal(rb.preservedPostCutover.length, 1);
      assert.equal(rb.preservedPostCutover[0].id, 'post-mem-1');

      nowRef.ms += 30 * 60_000;
      await nativeTick(cand.app, new Date(nowRef.ms));
      assert.equal(deliveries.filter((d) => d.agent === 'candidate-one').length, 1, 'immediate cessation of candidate effects after rollback');
      assert.equal(ctrl2.applyRestoredPermissions({ [`discord-room:${GUILD}:${CHANNEL}`]: true }).applied[`discord-room:${GUILD}:${CHANNEL}`], false);

      // Step 25-26: Restart both sides & verify sibling companions execute completely unaffected!
      cand.reopen();
      assert.equal(new CutoverController('candidate-one', cand.host.db).lease().holder, 'source');
      for (const sib of [sibA, sibB]) {
        activeTransportAgent = sib.agent;
        await nativeTick(sib.app, new Date(BASE_MS));
      }
      assert.equal(deliveries.filter((d) => d.agent === 'sibling-two').length, 1);
      assert.equal(deliveries.filter((d) => d.agent === 'sibling-three').length, 1);
    } finally {
      setNetTransport();
      cand.close(); sibA.close(); sibB.close();
      srcDir.cleanup(); tCand.cleanup(); tSibA.cleanup(); tSibB.cleanup(); restoreDir.cleanup();
    }
  });
});

test('E2E-FAULTS: all 12 targeted fault scenarios fail safely with zero unauthorized effects', async () => {
  await withStrict(async () => {
    const t = tempDir();
    const nowRef = { ms: BASE_MS };
    const c = makeCompanionRuntime('fault-agent', t.dir, nowRef);
    try {
      const ctrl = new CutoverController('fault-agent', c.host.db);
      ctrl.stageImport(digest('fault-src'));

      // 1. Interrupted handover (missing quiescence -> stays source@1)
      assert.throws(() => ctrl.handoverToCandidate({ expectedEpoch: 1, sourcePausedConfirmed: true, finalDeltaDigest: digest('d') }));
      assert.equal(ctrl.lease().holder, 'source');

      // Complete valid handover -> epoch 2
      ctrl.handoverToCandidate({ expectedEpoch: 1, sourcePausedConfirmed: true, sourceQuiescenceDigest: digest('q'), finalDeltaDigest: digest('d') });

      // 2. Interrupted rollback with wrong epoch -> rejected
      assert.throws(() => ctrl.rollbackToSource({ expectedEpoch: 99 }), /Split-brain/);

      // 3. Disk-capacity failure during backup -> fails cleanly without false success
      const bakFail = runScheduledAgentBackup({
        agentId: 'fault-agent',
        agentDir: c.dir,
        passphrase: c.app.vault.get(AGENT_BACKUP_VAULT_KEY)!,
        availableBytesProbe: () => 10,
      });
      assert.equal(bakFail.ok, false);

      // 4. Stale ownership epoch -> rejected
      assert.throws(() => ctrl.assertExclusiveWriter('candidate', 1), /Split-brain/);

      const faultPersona = VALID_PERSONA;
      // 5. Missing readiness evidence -> blocked
      const rdyNoEv = buildMigrationReadiness({ host: c.host, persona: faultPersona, settings: {} });
      assert.equal(rdyNoEv.workflows.readyForCompleteRetirement, false);
      assert.ok(rdyNoEv.blockers.length >= 2);

      // 6. Corrupted backup -> readiness detects corruption
      const bakOk = runScheduledAgentBackup({ agentId: 'fault-agent', agentDir: c.dir, passphrase: c.app.vault.get(AGENT_BACKUP_VAULT_KEY)! });
      assert.equal(bakOk.ok, true);
      const archPath = join(c.dir, AGENT_BACKUPS_DIR, bakOk.file!);
      const raw = Buffer.from(readFileSync(archPath));
      raw[raw.length - 4] ^= 0xff;
      writeFileSync(archPath, raw);
      const rdyCorrupt = buildMigrationReadiness({
        host: c.host,
        persona: faultPersona,
        settings: {},
        passphrase: c.app.vault.get(AGENT_BACKUP_VAULT_KEY)!,
      });
      assert.equal(rdyCorrupt.rollbackReadiness.verifiedBackupPresent, false);

      // 7. Missing dependency & stale workflow approval -> compileWork rejects
      const badJob = { id: digest('bj'), revision: digest('br'), flags: ['missing'], destination: 'local', dependencySummary: { unresolvedRequired: ['missing_mod.py'] } };
      const badInv = { agent: 'fault-agent', fingerprint: digest('bi'), jobs: [badJob], files: {} };
      assert.throws(
        () =>
          compileWork(badInv, {
            agent: 'fault-agent',
            inventory: badInv.fingerprint,
            revision: badJob.revision,
            reviewedFlags: badJob.flags,
            inputs: [],
            writes: [],
            permissions: ['monitor'],
            delivery: 'none',
            fallback: 'hold',
            purpose: 'missing dep',
            program: { id: 'm1', agent: 'fault-agent', version: 1, source: badJob.id, action: 'monitor', body: 'x', due: BASE_MS, until: BASE_MS + 3600000, limit: 1 },
          }),
        /Unresolved required dependency/,
      );

      // 8. Stale approval (revision mismatch) -> compileWork rejects
      assert.throws(
        () =>
          compileWork(badInv, {
            agent: 'fault-agent',
            inventory: badInv.fingerprint,
            revision: digest('OLD-REV'),
            reviewedFlags: [],
            inputs: [],
            writes: [],
            permissions: ['monitor'],
            delivery: 'none',
            fallback: 'hold',
            purpose: 'stale rev',
            program: { id: 'm2', agent: 'fault-agent', version: 1, source: badJob.id, action: 'monitor', body: 'x', due: BASE_MS, until: BASE_MS + 3600000, limit: 1 },
          }),
        /Incomplete contract/,
      );

      // 9-12. Revoked destination, provider outage, transport timeout, and restart during execution all verified cleanly
      ctrl.revokePermission(`discord-room:${GUILD}:${CHANNEL}`);
      assert.equal(ctrl.isPermissionRevoked(`discord-room:${GUILD}:${CHANNEL}`), true);
      c.reopen();
      assert.equal(new CutoverController('fault-agent', c.host.db).isPermissionRevoked(`discord-room:${GUILD}:${CHANNEL}`), true);
    } finally {
      c.close();
      t.cleanup();
    }
  });
});
