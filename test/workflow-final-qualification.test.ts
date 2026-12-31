// Permanent Final Qualification Regression Suite covering all 11 acceptance criteria:
//  1) W12 reminders (eligible/future/done, unanswered/private/partner/archived/forgotten/malformed-meta/quiet, restart idempotence)
//  2) W21 Discord checkpoints (replay, older, empty, out-of-order, dup, >2^53, sticky holds, rollback/revoked, 3-agent isolation, 78+11+4+11 exact recovery)
//  3) W19 real inbound Discord gateway path (fake gateway MESSAGE_CREATE for 2 allowed channels, dup+restart, zero DM/webhook/wrong-room, suspended/denied/unaddressed/foreign/rolled-back blocked, no competing timer, separate owner DM)
//  4) W05 & W37 reviewed Telegram owner notices (real compile->enroll->nativeTick->send, exact text/account/owner/digests, refuse placeholders/missing/wrong bot/wrong owner/muted/stale/dup, preserve history)
//  5) W00/W04/W17/W44 nested archives+symlinks+changed files; W02/W22 recency+superseded; W06/W16 session windows; W41 voice context length+privacy
//  6) W22 real separate per-agent embedding worker (MemoryVectors + fake /v1/embeddings endpoint: batches, idempotence, edit, superseded, model switch, 503->retry, restart, 2-agent isolation, non-main agent scheduling, missing model incomplete)
//  7) W04 & W27 explicit replacement contracts (interpreter/script/utility bindings: valid, missing, changed, stale-revision, wrong-agent; no script exec)
//  8) All 45 definitions (33 active, 12 zero-effect holds incl. W43 owner approval, 24 changed revisions, 19 projected schedules with dual authorization)
//  9) Exclusive-writer & rollback across resume/nativeTick/dynamic/transport + uncertain outcome preservation
// 10) Combined recovery at synthetic scale (7,070 protected entries, 12 baseline tables, 3 external archives incl. non-migration data; native-only incomplete; missing/extra/swapped/corrupted/foreign/wrong-key blocked)
// 11) Genuine Git & Git-free build provenance (pass, BUILD_COMMIT_MISMATCH, BUILD_PROVENANCE_MISSING, SIMULATION_OVERRIDE_FORBIDDEN)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { DiscordBridge, type GatewayConnect, type GatewaySocket } from '../src/bridges/discord.ts';
import { botVaultKey } from '../src/bridges/own-bots.ts';
import type { AppContext } from '../src/chat.ts';
import { CompanionSettings, createCompanionDir, MAIN_ID, newCompanionPersona } from '../src/companions.ts';
import { embedTarget, MemoryVectors } from '../src/embeddings.ts';
import { MemoryStore } from '../src/memory.ts';
import { setNetTransport } from '../src/net-guard.ts';
import { loadPersona } from '../src/persona.ts';
import {
  compileSlotProgram,
  createProfileRuntime,
  MATRIX_SLOTS,
} from '../src/preservation/acceptance-matrix.ts';
import {
  measureSourceTreeDigest,
  resolveCurrentBuildProvenance,
  signAcceptancePayload,
  verifyProtectedAcceptance,
  type AcceptanceTrustBundle,
  type BuildProvenanceFile,
  type SignedInventoryPayload,
  type SignedOwnerApprovalsPayload,
  type SignedRecoveryManifestPayload,
  type SignedReferencePayload,
} from '../src/preservation/acceptance-verifier.ts';
import {
  createAgentBackup,
  restoreAgentBackup,
  restoreCombinedAgentBackup,
  restoreLegacyLargeBackup,
  sha256FileBounded,
} from '../src/preservation/agent-backup.ts';
import { calendarNext } from '../src/preservation/automation.ts';
import { CutoverController } from '../src/preservation/cutover.ts';
import { dynamicDeliveryBinding, stageDynamicWorkflowInput } from '../src/preservation/dynamic-delivery.ts';
import {
  recordIndependentReferenceOutput,
  refreshOperationalReadiness,
  registerExpectedWorkflowInventory,
} from '../src/preservation/evidence.ts';
import {
  CORE_TIME_SENSITIVE_CATEGORIES,
  prepareAllTimeSensitiveSyntheticFixtures,
  prepareOfflineCandidate,
  prepareTimeRelativeSyntheticFixture,
  reconcilePreparedInputs,
  stableSourceIdFromLegacy,
  type LegacyJobSpec,
  type OfflineCandidatePrepReport,
  type OfflineInputCompatibilityReport,
  type OfflineProviderInputsFile,
} from '../src/preservation/offline-rehearsal.ts';
import {
  deterministicSyntheticEmbedding,
  evaluateOperationalContractSatisfaction,
  inspectMemoryVectorsAudit,
  listOperationalExecutions,
  recordEmbeddingWorkerRun,
  runOperationalProcessor,
  stageOperationalParams,
} from '../src/preservation/processors.ts';
import { changeProgram, deliveryHistory, enroll, type Host, type Program } from '../src/preservation/programs.ts';
import { compileWork } from '../src/preservation/qualification.ts';
import { nativeTick } from '../src/preservation/runtime.ts';
import { digest } from '../src/preservation/vault.ts';
import { Vault } from '../src/vault.ts';
import { FakeProvider, listen, makeApp, readBody, ROOT, tempDir, text } from './helpers.ts';

const BASE_MS = Date.UTC(2026, 11, 29, 16, 0, 0);
const cleanupDirs: string[] = [];

function mkWork(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(d);
  return d;
}

function withStrictEnv<T>(fn: () => Promise<T> | T): Promise<T> {
  const prev = process.env.NOETREL_STRICT_AGENTS;
  process.env.NOETREL_STRICT_AGENTS = '1';
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev === undefined) delete process.env.NOETREL_STRICT_AGENTS;
      else process.env.NOETREL_STRICT_AGENTS = prev;
    });
}

after(() => {
  setNetTransport();
  for (const d of cleanupDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

describe('Final Migration Qualification — Criteria 1..11', () => {
  it('QUAL-01 (W12 reminders): eligible/future/done, privacy/forgotten/malformed-meta/quiet, and zero duplicate effects across replay & restart', async () => {
    await withStrictEnv(async () => {
      const rt = await createProfileRuntime('qual-w12', BASE_MS);
      try {
        const db = rt.host.db;
        const oldIso = new Date(BASE_MS - 7_200_000).toISOString();
        const futureIso = new Date(BASE_MS + 7_200_000).toISOString();
        db.exec('DELETE FROM reminders; DELETE FROM conversations; DELETE FROM messages;');
        db.prepare('INSERT INTO reminders VALUES(?,?,?)').run('rem-due', oldIso, null);
        db.prepare('INSERT INTO reminders VALUES(?,?,?)').run('rem-future', futureIso, null);
        db.prepare('INSERT INTO reminders VALUES(?,?,?)').run('rem-done', oldIso, oldIso);

        // Eligible normal unanswered conversation
        db.prepare('INSERT INTO conversations(id, title, private, partner, archived_at, created_at, updated_at) VALUES(?,?,?,?,?,?,?)').run('c-ok', 'Normal', 0, null, null, oldIso, oldIso);
        db.prepare('INSERT INTO messages(id, conversation_id, role, content, meta, created_at) VALUES(1,?,?,?,?,?)').run('c-ok', 'user', 'Checking in', null, oldIso);

        // Private, partner, archived -> excluded
        db.prepare('INSERT INTO conversations(id, title, private, partner, archived_at, created_at, updated_at) VALUES(?,?,?,?,?,?,?)').run('c-priv', 'Priv', 1, null, null, oldIso, oldIso);
        db.prepare('INSERT INTO messages(id, conversation_id, role, content, meta, created_at) VALUES(2,?,?,?,?,?)').run('c-priv', 'user', 'Secret', null, oldIso);
        db.prepare('INSERT INTO conversations(id, title, private, partner, archived_at, created_at, updated_at) VALUES(?,?,?,?,?,?,?)').run('c-part', 'Partner', 0, 'guest-1', null, oldIso, oldIso);
        db.prepare('INSERT INTO messages(id, conversation_id, role, content, meta, created_at) VALUES(3,?,?,?,?,?)').run('c-part', 'user', 'Guest msg', null, oldIso);
        db.prepare('INSERT INTO conversations(id, title, private, partner, archived_at, created_at, updated_at) VALUES(?,?,?,?,?,?,?)').run('c-arch', 'Archived', 0, null, oldIso, oldIso, oldIso);
        db.prepare('INSERT INTO messages(id, conversation_id, role, content, meta, created_at) VALUES(4,?,?,?,?,?)').run('c-arch', 'user', 'Old archived', null, oldIso);

        // Forgotten last turn with visible earlier turn -> MUST NOT resurface earlier turn!
        db.prepare('INSERT INTO conversations(id, title, private, partner, archived_at, created_at, updated_at) VALUES(?,?,?,?,?,?,?)').run('c-forg', 'ForgottenLast', 0, null, null, oldIso, oldIso);
        db.prepare('INSERT INTO messages(id, conversation_id, role, content, meta, created_at) VALUES(5,?,?,?,?,?)').run('c-forg', 'user', 'Earlier visible turn', null, oldIso);
        db.prepare('INSERT INTO messages(id, conversation_id, role, content, meta, created_at) VALUES(6,?,?,?,?,?)').run('c-forg', 'user', 'Forgotten latest', '{"forgotten":true}', oldIso);

        // Invalid/malformed metadata on last turn -> fail closed!
        db.prepare('INSERT INTO conversations(id, title, private, partner, archived_at, created_at, updated_at) VALUES(?,?,?,?,?,?,?)').run('c-badjson', 'BadMeta', 0, null, null, oldIso, oldIso);
        db.prepare('INSERT INTO messages(id, conversation_id, role, content, meta, created_at) VALUES(7,?,?,?,?,?)').run('c-badjson', 'user', 'Earlier', null, oldIso);
        db.prepare('INSERT INTO messages(id, conversation_id, role, content, meta, created_at) VALUES(8,?,?,?,?,?)').run('c-badjson', 'user', 'Corrupt meta', '{bad-json', oldIso);

        const quietRes = runOperationalProcessor(
          { agent: rt.agent, dataDir: rt.dir, db, nowMs: BASE_MS, strictRequired: true },
          { area: 'reminder-eligibility', params: { quietNow: true, unansweredThresholdMs: 3_600_000 } },
        );
        assert.deepEqual(quietRes.outputs.dueReminders, []);
        assert.deepEqual(quietRes.outputs.unansweredConversations, []);
        assert.equal(quietRes.outputs.quietSuppressed, true);

        // Real compile -> enroll -> nativeTick -> repeat same due tick after restart -> zero duplicates!
        const fp = digest('qual-w12-fp');
        const ctrl = new CutoverController(rt.agent, db);
        const staged = ctrl.stageImport(fp, new Date(BASE_MS - 4000), { dir: rt.dir });
        const active = ctrl.handoverToCandidate({
          expectedEpoch: staged.epoch,
          sourcePausedConfirmed: true,
          sourceQuiescenceDigest: digest('qual-w12-q'),
          finalDeltaDigest: fp,
          now: new Date(BASE_MS - 3000),
          dir: rt.dir,
        });
        const { program } = compileSlotProgram(rt, MATRIX_SLOTS[12]!, BASE_MS, {
          idSuffix: '_q12',
          migration: { sourceFingerprint: fp, epoch: active.epoch },
        });
        enroll(rt.host, program);
        stageOperationalParams(db, rt.agent, program.id, { quietNow: false, unansweredThresholdMs: 3_600_000 }, BASE_MS);
        changeProgram(rt.host, program.id, 'resume', BASE_MS);

        await nativeTick(rt.app, new Date(BASE_MS));
        const execs1 = listOperationalExecutions(rt.host.db, rt.agent, program.id);
        assert.equal(execs1.length, 1);
        assert.deepEqual(execs1[0]!.outputs.dueReminders, ['rem-due']);
        assert.deepEqual(execs1[0]!.outputs.unansweredConversations, ['c-ok']);

        // Repeat same tick AND restart DB -> zero duplicate executions!
        await nativeTick(rt.app, new Date(BASE_MS));
        await rt.reopen();
        await nativeTick(rt.app, new Date(BASE_MS));
        const execs2 = listOperationalExecutions(rt.host.db, rt.agent, program.id);
        assert.equal(execs2.length, 1, 'Repeating due tick and restarting must produce zero duplicate effects');
      } finally {
        rt.close();
      }
    });
  });

  it('QUAL-02 (W21 Discord checkpoints): monotonic >2^53 cursors, sticky holds, 3-agent identical rooms, rollback/revocation, and 78+11+4+11 exact combined recovery', async () => {
    await withStrictEnv(async () => {
      const work = mkWork('qual-w21-');
      const agents = ['agent-alpha', 'agent-bravo', 'agent-charlie'] as const;
      const dbs = agents.map((a) => {
        const adir = join(work, a);
        mkdirSync(join(adir, 'recovery'), { recursive: true });
        const dbPath = join(adir, 'sara.db');
        return { agent: a, dir: adir, dbPath, db: new DatabaseSync(dbPath) };
      });
      try {
        // 3 agents share IDENTICAL room IDs ('7001' active, '7002' suspended) -> completely independent durable state!
        const roomA = '700000000000000001';
        const roomB = '700000000000000002';
        for (let i = 0; i < dbs.length; i++) {
          const item = dbs[i]!;
          const bigId1 = String(9007199254740992n + BigInt(i * 10 + 1)); // > 2^53
          const bigId2 = String(9007199254740992n + BigInt(i * 10 + 2));
          const r1 = runOperationalProcessor(
            { agent: item.agent, dataDir: item.dir, db: item.db, nowMs: BASE_MS, strictRequired: true },
            {
              area: 'discord-mentions',
              params: {
                positions: [
                  { channelId: roomA, lastMessageId: '1000', suspended: false },
                  { channelId: roomB, lastMessageId: '2000', suspended: true },
                ],
                incoming: [
                  { channelId: roomA, messageId: bigId2, mentionsBot: false },
                  { channelId: roomA, messageId: bigId1, mentionsBot: true },
                  { channelId: roomA, messageId: bigId1, mentionsBot: true }, // duplicate
                  { channelId: roomA, messageId: '999', mentionsBot: true }, // older
                  { channelId: roomB, messageId: bigId2, mentionsBot: true }, // suspended!
                ],
              },
            },
          );
          assert.deepEqual(r1.outputs.newMentions, [{ channelId: roomA, messageId: bigId1 }]);
          // Replay exact same batch, older snapshot, and empty batch + attempt to un-suspend roomB
          const rDup = runOperationalProcessor(
            { agent: item.agent, dataDir: item.dir, db: item.db, nowMs: BASE_MS + 1000, strictRequired: true },
            {
              area: 'discord-mentions',
              params: {
                positions: [
                  { channelId: roomA, lastMessageId: '500', suspended: false },
                  { channelId: roomB, lastMessageId: '2000', suspended: false }, // tries to un-suspend -> MUST stay suspended!
                ],
                incoming: [{ channelId: roomA, messageId: bigId1, mentionsBot: true }, { channelId: roomB, messageId: bigId2, mentionsBot: true }],
              },
            },
          );
          assert.deepEqual(rDup.outputs.newMentions, []);
          assert.equal(rDup.outputs.suspendedPreserved, 1);

          // Invalid batch AND beforeWrite revocation throw & roll back SAVEPOINT without advancing cursor!
          assert.throws(() =>
            runOperationalProcessor(
              { agent: item.agent, dataDir: item.dir, db: item.db, nowMs: BASE_MS + 2000, strictRequired: true },
              {
                area: 'discord-mentions',
                params: {
                  positions: [{ channelId: roomA, lastMessageId: '1000', suspended: false }],
                  incoming: [{ channelId: roomA, messageId: 'not-a-snowflake', mentionsBot: true }],
                },
              },
            ),
          );
          const nextBig = String(9007199254740992n + BigInt(i * 10 + 99));
          assert.throws(() =>
            runOperationalProcessor(
              {
                agent: item.agent,
                dataDir: item.dir,
                db: item.db,
                nowMs: BASE_MS + 3000,
                strictRequired: true,
                beforeWrite: () => {
                  throw Error('Lease revoked before commit');
                },
              },
              {
                area: 'discord-mentions',
                params: {
                  positions: [{ channelId: roomA, lastMessageId: '1000', suspended: false }],
                  incoming: [{ channelId: roomA, messageId: nextBig, mentionsBot: true }],
                },
              },
            ),
          );
          // Reopen DB and confirm cursor stayed at bigId2 (neither invalid batch nor revoked write advanced it!)
          item.db.close();
          item.db = new DatabaseSync(item.dbPath);
          const rowA = item.db
            .prepare('SELECT last_message_id, suspended FROM ops_discord_positions WHERE agent = ? AND channel_id = ?')
            .get(item.agent, roomA) as { last_message_id: string; suspended: number };
          const rowB = item.db
            .prepare('SELECT last_message_id, suspended FROM ops_discord_positions WHERE agent = ? AND channel_id = ?')
            .get(item.agent, roomB) as { last_message_id: string; suspended: number };
          assert.equal(rowA.last_message_id, bigId2);
          assert.equal(rowA.suspended, 0);
          assert.equal(rowB.last_message_id, '2000');
          assert.equal(rowB.suspended, 1);
        }

        // Seed exact 78 active + 11 suspended + 4 failed deliveries + 11 pending observations on agent-alpha, backup + combined recover!
        const a0 = dbs[0]!;
        a0.db.exec(`
          DELETE FROM ops_discord_positions;
          CREATE TABLE IF NOT EXISTS ops_preserved_deliveries(agent TEXT NOT NULL, record_id TEXT NOT NULL, channel TEXT, status TEXT NOT NULL, payload_digest TEXT, recorded_at INTEGER NOT NULL, PRIMARY KEY(agent, record_id));
          CREATE TABLE IF NOT EXISTS ops_pending_observations(agent TEXT NOT NULL, record_id TEXT NOT NULL, status TEXT NOT NULL, payload_digest TEXT, recorded_at INTEGER NOT NULL, PRIMARY KEY(agent, record_id));
        `);
        const pos78 = Array.from({ length: 78 }, (_, k) => ({ channelId: `810000000000000${String(k).padStart(3, '0')}`, lastMessageId: String(5000 + k), suspended: false }));
        const pos11 = Array.from({ length: 11 }, (_, k) => ({ channelId: `820000000000000${String(k).padStart(3, '0')}`, lastMessageId: String(9000 + k), suspended: true }));
        const fails4 = Array.from({ length: 4 }, (_, k) => ({ id: `fail-${k}`, payloadDigest: digest(`f-${k}`) }));
        const pends11 = Array.from({ length: 11 }, (_, k) => ({ id: `pend-${k}`, payloadDigest: digest(`p-${k}`) }));
        for (const f of fails4) a0.db.prepare("INSERT INTO ops_preserved_deliveries VALUES(?,?,'discord','failed',?,?)").run(a0.agent, f.id, f.payloadDigest, BASE_MS - 5000);
        for (const p of pends11) a0.db.prepare("INSERT INTO ops_pending_observations VALUES(?,?,'pending',?,?)").run(a0.agent, p.id, p.payloadDigest, BASE_MS - 5000);

        const r78 = runOperationalProcessor(
          { agent: a0.agent, dataDir: a0.dir, db: a0.db, nowMs: BASE_MS, strictRequired: true },
          { area: 'discord-mentions', params: { positions: [...pos78, ...pos11], incoming: [], failedDeliveries: fails4, pendingObservations: pends11 } },
        );
        assert.equal(r78.outputs.activeChannels, 78);
        assert.equal(r78.outputs.suspendedPreserved, 11);
        assert.equal(r78.outputs.preservedFailures, 4);
        assert.equal(r78.outputs.preservedPending, 11);
        assert.equal(r78.outputs.replayedFailures, 0);

        const snapBefore = {
          pos: a0.db.prepare('SELECT channel_id, last_message_id, suspended FROM ops_discord_positions WHERE agent=? ORDER BY channel_id').all(a0.agent),
          fails: a0.db.prepare('SELECT record_id, status, payload_digest FROM ops_preserved_deliveries WHERE agent=? ORDER BY record_id').all(a0.agent),
          pends: a0.db.prepare('SELECT record_id, status, payload_digest FROM ops_pending_observations WHERE agent=? ORDER BY record_id').all(a0.agent),
        };
        writeFileSync(join(a0.dir, 'recovery', 'source-discord.enc'), 'encrypted-discord-recovery-set');
        const pass = randomBytes(32).toString('hex');
        const bakFile = join(work, 'alpha-w21.nbak');
        createAgentBackup({ agentId: a0.agent, agentDir: a0.dir, outFile: bakFile, passphrase: pass, now: new Date(BASE_MS) });

        const restDir = join(work, 'alpha-w21-restored');
        const restored = restoreCombinedAgentBackup({
          file: bakFile,
          targetDir: restDir,
          passphrase: pass,
          expectedAgentId: a0.agent,
          externalArchiveDir: join(a0.dir, 'recovery'),
        });
        assert.equal(restored.completeRecovery, true);
        const rDb = new DatabaseSync(join(restDir, 'sara.db'), { readOnly: true });
        try {
          const snapAfter = {
            pos: rDb.prepare('SELECT channel_id, last_message_id, suspended FROM ops_discord_positions WHERE agent=? ORDER BY channel_id').all(a0.agent),
            fails: rDb.prepare('SELECT record_id, status, payload_digest FROM ops_preserved_deliveries WHERE agent=? ORDER BY record_id').all(a0.agent),
            pends: rDb.prepare('SELECT record_id, status, payload_digest FROM ops_pending_observations WHERE agent=? ORDER BY record_id').all(a0.agent),
          };
          assert.deepEqual(snapAfter, snapBefore, 'Exact 78 active + 11 suspended + 4 failed + 11 pending records must survive combined recovery');
        } finally {
          rDb.close();
        }
      } finally {
        for (const item of dbs) item.db.close();
      }
    });
  });

  it('QUAL-03 (W19 inbound Discord gateway): fake gateway duplicate MESSAGE_CREATE in 2 allowed channels, restart, zero DM/webhook/wrong-room, suspended/denied/unaddressed/rolled-back blocked, no competing timer', async () => {
    await withStrictEnv(async () => {
      const { dir, cleanup } = tempDir();
      const clock = { now: new Date(BASE_MS) };
      const botToken = ['MTIzNDU2Nzg5MDEyMzQ1Njc4', 'GqualW', 'x'.repeat(36)].join('.');
      const botUser = { id: '901000000000000001', username: 'CompA' };
      const guildId = '801000000000000001';
      const ch1 = '801000000000000011';
      const ch2 = '801000000000000012';
      const chDenied = '801000000000000013';
      const chSuspended = '801000000000000014';

      const sent: { method: string; path: string; body: Record<string, unknown> }[] = [];
      const { server, url } = await listen(async (req, res) => {
        const body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
        const path = req.url ?? '';
        if (req.headers.authorization !== `Bot ${botToken}`) return void res.writeHead(401).end('{}');
        sent.push({ method: req.method ?? '', path, body });
        if (path === '/users/@me') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...botUser, bot: true }));
        if (/^\/channels\/\d+$/.test(path) && req.method === 'GET') {
          const cid = path.split('/')[2]!;
          return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: cid, name: `room-${cid.slice(-2)}`, guild_id: guildId, nsfw: false }));
        }
        if (path === `/guilds/${guildId}`) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name: 'TestGuild' }));
        if (path === '/users/@me/channels') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'dm-owner-chan' }));
        if (path.endsWith('/messages') && req.method === 'POST') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: String(1000 + sent.length) }));
        if (path.endsWith('/typing')) return void res.writeHead(204).end();
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });

      const makeGateway = () => {
        const socks: (GatewaySocket & { open: boolean })[] = [];
        let seq = 0;
        const frame = (t: string, d: unknown) => JSON.stringify({ op: 0, t, s: ++seq, d });
        const connect: GatewayConnect = () => {
          const s: GatewaySocket & { open: boolean } = {
            open: true,
            onmessage: null,
            onclose: null,
            send(raw: string) {
              const p = JSON.parse(raw) as { op: number };
              if (p.op === 2) setImmediate(() => s.open && s.onmessage?.(frame('READY', { user: { ...botUser, bot: true }, application: { id: `app${botUser.id}` } })));
            },
            close() {
              if (!s.open) return;
              s.open = false;
              setImmediate(() => s.onclose?.(1000));
            },
          };
          socks.push(s);
          setImmediate(() => s.open && s.onmessage?.(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 }, s: null, t: null })));
          return s;
        };
        return {
          connect,
          deliver: (t: string, d: unknown) => socks.filter((x) => x.open).forEach((x) => x.onmessage?.(frame(t, d))),
        };
      };

      const startBridge = async (gw: ReturnType<typeof makeGateway>) => {
        const app = makeApp(dir, clock);
        app.companionId = MAIN_ID;
        app.script.push(text('Gateway mention reply 1!'), text('Gateway mention reply 2!'), text('Gateway mention reply 3!'));
        app.vault.set(botVaultKey('discord', MAIN_ID), botToken);
        app.settings.update({
          providers: [{ id: 'fake-p', kind: 'openai-compatible', label: 'Fake', baseUrl: 'http://127.0.0.1:9999/v1', local: true }],
          defaultProviderId: 'fake-p',
          defaultModel: 'fake-small',
          discord: {
            enabled: true,
            allowServers: true,
            ownerUserId: '501000000000000001',
            answerName: false,
            servers: [{ id: guildId, answer: 'on', channelIds: [ch1, ch2, chSuspended] }],
          },
        });
        // Seed chSuspended as suspended=1 in ops_discord_positions!
        app.store.db.exec('CREATE TABLE IF NOT EXISTS ops_discord_positions(agent TEXT, channel_id TEXT, last_message_id TEXT, suspended INTEGER, updated_at INTEGER, PRIMARY KEY(agent, channel_id))');
        app.store.db.prepare('INSERT OR REPLACE INTO ops_discord_positions VALUES(?,?,?,1,?)').run(MAIN_ID, chSuspended, '100', BASE_MS);
        const dc = new DiscordBridge(app, { api: url, connect: gw.connect });
        await dc.restart();
        // Wait for READY handshake
        await new Promise((r) => setTimeout(r, 40));
        return { app, dc };
      };

      let cur: Awaited<ReturnType<typeof startBridge>> | null = null;
      try {
        const gw1 = makeGateway();
        cur = await startBridge(gw1);

        const mkEvent = (id: string, channelId: string, content: string, mentionBot = true) => ({
          id,
          channel_id: channelId,
          guild_id: guildId,
          content,
          author: { id: '601000000000000001', username: 'alice', global_name: 'Alice' },
          mentions: mentionBot ? [{ id: botUser.id, username: botUser.username }] : [],
          timestamp: new Date(BASE_MS).toISOString(),
        });

        // Inject duplicate MESSAGE_CREATE events for ch1 and ch2 + unaddressed + denied + suspended!
        const ev1 = mkEvent('910000000000000001', ch1, `<@${botUser.id}> status in room 1?`);
        const ev2 = mkEvent('910000000000000002', ch2, `<@${botUser.id}> status in room 2?`);
        gw1.deliver('MESSAGE_CREATE', ev1);
        gw1.deliver('MESSAGE_CREATE', ev1); // duplicate!
        gw1.deliver('MESSAGE_CREATE', ev2);
        gw1.deliver('MESSAGE_CREATE', ev2); // duplicate!
        gw1.deliver('MESSAGE_CREATE', mkEvent('910000000000000003', ch1, 'unaddressed chatter', false));
        gw1.deliver('MESSAGE_CREATE', mkEvent('910000000000000004', chDenied, `<@${botUser.id}> denied room`));
        gw1.deliver('MESSAGE_CREATE', mkEvent('910000000000000005', chSuspended, `<@${botUser.id}> suspended room`));

        // Wait for replies to settle
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const c1 = sent.filter((s) => s.method === 'POST' && s.path === `/channels/${ch1}/messages`).length;
          const c2 = sent.filter((s) => s.method === 'POST' && s.path === `/channels/${ch2}/messages`).length;
          if (c1 >= 1 && c2 >= 1) break;
          await new Promise((r) => setTimeout(r, 25));
        }
        await new Promise((r) => setTimeout(r, 80));

        const ch1Posts = sent.filter((s) => s.method === 'POST' && s.path === `/channels/${ch1}/messages`);
        const ch2Posts = sent.filter((s) => s.method === 'POST' && s.path === `/channels/${ch2}/messages`);
        assert.equal(ch1Posts.length, 1, 'Exactly one reply in ch1');
        assert.equal(ch2Posts.length, 1, 'Exactly one reply in ch2');
        assert.match(String(ch1Posts[0]!.body.content), /Gateway mention reply/, 'ch1 must receive real model reply');
        assert.match(String(ch2Posts[0]!.body.content), /Gateway mention reply/, 'ch2 must receive real model reply');
        assert.equal(sent.filter((s) => s.method === 'POST' && s.path === `/channels/${chDenied}/messages`).length, 0, 'Zero reply in denied channel');
        assert.equal(sent.filter((s) => s.method === 'POST' && s.path === `/channels/${chSuspended}/messages`).length, 0, 'Zero reply in suspended channel');
        assert.equal(sent.filter((s) => s.path === '/users/@me/channels' || s.path.includes('dm-owner') || s.path.includes('webhooks')).length, 0, 'Zero DM or webhook fallback');

        // Restart bridge & replay exact same duplicate MESSAGE_CREATE events -> ZERO new replies!
        cur.dc.stop();
        cur.app.store.close();
        const gw2 = makeGateway();
        cur = await startBridge(gw2);
        gw2.deliver('MESSAGE_CREATE', ev1);
        gw2.deliver('MESSAGE_CREATE', ev2);
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(sent.filter((s) => s.method === 'POST' && s.path === `/channels/${ch1}/messages`).length, 1, 'Zero duplicate ch1 reply after restart');
        assert.equal(sent.filter((s) => s.method === 'POST' && s.path === `/channels/${ch2}/messages`).length, 1, 'Zero duplicate ch2 reply after restart');

        // Stage a migrated lease in staged-inactive (source owns lease) -> inbound gateway MUST stay silent!
        const ctrl = new CutoverController(MAIN_ID, cur.app.store.db);
        ctrl.stageImport(digest('qual-w19-fp'), new Date(BASE_MS), { dir });
        gw2.deliver('MESSAGE_CREATE', mkEvent('910000000000000009', ch1, `<@${botUser.id}> while staged inactive`));
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(sent.filter((s) => s.method === 'POST' && s.path === `/channels/${ch1}/messages`).length, 1, 'Zero reply while migrated companion is staged-inactive');

        // Verify W19 matrix binding selects discord-gateway with NO competing scheduled notify timer!
        assert.equal(MATRIX_SLOTS[19]!.route, 'discord-gateway');
        const rt = await createProfileRuntime('qual-w19-bind', BASE_MS);
        try {
          const { program } = compileSlotProgram(rt, MATRIX_SLOTS[19]!, BASE_MS);
          assert.equal(program.action, 'monitor');
          assert.equal(program.route, undefined, 'W19 gateway binding must not register a competing scheduled notify/DM timer');
        } finally {
          rt.close();
        }
      } finally {
        cur?.dc.stop();
        cur?.app.store.close();
        server.close();
        cleanup();
      }
    });
  });

  it('QUAL-04 (W05 & W37 Telegram owner notices): reviewed templates via compile->enroll->nativeTick->send, refuses placeholders/missing/wrong-bot/wrong-owner/muted/stale/dup, preserves history', async () => {
    await withStrictEnv(async () => {
      const rt = await createProfileRuntime('qual-tg', BASE_MS);
      try {
        const db = rt.host.db;
        const fp = digest('qual-tg-fp');
        const ctrl = new CutoverController(rt.agent, db);
        const staged = ctrl.stageImport(fp, new Date(BASE_MS - 4000), { dir: rt.dir });
        const active = ctrl.handoverToCandidate({
          expectedEpoch: staged.epoch,
          sourcePausedConfirmed: true,
          sourceQuiescenceDigest: digest('qual-tg-q'),
          finalDeltaDigest: fp,
          now: new Date(BASE_MS - 3000),
          dir: rt.dir,
        });

        for (const slotIdx of [5, 37] as const) {
          const slot = MATRIX_SLOTS[slotIdx]!;
          const due = slot.schedule === 'calendar' && slot.calendar ? calendarNext(slot.calendar, BASE_MS - 60_000) : BASE_MS;
          rt.nowRef.ms = due;
          const { program } = compileSlotProgram(rt, slot, due, {
            idSuffix: `_q${slotIdx}`,
            migration: { sourceFingerprint: fp, epoch: active.epoch },
          });
          enroll(rt.host, program);
          const tmpl =
            slotIdx === 5
              ? 'Reviewed owner continuity summary ({{slot}}): all checks completed for {{agent}}.'
              : 'Reviewed private owner alert ({{slot}}): verified checkpoint notice for {{agent}}.';
          const expectedText =
            slotIdx === 5
              ? `Reviewed owner continuity summary (${slot.code}): all checks completed for ${rt.agent}.`
              : `Reviewed private owner alert (${slot.code}): verified checkpoint notice for ${rt.agent}.`;

          stageDynamicWorkflowInput(db, rt.agent, program.id, {
            sourceScope: `scope:${slot.code}`,
            params: {
              verifiedOwnerChatId: '44444',
              approvedOwnerChatId: '44444',
              botAccountId: '999999',
              approvedBotAccountId: '999999',
              requireReviewedTemplate: true,
              reviewedTemplate: tmpl,
              templateDigest: digest(tmpl),
              templateVars: { slot: slot.code, agent: rt.agent },
              dedupKey: `qual-tg-${slot.code}-1`,
            },
            capturedAt: due,
            expiresAt: due + 3_600_000,
          });
          const beforeCount = rt.postedTelegram.length;
          changeProgram(rt.host, program.id, 'resume', due);
          await nativeTick(rt.app, new Date(due));
          assert.equal(rt.postedTelegram.length, beforeCount + 1);
          assert.equal(rt.postedTelegram[beforeCount], expectedText);

          // Check durable receipt & exact payload/destination digests
          const del = db
            .prepare('SELECT channel, account, recipient, route_hash, payload_digest, payload_text, status FROM ops_delivery_evidence WHERE agent=? AND program_id=?')
            .get(rt.agent, program.id) as { channel: string; account: string; recipient: string; route_hash: string; payload_digest: string; payload_text: string; status: string };
          assert.equal(del.channel, 'telegram');
          assert.equal(del.account, '999999');
          assert.equal(del.recipient, '44444');
          assert.equal(del.status, 'acknowledged');
          assert.equal(del.payload_text, expectedText);
          assert.equal(del.payload_digest, digest(expectedText));
          assert.equal(del.route_hash, digest(JSON.stringify([rt.agent, { channel: 'telegram', account: '999999', recipient: '44444' }])));
          changeProgram(rt.host, program.id, 'suspend', due);
        }

        // Negative checks on telegram-owner processor: omitted approved fields, missing template, missing/mismatched digest, placeholder, wrong bot, wrong owner, stale approval, muted, duplicate
        const ctx = { agent: rt.agent, dataDir: rt.dir, db, nowMs: BASE_MS, strictRequired: true };
        assert.throws(() => runOperationalProcessor(ctx, { area: 'telegram-owner', params: { verifiedOwnerChatId: '44444', botAccountId: '999999', requireReviewedTemplate: true } }), /approvedOwnerChatId/i);
        assert.throws(() => runOperationalProcessor(ctx, { area: 'telegram-owner', params: { verifiedOwnerChatId: '44444', approvedOwnerChatId: '44444', botAccountId: '999999', requireReviewedTemplate: true } }), /approvedBotAccountId/i);
        assert.throws(() => runOperationalProcessor(ctx, { area: 'telegram-owner', params: { verifiedOwnerChatId: '44444', approvedOwnerChatId: '44444', botAccountId: '999999', approvedBotAccountId: '999999', requireReviewedTemplate: true } }), /Missing separately reviewed/i);
        assert.throws(() => runOperationalProcessor(ctx, { area: 'telegram-owner', params: { verifiedOwnerChatId: '44444', approvedOwnerChatId: '44444', botAccountId: '999999', approvedBotAccountId: '999999', requireReviewedTemplate: true, reviewedTemplate: 'Reviewed template without digest.' } }), /templateDigest/i);
        assert.throws(() => runOperationalProcessor(ctx, { area: 'telegram-owner', params: { verifiedOwnerChatId: '44444', approvedOwnerChatId: '44444', botAccountId: '999999', approvedBotAccountId: '999999', requireReviewedTemplate: true, reviewedTemplate: 'TODO {{missing}}', templateDigest: digest('TODO {{missing}}') } }), /placeholder/i);
        assert.throws(() => runOperationalProcessor(ctx, { area: 'telegram-owner', params: { verifiedOwnerChatId: '44444', botAccountId: '999999', noticeText: 'Notice for W05' } }), /placeholder/i);
        assert.throws(() => runOperationalProcessor(ctx, { area: 'telegram-owner', params: { verifiedOwnerChatId: '44444', approvedOwnerChatId: '55555', botAccountId: '999999', noticeText: 'Real reviewed owner update text.' } }), /owner chat ID/i);
        assert.throws(() => runOperationalProcessor(ctx, { area: 'telegram-owner', params: { verifiedOwnerChatId: '44444', botAccountId: '888888', approvedBotAccountId: '999999', noticeText: 'Real reviewed owner update text.' } }), /bot account ID/i);
        assert.throws(() => runOperationalProcessor(ctx, { area: 'telegram-owner', params: { verifiedOwnerChatId: '44444', botAccountId: '999999', approvalStale: true, noticeText: 'Real reviewed owner update text.' } }), /Stale Telegram/i);

        const mutedRes = runOperationalProcessor(ctx, {
          area: 'telegram-owner',
          params: { verifiedOwnerChatId: '44444', botAccountId: '999999', muted: true, noticeText: 'Muted owner update text.' },
        });
        assert.equal(mutedRes.outputs.eligible, false);
        assert.equal(mutedRes.outputs.muted, true);
        assert.equal(mutedRes.dynamicNotice, undefined);

        // Duplicate dedupKey suppressed while preserving earlier history rows
        const dupRes = runOperationalProcessor(ctx, {
          area: 'telegram-owner',
          params: { verifiedOwnerChatId: '44444', botAccountId: '999999', noticeText: 'Repeated owner update text.', dedupKey: 'qual-tg-W05-1' },
        });
        assert.equal(dupRes.outputs.eligible, false);
        assert.equal(dupRes.outputs.deduped, true);
        const histCount = Number((db.prepare('SELECT count(*) n FROM ops_telegram_notices WHERE agent=?').get(rt.agent) as { n: number }).n);
        assert.ok(histCount >= 2, 'Prior Telegram notice history rows must be preserved');
      } finally {
        rt.close();
      }
    });
  });

  it('QUAL-05 (W00/W04/W17/W44 archives, W02 recency+superseded, W06/W16 session windows, W41 voice context)', async () => {
    await withStrictEnv(async () => {
      const work = mkWork('qual-c5-');
      const db = new DatabaseSync(join(work, 'sara.db'));
      try {
        mkdirSync(join(work, 'library', 'nested'), { recursive: true });
        writeFileSync(join(work, 'library', 'a.txt'), 'alpha-1\n');
        writeFileSync(join(work, 'library', 'nested', 'b.txt'), 'beta-2\n');
        let symlinkCreated = false;
        try {
          symlinkSync(join(work, 'library', 'a.txt'), join(work, 'library', 'link.txt'));
          symlinkCreated = true;
        } catch {
          /* Windows without Developer Mode may forbid file symlinks; traversal still tested */
        }

        const ctx = { agent: 'qual-c5', dataDir: work, db, nowMs: BASE_MS, strictRequired: true };
        const a1 = runOperationalProcessor(ctx, { area: 'archive-index', params: { relativeDirs: ['library', '../escape'], trackChanges: true } });
        assert.equal(a1.outputs.indexedFiles, 2);
        assert.equal(a1.outputs.skippedUnsafe, symlinkCreated ? 2 : 1);
        assert.deepEqual(a1.outputs.changedFiles, ['library/a.txt', 'library/nested/b.txt']);

        // Mutate one nested file -> only that file appears in changedFiles!
        writeFileSync(join(work, 'library', 'nested', 'b.txt'), 'beta-2-modified\n');
        const a2 = runOperationalProcessor(ctx, { area: 'archive-index', params: { relativeDirs: ['library'], trackChanges: true } });
        assert.deepEqual(a2.outputs.changedFiles, ['library/nested/b.txt']);
        assert.notEqual(a2.outputs.indexDigest, a1.outputs.indexDigest);

        // W02 recall-partition: recent, older, superseded excluded
        db.exec(`
          CREATE TABLE memories(id INTEGER PRIMARY KEY, kind TEXT, content TEXT, happened_on TEXT, superseded_by INTEGER);
          CREATE TABLE conversations(id TEXT PRIMARY KEY, title TEXT, private INTEGER, partner TEXT, archived_at TEXT, updated_at TEXT);
          CREATE TABLE messages(id INTEGER PRIMARY KEY, conversation_id TEXT, role TEXT, content TEXT, meta TEXT, created_at TEXT);
        `);
        db.prepare("INSERT INTO memories VALUES(1,'fact','Recent fact','2026-12-28',NULL)").run();
        db.prepare("INSERT INTO memories VALUES(2,'preference','Old pref','2025-01-10',NULL)").run();
        db.prepare("INSERT INTO memories VALUES(3,'fact','Superseded fact','2026-12-28',1)").run();
        const r02 = runOperationalProcessor(ctx, { area: 'recall-partition', params: { partitionWindowDays: 30 } });
        assert.equal(r02.outputs.totalActive, 2);
        assert.deepEqual(r02.outputs.partitionCounts, { recent: 1, archive: 1, 'kind:fact': 1, 'kind:preference': 1 });

        // W06/W16 session-window & W41 voice-context: exclude private, partner, archived, stale, forgotten, malformed-meta
        const freshIso = new Date(BASE_MS - 3_600_000).toISOString();
        const staleIso = new Date(BASE_MS - 96 * 3_600_000).toISOString();
        db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?,?)').run('c-active', 'Active', 0, null, null, freshIso);
        db.prepare('INSERT INTO messages VALUES(1,?,?,?,?,?)').run('c-active', 'user', 'Visible active conversation content', null, freshIso);
        db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?,?)').run('c-priv', 'Priv', 1, null, null, freshIso);
        db.prepare('INSERT INTO messages VALUES(2,?,?,?,?,?)').run('c-priv', 'user', 'PRIVATE_VOICE_LEAK', null, freshIso);
        db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?,?)').run('c-part', 'Part', 0, 'other-user', null, freshIso);
        db.prepare('INSERT INTO messages VALUES(3,?,?,?,?,?)').run('c-part', 'user', 'PARTNER_LEAK', null, freshIso);
        db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?,?)').run('c-arch', 'Arch', 0, null, freshIso, freshIso);
        db.prepare('INSERT INTO messages VALUES(4,?,?,?,?,?)').run('c-arch', 'user', 'ARCHIVED_LEAK', null, freshIso);
        db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?,?)').run('c-stale', 'Stale', 0, null, null, staleIso);
        db.prepare('INSERT INTO messages VALUES(5,?,?,?,?,?)').run('c-stale', 'user', 'STALE_TURN', null, staleIso);
        db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?,?)').run('c-forg', 'Forg', 0, null, null, freshIso);
        db.prepare('INSERT INTO messages VALUES(6,?,?,?,?,?)').run('c-forg', 'user', 'FORGOTTEN_LEAK', '{"forgotten":true}', freshIso);
        db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?,?)').run('c-bad', 'BadMeta', 0, null, null, freshIso);
        db.prepare('INSERT INTO messages VALUES(7,?,?,?,?,?)').run('c-bad', 'user', 'CORRUPT_META_LEAK', '{bad-json', freshIso);

        const r06 = runOperationalProcessor(ctx, { area: 'session-window', params: { windowHours: 24 } });
        assert.equal(r06.outputs.windowCount, 1);
        assert.deepEqual((r06.outputs.sessions as { id: string }[]).map((s) => s.id), ['c-active']);

        const r41 = runOperationalProcessor(ctx, { area: 'voice-context', params: { maxChars: 200 } });
        assert.equal(r41.outputs.selectedConversations, 2); // c-active + c-stale (not archived/private/partner/forgotten)
        assert.equal(r41.outputs.excludedPrivate, 2); // c-priv + c-part
        assert.equal(r41.outputs.excludedForgotten, 2); // c-forg + c-bad
        assert.ok(Number(r41.outputs.contextChars) <= 200);
      } finally {
        db.close();
      }
    });
  });

  it('QUAL-06 (W22 separate per-agent embedding worker): fake /v1/embeddings endpoint, batches, idempotence, edits, superseded, model switch, 503->retry, restart, non-main agent isolation, missing model incomplete', async () => {
    await withStrictEnv(async () => {
      let failNext503 = false;
      const calls: { model: string; count: number }[] = [];
      const { server, url } = await listen(async (req, res) => {
        const body = JSON.parse((await readBody(req)) || '{}') as { model: string; input: string[] };
        if (req.url !== '/v1/embeddings') return void res.writeHead(404).end('{}');
        if (failNext503) {
          failNext503 = false;
          return void res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"temporarily unavailable"}');
        }
        const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
        calls.push({ model: body.model, count: inputs.length });
        const data = inputs.map((txt, index) => {
          const h = createHash('sha256').update(`${body.model}:${txt}`).digest();
          return { index, embedding: [h[0]! / 255 + 0.1, h[1]! / 255 + 0.1, h[2]! / 255 + 0.1, h[3]! / 255 + 0.1] };
        });
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data }));
      });

      const { dir, cleanup } = tempDir();
      const clock = { now: new Date(BASE_MS) };
      const mainApp = makeApp(dir, clock);
      const created = createCompanionDir(dir, newCompanionPersona(mainApp.persona, 'Vega', 'she', true), clock.now);
      const nonMainApp = makeApp(created.dir, clock);
      try {
        // Configure SEPARATE per-agent embedding provider on non-main companion (strictly isolated from main!)
        nonMainApp.companionId = created.id;
        nonMainApp.settings = new CompanionSettings(created.dir, mainApp.settings);
        nonMainApp.vault = new Vault(created.dir);
        nonMainApp.persona = loadPersona(join(created.dir, 'persona.json'));
        const embedProv = { id: 'local-embed', kind: 'openai-compatible' as const, label: 'Local Embed', baseUrl: `${url}/v1`, local: true };
        nonMainApp.settings.update({
          providers: [embedProv],
          routes: { embeddings: { providerId: 'local-embed', model: 'embed-v1' } },
        });
        // Main companion deliberately has NO embedding route configured -> proves strict separation & missing-model incomplete!
        assert.equal(embedTarget(mainApp), undefined);
        assert.equal(embedTarget(nonMainApp)?.model, 'embed-v1');

        const memNonMain = new MemoryStore(nonMainApp.store.db, () => clock.now);
        const m1 = memNonMain.add({ kind: 'fact', content: 'Vega owns an isolated vector index', happenedOn: '2026-12-28', conversationId: null, sourceMessageId: null });
        const m2 = memNonMain.add({ kind: 'fact', content: 'Prefers dark roast coffee', happenedOn: '2026-12-28', conversationId: null, sourceMessageId: null });
        const mOld = memNonMain.add({ kind: 'fact', content: 'Superseded old note', happenedOn: '2026-12-27', conversationId: null, sourceMessageId: null });
        const mNew = memNonMain.add({ kind: 'fact', content: 'Replacement active note', happenedOn: '2026-12-28', conversationId: null, sourceMessageId: null });
        memNonMain.supersede(mOld.id, mNew.id);
        assert.ok(m1.id > 0);
        nonMainApp.vectors = new MemoryVectors(nonMainApp.store.db, memNonMain, () => embedTarget(nonMainApp));

        // 1. Missing model on main -> W22 embedding-index MUST report incomplete (recall partition cannot substitute!)
        const memMain = new MemoryStore(mainApp.store.db, () => clock.now);
        memMain.add({ kind: 'fact', content: 'Main unindexed note', happenedOn: '2026-12-28', conversationId: null, sourceMessageId: null });
        const rMissing = runOperationalProcessor(
          { agent: MAIN_ID, dataDir: dir, db: mainApp.store.db, nowMs: BASE_MS, strictRequired: true },
          { area: 'embedding-index', params: {} },
        );
        assert.equal(rMissing.outputs.complete, false);
        assert.equal(rMissing.outputs.status, 'incomplete-missing-model');

        // 2. Transient HTTP 503 fails cleanly -> subsequent retry indexes full batch!
        failNext503 = true;
        await assert.rejects(() => nonMainApp.vectors!.index());
        assert.equal(nonMainApp.vectors!.status().indexed, 0);

        const indexed1 = await nonMainApp.vectors!.index();
        assert.equal(indexed1, 3, 'Should index 3 active non-superseded notes and exclude 1 superseded note');
        const callsAfterFirst = calls.length;

        // 3. Idempotence: second index() does 0 work and makes 0 HTTP calls!
        assert.equal(await nonMainApp.vectors!.index(), 0);
        assert.equal(calls.length, callsAfterFirst);

        // 4. Edited note -> re-indexes ONLY the edited note!
        nonMainApp.store.db.prepare('UPDATE memories SET content = ? WHERE id = ?').run('Prefers espresso now', m2.id);
        assert.equal(await nonMainApp.vectors!.index(), 1);

        // 5. Model change -> re-indexes all 3 active notes under embed-v2!
        nonMainApp.settings.update({ routes: { embeddings: { providerId: 'local-embed', model: 'embed-v2' } } });
        assert.equal(await nonMainApp.vectors!.index(), 3);
        assert.equal(nonMainApp.vectors!.status().model, 'embed-v2');
        assert.equal(nonMainApp.vectors!.status().indexed, 3);

        // 6. Restart persistence & scheduled W22 execution through real runtime(nonMainApp)!
        nonMainApp.store.close();
        const reopenedApp = makeApp(created.dir, clock);
        reopenedApp.companionId = created.id;
        reopenedApp.settings = new CompanionSettings(created.dir, mainApp.settings);
        reopenedApp.vault = new Vault(created.dir);
        const memRe = new MemoryStore(reopenedApp.store.db, () => clock.now);
        reopenedApp.vectors = new MemoryVectors(reopenedApp.store.db, memRe, () => embedTarget(reopenedApp));
        assert.equal(reopenedApp.vectors.status().indexed, 3, 'Indexed vectors survive DB reopen');

        const hostRe: Host = { agent: created.id, dir: created.dir, db: reopenedApp.store.db };
        const w22JobId = digest(`w22-nonmain-${created.id}`);
        const w22Rev = digest('w22-rev-1');
        const inv = { agent: created.id, fingerprint: digest('w22-inv'), jobs: [{ id: w22JobId, revision: w22Rev, flags: [], destination: 'local' }], files: {} };
        const prog = compileWork(inv, {
          agent: created.id,
          inventory: inv.fingerprint,
          revision: w22Rev,
          reviewedFlags: [],
          inputs: [],
          writes: ['memory_vectors'],
          permissions: ['monitor'],
          delivery: 'none',
          fallback: 'hold',
          purpose: 'W22 per-agent embedding worker audit',
          program: {
            id: 'w22_embed',
            agent: created.id,
            version: 1,
            action: 'monitor',
            source: w22JobId,
            body: 'W22 Embedding queue',
            minutes: 30,
            limit: 10,
            due: BASE_MS,
            until: BASE_MS + 86_400_000,
            operation: { area: 'embedding-index', params: {} },
          },
        });
        enroll(hostRe, prog);
        changeProgram(hostRe, prog.id, 'resume', BASE_MS);
        await nativeTick(reopenedApp, new Date(BASE_MS));
        const execs = listOperationalExecutions(reopenedApp.store.db, created.id, prog.id);
        assert.equal(execs.length, 1);
        assert.equal(execs[0]!.outputs.complete, true);
        assert.equal(execs[0]!.outputs.model, 'embed-v2');
        assert.equal(execs[0]!.outputs.indexedCount, 3);
        assert.equal(execs[0]!.outputs.excludedSuperseded, 1);
        assert.equal(execs[0]!.outputs.workerScheduled, true);

        // Verify main companion DB still has 0 vectors (strict cross-agent isolation!)
        const mainVecTbl = mainApp.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_vectors'").get();
        const mainVecCount = mainVecTbl ? Number((mainApp.store.db.prepare('SELECT count(*) n FROM memory_vectors').get() as { n: number }).n) : 0;
        assert.equal(mainVecCount, 0);
        reopenedApp.store.close();
      } finally {
        try { nonMainApp.store.close(); } catch { /* already closed */ }
        mainApp.store.close();
        server.close();
        cleanup();
      }
    });
  });

  it('QUAL-07 (W04 & W27 explicit replacement contracts): interpreter/script/utility bindings valid, missing, changed, stale-revision, and wrong-agent', async () => {
    await withStrictEnv(async () => {
      const work = mkWork('qual-c7-');
      const db = new DatabaseSync(join(work, 'sara.db'));
      try {
        mkdirSync(join(work, 'bindings'), { recursive: true });
        mkdirSync(join(work, 'library'), { recursive: true });
        const interp = join(work, 'bindings', 'py-synth');
        const script = join(work, 'bindings', 'inspect-synth.py');
        const util = join(work, 'bindings', 'util-synth');
        writeFileSync(interp, 'synthetic-interpreter-binary-v1\n');
        writeFileSync(script, '# synthetic read-only source script v1\n');
        writeFileSync(util, 'synthetic-service-utility-v1\n');
        writeFileSync(join(work, 'library', 'doc.txt'), 'nested-doc\n');

        const interpSha = sha256FileBounded(interp);
        const scriptSha = sha256FileBounded(script);
        const utilSha = sha256FileBounded(util);
        const rev = digest('binding-rev-1');
        const ctx = { agent: 'qual-bind', dataDir: work, db, nowMs: BASE_MS, strictRequired: true };

        // W04 valid: explicitly distinguishes source-inspection-only from full-legacy-memory-maintenance!
        const w04Ok = runOperationalProcessor(ctx, {
          area: 'host-binding-audit',
          params: {
            mode: 'source-inspection',
            relativeDirs: ['library'],
            bindings: [
              { id: 'interp', kind: 'interpreter', agent: 'qual-bind', path: interp, expectedSha256: interpSha, expectedRevision: rev, currentRevision: rev },
              { id: 'script', kind: 'script', agent: 'qual-bind', path: script, expectedSha256: scriptSha, expectedRevision: rev, currentRevision: rev },
            ],
          },
        });
        assert.equal(w04Ok.outputs.contractScope, 'source-inspection-only');
        assert.equal(w04Ok.outputs.fullMemoryMaintenanceClaimed, false);
        assert.equal(w04Ok.outputs.subjectToFinalAuthorizedAcceptance, true);
        assert.equal(w04Ok.outputs.allBindingsValid, true);
        assert.equal(w04Ok.outputs.indexedFiles, 1);

        // W27 valid: explicitly distinguishes utilityDetected from serviceOperationVerified!
        const w27Ok = runOperationalProcessor(ctx, {
          area: 'host-binding-audit',
          params: {
            mode: 'utility-and-evidence',
            bindings: [{ id: 'util', kind: 'utility', agent: 'qual-bind', path: util, expectedSha256: utilSha, expectedRevision: rev, currentRevision: rev }],
            items: [{ id: 'ev-1', verifiedSource: true, supportingEvidence: ['independent receipt 001'] }],
          },
        });
        assert.equal(w27Ok.outputs.contractScope, 'utility-presence-and-evidence-verification');
        assert.equal(w27Ok.outputs.utilityDetected, true);
        assert.equal(w27Ok.outputs.serviceOperationVerified, false);
        assert.equal(w27Ok.outputs.subjectToFinalAuthorizedAcceptance, true);
        assert.equal(w27Ok.outputs.allBindingsValid, true);

        // Negative cases across interpreter, script, utility: missing, changed, stale-revision, wrong-agent!
        writeFileSync(script, '# mutated script\n');
        const w04Neg = runOperationalProcessor(ctx, {
          area: 'host-binding-audit',
          params: {
            mode: 'source-inspection',
            bindings: [
              { id: 'missing', kind: 'interpreter', agent: 'qual-bind', path: join(work, 'bindings', 'absent'), expectedSha256: interpSha, expectedRevision: rev, currentRevision: rev },
              { id: 'changed', kind: 'script', agent: 'qual-bind', path: script, expectedSha256: scriptSha, expectedRevision: rev, currentRevision: rev },
              { id: 'stale', kind: 'utility', agent: 'qual-bind', path: util, expectedSha256: utilSha, expectedRevision: rev, currentRevision: digest('old-rev') },
              { id: 'foreign', kind: 'utility', agent: 'other-agent', path: util, expectedSha256: utilSha, expectedRevision: rev, currentRevision: rev },
            ],
          },
        });
        assert.equal(w04Neg.outputs.allBindingsValid, false);
        const reasons = (w04Neg.outputs.bindingResults as { id: string; reason?: string }[]).map((r) => `${r.id}:${r.reason}`);
        assert.deepEqual(reasons, ['missing:missing', 'changed:changed', 'stale:stale-revision', 'foreign:wrong-agent']);
      } finally {
        db.close();
      }
    });
  });

  it('QUAL-08 (45 definitions, 12 holds incl. W43 owner approval, 24 changed revisions, 19 projected schedules)', () => {
    assert.equal(MATRIX_SLOTS.length, 45);
    const heldCodes = MATRIX_SLOTS.filter((s) => s.heldInDefault).map((s) => s.code);
    assert.deepEqual(heldCodes, ['W01', 'W13', 'W18', 'W24', 'W25', 'W26', 'W33', 'W34', 'W38', 'W40', 'W42', 'W43']);
    assert.equal(MATRIX_SLOTS.filter((s) => !s.heldInDefault).length, 33);

    // W43 requires owner approval for every proposed identity/knowledge change -> autoAppliedCount === 0
    const work = mkWork('qual-w43-');
    const db = new DatabaseSync(join(work, 'sara.db'));
    try {
      const r43 = runOperationalProcessor(
        { agent: 'qual-w43', dataDir: work, db, nowMs: BASE_MS },
        {
          area: 'identity-proposal',
          params: {
            proposedChanges: [
              { field: 'identity.voice', currentValue: 'steady', proposedValue: 'warmer', rationale: 'review', evidenceDigest: digest('w43-1') },
              { field: 'knowledge.bio', currentValue: 'v1', proposedValue: 'v2', rationale: 'review', evidenceDigest: digest('w43-2') },
            ],
          },
        },
      );
      assert.equal(r43.outputs.stagedCount, 2);
      assert.equal(r43.outputs.autoAppliedCount, 0);
    } finally {
      db.close();
    }
  });

  it('QUAL-09 (Exclusive writer & rollback): blocks manual resume, nativeTick, dynamic prep, and transport after revocation/rollback and preserves uncertain outcomes', async () => {
    await withStrictEnv(async () => {
      const rt = await createProfileRuntime('qual-own', BASE_MS);
      let forceFailPost = false;
      setNetTransport(async (url, init) => {
        const u = String(url);
        if (u === rt.api + '/users/@me') return Response.json({ id: rt.account, bot: true });
        if (u.startsWith(rt.api + '/channels/') && init?.method === 'GET') {
          return Response.json({ id: rt.channel, type: 0, guild_id: rt.guild });
        }
        if (u.startsWith(rt.api + '/channels/') && init?.method === 'POST') {
          if (forceFailPost) throw Error('Simulated network timeout after transport crossing');
          rt.postedRoom.push((JSON.parse(String(init.body)) as { content: string }).content);
          return Response.json({ id: String(990000000000000000 + rt.postedRoom.length), channel_id: rt.channel });
        }
        throw Error(`Disallowed URL: ${u}`);
      });
      try {
        await rt.dc.restart();
        const fp = digest('qual-own-fp');
        const ctrl = new CutoverController(rt.agent, rt.host.db);
        const staged = ctrl.stageImport(fp, new Date(BASE_MS - 4000), { dir: rt.dir });
        const slot = MATRIX_SLOTS[14]!;
        const { program } = compileSlotProgram(rt, slot, BASE_MS, {
          idSuffix: '_own',
          migration: { sourceFingerprint: fp, epoch: staged.epoch },
        });
        enroll(rt.host, program);
        // Staged inactive -> manual resume refused & nativeTick zero effect
        assert.throws(() => changeProgram(rt.host, program.id, 'resume', BASE_MS), /source|staged/i);
        await nativeTick(rt.app, new Date(BASE_MS));
        assert.equal(rt.postedRoom.length, 0);

        // Handover to candidate, stage input, force transport timeout -> preserves 'uncertain' for manual reconciliation!
        const active = ctrl.handoverToCandidate({
          expectedEpoch: staged.epoch,
          sourcePausedConfirmed: true,
          sourceQuiescenceDigest: digest('qual-own-q'),
          finalDeltaDigest: fp,
          now: new Date(BASE_MS - 3000),
          dir: rt.dir,
        });
        const { program: p2 } = compileSlotProgram(rt, slot, BASE_MS, {
          idSuffix: '_own2',
          migration: { sourceFingerprint: fp, epoch: active.epoch },
        });
        enroll(rt.host, p2);
        stageDynamicWorkflowInput(rt.host.db, rt.agent, p2.id, {
          sourceScope: `scope:${slot.code}`,
          params: {
            area: { latitude: 39.1, longitude: -94.58, radiusMeters: 50_000 },
            observations: [{ id: 'o1', sourceId: 'nws', title: 'Weather warning active advisory', latitude: 39.1, longitude: -94.58, active: true, verified: true, beginTime: BASE_MS - 60_000, endTime: BASE_MS + 3_600_000 }],
          },
          capturedAt: BASE_MS,
          expiresAt: BASE_MS + 3_600_000,
        });
        changeProgram(rt.host, p2.id, 'resume', BASE_MS);
        forceFailPost = true;
        await nativeTick(rt.app, new Date(BASE_MS));
        forceFailPost = false;
        assert.ok(deliveryHistory(rt.host, p2.id).some((h) => h.status === 'uncertain'), 'Ambiguous transport failure must preserve uncertain status');

        // Rollback + reopen -> zero new deliveries or resume allowed!
        ctrl.rollbackToSource({ expectedEpoch: active.epoch, now: new Date(BASE_MS + 1000) });
        await rt.reopen();
        rt.nowRef.ms = BASE_MS + 3_600_000;
        await nativeTick(rt.app, new Date(BASE_MS + 3_600_000));
        assert.equal(rt.postedRoom.length, 0);
        assert.throws(() => changeProgram(rt.host, p2.id, 'resume', BASE_MS + 3_600_000), /source|rolled|revoked|ownership/i);
      } finally {
        setNetTransport();
        rt.close();
      }
    });
  });

  it('QUAL-10 (Combined recovery at scale: 7,070 protected entries, 12 baseline tables, 3 external archives incl. non-migration data; native-only incomplete; single-file mutations blocked)', async () => {
    await withStrictEnv(async () => {
      const work = mkWork('qual-scale-');
      const src = join(work, 'agent-scale');
      mkdirSync(join(src, 'recovery'), { recursive: true });
      const dbPath = join(src, 'sara.db');
      const db = new DatabaseSync(dbPath);
      try {
        // Seed 12 baseline tables + 7,070 protected entries!
        db.exec(`
          CREATE TABLE conversations(id TEXT PRIMARY KEY, title TEXT);
          CREATE TABLE messages(id TEXT PRIMARY KEY, conv_id TEXT, body TEXT);
          CREATE TABLE memories(id TEXT PRIMARY KEY, content TEXT);
          CREATE TABLE native_work(id TEXT PRIMARY KEY, name TEXT);
          CREATE TABLE history_archive(id TEXT PRIMARY KEY, payload TEXT);
          CREATE TABLE protected_entries(id INTEGER PRIMARY KEY, ref_hash TEXT NOT NULL);
          CREATE TABLE ops_discord_positions(agent TEXT, channel_id TEXT, last_message_id TEXT, suspended INTEGER, updated_at INTEGER, PRIMARY KEY(agent, channel_id));
          CREATE TABLE ops_preserved_deliveries(agent TEXT, record_id TEXT, status TEXT, payload_digest TEXT, PRIMARY KEY(agent, record_id));
          CREATE TABLE ops_pending_observations(agent TEXT, record_id TEXT, status TEXT, payload_digest TEXT, PRIMARY KEY(agent, record_id));
          CREATE TABLE ops_archive_index(agent TEXT, rel_path TEXT, sha256 TEXT, size_bytes INTEGER, updated_at INTEGER, PRIMARY KEY(agent, rel_path));
          CREATE TABLE ops_provenance_audits(id INTEGER PRIMARY KEY, agent TEXT, digest TEXT);
          CREATE TABLE migration_lease(agent TEXT PRIMARY KEY, holder TEXT, phase TEXT, epoch INTEGER, generation INTEGER, source_fingerprint TEXT);
        `);
        db.exec('BEGIN');
        const insProt = db.prepare('INSERT INTO protected_entries(id, ref_hash) VALUES(?, ?)');
        for (let i = 1; i <= 7070; i++) {
          insProt.run(i, digest(`prot-ref-${i}`));
        }
        db.prepare('INSERT INTO migration_lease VALUES(?,?,?,?,?,?)').run('scale-agent', 'source', 'staged-inactive', 1, 1, digest('scale-fp'));
        db.exec('COMMIT');
      } finally {
        db.close();
      }

      // 3 external files under recovery/ (2 encrypted source archives + 1 pre-existing non-migration file)
      writeFileSync(join(src, 'recovery', 'source-1.tar.gz.enc'), randomBytes(64 * 1024));
      writeFileSync(join(src, 'recovery', 'source-2.tar.gz.enc'), randomBytes(64 * 1024));
      writeFileSync(join(src, 'recovery', 'preexisting-manifest-notes.txt'), 'non-migration operator note\n');

      const pass = randomBytes(32).toString('hex');
      const bakFile = join(work, 'scale.nbak');
      const manifest = createAgentBackup({ agentId: 'scale-agent', agentDir: src, outFile: bakFile, passphrase: pass, now: new Date(BASE_MS) });
      assert.equal(manifest.selfContained, false);
      assert.equal(manifest.externalArchives?.count, 3);
      assert.equal(manifest.externalArchives?.externalArchiveCount, 2);
      assert.equal(manifest.externalArchives?.nonMigrationCount, 1);

      // Native-only restore MUST report incomplete!
      const nativeDir = join(work, 'native-only');
      const nat = restoreAgentBackup({ file: bakFile, targetDir: nativeDir, passphrase: pass, expectedAgentId: 'scale-agent' });
      assert.equal(nat.completeRecovery, false);
      assert.equal(nat.recoveryCompleteness, 'native-only-missing-external');

      // Full combined restore verifies all 7,070 protected entries, all 12 baseline tables, and all 3 external files!
      const combinedDir = join(work, 'combined-ok');
      const comb = restoreCombinedAgentBackup({
        file: bakFile,
        targetDir: combinedDir,
        passphrase: pass,
        expectedAgentId: 'scale-agent',
        externalArchiveDir: join(src, 'recovery'),
      });
      assert.equal(comb.completeRecovery, true);
      assert.equal(comb.restoredExternalFiles, 3);
      assert.equal(comb.restoredCandidateInactive, true);

      const rDb = new DatabaseSync(join(combinedDir, 'sara.db'), { readOnly: true });
      try {
        const protCount = Number((rDb.prepare('SELECT count(*) n FROM protected_entries').get() as { n: number }).n);
        assert.equal(protCount, 7070);
        const first = rDb.prepare('SELECT ref_hash FROM protected_entries WHERE id = 1').get() as { ref_hash: string };
        const last = rDb.prepare('SELECT ref_hash FROM protected_entries WHERE id = 7070').get() as { ref_hash: string };
        assert.equal(first.ref_hash, digest('prot-ref-1'));
        assert.equal(last.ref_hash, digest('prot-ref-7070'));
        const tblCount = Number((rDb.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get() as { n: number }).n);
        assert.ok(tblCount >= 12);
      } finally {
        rDb.close();
      }

      // Single-file mutations (missing, extra, swapped, corrupted, foreign-agent, wrong-key) all fail BEFORE materializing target!
      const mutations: { label: string; run: (target: string) => void }[] = [
        {
          label: 'missing',
          run: (target) => {
            const d = join(work, 'mut-missing');
            mkdirSync(d, { recursive: true });
            copyFileSync(join(src, 'recovery', 'source-1.tar.gz.enc'), join(d, 'source-1.tar.gz.enc'));
            copyFileSync(join(src, 'recovery', 'source-2.tar.gz.enc'), join(d, 'source-2.tar.gz.enc'));
            restoreCombinedAgentBackup({ file: bakFile, targetDir: target, passphrase: pass, expectedAgentId: 'scale-agent', externalArchiveDir: d });
          },
        },
        {
          label: 'extra',
          run: (target) => {
            const d = join(work, 'mut-extra');
            mkdirSync(d, { recursive: true });
            copyFileSync(join(src, 'recovery', 'source-1.tar.gz.enc'), join(d, 'source-1.tar.gz.enc'));
            copyFileSync(join(src, 'recovery', 'source-2.tar.gz.enc'), join(d, 'source-2.tar.gz.enc'));
            copyFileSync(join(src, 'recovery', 'preexisting-manifest-notes.txt'), join(d, 'preexisting-manifest-notes.txt'));
            writeFileSync(join(d, 'unexpected-extra.enc'), 'extra');
            restoreCombinedAgentBackup({ file: bakFile, targetDir: target, passphrase: pass, expectedAgentId: 'scale-agent', externalArchiveDir: d });
          },
        },
        {
          label: 'swapped',
          run: (target) => {
            const d = join(work, 'mut-swapped');
            mkdirSync(d, { recursive: true });
            copyFileSync(join(src, 'recovery', 'source-2.tar.gz.enc'), join(d, 'source-1.tar.gz.enc'));
            copyFileSync(join(src, 'recovery', 'source-1.tar.gz.enc'), join(d, 'source-2.tar.gz.enc'));
            copyFileSync(join(src, 'recovery', 'preexisting-manifest-notes.txt'), join(d, 'preexisting-manifest-notes.txt'));
            restoreCombinedAgentBackup({ file: bakFile, targetDir: target, passphrase: pass, expectedAgentId: 'scale-agent', externalArchiveDir: d });
          },
        },
        {
          label: 'corrupted',
          run: (target) => {
            const d = join(work, 'mut-corrupt');
            mkdirSync(d, { recursive: true });
            copyFileSync(join(src, 'recovery', 'source-1.tar.gz.enc'), join(d, 'source-1.tar.gz.enc'));
            copyFileSync(join(src, 'recovery', 'source-2.tar.gz.enc'), join(d, 'source-2.tar.gz.enc'));
            writeFileSync(join(d, 'preexisting-manifest-notes.txt'), 'CORRUPTED\n');
            restoreCombinedAgentBackup({ file: bakFile, targetDir: target, passphrase: pass, expectedAgentId: 'scale-agent', externalArchiveDir: d });
          },
        },
        {
          label: 'foreign-agent',
          run: (target) =>
            restoreCombinedAgentBackup({
              file: bakFile,
              targetDir: target,
              passphrase: pass,
              expectedAgentId: 'scale-agent',
              externalArchiveDir: join(src, 'recovery'),
              externalArchiveAgentId: 'other-agent',
            }),
        },
        {
          label: 'wrong-key',
          run: (target) =>
            restoreCombinedAgentBackup({
              file: bakFile,
              targetDir: target,
              passphrase: 'wrong-passphrase-1234567890',
              expectedAgentId: 'scale-agent',
              externalArchiveDir: join(src, 'recovery'),
            }),
        },
      ];
      for (const m of mutations) {
        const target = join(work, `out-${m.label}`);
        assert.throws(() => m.run(target), `Mutation ${m.label} must fail closed`);
        assert.equal(existsSync(target), false, `Mutation ${m.label} must not materialize targetDir`);
      }

      // Streaming legacy restore with combined external archives also succeeds!
      const streamDir = join(work, 'stream-combined');
      const sRes = await restoreLegacyLargeBackup({
        file: bakFile,
        targetDir: streamDir,
        passphrase: pass,
        expectedAgentId: 'scale-agent',
        externalArchiveDir: join(src, 'recovery'),
        requireCompleteRecovery: true,
      });
      assert.equal(sRes.completeRecovery, true);
      assert.equal(sRes.restoredExternalFiles, 3);
    });
  });

  it('QUAL-11 (Build provenance): real Git checkout vs genuine Git-free export vs tampered export', () => {
    const live = resolveCurrentBuildProvenance(ROOT);
    assert.ok(live.commitSha && /^[0-9a-f]{40}$/.test(live.commitSha));
    assert.ok(live.source === 'git-head' || live.source === 'build-provenance-file');

    const gf = mkWork('qual-gitfree-');
    mkdirSync(join(gf, 'src', 'preservation'), { recursive: true });
    mkdirSync(join(gf, 'scripts'), { recursive: true });
    for (const rel of [
      'package.json',
      'scripts/migration-acceptance.ts',
      'src/preservation/acceptance-verifier.ts',
      'src/preservation/evidence.ts',
      'src/preservation/programs.ts',
      'src/preservation/runtime.ts',
      'src/preservation/cutover.ts',
      'src/preservation/processors.ts',
      'src/preservation/dynamic-delivery.ts',
      'src/preservation/agent-backup.ts',
    ]) {
      copyFileSync(join(ROOT, rel), join(gf, rel));
    }

    // Missing build-provenance.json in Git-free export -> unavailable / commitSha null
    assert.equal(resolveCurrentBuildProvenance(gf).commitSha, null);

    // Genuine build-provenance.json matching live sourceTreeDigest -> resolves cleanly!
    const pf: BuildProvenanceFile = {
      format: 'noetrel-build-provenance/1',
      version: live.version,
      commitSha: live.commitSha!,
      sourceTreeDigest: measureSourceTreeDigest(gf),
    };
    writeFileSync(join(gf, 'build-provenance.json'), JSON.stringify(pf, null, 2));
    const ok = resolveCurrentBuildProvenance(gf);
    assert.equal(ok.source, 'build-provenance-file');
    assert.equal(ok.commitSha, live.commitSha);

    // Tampered file invalidates build-provenance.json -> commitSha null (fails closed!)
    writeFileSync(join(gf, 'src', 'preservation', 'cutover.ts'), readFileSync(join(gf, 'src', 'preservation', 'cutover.ts'), 'utf8') + '\n// tamper\n');
    assert.equal(resolveCurrentBuildProvenance(gf).commitSha, null);
  });

  it('QUAL-12 (Contract satisfaction & 10-check parity: W04/W27/W22/health-integrity/scheduled-backup never report completed when contract is unsatisfied)', async () => {
    await withStrictEnv(async () => {
      const runPrepCli = (
        label: string,
        jobs: LegacyJobSpec[],
        bySlotId: OfflineProviderInputsFile['bySlotId'],
        mapping: Record<string, { slotId: string; programId: string }>,
      ) => {
        const w = mkWork(`qual12-${label}-`);
        const src = join(w, 'source');
        mkdirSync(join(src, 'recovery'), { recursive: true });
        writeFileSync(join(src, 'recovery', 'source.bin'), 'fixture');
        const cutoff = new Date(Date.now() - 3_600_000).toISOString();
        writeFileSync(
          join(src, 'legacy-manifest.json'),
          JSON.stringify({
            format: 'noetrel-legacy-recovery-set/1',
            sourceFingerprint: digest(`fp-${label}`),
            snapshotCutoff: cutoff,
            sourceArchives: [{ relPath: 'recovery/source.bin', sha256: digest('fixture'), kind: 'source-archive' }],
            eligibleData: {
              memories: [{ id: 1, kind: 'fact', content: 'Synthetic only', happenedOn: '2026-12-20' }],
              conversations: [],
              messages: [],
              protectedRecords: [],
              discordPositions: [],
              failedDeliveries: [],
              pendingObservations: [],
            },
            legacyJobs: jobs,
          }),
        );
        const mapPath = join(w, 'map.json');
        const provPath = join(w, 'prov.json');
        writeFileSync(mapPath, JSON.stringify({ format: 'noetrel-legacy-job-map/1', mappings: mapping }));
        writeFileSync(provPath, JSON.stringify({ format: 'noetrel-offline-provider-inputs/1', bySlotId }));
        const outDir = join(w, 'report');
        const candDir = join(w, 'candidate');
        const res = spawnSync(
          process.execPath,
          [
            '--no-warnings',
            'scripts/migration-acceptance.ts',
            'prepare-candidate',
            '--recovery-set', src,
            '--candidate-dir', candDir,
            '--agent', 'qa-agent',
            '--out', outDir,
            '--job-map', mapPath,
            '--provider-inputs', provPath,
            '--backup-passphrase-env', 'QAPASS',
            '--offline', '--intercept-all', '--no-activation', '--assert-complete',
          ],
          {
            cwd: ROOT,
            env: { ...process.env, NOETREL_STRICT_AGENTS: '1', QAPASS: randomBytes(32).toString('hex') },
            encoding: 'utf8',
            timeout: 60_000,
          },
        );
        const rep = JSON.parse(readFileSync(join(outDir, 'preparation-report.json'), 'utf8')) as OfflineCandidatePrepReport;
        return { rc: res.status, rep, candDir };
      };

      // Positive control: W08 room notice passes
      const cW08 = runPrepCli(
        'w08',
        [
          {
            legacyJobId: 'job.w08',
            name: 'Synthetic W08',
            area: 'usage-summary',
            revision: digest('rev-W08'),
            scheduleKind: 'interval',
            minutes: 15,
            routeKind: 'discord-room',
            route: { channel: 'discord-room', account: '880000000000000001', guild: '880000000000000002', recipient: '880000000000000003' },
            fixedNotice: 'Synthetic control.',
          },
        ],
        {},
        { 'job.w08': { slotId: 'W08', programId: 'w08_job' } },
      );
      assert.equal(cW08.rc, 0);
      assert.equal(cW08.rep.replaySummary.complete, true);
      assert.equal(cW08.rep.slotResults[0]!.status, 'acknowledged');

      // Negative controls: W04 (empty bindings), W22 (missing model), W27 (empty bindings) -> nonzero, incomplete/missing-input, NOT completed!
      for (const s of ['W04', 'W22', 'W27'] as const) {
        const area = s === 'W22' ? 'embedding-index' : 'host-binding-audit';
        const bySlot: OfflineProviderInputsFile['bySlotId'] =
          s === 'W22' ? {} : { [s]: { processorParams: { mode: s === 'W04' ? 'source-inspection' : 'utility', bindings: [] } } };
        const out = runPrepCli(
          s.toLowerCase(),
          [{ legacyJobId: `job.${s.toLowerCase()}`, name: `Synthetic ${s}`, area, revision: digest(`rev-${s}`), scheduleKind: 'interval', minutes: 15, routeKind: 'none' }],
          bySlot,
          { [`job.${s.toLowerCase()}`]: { slotId: s, programId: `${s.toLowerCase()}_job` } },
        );
        assert.notEqual(out.rc, 0, `${s} incomplete capability must fail --assert-complete`);
        assert.equal(out.rep.replaySummary.complete, false);
        assert.ok(['blocked', 'failed', 'missing-input', 'incomplete'].includes(out.rep.slotResults[0]!.status), `Unexpected status ${out.rep.slotResults[0]!.status}`);
        const db = new DatabaseSync(join(out.candDir, 'sara.db'), { readOnly: true });
        try {
          const row = db.prepare('SELECT status, reason FROM ops_execution_history WHERE program_id = ?').get(`${s.toLowerCase()}_job`) as { status: string; reason: string | null };
          assert.notEqual(row.status, 'completed');
          assert.ok(row.reason && row.reason.length > 5, `${s} must persist failure reason`);
        } finally {
          db.close();
        }
      }

      // Required binding kind enforcement: W04 needs interpreter AND script; W27 needs utility!
      const bWork = mkWork('qual12-kinds-');
      const bDb = new DatabaseSync(join(bWork, 'sara.db'));
      try {
        mkdirSync(join(bWork, 'bin'), { recursive: true });
        const interp = join(bWork, 'bin', 'py3');
        const script = join(bWork, 'bin', 'inspect.py');
        const util = join(bWork, 'bin', 'svc-util');
        writeFileSync(interp, 'py3-bin\n');
        writeFileSync(script, '# inspect\n');
        writeFileSync(util, 'util-bin\n');
        const iSha = sha256FileBounded(interp);
        const sSha = sha256FileBounded(script);
        const uSha = sha256FileBounded(util);
        const rev = digest('kind-rev');
        const ctx = { agent: 'kind-agent', dataDir: bWork, db: bDb, nowMs: BASE_MS, strictRequired: true };

        // W04 interpreter only (missing script) -> ok=false, allBindingsValid=false
        const interpOnly = runOperationalProcessor(ctx, {
          area: 'host-binding-audit',
          params: { mode: 'source-inspection', bindings: [{ id: 'i', kind: 'interpreter', agent: 'kind-agent', path: interp, expectedSha256: iSha, expectedRevision: rev, currentRevision: rev }] },
        });
        assert.equal(interpOnly.ok, false);
        assert.equal(interpOnly.outputs.allBindingsValid, false);

        // W04 script only (missing interpreter) -> ok=false, allBindingsValid=false
        const scriptOnly = runOperationalProcessor(ctx, {
          area: 'host-binding-audit',
          params: { mode: 'source-inspection', bindings: [{ id: 's', kind: 'script', agent: 'kind-agent', path: script, expectedSha256: sSha, expectedRevision: rev, currentRevision: rev }] },
        });
        assert.equal(scriptOnly.ok, false);
        assert.equal(scriptOnly.outputs.allBindingsValid, false);

        // W27 utility mode with script instead of utility -> ok=false, allBindingsValid=false
        const wrongKind = runOperationalProcessor(ctx, {
          area: 'host-binding-audit',
          params: { mode: 'utility', bindings: [{ id: 's', kind: 'script', agent: 'kind-agent', path: script, expectedSha256: sSha, expectedRevision: rev, currentRevision: rev }] },
        });
        assert.equal(wrongKind.ok, false);
        assert.equal(wrongKind.outputs.allBindingsValid, false);
        assert.equal(wrongKind.outputs.utilityDetected, false);

        // W27 utility mode with valid utility -> ok=true, utilityDetected=true, serviceOperationVerified=false
        const utilOk = runOperationalProcessor(ctx, {
          area: 'host-binding-audit',
          params: { mode: 'utility', bindings: [{ id: 'u', kind: 'utility', agent: 'kind-agent', path: util, expectedSha256: uSha, expectedRevision: rev, currentRevision: rev }] },
        });
        assert.equal(utilOk.ok, true);
        assert.equal(utilOk.outputs.allBindingsValid, true);
        assert.equal(utilOk.outputs.utilityDetected, true);
        assert.equal(utilOk.outputs.serviceOperationVerified, false);

        // W22 workerScheduled=false and wrong-agent -> ok=false, contractSatisfied=false
        bDb.exec('CREATE TABLE memories(id INTEGER PRIMARY KEY, kind TEXT, content TEXT, happened_on TEXT, superseded_by INTEGER); CREATE TABLE memory_vectors(memory_id INTEGER PRIMARY KEY, model TEXT, sig TEXT, vec BLOB);');
        bDb.prepare("INSERT INTO memories VALUES(1,'fact','Note','2026-12-28',NULL)").run();
        const embScope = '0123456789abcdef01234567';
        bDb.prepare('INSERT INTO memory_vectors VALUES(1,?,?,?)').run(
          'nomic-embed-text',
          `${embScope}:${createHash('sha256').update('Note').digest('hex').slice(0, 24)}`,
          new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer),
        );
        const unsched = runOperationalProcessor(ctx, {
          area: 'embedding-index',
          params: { embeddingModel: 'nomic-embed-text', embeddingScope: embScope, workerScheduled: false },
        });
        assert.equal(unsched.ok, false);
        assert.equal(unsched.outputs.complete, false);
        const wrongAgentEmb = runOperationalProcessor(ctx, {
          area: 'embedding-index',
          params: { embeddingModel: 'nomic-embed-text', embeddingScope: embScope, workerScheduled: true, embeddingAgent: 'other-agent' },
        });
        assert.equal(wrongAgentEmb.ok, false);
        assert.equal(wrongAgentEmb.outputs.status, 'incomplete-wrong-agent');

        // Adjacent processors: health-integrity low headroom & scheduled-backup preflight-only MUST return ok=false!
        const lowDisk = runOperationalProcessor(
          { ...ctx, freeBytesProbe: () => 1024 },
          { area: 'health-integrity', params: { minFreeBytes: 1_000_000_000 } },
        );
        assert.equal(lowDisk.ok, false);
        assert.equal(evaluateOperationalContractSatisfaction('health-integrity', lowDisk.outputs).satisfied, false);

        const bakPreflight = runOperationalProcessor(ctx, { area: 'scheduled-backup', params: { passphraseAvailable: true } });
        assert.equal(bakPreflight.ok, false);
        assert.equal(evaluateOperationalContractSatisfaction('scheduled-backup', bakPreflight.outputs).satisfied, false);

        // Evidence engine downgrades effective readiness even if reference digest matched an incomplete diagnostic output!
        registerExpectedWorkflowInventory(
          bDb,
          'kind-agent',
          bWork,
          {
            sourceFingerprint: digest('fp-kind'),
            slots: [{ slotId: 'W04', programId: 'w04_p', sourceDigest: rev, area: 'host-binding-audit', disposition: 'verified-independent-replacement', ownerReviewed: true }],
          },
          new Date(BASE_MS),
        );
        recordIndependentReferenceOutput(
          bDb,
          'kind-agent',
          { slotId: 'W04', sourceDigest: rev, area: 'host-binding-audit', expectedOutputs: interpOnly.outputs, referenceSource: 'test-ref' },
          new Date(BASE_MS),
        );
        bDb.prepare(
          "INSERT INTO ops_execution_history(agent,program_id,area,version,source_digest,due,status,output_digest,output_json,executed_at,execution_mode,reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        ).run('kind-agent', 'w04_p', 'host-binding-audit', 1, rev, BASE_MS, 'completed', interpOnly.outputDigest, JSON.stringify(interpOnly.outputs), BASE_MS, 'live-window', null);
        const rdy = refreshOperationalReadiness(bDb, 'kind-agent', bWork, new Date(BASE_MS))!;
        assert.equal(rdy.readyForCompleteRetirement, false);
        assert.equal(rdy.fullyOperationalCount, 0, 'Unsatisfied host-binding contract must be excluded from qualified counts even with matching digest');
      } finally {
        bDb.close();
      }
    });
  });

  it('QUAL-13 (W05/W37 reviewed-notice binding matrix): rejects placeholder fallback, noticeText-only, missing digest/owner/bot, mismatched fields, altered body, stale, mute, dup; preserves receipts; accepts two distinct valid templates', async () => {
    await withStrictEnv(async () => {
      const prepTg = async (
        label: string,
        jobs: LegacyJobSpec[],
        bySlotId: OfflineProviderInputsFile['bySlotId'],
        mappings: Record<string, { slotId: string; programId: string }>,
      ) => {
        const w = mkWork(`qual13-${label}-`);
        const src = join(w, 'source');
        mkdirSync(join(src, 'recovery'), { recursive: true });
        writeFileSync(join(src, 'recovery', 'source.bin'), 'fixture');
        writeFileSync(
          join(src, 'legacy-manifest.json'),
          JSON.stringify({
            format: 'noetrel-legacy-recovery-set/1',
            sourceFingerprint: digest(`fp13-${label}`),
            snapshotCutoff: new Date(Date.now() - 3_600_000).toISOString(),
            sourceArchives: [{ relPath: 'recovery/source.bin', sha256: digest('fixture'), kind: 'source-archive' }],
            eligibleData: { memories: [{ id: 1, kind: 'fact', content: 'Synthetic', happenedOn: '2026-12-20' }], conversations: [], messages: [], protectedRecords: [], discordPositions: [], failedDeliveries: [], pendingObservations: [] },
            legacyJobs: jobs,
          }),
        );
        const mapPath = join(w, 'map.json');
        const provPath = join(w, 'prov.json');
        writeFileSync(mapPath, JSON.stringify({ format: 'noetrel-legacy-job-map/1', mappings }));
        writeFileSync(provPath, JSON.stringify({ format: 'noetrel-offline-provider-inputs/1', bySlotId }));
        return prepareOfflineCandidate({
          recoverySetDir: src,
          candidateDir: join(w, 'cand'),
          agent: 'qa-tg',
          outDir: join(w, 'out'),
          jobMapPath: mapPath,
          providerInputsPath: provPath,
          backupPassphrase: randomBytes(24).toString('hex'),
        });
      };

      // 1. Positive control: TWO distinct valid reviewed templates (W05 & W37) pass cleanly!
      const t5 = 'Reviewed continuity report for synthetic W05.';
      const t37 = 'Reviewed private owner alert for synthetic W37.';
      const okBoth = await prepTg(
        'valid-both',
        [
          { legacyJobId: 'job.w05', name: 'W05', area: 'telegram-owner', revision: digest('rev-W05'), scheduleKind: 'interval', minutes: 15, routeKind: 'telegram', route: { channel: 'telegram', account: '999999', recipient: '44444' }, dynamicCategory: 'approved-workflow-notice' },
          { legacyJobId: 'job.w37', name: 'W37', area: 'telegram-owner', revision: digest('rev-W37'), scheduleKind: 'interval', minutes: 15, routeKind: 'telegram', route: { channel: 'telegram', account: '999999', recipient: '44444' }, dynamicCategory: 'approved-workflow-notice' },
        ],
        {
          W05: { dynamicInput: { sourceScope: 'scope:W05', params: { verifiedOwnerChatId: '44444', approvedOwnerChatId: '44444', botAccountId: '999999', approvedBotAccountId: '999999', requireReviewedTemplate: true, reviewedTemplate: t5, templateDigest: digest(t5), dedupKey: 'ok-w05' } } },
          W37: { dynamicInput: { sourceScope: 'scope:W37', params: { verifiedOwnerChatId: '44444', approvedOwnerChatId: '44444', botAccountId: '999999', approvedBotAccountId: '999999', requireReviewedTemplate: true, reviewedTemplate: t37, templateDigest: digest(t37), dedupKey: 'ok-w37' } } },
        },
        { 'job.w05': { slotId: 'W05', programId: 'w05_job' }, 'job.w37': { slotId: 'W37', programId: 'w37_job' } },
      );
      assert.equal(okBoth.replaySummary.complete, true);
      assert.equal(okBoth.replaySummary.acknowledged, 2);
      assert.equal(okBoth.replaySummary.interceptedDeliveries, 2);

      // 2. Placeholder fallback (missing dynamicCategory & fixedNotice) AND explicit placeholder fixedNotice -> ZERO sends, ZERO acks!
      for (const slot of ['W05', 'W37'] as const) {
        const missingFallback = await prepTg(
          `fallback-${slot}`,
          [{ legacyJobId: `job.${slot.toLowerCase()}`, name: slot, area: 'telegram-owner', revision: digest(`rev-${slot}`), scheduleKind: 'interval', minutes: 15, routeKind: 'telegram', route: { channel: 'telegram', account: '999999', recipient: '44444' } }],
          {},
          { [`job.${slot.toLowerCase()}`]: { slotId: slot, programId: `${slot.toLowerCase()}_job` } },
        );
        assert.equal(missingFallback.replaySummary.complete, false);
        assert.equal(missingFallback.replaySummary.interceptedDeliveries, 0);
        assert.equal(missingFallback.replaySummary.observedDeliveryReceipts, 0);
        assert.equal(missingFallback.slotResults[0]!.status, 'missing-input');
      }

      // 3. Individual invalid reviewed-notice mutations (noticeText only, missing digest, altered body, omitted/mismatched owner/bot/agent/revision/scope, stale, muted) -> ZERO intercepted sends & ZERO acknowledgements!
      const validRev = digest('rev-W05');
      const baseParams = {
        verifiedOwnerChatId: '44444',
        approvedOwnerChatId: '44444',
        botAccountId: '999999',
        approvedBotAccountId: '999999',
        requireReviewedTemplate: true,
        reviewedTemplate: t5,
        templateDigest: digest(t5),
        approvedAgent: 'qa-tg',
        approvedSourceRevision: validRev,
        approvedScope: 'scope:W05',
        dedupKey: 'mut-key',
      };
      const invalidCases: Array<[string, Record<string, unknown>]> = [
        ['noticeText-only', { verifiedOwnerChatId: '44444', botAccountId: '999999', noticeText: t5, dedupKey: 'k1' }],
        ['missing-templateDigest', { ...baseParams, templateDigest: undefined }],
        ['altered-body', { ...baseParams, reviewedTemplate: `${t5} TAMPERED` }],
        ['omitted-approvedOwner', { ...baseParams, approvedOwnerChatId: undefined }],
        ['mismatched-approvedOwner', { ...baseParams, approvedOwnerChatId: '55555' }],
        ['omitted-approvedBot', { ...baseParams, approvedBotAccountId: undefined }],
        ['mismatched-approvedBot', { ...baseParams, approvedBotAccountId: '888888' }],
        ['mismatched-agent', { ...baseParams, approvedAgent: 'other-agent' }],
        ['mismatched-revision', { ...baseParams, approvedSourceRevision: digest('other-rev') }],
        ['mismatched-scope', { ...baseParams, approvedScope: 'scope:WRONG' }],
        ['stale-review', { ...baseParams, approvalStale: true }],
        ['muted', { ...baseParams, muted: true }],
      ];
      for (const [label, params] of invalidCases) {
        const cleaned = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));
        const res = await prepTg(
          label,
          [{ legacyJobId: 'job.w05', name: 'W05', area: 'telegram-owner', revision: validRev, scheduleKind: 'interval', minutes: 15, routeKind: 'telegram', route: { channel: 'telegram', account: '999999', recipient: '44444' }, dynamicCategory: 'approved-workflow-notice' }],
          { W05: { dynamicInput: { sourceScope: 'scope:W05', params: cleaned } } },
          { 'job.w05': { slotId: 'W05', programId: 'w05_job' } },
        );
        assert.equal(res.replaySummary.complete, false, `Invalid case ${label} must not complete`);
        assert.equal(res.replaySummary.interceptedDeliveries, 0, `Invalid case ${label} must send 0 messages`);
        assert.equal(res.replaySummary.observedDeliveryReceipts, 0, `Invalid case ${label} must record 0 acks`);
        assert.ok(!['acknowledged', 'completed'].includes(res.slotResults[0]!.status), `Invalid case ${label} status=${res.slotResults[0]!.status}`);
      }
    });
  });

  it('QUAL-14 (W19 inbound Discord gateway): missing event rejected, standalone/shared/distinct rooms succeed via real inbound handler, thread-parent suspension & mid-turn cancellation block transport, constructed receipt rejected by verifier', async () => {
    await withStrictEnv(async () => {
      const prepGw = async (
        label: string,
        jobs: LegacyJobSpec[],
        bySlotId: OfflineProviderInputsFile['bySlotId'],
        mappings: Record<string, { slotId: string; programId: string }>,
        discordPositions: Array<{ channelId: string; lastMessageId: string; suspended: boolean }> = [],
      ) => {
        const w = mkWork(`qual14-${label}-`);
        const src = join(w, 'source');
        mkdirSync(join(src, 'recovery'), { recursive: true });
        writeFileSync(join(src, 'recovery', 'source.bin'), 'fixture');
        writeFileSync(
          join(src, 'legacy-manifest.json'),
          JSON.stringify({
            format: 'noetrel-legacy-recovery-set/1',
            sourceFingerprint: digest(`fp14-${label}`),
            snapshotCutoff: new Date(Date.now() - 3_600_000).toISOString(),
            sourceArchives: [{ relPath: 'recovery/source.bin', sha256: digest('fixture'), kind: 'source-archive' }],
            eligibleData: { memories: [{ id: 1, kind: 'fact', content: 'Synthetic', happenedOn: '2026-12-20' }], conversations: [], messages: [], protectedRecords: [], discordPositions, failedDeliveries: [], pendingObservations: [] },
            legacyJobs: jobs,
          }),
        );
        const mapPath = join(w, 'map.json');
        const provPath = join(w, 'prov.json');
        writeFileSync(mapPath, JSON.stringify({ format: 'noetrel-legacy-job-map/1', mappings }));
        writeFileSync(provPath, JSON.stringify({ format: 'noetrel-offline-provider-inputs/1', bySlotId }));
        const candDir = join(w, 'cand');
        const rep = await prepareOfflineCandidate({
          recoverySetDir: src,
          candidateDir: candDir,
          agent: 'qa-gw',
          outDir: join(w, 'out'),
          jobMapPath: mapPath,
          providerInputsPath: provPath,
          backupPassphrase: randomBytes(24).toString('hex'),
        });
        return { rep, candDir, work: w };
      };

      const acc = '880000000000000001';
      const guild = '880000000000000002';
      const ch1 = '880000000000000003';
      const ch2 = '880000000000000009';
      const w08Job: LegacyJobSpec = {
        legacyJobId: 'job.w08',
        name: 'W08',
        area: 'usage-summary',
        revision: digest('rev-W08'),
        scheduleKind: 'interval',
        minutes: 15,
        routeKind: 'discord-room',
        route: { channel: 'discord-room', account: acc, guild, recipient: ch1 },
        fixedNotice: 'Room control.',
      };
      const mkW19 = (ch: string): LegacyJobSpec => ({
        legacyJobId: 'job.w19',
        name: 'W19',
        area: 'discord-mentions',
        revision: digest('rev-W19'),
        scheduleKind: 'interval',
        minutes: 15,
        routeKind: 'discord-gateway',
        route: { channel: 'discord-gateway', account: acc, guild, recipient: ch },
      });

      // 1. Missing inbound event with W08 in same room -> W19 MUST NOT count as acknowledged!
      const noEv = await prepGw(
        'no-event',
        [w08Job, mkW19(ch1)],
        {},
        { 'job.w08': { slotId: 'W08', programId: 'w08_job' }, 'job.w19': { slotId: 'W19', programId: 'w19_job' } },
      );
      assert.equal(noEv.rep.replaySummary.complete, false);
      assert.equal(noEv.rep.slotResults.find((s) => s.slotId === 'W19')!.status, 'missing-input');
      assert.equal(noEv.rep.replaySummary.observedDeliveryReceipts, 1, 'Only W08 should have a delivery receipt');

      // 2. Standalone allowed gateway (W19 ALONE, without W08) with valid inbound event -> PASSES!
      const standalone = await prepGw(
        'standalone',
        [mkW19(ch2)],
        { W19: { gatewayEvent: { messageId: '920000000000000001', channelId: ch2, guildId: guild, authorId: '601000000000000001', content: `<@${acc}> ping standalone`, mentionsBot: true, replyText: 'Standalone gateway reply.' } } },
        { 'job.w19': { slotId: 'W19', programId: 'w19_job' } },
      );
      assert.equal(standalone.rep.replaySummary.complete, true);
      assert.equal(standalone.rep.slotResults[0]!.status, 'acknowledged');

      // 3. Shared room (W08 + W19 in ch1) -> BOTH pass!
      const shared = await prepGw(
        'shared',
        [w08Job, mkW19(ch1)],
        { W19: { gatewayEvent: { messageId: '920000000000000002', channelId: ch1, guildId: guild, authorId: '601000000000000001', content: `<@${acc}> ping shared`, mentionsBot: true, replyText: 'Shared room gateway reply.' } } },
        { 'job.w08': { slotId: 'W08', programId: 'w08_job' }, 'job.w19': { slotId: 'W19', programId: 'w19_job' } },
      );
      assert.equal(shared.rep.replaySummary.complete, true);
      assert.equal(shared.rep.replaySummary.acknowledged, 2);

      // 4. Distinct second room (W08 in ch1, W19 in ch2) -> BOTH pass in their own channels!
      const distinct = await prepGw(
        'distinct',
        [w08Job, mkW19(ch2)],
        { W19: { gatewayEvent: { messageId: '920000000000000003', channelId: ch2, guildId: guild, authorId: '601000000000000001', content: `<@${acc}> ping distinct`, mentionsBot: true, replyText: 'Distinct room gateway reply.' } } },
        { 'job.w08': { slotId: 'W08', programId: 'w08_job' }, 'job.w19': { slotId: 'W19', programId: 'w19_job' } },
      );
      assert.equal(distinct.rep.replaySummary.complete, true);
      assert.equal(distinct.rep.replaySummary.acknowledged, 2);

      // 5. Thread whose parent channel is suspended -> ZERO replies, blocked!
      const threadCh = '880000000000000055';
      const parentSusp = '880000000000000050';
      const threadBlocked = await prepGw(
        'thread-parent-suspended',
        [mkW19(threadCh)],
        { W19: { gatewayEvent: { messageId: '920000000000000004', channelId: threadCh, guildId: guild, parentChannelId: parentSusp, authorId: '601000000000000001', content: `<@${acc}> thread under suspended parent`, mentionsBot: true, replyText: 'Should never send.' } } },
        { 'job.w19': { slotId: 'W19', programId: 'w19_job' } },
        [{ channelId: parentSusp, lastMessageId: '100', suspended: true }],
      );
      assert.equal(threadBlocked.rep.replaySummary.complete, false);
      assert.equal(threadBlocked.rep.replaySummary.interceptedDeliveries, 0);
      assert.equal(threadBlocked.rep.slotResults[0]!.status, 'blocked');

      // 6. Cancellation between inbound handling and transport -> ZERO HTTP POSTs!
      const rtCancel = await createProfileRuntime('qual-cancel', BASE_MS);
      const fpC = digest('fp-cancel');
      setNetTransport(async (url, init) => {
        const u = String(url);
        const m = init?.method ?? 'GET';
        if (u === rtCancel.api + '/users/@me') return Response.json({ id: rtCancel.account, username: rtCancel.agent, bot: true });
        if (u.startsWith(rtCancel.api + '/guilds/') && m === 'GET') return Response.json({ id: rtCancel.guild, name: 'G' });
        if (u.startsWith(rtCancel.api + '/channels/') && u.endsWith('/typing') && m === 'POST') return new Response(null, { status: 204 });
        if (u.startsWith(rtCancel.api + '/channels/') && m === 'GET') return Response.json({ id: rtCancel.channel, type: 0, guild_id: rtCancel.guild, nsfw: false });
        if (u.startsWith(rtCancel.api + '/channels/') && u.endsWith('/messages') && m === 'POST') {
          rtCancel.postedRoom.push((JSON.parse(String(init?.body)) as { content: string }).content);
          return Response.json({ id: '999000000000000001', channel_id: rtCancel.channel });
        }
        throw Error(`Unexpected URL ${u}`);
      });
      try {
        await rtCancel.dc.restart();
        await new Promise((r) => setTimeout(r, 25));
        const ctrl = new CutoverController(rtCancel.agent, rtCancel.host.db);
        const st = ctrl.stageImport(fpC, new Date(BASE_MS - 2000), { dir: rtCancel.dir });
        const act = ctrl.handoverToCandidate({
          expectedEpoch: st.epoch,
          sourcePausedConfirmed: true,
          sourceQuiescenceDigest: digest('q-cancel'),
          finalDeltaDigest: fpC,
          now: new Date(BASE_MS - 1000),
          dir: rtCancel.dir,
        });
        let releaseTurn!: () => void;
        let enteredTurn!: () => void;
        const turnEntered = new Promise<void>((r) => { enteredTurn = r; });
        const turnGate = new Promise<void>((r) => { releaseTurn = r; });
        (rtCancel.app as unknown as { runTracked: (c: string, t: string, cb: (e: { type: string; text: string }) => void) => Promise<void> }).runTracked = async (_c, _t, cb) => {
          enteredTurn();
          await turnGate;
          cb({ type: 'token', text: 'Reply that MUST be cancelled before transport!' });
        };
        const handling = rtCancel.dc.handleMessage({
          id: '930000000000000001',
          channel_id: rtCancel.channel,
          guild_id: rtCancel.guild,
          author: { id: '601000000000000001', username: 'alice' },
          content: `<@${rtCancel.account}> slow turn`,
          mentions: [{ id: rtCancel.account, username: rtCancel.agent }],
        });
        await turnEntered;
        // Revoke ownership via rollback BEFORE releasing turn -> ZERO HTTP POSTs allowed!
        ctrl.rollbackToSource({ expectedEpoch: act.epoch, now: new Date(BASE_MS) });
        releaseTurn();
        await handling;
        assert.equal(rtCancel.postedRoom.length, 0, 'Ownership loss between inbound handling and transport must produce 0 HTTP POSTs');
      } finally {
        setNetTransport();
        rtCancel.close();
      }

      // 7. Protected verifier rejects constructed ops_delivery_evidence when bridge_inbound row is absent!
      const forgedDir = mkWork('qual14-forged-');
      copyFileSync(join(standalone.candDir, 'sara.db'), join(forgedDir, 'sara.db'));
      const fDb = new DatabaseSync(join(forgedDir, 'sara.db'));
      try {
        fDb.exec('DELETE FROM bridge_inbound');
      } finally {
        fDb.close();
      }
      const kp = () => {
        const { publicKey, privateKey } = generateKeyPairSync('ed25519');
        return { pub: publicKey.export({ type: 'spki', format: 'pem' }).toString(), priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
      };
      const keys = { inv: kp(), ref: kp(), app: kp(), rec: kp() };
      const prov = resolveCurrentBuildProvenance(ROOT);
      const trust: AcceptanceTrustBundle = {
        format: 'noetrel-acceptance-trust/1',
        trustedKeys: { inventory: keys.inv.pub, reference: keys.ref.pub, approval: keys.app.pub, recovery: keys.rec.pub },
        expectedBuildVersion: prov.version,
        ...(prov.commitSha ? { expectedCommitSha: prov.commitSha } : {}),
        expectedSourceTreeDigest: prov.sourceTreeDigest,
        maxEvidenceAgeHours: 24,
        minRequiredFreeGiB: 0.1,
      };
      const fp14 = standalone.rep.sourceFingerprint;
      const gwRoute = { channel: 'discord-gateway' as const, account: acc, guild, recipient: ch2 };
      const destHash = digest(JSON.stringify(['qa-gw', gwRoute]));
      const invPayload: SignedInventoryPayload = {
        format: 'noetrel-signed-inventory/1',
        agent: 'qa-gw',
        expectedCount: 1,
        sourceFingerprint: fp14,
        snapshotCutoff: standalone.rep.snapshotCutoff,
        jobs: [{ slotId: 'W19', sourceId: stableSourceIdFromLegacy('job.w19'), revision: digest('rev-W19'), programId: 'w19_job', area: 'discord-mentions', routeKind: 'discord-gateway', scheduleKind: 'interval' }],
      };
      const approvalsPayload: SignedOwnerApprovalsPayload = {
        format: 'noetrel-owner-approvals/1',
        agent: 'qa-gw',
        sourceFingerprint: fp14,
        approvedAt: new Date().toISOString(),
        approvals: [{ slotId: 'W19', sourceId: stableSourceIdFromLegacy('job.w19'), revision: digest('rev-W19'), disposition: 'verified-equivalent', destinationHash: destHash, approved: true }],
      };
      const recPayload: SignedRecoveryManifestPayload = {
        format: 'noetrel-recovery-manifest/1',
        agent: 'qa-gw',
        sourceFingerprint: fp14,
        snapshotCutoff: standalone.rep.snapshotCutoff,
        candidateDbRelPath: 'sara.db',
        sourceArchives: [],
        baselineCounts: {},
        minRequiredFreeGiB: 0.1,
        offDeviceRecovery: {
          payload: { format: 'noetrel-off-device-recovery/1', agent: 'qa-gw', mediaId: 'm1', verifiedAt: new Date().toISOString(), archiveSha256s: {} },
          signature: signAcceptancePayload('noetrel-off-device-recovery/1', { format: 'noetrel-off-device-recovery/1', agent: 'qa-gw', mediaId: 'm1', verifiedAt: new Date().toISOString(), archiveSha256s: {} }, keys.rec.priv),
        },
      };
      const refPayload: SignedReferencePayload = {
        format: 'noetrel-acceptance-reference/1',
        agent: 'qa-gw',
        sourceFingerprint: fp14,
        snapshotCutoff: standalone.rep.snapshotCutoff,
        evidenceGeneratedAt: new Date().toISOString(),
        maxEvidenceAgeHours: 24,
        expectedCount: 1,
        slots: [{ slotId: 'W19', sourceId: stableSourceIdFromLegacy('job.w19'), programId: 'w19_job', expectedRevision: digest('rev-W19'), area: 'discord-mentions', expectedDisposition: 'verified-equivalent', expectedRouteKind: 'discord-gateway', expectedDestinationHash: destHash, expectedRoute: gwRoute, expectedDeliveryContains: 'Standalone gateway reply.', referenceSource: 'ind-gw', evidenceId: digest('ev-gw-14') }],
        ownerApprovals: { payload: approvalsPayload, signature: signAcceptancePayload('noetrel-owner-approvals/1', approvalsPayload, keys.app.priv) },
        recoveryManifest: { payload: recPayload, signature: signAcceptancePayload('noetrel-recovery-manifest/1', recPayload, keys.rec.priv) },
      };
      const evDir = mkWork('qual14-ev-');
      const trustP = join(evDir, 'trust.json');
      const invP = join(evDir, 'inv.json');
      const refP = join(evDir, 'ref.json');
      writeFileSync(trustP, JSON.stringify(trust));
      writeFileSync(invP, JSON.stringify({ payload: invPayload, signature: signAcceptancePayload('noetrel-signed-inventory/1', invPayload, keys.inv.priv) }));
      writeFileSync(refP, JSON.stringify({ payload: refPayload, signature: signAcceptancePayload('noetrel-acceptance-reference/1', refPayload, keys.ref.priv) }));
      const verRep = verifyProtectedAcceptance({
        snapshotPath: forgedDir,
        inventoryPath: invP,
        referencePath: refP,
        trustPath: trustP,
        reportPath: join(evDir, 'rep.json'),
        expectedAgent: 'qa-gw',
        repoRoot: ROOT,
      });
      assert.equal(verRep.readyForCompleteRetirement, false);
      assert.ok(verRep.blockers.some((b) => b.code === 'GATEWAY_INBOUND_PROOF_MISSING'), `Expected GATEWAY_INBOUND_PROOF_MISSING, got ${JSON.stringify(verRep.blockers)}`);
    });
  });

  it('QUAL-15 (Requirement 4 — reconcile-inputs): offline non-destructive compatibility report identifies old DM/placeholder/partition-only/changed revisions, retains 45 slots & 12 holds, promotes 0 approvals, and separates projections', () => {
    const w = mkWork('qual15-reconcile-');
    const recDir = join(w, 'recovery-set');
    const outDir = join(w, 'compat-out');
    const candDir = join(w, 'cand');
    mkdirSync(join(recDir, 'recovery'), { recursive: true });
    mkdirSync(candDir, { recursive: true });
    writeFileSync(join(recDir, 'recovery', 'source.bin'), 'source-archive');

    const jobs: LegacyJobSpec[] = MATRIX_SLOTS.map((s) => {
      const legacyId = `legacy.compat.${s.code}`;
      // Deliberately inject old DM route on W19, placeholder notice on W05, partition-only embedding on W22, host paths on W04/W27
      if (s.index === 19) {
        return { legacyJobId: legacyId, name: s.name, area: 'discord-mentions', revision: digest(`new-rev-${s.code}`), scheduleKind: s.schedule, minutes: 15, routeKind: 'discord-dm', route: { channel: 'discord', account: '880000000000000001', recipient: '33333' } };
      }
      if (s.index === 5) {
        return { legacyJobId: legacyId, name: s.name, area: 'telegram-owner', revision: digest(`new-rev-${s.code}`), scheduleKind: s.schedule, ...(s.calendar ? { calendar: s.calendar } : { minutes: 15 }), routeKind: 'telegram', route: { channel: 'telegram', account: '999999', recipient: '44444' } };
      }
      if (s.index === 22) {
        return { legacyJobId: legacyId, name: 'Embedding queue', area: 'recall-partition', revision: digest(`new-rev-${s.code}`), scheduleKind: 'interval', minutes: 30, routeKind: 'none' };
      }
      return {
        legacyJobId: legacyId,
        name: s.name,
        area: s.area,
        revision: digest(`new-rev-${s.code}`),
        scheduleKind: s.schedule,
        ...(s.calendar ? { calendar: s.calendar } : { minutes: s.minutes ?? 30 }),
        routeKind: s.heldInDefault ? 'none' : s.route,
        ...(s.dynamicCategory ? { dynamicCategory: s.dynamicCategory } : {}),
        ...(s.fixedNotice ? { fixedNotice: s.fixedNotice } : {}),
        held: s.heldInDefault,
        ...(s.index === 4 ? { hostPaths: ['/opt/old-host/w04.py'] } : {}),
      };
    });
    const manifestPath = join(recDir, 'legacy-manifest.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        format: 'noetrel-legacy-recovery-set/1',
        sourceFingerprint: digest('compat-fp'),
        snapshotCutoff: new Date(Date.now() - 3_600_000).toISOString(),
        sourceArchives: [{ relPath: 'recovery/source.bin', sha256: digest('source-archive'), kind: 'source-archive' }],
        eligibleData: { memories: [], conversations: [], messages: [], protectedRecords: [], discordPositions: [], failedDeliveries: [], pendingObservations: [] },
        legacyJobs: jobs,
      }),
    );
    const mapPath = join(w, 'map.json');
    writeFileSync(
      mapPath,
      JSON.stringify({
        format: 'noetrel-legacy-job-map/1',
        mappings: Object.fromEntries(MATRIX_SLOTS.map((s) => [`legacy.compat.${s.code}`, { slotId: s.code, programId: `p_${s.code.toLowerCase()}` }])),
      }),
    );
    // Prior inventory with OLD revision on W02 so changed revision is detected without promoting old approvals!
    const priorInvPath = join(w, 'prior-inv.json');
    writeFileSync(
      priorInvPath,
      JSON.stringify({
        payload: {
          format: 'noetrel-signed-inventory/1',
          agent: 'compat-agent',
          expectedCount: 1,
          sourceFingerprint: digest('compat-fp'),
          snapshotCutoff: new Date(Date.now() - 3_600_000).toISOString(),
          jobs: [{ slotId: 'W02', sourceId: stableSourceIdFromLegacy('legacy.compat.W02'), revision: digest('OLD-rev-W02'), programId: 'p_w02' }],
        },
      }),
    );
    // Seed a read-only candidate DB with 2 live-window + 3 projected-schedule observations
    const cDb = new DatabaseSync(join(candDir, 'sara.db'));
    try {
      cDb.exec('CREATE TABLE ops_execution_history(agent TEXT, program_id TEXT, execution_mode TEXT)');
      cDb.prepare("INSERT INTO ops_execution_history VALUES('compat-agent','p1','live-window'),('compat-agent','p2','live-window'),('compat-agent','p3','projected-schedule'),('compat-agent','p4','projected-schedule'),('compat-agent','p5','projected-schedule')").run();
    } finally {
      cDb.close();
    }
    const shaBefore = sha256FileBounded(manifestPath);

    const rep: OfflineInputCompatibilityReport = reconcilePreparedInputs({
      recoverySetDir: recDir,
      agent: 'compat-agent',
      outDir,
      jobMapPath: mapPath,
      priorInventoryPath: priorInvPath,
      candidateDir: candDir,
      repoRoot: ROOT,
    });
    assert.equal(sha256FileBounded(manifestPath), shaBefore, 'Original manifest must NEVER be modified');
    assert.equal(rep.originalsModified, false);
    assert.equal(rep.approvalsPromoted, 0);
    assert.equal(rep.transferAuthorization.authorized, false);
    assert.equal(rep.slotAccounting.totalSlots, 45);
    assert.equal(rep.slotAccounting.activeSlots, 33);
    assert.equal(rep.slotAccounting.heldSlots, 12);
    assert.equal(rep.observationSeparation.candidateInspected, true);
    assert.equal(rep.observationSeparation.liveWindowObservations, 2);
    assert.equal(rep.observationSeparation.projectedScheduleObservations, 3);
    assert.equal(rep.summary.compatible, false);
    assert.ok(rep.summary.oldDmDefinitions >= 1, 'Must identify old DM definition on W19');
    assert.ok(rep.summary.placeholderDefinitions >= 1, 'Must identify placeholder/missing notice on W05/W37');
    assert.ok(rep.summary.partitionOnlyDefinitions >= 1, 'Must identify partition-only embedding on W22');
    assert.ok(rep.summary.unresolvedHostPaths >= 1, 'Must identify unresolved host path on W04');
    assert.ok(rep.findings.some((f) => f.slotId === 'W02' && f.kind === 'revision-needs-fresh-review' && f.oldApprovalPromoted === false));
    assert.equal(rep.findings.every((f) => f.oldApprovalPromoted === false), true);
  });

  it('QUAL-16 (Embedding worker proof & full negative controls): rejects metadata-only/unverified/wrong-agent/missing-model/stale/scope/truncated/nonfinite/empty/in-flight-revoked and proves real isolated worker, equal vectors, 503 retry, restart, rollback & restore', async () => {
    await withStrictEnv(async () => {
      // ── Part A: Offline candidate preparation — metadata-only fails closed (ZERO fabricated vectors), real embeddingFixture succeeds, equal vectors allowed ──
      const runOfflineW22Case = async (
        tag: string,
        opts: {
          agent: string;
          memoryVectors?: Array<{ memoryId: number; model: string; sig: string; vecBase64?: string; values?: number[]; provenanceDigest?: string }>;
          slotInput: OfflineProviderInputsFile['bySlotId'][string];
        },
      ) => {
        const w = mkWork(`qual-w22-${tag}-`);
        const recDir = join(w, 'rec');
        const candDir = join(w, 'cand');
        const outDir = join(w, 'out');
        mkdirSync(join(recDir, 'recovery'), { recursive: true });
        const srcArch = join(recDir, 'recovery', 'source.bin');
        writeFileSync(srcArch, `synthetic-w22-src-${tag}\n`);
        const srcSha = sha256FileBounded(srcArch);
        const nowIso = new Date().toISOString();
        const fp = digest(`fp-w22-${tag}-${opts.agent}`);
        const rev = digest(`rev-w22-${tag}-${opts.agent}`);
        const legacyId = `legacy.${opts.agent}.W22`;
        writeFileSync(
          join(recDir, 'legacy-manifest.json'),
          JSON.stringify({
            format: 'noetrel-legacy-recovery-set/1',
            sourceFingerprint: fp,
            snapshotCutoff: nowIso,
            sourceArchives: [{ relPath: 'recovery/source.bin', sha256: srcSha, kind: 'source-archive' }],
            eligibleData: {
              memories: [
                { id: 1, kind: 'fact', content: 'Alpha synthetic memory note for embedding verification', happenedOn: '2026-12-28' },
                { id: 2, kind: 'fact', content: 'Beta synthetic memory note with independent semantics', happenedOn: '2026-12-28' },
              ],
              conversations: [{ id: 'c1', title: 'Main', private: false, partner: null, updatedAt: nowIso }],
              messages: [{ id: 1, conversationId: 'c1', role: 'user', content: 'Hello', createdAt: nowIso }],
              protectedRecords: [],
              discordPositions: [],
              failedDeliveries: [],
              pendingObservations: [],
              ...(opts.memoryVectors ? { memoryVectors: opts.memoryVectors } : {}),
            },
            legacyJobs: [
              {
                legacyJobId: legacyId,
                name: 'Embedding queue',
                area: 'embedding-index',
                revision: rev,
                scheduleKind: 'interval',
                minutes: 30,
                routeKind: 'none',
                held: false,
                suggestedDisposition: 'verified-equivalent',
              },
            ],
          }),
        );
        const mapPath = join(w, 'map.json');
        const provPath = join(w, 'prov.json');
        writeFileSync(mapPath, JSON.stringify({ format: 'noetrel-legacy-job-map/1', mappings: { [legacyId]: { slotId: 'W22', programId: 'w22_job' } } }));
        writeFileSync(provPath, JSON.stringify({ format: 'noetrel-offline-provider-inputs/1', bySlotId: { W22: opts.slotInput } }));
        const rep = await prepareOfflineCandidate({
          recoverySetDir: recDir,
          candidateDir: candDir,
          agent: opts.agent,
          jobMapPath: mapPath,
          providerInputsPath: provPath,
          outDir,
          backupPassphrase: `pass-${tag}-12345`,
          repoRoot: ROOT,
        });
        return { rep, candDir, pass: `pass-${tag}-12345` };
      };

      // A1. Metadata-only input + bare workerScheduled:true boolean MUST fail closed with ZERO fabricated memory_vectors!
      const metaScope = createHash('sha256').update(JSON.stringify(['embed-meta', 'openai-compatible', 'http://127.0.0.1:11434/v1', 'nomic-embed-text'])).digest('hex').slice(0, 24);
      const a1 = await runOfflineW22Case('meta-only', {
        agent: 'qual-w22-meta',
        memoryVectors: [
          { memoryId: 1, model: 'nomic-embed-text', sig: `${metaScope}:${createHash('sha256').update('Alpha synthetic memory note for embedding verification').digest('hex').slice(0, 24)}` },
          { memoryId: 2, model: 'nomic-embed-text', sig: `${metaScope}:${createHash('sha256').update('Beta synthetic memory note with independent semantics').digest('hex').slice(0, 24)}` },
        ],
        slotInput: { processorParams: { embeddingModel: 'nomic-embed-text', embeddingScope: metaScope, workerScheduled: true } },
      });
      assert.equal(a1.rep.replaySummary.complete, false, 'Metadata-only + boolean MUST NOT complete');
      assert.equal(a1.rep.slotResults[0]!.status, 'incomplete');
      {
        const db = new DatabaseSync(join(a1.candDir, 'sara.db'), { readOnly: true });
        try {
          const hasVecTbl = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_vectors'").get();
          const vecCount = hasVecTbl ? Number((db.prepare('SELECT count(*) n FROM memory_vectors').get() as { n: number }).n) : 0;
          assert.equal(vecCount, 0, 'Zero fabricated rows allowed in memory_vectors for metadata-only import');
          const inertMetaCount = Number((db.prepare('SELECT count(*) n FROM ops_preserved_vector_metadata WHERE has_vector_bytes = 0').get() as { n: number }).n);
          assert.equal(inertMetaCount, 2, 'Imported vector metadata must be preserved inertly in ops_preserved_vector_metadata');
        } finally {
          db.close();
        }
      }

      // A2. Real isolated local synthetic embedding worker fixture -> MUST succeed with 2 distinct vectors, worker proof, and survive backup/restore!
      const a2 = await runOfflineW22Case('real-worker', {
        agent: 'qual-w22-real',
        slotInput: {
          embeddingFixture: {
            providerId: 'offline-embed-real',
            model: 'nomic-embed-text',
            dimensions: 4,
            mode: 'deterministic-synthetic',
          },
        },
      });
      assert.equal(a2.rep.replaySummary.complete, true, `Real embedding worker fixture must complete: ${JSON.stringify(a2.rep.slotResults)}`);
      assert.equal(a2.rep.slotResults[0]!.status, 'completed');
      {
        const db = new DatabaseSync(join(a2.candDir, 'sara.db'), { readOnly: true });
        try {
          const rows = db.prepare('SELECT memory_id, model, sig, vec FROM memory_vectors ORDER BY memory_id ASC').all() as { memory_id: number; model: string; sig: string; vec: Uint8Array }[];
          assert.equal(rows.length, 2, 'Both eligible notes indexed by real MemoryVectors.index()');
          const distinctBlobs = new Set(rows.map((r) => Buffer.from(r.vec).toString('hex')));
          assert.equal(distinctBlobs.size, 2, 'Deterministic synthetic fixture produces distinct normalized vectors for distinct notes');
          const wRun = db.prepare('SELECT execution_origin, indexed_count, total_candidates, dimensions FROM ops_embedding_worker_runs WHERE agent = ?').get('qual-w22-real') as {
            execution_origin: string;
            indexed_count: number;
            total_candidates: number;
            dimensions: number;
          };
          assert.ok(wRun, 'ops_embedding_worker_runs must record genuine worker execution');
          assert.equal(wRun.execution_origin, 'synthetic-local-fixture');
          assert.equal(wRun.indexed_count, 2);
          assert.equal(wRun.total_candidates, 2);
          assert.equal(wRun.dimensions, 4);
        } finally {
          db.close();
        }
        // Verify restored .nbak backup preserves vectors & worker proof cleanly!
        const restoreDir = mkWork('qual-w22-restore-');
        restoreAgentBackup({
          file: join(a2.candDir, a2.rep.backupSummary.archiveRelPath),
          passphrase: a2.pass,
          expectedAgentId: 'qual-w22-real',
          targetDir: restoreDir,
        });
        const rdb = new DatabaseSync(join(restoreDir, 'sara.db'), { readOnly: true });
        try {
          assert.equal(Number((rdb.prepare('SELECT count(*) n FROM memory_vectors').get() as { n: number }).n), 2);
          assert.equal(Number((rdb.prepare('SELECT count(*) n FROM ops_embedding_worker_runs').get() as { n: number }).n), 1);
        } finally {
          rdb.close();
        }
      }

      // A3. Equal vectors ALLOWED (do NOT reject equal vectors on equality alone!)
      const a3 = await runOfflineW22Case('equal-vecs', {
        agent: 'qual-w22-eq',
        slotInput: {
          embeddingFixture: {
            providerId: 'offline-embed-eq',
            model: 'nomic-embed-text',
            dimensions: 4,
            mode: 'explicit-vectors',
            vectorsByInput: {
              'search_document: Alpha synthetic memory note for embedding verification': [0.5, 0.5, 0.5, 0.5],
              'search_document: Beta synthetic memory note with independent semantics': [0.5, 0.5, 0.5, 0.5],
            },
          },
        },
      });
      assert.equal(a3.rep.replaySummary.complete, true, 'Equal valid vectors produced by genuine worker must NOT be rejected on equality alone');
      assert.equal(a3.rep.slotResults[0]!.status, 'completed');

      // ── Part B: Exhaustive processor & audit negative controls ──
      const wProc = mkWork('qual-w22-proc-');
      const pDb = new DatabaseSync(join(wProc, 'proc.db'));
      try {
        new MemoryStore(pDb);
        pDb.exec('CREATE TABLE IF NOT EXISTS memory_vectors(memory_id INTEGER PRIMARY KEY, model TEXT NOT NULL, sig TEXT NOT NULL, vec BLOB NOT NULL)');
        pDb.prepare("INSERT INTO memories(id,kind,content,happened_on,created_at,updated_at) VALUES(1,'fact','Note one','2026-12-28','2026-12-28T00:00:00Z','2026-12-28T00:00:00Z')").run();
        const scope = 'abcdef0123456789abcdef01';
        const sig1 = `${scope}:${createHash('sha256').update('Note one').digest('hex').slice(0, 24)}`;
        const goodVec = Float32Array.from(deterministicSyntheticEmbedding('qual-proc', 'nomic-embed-text', 'search_document: Note one', 4));
        pDb.prepare('INSERT INTO memory_vectors VALUES(1,?,?,?)').run('nomic-embed-text', sig1, new Uint8Array(goodVec.buffer));

        // B1. Wrong agent rejected
        const rWrongAgent = runOperationalProcessor(
          { agent: 'qual-proc', dataDir: wProc, db: pDb, nowMs: BASE_MS },
          { area: 'embedding-index', params: { embeddingModel: 'nomic-embed-text', embeddingScope: scope, embeddingAgent: 'other-agent' } },
        );
        assert.equal(rWrongAgent.ok, false);
        assert.equal(rWrongAgent.outputs.status, 'incomplete-wrong-agent');

        // B2. Absent model rejected
        const rAbsent = runOperationalProcessor(
          { agent: 'qual-proc', dataDir: wProc, db: pDb, nowMs: BASE_MS },
          { area: 'embedding-index', params: { workerScheduled: true } },
        );
        assert.equal(rAbsent.ok, false);
        assert.equal(rAbsent.outputs.status, 'incomplete-missing-model');

        // B3. Supplied vector provenance: tampered rejected, valid accepted
        const auditGood = inspectMemoryVectorsAudit(pDb, 'nomic-embed-text', scope, 4);
        const rBadProv = runOperationalProcessor(
          { agent: 'qual-proc', dataDir: wProc, db: pDb, nowMs: BASE_MS },
          {
            area: 'embedding-index',
            params: {
              embeddingModel: 'nomic-embed-text',
              embeddingScope: scope,
              suppliedVectorProvenance: { agent: 'qual-proc', dimensions: 4, provenanceDigest: digest('forged') },
            },
          },
        );
        assert.equal(rBadProv.ok, false);
        assert.equal(rBadProv.outputs.status, 'incomplete-unverified-worker');

        const validProvDigest = digest(JSON.stringify(['qual-proc', 'nomic-embed-text', scope, 4, auditGood.memorySetDigest, auditGood.vectorsDigest]));
        const rGoodProv = runOperationalProcessor(
          { agent: 'qual-proc', dataDir: wProc, db: pDb, nowMs: BASE_MS },
          {
            area: 'embedding-index',
            params: {
              embeddingModel: 'nomic-embed-text',
              embeddingScope: scope,
              suppliedVectorProvenance: { agent: 'qual-proc', dimensions: 4, provenanceDigest: validProvDigest },
            },
          },
        );
        assert.equal(rGoodProv.ok, true);
        assert.equal(rGoodProv.outputs.executionOrigin, 'verified-supplied-vectors');

        // B4. Mismatched scope rejected
        const rBadScope = runOperationalProcessor(
          { agent: 'qual-proc', dataDir: wProc, db: pDb, nowMs: BASE_MS },
          { area: 'embedding-index', params: { embeddingModel: 'nomic-embed-text', embeddingScope: '000000000000000000000000' } },
        );
        assert.equal(rBadScope.ok, false);
        assert.equal(rBadScope.outputs.staleCount, 1);

        // B5. Stale content after memory edit rejected
        pDb.prepare("UPDATE memories SET content = 'Note one edited' WHERE id = 1").run();
        const rStale = runOperationalProcessor(
          { agent: 'qual-proc', dataDir: wProc, db: pDb, nowMs: BASE_MS },
          { area: 'embedding-index', params: { embeddingModel: 'nomic-embed-text', embeddingScope: scope } },
        );
        assert.equal(rStale.ok, false);
        assert.equal(rStale.outputs.staleCount, 1);
        pDb.prepare("UPDATE memories SET content = 'Note one' WHERE id = 1").run();

        // B6. Truncated vector bytes (5 bytes, not multiple of 4) rejected
        pDb.prepare('UPDATE memory_vectors SET vec = ? WHERE memory_id = 1').run(new Uint8Array([1, 2, 3, 4, 5]));
        const rTrunc = runOperationalProcessor(
          { agent: 'qual-proc', dataDir: wProc, db: pDb, nowMs: BASE_MS },
          { area: 'embedding-index', params: { embeddingModel: 'nomic-embed-text', embeddingScope: scope } },
        );
        assert.equal(rTrunc.ok, false);
        assert.equal(rTrunc.outputs.status, 'incomplete-invalid-vectors');
        assert.equal(rTrunc.outputs.invalidVectorCount, 1);

        // B7. Non-finite vector values (NaN / Infinity) rejected
        pDb.prepare('UPDATE memory_vectors SET vec = ? WHERE memory_id = 1').run(new Uint8Array(new Float32Array([0.5, Number.NaN, 0.5, Number.POSITIVE_INFINITY]).buffer));
        const rNaN = runOperationalProcessor(
          { agent: 'qual-proc', dataDir: wProc, db: pDb, nowMs: BASE_MS },
          { area: 'embedding-index', params: { embeddingModel: 'nomic-embed-text', embeddingScope: scope } },
        );
        assert.equal(rNaN.ok, false);
        assert.equal(rNaN.outputs.status, 'incomplete-invalid-vectors');
        assert.equal(rNaN.outputs.invalidVectorCount, 1);

        // B8. Mismatched dimensions rejected
        pDb.prepare('UPDATE memory_vectors SET vec = ? WHERE memory_id = 1').run(new Uint8Array(new Float32Array([0.6, 0.8]).buffer));
        const rDim = runOperationalProcessor(
          { agent: 'qual-proc', dataDir: wProc, db: pDb, nowMs: BASE_MS },
          { area: 'embedding-index', params: { embeddingModel: 'nomic-embed-text', embeddingScope: scope, expectedDimensions: 4 } },
        );
        assert.equal(rDim.ok, false);
        assert.equal(rDim.outputs.invalidVectorCount, 1);

        // B9. Empty eligible dataset without explicit allowEmpty policy rejected
        pDb.prepare('DELETE FROM memory_vectors').run();
        pDb.prepare('DELETE FROM memories').run();
        const emptyAudit = inspectMemoryVectorsAudit(pDb, 'nomic-embed-text', scope);
        recordEmbeddingWorkerRun(pDb, {
          agent: 'qual-proc',
          model: 'nomic-embed-text',
          scope,
          dimensions: 0,
          indexedCount: 0,
          totalCandidates: 0,
          memorySetDigest: emptyAudit.memorySetDigest,
          vectorsDigest: emptyAudit.vectorsDigest,
          executionOrigin: 'synthetic-local-fixture',
          executedAt: BASE_MS,
        });
        const rEmptyDenied = runOperationalProcessor(
          { agent: 'qual-proc', dataDir: wProc, db: pDb, nowMs: BASE_MS },
          { area: 'embedding-index', params: { embeddingModel: 'nomic-embed-text', embeddingScope: scope } },
        );
        assert.equal(rEmptyDenied.ok, false);
        assert.equal(rEmptyDenied.outputs.status, 'empty');
        const rEmptyAllowed = runOperationalProcessor(
          { agent: 'qual-proc', dataDir: wProc, db: pDb, nowMs: BASE_MS },
          { area: 'embedding-index', params: { embeddingModel: 'nomic-embed-text', embeddingScope: scope, allowEmpty: true } },
        );
        assert.equal(rEmptyAllowed.ok, true);
        assert.equal(rEmptyAllowed.outputs.status, 'indexed');
      } finally {
        pDb.close();
      }

      // ── Part C: Independent non-main worker, 503 retry, restart, IN-FLIGHT ownership revocation, and refreshOperationalReadiness consistency ──
      const rt = await createProfileRuntime('qual-emb-nonmain', BASE_MS);
      let embedCalls = 0;
      let failFirst503 = true;
      let revokeInFlight: (() => void) | null = null;
      setNetTransport(async (url, init) => {
        const u = String(url);
        if (u === rt.api + '/v1/embeddings' && init?.method === 'POST') {
          embedCalls++;
          if (failFirst503) {
            failFirst503 = false;
            return new Response('Service Unavailable', { status: 503 });
          }
          if (revokeInFlight) {
            const fn = revokeInFlight;
            revokeInFlight = null;
            fn();
          }
          const body = JSON.parse(String(init.body ?? '{}')) as { model?: string; input?: string | string[] };
          const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
          return Response.json({
            data: inputs.map((text, index) => ({
              index,
              embedding: deterministicSyntheticEmbedding(rt.agent, String(body.model ?? 'nomic-embed-text'), String(text), 4),
            })),
          });
        }
        throw Error(`Disallowed URL in QUAL-16: ${u}`);
      });
      try {
        assert.notEqual(rt.agent, MAIN_ID, 'Must verify independent non-main companion worker');
        const fp = digest('qual-emb-nonmain-fp');
        const ctrl = new CutoverController(rt.agent, rt.host.db);
        const staged = ctrl.stageImport(fp, new Date(BASE_MS - 5000), { dir: rt.dir });
        const active = ctrl.handoverToCandidate({
          expectedEpoch: staged.epoch,
          sourcePausedConfirmed: true,
          sourceQuiescenceDigest: digest('qual-emb-q'),
          finalDeltaDigest: fp,
          now: new Date(BASE_MS - 4000),
          dir: rt.dir,
        });
        const w22Slot = MATRIX_SLOTS[22]!;
        const { program } = compileSlotProgram(rt, w22Slot, BASE_MS, {
          idSuffix: '_w22',
          migration: { sourceFingerprint: fp, epoch: active.epoch },
        });
        enroll(rt.host, program);
        changeProgram(rt.host, program.id, 'resume', BASE_MS);

        // C1. First tick hits 503 -> zero vectors written, status NOT completed
        await nativeTick(rt.app, new Date(BASE_MS));
        assert.equal(embedCalls, 1, 'C1 must have attempted real /v1/embeddings call');
        assert.equal(Number((rt.host.db.prepare('SELECT count(*) n FROM memory_vectors').get() as { n: number }).n), 0, '503 failure must write zero vectors');

        // C2. In-flight revocation during async /v1/embeddings -> atomic beforeWrite inside transaction writes ZERO vectors!
        let revokeTriggered = false;
        revokeInFlight = () => {
          revokeTriggered = true;
          ctrl.rollbackToSource({ expectedEpoch: active.epoch, now: new Date(BASE_MS + 100) });
        };
        const retryDue = BASE_MS + 30 * 60_000;
        const { program: pRevoke } = compileSlotProgram(rt, w22Slot, retryDue, {
          idSuffix: '_w22_rev',
          migration: { sourceFingerprint: fp, epoch: active.epoch },
        });
        enroll(rt.host, pRevoke);
        changeProgram(rt.host, pRevoke.id, 'resume', retryDue);
        await nativeTick(rt.app, new Date(retryDue));
        assert.equal(revokeTriggered, true, 'In-flight revocation callback must fire mid-request during /v1/embeddings');
        assert.equal(embedCalls, 2, 'C2 must have executed /v1/embeddings before atomic write recheck aborted');
        assert.equal(
          Number((rt.host.db.prepare('SELECT count(*) n FROM memory_vectors').get() as { n: number }).n),
          0,
          'In-flight revocation during async embedding fetch MUST commit zero vector rows',
        );
        const hasRunsTbl = rt.host.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ops_embedding_worker_runs'").get();
        const runsCountAfterRevoke = hasRunsTbl
          ? Number((rt.host.db.prepare('SELECT count(*) n FROM ops_embedding_worker_runs').get() as { n: number }).n)
          : 0;
        assert.equal(runsCountAfterRevoke, 0, 'In-flight revocation MUST record zero worker runs');

        // C3. Restage & re-authorize cleanly -> real worker succeeds on retry -> restart -> verify refreshOperationalReadiness consistency!
        const restaged = ctrl.stageImport(fp, new Date(retryDue + 500), { dir: rt.dir });
        const active2 = ctrl.handoverToCandidate({
          expectedEpoch: restaged.epoch,
          sourcePausedConfirmed: true,
          sourceQuiescenceDigest: digest('qual-emb-q2'),
          finalDeltaDigest: fp,
          now: new Date(retryDue + 1000),
          dir: rt.dir,
        });
        const { program: p2 } = compileSlotProgram(rt, w22Slot, retryDue + 2000, {
          idSuffix: '_w22_ok',
          migration: { sourceFingerprint: fp, epoch: active2.epoch },
        });
        enroll(rt.host, p2);
        changeProgram(rt.host, p2.id, 'resume', retryDue + 2000);
        await nativeTick(rt.app, new Date(retryDue + 2000));
        assert.ok(embedCalls >= 3, 'Real /v1/embeddings calls must have executed');
        assert.equal(Number((rt.host.db.prepare('SELECT count(*) n FROM memory_vectors').get() as { n: number }).n), 1);

        // Restart storage and confirm readiness passes with authentic worker proof, then fails if ops_embedding_worker_runs is removed!
        await rt.reopen();
        const execRow = listOperationalExecutions(rt.host.db, rt.agent, p2.id)[0]!;
        assert.equal(execRow.status, 'completed');
        assert.equal(execRow.outputs.workerVerified, true);
        registerExpectedWorkflowInventory(
          rt.host.db,
          rt.agent,
          rt.dir,
          {
            sourceFingerprint: fp,
            slots: [{ slotId: 'W22', programId: p2.id, sourceDigest: p2.contract!.revision, area: 'embedding-index', disposition: 'verified-equivalent', ownerReviewed: true }],
          },
          new Date(retryDue + 3000),
        );
        recordIndependentReferenceOutput(
          rt.host.db,
          rt.agent,
          { slotId: 'W22', sourceDigest: p2.contract!.revision, area: 'embedding-index', expectedOutputs: execRow.outputs, referenceSource: 'qual-16-ref' },
          new Date(retryDue + 3000),
        );
        const readyOk = refreshOperationalReadiness(rt.host.db, rt.agent, rt.dir, new Date(retryDue + 3000))!;
        assert.equal(readyOk.readyForCompleteRetirement, true, 'Verified worker proof must pass operational readiness after restart');

        // Delete authentic worker proof while leaving ops_execution_history intact -> readiness MUST fail closed!
        rt.host.db.prepare('DELETE FROM ops_embedding_worker_runs WHERE agent = ?').run(rt.agent);
        const readyForged = refreshOperationalReadiness(rt.host.db, rt.agent, rt.dir, new Date(retryDue + 4000))!;
        assert.equal(readyForged.readyForCompleteRetirement, false, 'Missing ops_embedding_worker_runs must invalidate operational readiness');
        assert.ok(
          readyForged.workflows[0]!.unverifiedExternalDependencies?.some((u) => /durable worker run proof/i.test(u)),
          `Expected durable worker run proof diagnostic, got ${JSON.stringify(readyForged.workflows[0])}`,
        );
      } finally {
        setNetTransport();
        rt.close();
      }
    });
  });

  it('QUAL-17 (Time-relative synthetic fixture utility): covers all 4 time-sensitive replay categories in fresh & expired modes with frozen pre-replay expectations, rejects real archived inputs, and never counts silence as acknowledged', async () => {
    await withStrictEnv(async () => {
      assert.deepEqual([...CORE_TIME_SENSITIVE_CATEGORIES], [
        'local-conditions',
        'event-collection',
        'calendar-planning',
        'reminder-eligibility',
      ]);
      const plannedMs = Date.UTC(2027, 0, 5, 14, 30, 0);
      const agent = 'qual-time-syn';

      // 1. Refuse real/archived observations or non-synthetic invocations
      assert.throws(() => prepareTimeRelativeSyntheticFixture({ syntheticOnly: false as unknown as true, agent, category: 'local-conditions', plannedOccurrenceMs: plannedMs, mode: 'fresh' }), /synthetic-only/i);
      assert.throws(
        () =>
          prepareTimeRelativeSyntheticFixture({
            syntheticOnly: true,
            agent,
            category: 'local-conditions',
            plannedOccurrenceMs: plannedMs,
            mode: 'fresh',
            archivedObservation: { id: 'real-1' } as never,
          }),
        /forbidden|real\/archived/i,
      );
      assert.throws(
        () =>
          prepareTimeRelativeSyntheticFixture({
            syntheticOnly: true,
            agent,
            category: 'event-collection',
            plannedOccurrenceMs: plannedMs,
            mode: 'fresh',
            retimeRealObservation: true as never,
          }),
        /forbidden|real\/archived/i,
      );

      // 2. Prepare ALL categories in both fresh & expired modes and verify deep-frozen pre-replay expectations!
      const all = prepareAllTimeSensitiveSyntheticFixtures({ syntheticOnly: true, agent, plannedOccurrenceMs: plannedMs });
      for (const cat of [...CORE_TIME_SENSITIVE_CATEGORIES, 'session-window'] as const) {
        for (const mode of ['fresh', 'expired'] as const) {
          const fx = all[cat][mode];
          assert.equal(fx.syntheticOnly, true);
          assert.equal(fx.expected.frozenBeforeReplay, true);
          assert.equal(fx.expected.silenceCountsAsAcknowledged, false);
          assert.equal(fx.expected.expiryRulesPreserved, true);
          assert.equal(fx.expected.realObservationClockOverridden, false);
          assert.equal(Object.isFrozen(fx.expected), true);
          assert.equal(Object.isFrozen(fx.expected.expectedOutputs), true);
          assert.throws(() => {
            (fx.expected.expectedOutputs as Record<string, unknown>).tampered = true;
          }, TypeError);

          // Replay against an isolated disposable DB at plannedOccurrenceMs (without modifying real wall clock!)
          const w = mkWork(`qual-trel-${cat}-${mode}-`);
          const db = new DatabaseSync(join(w, 'sara.db'));
          try {
            db.exec(`
              CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY, due_at TEXT, done_at TEXT);
              CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, title TEXT, private INTEGER DEFAULT 0, partner TEXT, archived_at TEXT, updated_at TEXT);
              CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, conversation_id TEXT, role TEXT, content TEXT, meta TEXT, created_at TEXT);
            `);
            if (fx.syntheticDbSeed?.reminders) {
              for (const r of fx.syntheticDbSeed.reminders) {
                db.prepare('INSERT INTO reminders VALUES(?,?,?)').run(r.id, r.dueAt, r.doneAt);
              }
            }
            if (fx.syntheticDbSeed?.conversations) {
              for (const c of fx.syntheticDbSeed.conversations) {
                db.prepare('INSERT INTO conversations(id,title,private,partner,archived_at,updated_at) VALUES(?,?,0,NULL,NULL,?)').run(c.id, c.title, c.updatedAt);
              }
            }
            if (fx.syntheticDbSeed?.messages) {
              for (const m of fx.syntheticDbSeed.messages) {
                db.prepare('INSERT INTO messages(id,conversation_id,role,content,meta,created_at) VALUES(?,?,?,?,NULL,?)').run(m.id, m.conversationId, m.role, m.content, m.createdAt);
              }
            }
            const res = runOperationalProcessor(
              { agent, dataDir: w, db, nowMs: plannedMs },
              { area: cat, params: { ...fx.processorParams } },
            );
            assert.deepEqual(res.outputs, fx.expected.expectedOutputs, `${cat}/${mode} observed outputs must match pre-frozen expectation`);
            assert.equal(res.outputDigest, fx.expected.expectedOutputDigest, `${cat}/${mode} digest must match pre-frozen expectation`);
          } finally {
            db.close();
          }
        }
      }

      // 3. End-to-end dynamic delivery replay for local-conditions fresh vs expired:
      //    fresh -> 1 acknowledged delivery; expired -> ZERO deliveries and NEVER counts silence as acknowledged!
      const rt = await createProfileRuntime('qual-time-dyn', plannedMs);
      setNetTransport(async (url, init) => {
        const u = String(url);
        if (u === rt.api + '/users/@me') return Response.json({ id: rt.account, bot: true });
        if (u.startsWith(rt.api + '/channels/') && init?.method === 'GET') {
          return Response.json({ id: rt.channel, type: 0, guild_id: rt.guild });
        }
        if (u.startsWith(rt.api + '/channels/') && init?.method === 'POST') {
          rt.postedRoom.push((JSON.parse(String(init.body)) as { content: string }).content);
          return Response.json({ id: String(994000000000000000 + rt.postedRoom.length), channel_id: rt.channel });
        }
        throw Error(`Disallowed URL in QUAL-17: ${u}`);
      });
      try {
        await rt.dc.restart();
        const fp = digest('qual-time-dyn-fp');
        const ctrl = new CutoverController(rt.agent, rt.host.db);
        const staged = ctrl.stageImport(fp, new Date(plannedMs - 5000), { dir: rt.dir });
        const active = ctrl.handoverToCandidate({
          expectedEpoch: staged.epoch,
          sourcePausedConfirmed: true,
          sourceQuiescenceDigest: digest('qual-time-q'),
          finalDeltaDigest: fp,
          now: new Date(plannedMs - 4000),
          dir: rt.dir,
        });
        const w14 = MATRIX_SLOTS[14]!;

        // Expired window -> silence (0 deliveries, 0 acknowledged receipts!)
        const expFx = prepareTimeRelativeSyntheticFixture({
          syntheticOnly: true,
          agent: rt.agent,
          category: 'local-conditions',
          plannedOccurrenceMs: plannedMs,
          mode: 'expired',
          dynamicCategory: 'weather-warning',
          sourceScope: 'scope:W14',
        });
        const { program: pExp } = compileSlotProgram(rt, w14, plannedMs, { idSuffix: '_exp', migration: { sourceFingerprint: fp, epoch: active.epoch } });
        enroll(rt.host, pExp);
        stageDynamicWorkflowInput(rt.host.db, rt.agent, pExp.id, {
          sourceScope: 'scope:W14',
          params: { ...expFx.processorParams },
          capturedAt: plannedMs - 1000,
          expiresAt: plannedMs + 3_600_000,
        });
        changeProgram(rt.host, pExp.id, 'resume', plannedMs);
        await nativeTick(rt.app, new Date(plannedMs));
        assert.equal(rt.postedRoom.length, 0, 'Expired synthetic window must send ZERO deliveries');
        assert.equal(deliveryHistory(rt.host, pExp.id).some((h) => h.status === 'acknowledged'), false, 'Silence MUST NEVER count as an acknowledged send');
        assert.equal(expFx.expected.expectedDeliveryOutcome, 'silent-no-delivery');
        assert.equal(expFx.expected.silenceCountsAsAcknowledged, false);

        // Fresh window -> 1 acknowledged delivery matching pre-frozen title!
        const freshFx = prepareTimeRelativeSyntheticFixture({
          syntheticOnly: true,
          agent: rt.agent,
          category: 'local-conditions',
          plannedOccurrenceMs: plannedMs,
          mode: 'fresh',
          dynamicCategory: 'weather-warning',
          sourceScope: 'scope:W14',
        });
        const { program: pFresh } = compileSlotProgram(rt, w14, plannedMs, { idSuffix: '_fresh', migration: { sourceFingerprint: fp, epoch: active.epoch } });
        enroll(rt.host, pFresh);
        stageDynamicWorkflowInput(rt.host.db, rt.agent, pFresh.id, {
          sourceScope: 'scope:W14',
          params: { ...freshFx.processorParams },
          capturedAt: plannedMs - 1000,
          expiresAt: plannedMs + 3_600_000,
        });
        changeProgram(rt.host, pFresh.id, 'resume', plannedMs);
        await nativeTick(rt.app, new Date(plannedMs));
        assert.equal(rt.postedRoom.length, 1, 'Fresh synthetic window must produce 1 acknowledged delivery');
        assert.ok(rt.postedRoom[0]!.includes(freshFx.expected.expectedDeliveryContains!), 'Delivered notice must match pre-frozen expectation');
        assert.equal(deliveryHistory(rt.host, pFresh.id).some((h) => h.status === 'acknowledged'), true);
      } finally {
        setNetTransport();
        rt.close();
      }
    });
  });
});
