// Section 1 Permanent Regression & Integration Suite: S01 through S10 + extended snapshot/generation/upgrade ownership assertions
// Uses real compileWork, enroll, CutoverController, changeProgram, runtime(app), nativeTick,
// DiscordBridge, fake accounts, intercepted net transport, and isolated per-agent SQLite stores.
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import { DiscordBridge } from '../src/bridges/discord.ts';
import { botVaultKey } from '../src/bridges/own-bots.ts';
import type { AppContext } from '../src/chat.ts';
import { CompanionManager, MAIN_ID } from '../src/companions.ts';
import { CompanionHub, EventHub } from '../src/events.ts';
import { setNetTransport } from '../src/net-guard.ts';
import { CutoverController, migrationExecutionGate } from '../src/preservation/cutover.ts';
import { stageDynamicWorkflowInput } from '../src/preservation/dynamic-delivery.ts';
import {
  changeProgram,
  deliveryHistory,
  dispatch,
  enroll,
  reviewState,
  type Host,
  type Program,
} from '../src/preservation/programs.ts';
import { compileWork } from '../src/preservation/qualification.ts';
import { nativeTick, runtime as productionRuntime } from '../src/preservation/runtime.ts';
import { digest } from '../src/preservation/vault.ts';
import { createSaraServer, pickCompanion } from '../src/server.ts';
import { Vault } from '../src/vault.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';

const GUILD = '123456789012345678';
const CHANNEL = '234567890123456789';
const ACCOUNT = '345678901234567890';
const BASE_DUE = Date.UTC(2026, 11, 29, 16, 0, 0);
const FP_A = digest('synthetic-source-snapshot-A');
const FP_B = digest('synthetic-source-snapshot-B');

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

function makeHarness(agent: string, dir: string, dbPath: string, nowRef: { ms: number }) {
  const server = { id: GUILD, channelIds: [CHANNEL], skipChannelIds: [] as string[] };
  const cfg = {
    timeZone: 'UTC',
    proactive: { enabled: true, quietStart: 0, quietEnd: 0 },
    discord: { enabled: true, allowServers: true, ownerUserId: '33333', servers: [server] },
    telegram: { enabled: true, ownerChatId: 44444 },
  };
  const vault = new Vault(dir);
  vault.set(botVaultKey('discord', agent), `token-${agent}`);
  const api = 'https://snap-own-capture.invalid';
  let telegramPosts = 0;
  let dmPosts = 0;

  const buildInstance = () => {
    const db = new DatabaseSync(dbPath);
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
    const dc = new DiscordBridge(app, {
      api,
      connect: () => ({ send() {}, close() {}, onmessage: null, onclose: null }),
    });
    const origSendOwn = dc.sendOwnText.bind(dc);
    dc.sendOwnText = async (text: string) => {
      dmPosts++;
      return origSendOwn(text);
    };
    app.bridges = {
      discord: dc,
      telegram: {
        status: () => ({ running: true }),
        workflowAccount: () => '999999',
        send: async () => {
          telegramPosts++;
        },
      } as unknown as NonNullable<AppContext['bridges']>['telegram'],
    };
    const host: Host = { agent, dir, db };
    return { app, dc, host };
  };

  let cur = buildInstance();
  return {
    get app() {
      return cur.app;
    },
    get dc() {
      return cur.dc;
    },
    get host() {
      return cur.host;
    },
    api,
    getTelegramPosts: () => telegramPosts,
    getDmPosts: () => dmPosts,
    async reopen() {
      cur.dc.stop();
      cur.host.db.close();
      cur = buildInstance();
      await cur.dc.restart();
    },
    close() {
      cur.dc.stop();
      cur.host.db.close();
    },
  };
}

function compileNotice(
  agent: string,
  id: string,
  due: number,
  opts?: {
    migration?: { sourceFingerprint: string; epoch?: number };
    dynamic?: boolean;
    channel?: 'discord-room' | 'telegram' | 'discord';
    minutes?: number;
  },
) {
  const ch = opts?.channel ?? 'discord-room';
  const dest = ch === 'telegram' ? 'telegram' : 'discord';
  const job = { id: digest(`snap-src-${agent}-${id}`), revision: digest(`snap-rev-${agent}-${id}`), flags: ['outbound'], destination: dest };
  const inv = { agent, fingerprint: digest(`snap-inv-${agent}-${id}`), jobs: [job], files: {} };
  const route =
    ch === 'telegram'
      ? { channel: 'telegram' as const, account: '999999', recipient: '44444' }
      : ch === 'discord'
        ? { channel: 'discord' as const, account: ACCOUNT, recipient: '33333' }
        : { channel: 'discord-room' as const, account: ACCOUNT, guild: GUILD, recipient: CHANNEL };
  const program: Program = {
    id,
    agent,
    version: 1,
    action: 'notify',
    source: job.id,
    body: `Snapshot notice ${id}`,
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
            dataScope: ['scope:weather-warning'],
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
    permissions: ['notify', ch],
    delivery: ch === 'discord-room' ? 'room' : 'owner',
    purpose: `Snapshot ownership test ${id}`,
    fallback: 'hold',
    effects: [
      ch === 'discord-room'
        ? { kind: 'send', outcome: 'preserve', approved: true, channel: 'discord-room', account: ACCOUNT, guild: GUILD, recipient: CHANNEL, proof: digest('snap-proof') }
        : { kind: 'send', outcome: 'preserve', approved: true, channel: ch, recipient: route.recipient, proof: digest('snap-proof') },
    ],
  });
}

function handover(ctrl: CutoverController, expectedEpoch: number, fp: string, at: number) {
  return ctrl.handoverToCandidate({
    expectedEpoch,
    sourcePausedConfirmed: true,
    sourceQuiescenceDigest: digest(`quiet-${fp}-${expectedEpoch}`),
    finalDeltaDigest: fp,
    now: new Date(at),
  });
}

test('S01 wrong-source: program bound to snapshot B with epoch 2 under active lease A at epoch 2 produces zero effects at enroll, resume, and dispatch', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 's01.db');
    const nowRef = { ms: BASE_DUE };
    const h = makeHarness('maple', dir, dbPath, nowRef);
    let gets = 0, posts = 0;
    setNetTransport(async (url, init) => {
      if (String(url) === h.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
      if (init?.method === 'GET') { gets++; return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD }); }
      if (init?.method === 'POST') { posts++; return Response.json({ id: '930000000000000001', channel_id: CHANNEL }); }
      throw Error('Unexpected URL');
    });
    try {
      await h.dc.restart();
      const ctrl = new CutoverController('maple', h.host.db);
      ctrl.stageImport(FP_A, new Date(BASE_DUE - 2000));
      handover(ctrl, 1, FP_A, BASE_DUE - 1000);

      // Program explicitly carries FP_B & epoch 2 while active lease is FP_A at epoch 2
      const wrongProg = compileNotice('maple', 'wrong_src', BASE_DUE, { migration: { sourceFingerprint: FP_B, epoch: 2 } });

      // Enrollment or resume MUST reject wrong source snapshot!
      let rejectedEarly = false;
      try {
        enroll(h.host, wrongProg);
        changeProgram(h.host, 'wrong_src', 'resume', BASE_DUE);
      } catch {
        rejectedEarly = true;
      }
      assert.equal(rejectedEarly, true, 'S01: enroll or resume must reject mismatched sourceFingerprint B under active lease A');

      // Also test a previously persisted stale row at dispatch time (simulate pre-existing row for B while lease is A)
      const h2Dir = tempDir();
      const h2 = makeHarness('maple', h2Dir.dir, join(h2Dir.dir, 's01b.db'), nowRef);
      try {
        await h2.dc.restart();
        const ctrl2 = new CutoverController('maple', h2.host.db);
        ctrl2.stageImport(FP_B, new Date(BASE_DUE - 4000));
        enroll(h2.host, wrongProg);
        // Now simulate lease pointing to FP_A at epoch 2 with the stale row forced ready
        h2.host.db
          .prepare("UPDATE migration_lease SET holder='candidate', phase='cutover-active', epoch=2, source_fingerprint=?, final_sync_done=1, quiescence_digest=? WHERE agent='maple'")
          .run(FP_A, digest('q-a'));
        h2.host.db.prepare("UPDATE native_work SET state='ready' WHERE id='wrong_src'").run();

        await nativeTick(h2.app, new Date(BASE_DUE));
        assert.equal(await dispatch(productionRuntime(h2.app), 'timer', BASE_DUE), 0);
        assert.equal(posts, 0, 'S01: zero POST for stale persisted wrong-source row');
        assert.equal(gets, 0, 'S01: zero channel GET');
        assert.deepEqual(deliveryHistory(h2.host, 'wrong_src'), [], 'S01: zero receipts');
      } finally {
        h2.close();
        h2Dir.cleanup();
      }
    } finally {
      setNetTransport();
      h.close();
      cleanup();
    }
  });
});

test('S02 missing-lease: implicit migrated work rolled back + deleted lease row OR dropped lease table remains durably held with zero effects', async () => {
  await withStrict(async () => {
    for (const mode of ['delete-row', 'drop-table'] as const) {
      const { dir, cleanup } = tempDir();
      const dbPath = join(dir, `s02-${mode}.db`);
      const nowRef = { ms: BASE_DUE };
      const h = makeHarness('maple', dir, dbPath, nowRef);
      let gets = 0, posts = 0;
      setNetTransport(async (url, init) => {
        if (String(url) === h.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
        if (init?.method === 'GET') { gets++; return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD }); }
        if (init?.method === 'POST') { posts++; return Response.json({ id: '930000000000000002', channel_id: CHANNEL }); }
        throw Error('Unexpected URL');
      });
      try {
        await h.dc.restart();
        const ctrl = new CutoverController('maple', h.host.db);
        ctrl.stageImport(FP_A, new Date(BASE_DUE - 3000));
        // Enrolled during staging WITHOUT explicit program.migration!
        enroll(h.host, compileNotice('maple', 'implicit_job', BASE_DUE));
        handover(ctrl, 1, FP_A, BASE_DUE - 2000);
        changeProgram(h.host, 'implicit_job', 'resume', BASE_DUE);
        ctrl.rollbackToSource({ expectedEpoch: 2, now: new Date(BASE_DUE - 1000) });

        // Simulate loss of lease row OR complete loss of migration_lease table in disposable DB
        if (mode === 'delete-row') {
          h.host.db.prepare("DELETE FROM migration_lease WHERE agent = 'maple'").run();
        } else {
          h.host.db.exec('DROP TABLE migration_lease');
        }

        // Reopen and tick
        await h.reopen();
        await nativeTick(h.app, new Date(BASE_DUE));
        assert.throws(() => changeProgram(h.host, 'implicit_job', 'resume', BASE_DUE), /Migration|lease|ownership/i);

        assert.equal(gets, 0, `S02 (${mode}): zero channel GET calls`);
        assert.equal(posts, 0, `S02 (${mode}): zero message POST calls`);
        assert.deepEqual(deliveryHistory(h.host, 'implicit_job'), [], `S02 (${mode}): zero delivery receipts`);
      } finally {
        setNetTransport();
        h.close();
        cleanup();
      }
    }
  });
});

test('S03 new-staging: implicit work from snapshot A rolled back, restaged with snapshot B and handed over at epoch 5 produces zero old deliveries', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 's03.db');
    const nowRef = { ms: BASE_DUE };
    const h = makeHarness('maple', dir, dbPath, nowRef);
    let gets = 0, posts = 0;
    setNetTransport(async (url, init) => {
      if (String(url) === h.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
      if (init?.method === 'GET') { gets++; return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD }); }
      if (init?.method === 'POST') { posts++; return Response.json({ id: '930000000000000003', channel_id: CHANNEL }); }
      throw Error('Unexpected URL');
    });
    try {
      await h.dc.restart();
      const ctrl = new CutoverController('maple', h.host.db);
      ctrl.stageImport(FP_A, new Date(BASE_DUE - 5000));
      // Implicitly bound during staging of A
      enroll(h.host, compileNotice('maple', 'old_job_a', BASE_DUE));
      handover(ctrl, 1, FP_A, BASE_DUE - 4000);
      changeProgram(h.host, 'old_job_a', 'resume', BASE_DUE);

      // Rollback at epoch 2 -> epoch 3; stage B -> epoch 4; handover B -> epoch 5
      ctrl.rollbackToSource({ expectedEpoch: 2, now: new Date(BASE_DUE - 3000) });
      const stB = ctrl.stageImport(FP_B, new Date(BASE_DUE - 2000));
      assert.equal(stB.epoch, 4);
      const actB = handover(ctrl, 4, FP_B, BASE_DUE - 1000);
      assert.equal(actB.epoch, 5);
      assert.equal(actB.holder, 'candidate');

      // Do NOT reapprove or resume old_job_a; tick before AND after restart!
      await nativeTick(h.app, new Date(BASE_DUE));
      await h.reopen();
      await nativeTick(h.app, new Date(BASE_DUE));
      // Even attempting manual resume of old_job_a under snapshot B must fail!
      assert.throws(() => changeProgram(h.host, 'old_job_a', 'resume', BASE_DUE), /snapshot|generation|mismatch|requalif/i);

      assert.equal(gets, 0, 'S03: zero GETs for old snapshot-A work under snapshot B');
      assert.equal(posts, 0, 'S03: zero POSTs for old snapshot-A work under snapshot B');
      assert.deepEqual(deliveryHistory(h.host, 'old_job_a'), []);
    } finally {
      setNetTransport();
      h.close();
      cleanup();
    }
  });
});

test('S04 new-staging-with-fp: old program explicitly bound to A (no epoch pinned) produces zero deliveries under active snapshot B at epoch 5', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 's04.db');
    const nowRef = { ms: BASE_DUE };
    const h = makeHarness('maple', dir, dbPath, nowRef);
    let gets = 0, posts = 0;
    setNetTransport(async (url, init) => {
      if (String(url) === h.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
      if (init?.method === 'GET') { gets++; return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD }); }
      if (init?.method === 'POST') { posts++; return Response.json({ id: '930000000000000004', channel_id: CHANNEL }); }
      throw Error('Unexpected URL');
    });
    try {
      await h.dc.restart();
      const ctrl = new CutoverController('maple', h.host.db);
      ctrl.stageImport(FP_A, new Date(BASE_DUE - 5000));
      // Explicitly bound to FP_A, NO epoch supplied
      enroll(h.host, compileNotice('maple', 'fp_bound_a', BASE_DUE, { migration: { sourceFingerprint: FP_A } }));
      handover(ctrl, 1, FP_A, BASE_DUE - 4000);
      changeProgram(h.host, 'fp_bound_a', 'resume', BASE_DUE);

      ctrl.rollbackToSource({ expectedEpoch: 2, now: new Date(BASE_DUE - 3000) });
      ctrl.stageImport(FP_B, new Date(BASE_DUE - 2000));
      handover(ctrl, 4, FP_B, BASE_DUE - 1000);

      // Force state='ready' in DB too to prove dispatch itself rejects A under active B
      h.host.db.prepare("UPDATE native_work SET state='ready' WHERE id='fp_bound_a'").run();
      await nativeTick(h.app, new Date(BASE_DUE));
      await h.reopen();
      await nativeTick(h.app, new Date(BASE_DUE));

      assert.equal(gets, 0, 'S04: zero GETs');
      assert.equal(posts, 0, 'S04: zero POSTs under snapshot B for FP_A program');
      assert.deepEqual(deliveryHistory(h.host, 'fp_bound_a'), []);
    } finally {
      setNetTransport();
      h.close();
      cleanup();
    }
  });
});

test('S05 same-source & S06 no-input: valid A@epoch2 delivers once with no restart duplicate; missing dynamic input blocks cleanly then recovers when input arrives', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 's0506.db');
    const nowRef = { ms: BASE_DUE };
    const h = makeHarness('maple', dir, dbPath, nowRef);
    const posted: string[] = [];
    setNetTransport(async (url, init) => {
      if (String(url) === h.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
      if (init?.method === 'GET') return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
      if (init?.method === 'POST') {
        posted.push((JSON.parse(String(init.body)) as { content: string }).content);
        return Response.json({ id: String(930000000000000050 + posted.length), channel_id: CHANNEL });
      }
      throw Error('Unexpected URL');
    });
    try {
      await h.dc.restart();
      const ctrl = new CutoverController('maple', h.host.db);
      ctrl.stageImport(FP_A, new Date(BASE_DUE - 2000));
      handover(ctrl, 1, FP_A, BASE_DUE - 1000);

      // S05: valid A with epoch 2
      enroll(h.host, compileNotice('maple', 'valid_a', BASE_DUE, { migration: { sourceFingerprint: FP_A, epoch: 2 } }));
      changeProgram(h.host, 'valid_a', 'resume', BASE_DUE);
      await nativeTick(h.app, new Date(BASE_DUE));
      assert.equal(posted.length, 1);
      assert.deepEqual(deliveryHistory(h.host, 'valid_a').map((r) => r.status), ['acknowledged']);

      // Restart and tick same occurrence -> zero duplicate
      await h.reopen();
      await nativeTick(h.app, new Date(BASE_DUE));
      assert.equal(posted.length, 1);

      // S06: dynamic weather program with NO staged input -> blocked, zero attempts, zero uncertain/ack receipts
      enroll(h.host, compileNotice('maple', 'dyn_wx', BASE_DUE, { migration: { sourceFingerprint: FP_A, epoch: 2 }, dynamic: true, minutes: 10 }));
      changeProgram(h.host, 'dyn_wx', 'resume', BASE_DUE);
      await nativeTick(h.app, new Date(BASE_DUE));
      assert.equal(posted.length, 1, 'S06: zero attempt when input missing');
      assert.deepEqual(deliveryHistory(h.host, 'dyn_wx'), [], 'S06: zero uncertain or ack delivery');
      const runRow = h.host.db.prepare("SELECT status FROM native_runs WHERE id='dyn_wx' ORDER BY due DESC LIMIT 1").get() as { status: string };
      assert.equal(runRow.status, 'blocked');

      // Supply fresh input on later eligible occurrence -> recovers and delivers!
      nowRef.ms = BASE_DUE + 600_000;
      stageDynamicWorkflowInput(h.host.db, 'maple', 'dyn_wx', {
        sourceScope: 'scope:weather-warning',
        params: {
          area: { latitude: 39.1, longitude: -94.58, radiusMeters: 50_000 },
          observations: [{ id: 'wx-rec', sourceId: 'nws', title: 'Recovered Severe Storm Warning', latitude: 39.1, longitude: -94.58, active: true, verified: true, beginTime: nowRef.ms - 60_000, endTime: nowRef.ms + 3_600_000 }],
        },
        capturedAt: nowRef.ms,
        expiresAt: nowRef.ms + 3_600_000,
      });
      await nativeTick(h.app, new Date(nowRef.ms));
      assert.equal(posted.length, 2, 'S06: recovers on later occurrence once fresh input is available');
      assert.match(posted[1], /Recovered Severe Storm Warning/);
      assert.deepEqual(deliveryHistory(h.host, 'dyn_wx').map((r) => r.status), ['acknowledged']);
    } finally {
      setNetTransport();
      h.close();
      cleanup();
    }
  });
});

test('S07-S10: all four original scheduler probes pass with unconsumed occurrences on held cases', async () => {
  await withStrict(async () => {
    const cases = ['S07-dynamic', 'S08-fixed', 'S09-rollback', 'S10-staged'] as const;
    for (const c of cases) {
      const { dir, cleanup } = tempDir();
      const dbPath = join(dir, `${c}.db`);
      const nowRef = { ms: BASE_DUE };
      const h = makeHarness('maple', dir, dbPath, nowRef);
      const posted: string[] = [];
      setNetTransport(async (url, init) => {
        if (String(url) === h.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
        if (init?.method === 'GET') return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
        if (init?.method === 'POST') {
          posted.push((JSON.parse(String(init.body)) as { content: string }).content);
          return Response.json({ id: String(930000000000000100 + posted.length), channel_id: CHANNEL });
        }
        throw Error('Unexpected URL');
      });
      try {
        await h.dc.restart();
        const ctrl = new CutoverController('maple', h.host.db);
        ctrl.stageImport(FP_A, new Date(BASE_DUE - 2000));
        enroll(h.host, compileNotice('maple', 'probe_job', BASE_DUE, { dynamic: c === 'S07-dynamic' }));
        if (c === 'S10-staged') {
          assert.throws(() => changeProgram(h.host, 'probe_job', 'resume', BASE_DUE));
          await nativeTick(h.app, new Date(BASE_DUE));
          assert.equal(posted.length, 0);
          assert.equal(reviewState(h.host).find((r) => r.id === 'probe_job')!.runs, 0);
          assert.equal(reviewState(h.host).find((r) => r.id === 'probe_job')!.next, BASE_DUE);
        } else {
          handover(ctrl, 1, FP_A, BASE_DUE - 1000);
          changeProgram(h.host, 'probe_job', 'resume', BASE_DUE);
          if (c === 'S07-dynamic') {
            stageDynamicWorkflowInput(h.host.db, 'maple', 'probe_job', {
              sourceScope: 'scope:weather-warning',
              params: {
                area: { latitude: 39.1, longitude: -94.58, radiusMeters: 50_000 },
                observations: [{ id: 'wx-s07', sourceId: 'nws', title: 'Tornado Watch Active', latitude: 39.1, longitude: -94.58, active: true, verified: true, beginTime: BASE_DUE - 60_000, endTime: BASE_DUE + 3_600_000 }],
              },
              capturedAt: BASE_DUE,
              expiresAt: BASE_DUE + 3_600_000,
            });
          }
          if (c === 'S09-rollback') {
            ctrl.rollbackToSource({ expectedEpoch: 2, now: new Date(BASE_DUE - 500) });
          }
          await nativeTick(h.app, new Date(BASE_DUE));
          if (c === 'S09-rollback') {
            assert.equal(posted.length, 0);
            assert.equal(reviewState(h.host).find((r) => r.id === 'probe_job')!.runs, 0);
            assert.equal(reviewState(h.host).find((r) => r.id === 'probe_job')!.next, BASE_DUE);
          } else {
            assert.equal(posted.length, 1);
            if (c === 'S07-dynamic') assert.match(posted[0], /Tornado Watch Active/);
            assert.deepEqual(deliveryHistory(h.host, 'probe_job').map((r) => r.status), ['acknowledged']);
          }
        }
      } finally {
        setNetTransport();
        h.close();
        cleanup();
      }
    }
  });
});

test('S-EXT: same fingerprint across new generation, pre-upgrade persisted row hold, atomic final-delta requalification, Telegram/DM/API paths & 3-agent isolation', async () => {
  await withStrict(async () => {
    const tMig = tempDir();
    const tOrd = tempDir();
    const tThird = tempDir();
    const nowRef = { ms: BASE_DUE };
    const hMig = makeHarness('alpha-mig', tMig.dir, join(tMig.dir, 'mig.db'), nowRef);
    const hOrd = makeHarness('beta-ord', tOrd.dir, join(tOrd.dir, 'ord.db'), nowRef);
    const hThird = makeHarness('gamma-act', tThird.dir, join(tThird.dir, 'act.db'), nowRef);
    const sent: string[] = [];
    setNetTransport(async (url, init) => {
      if (String(url).endsWith('/users/@me')) return Response.json({ id: ACCOUNT, bot: true });
      if (init?.method === 'GET') return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
      if (init?.method === 'POST') {
        sent.push((JSON.parse(String(init.body)) as { content: string }).content);
        return Response.json({ id: String(930000000000000200 + sent.length), channel_id: CHANNEL });
      }
      throw Error('Unexpected URL');
    });

    try {
      await Promise.all([hMig.dc.restart(), hOrd.dc.restart(), hThird.dc.restart()]);

      // 1. Same fingerprint A in generation 1 vs generation 2 (old gen-1 work MUST stay held!)
      const cMig = new CutoverController('alpha-mig', hMig.host.db);
      cMig.stageImport(FP_A, new Date(BASE_DUE - 6000));
      enroll(hMig.host, compileNotice('alpha-mig', 'gen1_tg', BASE_DUE, { channel: 'telegram' }));
      enroll(hMig.host, compileNotice('alpha-mig', 'gen1_dm', BASE_DUE, { channel: 'discord' }));
      handover(cMig, 1, FP_A, BASE_DUE - 5000);
      changeProgram(hMig.host, 'gen1_tg', 'resume', BASE_DUE);
      changeProgram(hMig.host, 'gen1_dm', 'resume', BASE_DUE);
      cMig.rollbackToSource({ expectedEpoch: 2, now: new Date(BASE_DUE - 4000) });

      // Restage SAME fingerprint FP_A in generation 2 and hand over at epoch 5
      cMig.stageImport(FP_A, new Date(BASE_DUE - 3000));
      handover(cMig, 4, FP_A, BASE_DUE - 2000);
      hMig.host.db.prepare("UPDATE native_work SET state='ready' WHERE id IN ('gen1_tg','gen1_dm')").run();
      await nativeTick(hMig.app, new Date(BASE_DUE));
      assert.equal(hMig.getTelegramPosts(), 0, 'gen-1 Telegram job blocked in gen-2 even with same FP_A');
      assert.equal(hMig.getDmPosts(), 0, 'gen-1 DM job blocked in gen-2 even with same FP_A');

      // 2. Pre-upgrade legacy row (present in native_work with no migration_program_bindings row) MUST be held for review!
      enroll(hMig.host, compileNotice('alpha-mig', 'legacy_pre_upgrade', BASE_DUE));
      changeProgram(hMig.host, 'legacy_pre_upgrade', 'resume', BASE_DUE);
      hMig.host.db.prepare("DELETE FROM migration_program_bindings WHERE agent='alpha-mig' AND program_id='legacy_pre_upgrade'").run();
      await nativeTick(hMig.app, new Date(BASE_DUE));
      assert.equal(sent.length, 0, 'pre-upgrade persisted migrated row without binding must be held for review');

      // 3. Atomic final-delta promotion preserves unchanged valid job without stranding it, while invalidating modified job
      const cThird = new CutoverController('gamma-act', hThird.host.db);
      cThird.stageImport(FP_A, new Date(BASE_DUE - 5000));
      enroll(hThird.host, compileNotice('gamma-act', 'unchanged_job', BASE_DUE));
      enroll(hThird.host, compileNotice('gamma-act', 'modified_job', BASE_DUE));
      cThird.handoverToCandidate({
        expectedEpoch: 1,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('q-delta'),
        finalDeltaDigest: FP_B,
        nextSourceFingerprint: FP_B,
        unchangedProgramIds: ['unchanged_job'],
        now: new Date(BASE_DUE - 1000),
      });
      // unchanged_job can resume cleanly under FP_B; modified_job MUST be rejected until re-reviewed!
      changeProgram(hThird.host, 'unchanged_job', 'resume', BASE_DUE);
      assert.throws(() => changeProgram(hThird.host, 'modified_job', 'resume', BASE_DUE), /snapshot|requalif|mismatch/i);

      // 4. Ordinary non-migrated companion works completely unaffected alongside migrated companions!
      enroll(hOrd.host, compileNotice('beta-ord', 'ordinary_job', BASE_DUE));
      changeProgram(hOrd.host, 'ordinary_job', 'resume', BASE_DUE);

      await Promise.all([nativeTick(hThird.app, new Date(BASE_DUE)), nativeTick(hOrd.app, new Date(BASE_DUE))]);
      assert.equal(sent.length, 2, 'unchanged promoted job + ordinary non-migrated companion both succeeded');
      assert.ok(sent.some((s) => s.includes('unchanged_job')));
      assert.ok(sent.some((s) => s.includes('ordinary_job')));
      assert.ok(!sent.some((s) => s.includes('modified_job')));
    } finally {
      setNetTransport();
      hMig.close(); hOrd.close(); hThird.close();
      tMig.cleanup(); tOrd.cleanup(); tThird.cleanup();
    }
  });
});

test('S-API: HTTP POST /api/workflows/:id/resume enforces snapshot/generation ownership after rollback and restaging', async () => {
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
      const host: Host = { agent: MAIN_ID, dir, db: mainApp.store.db };
      const ctrl = new CutoverController(MAIN_ID, mainApp.store.db);
      ctrl.stageImport(FP_A, clock.now);
      enroll(host, compileNotice(MAIN_ID, 'api_stale', BASE_DUE));
      handover(ctrl, 1, FP_A, BASE_DUE + 100);
      ctrl.rollbackToSource({ expectedEpoch: 2 });
      ctrl.stageImport(FP_B, clock.now);
      handover(ctrl, 4, FP_B, BASE_DUE + 200);

      const res = await fetch(`${base}/api/workflows/api_stale/resume`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 403, 'API resume must reject stale snapshot-A workflow under active snapshot B');
      assert.equal(migrationExecutionGate(mainApp.store.db, MAIN_ID, { dir, programId: 'api_stale', programVersion: 1 }).allowed, false);
    } finally {
      front.close();
      mainApp.store.close();
      cleanup();
    }
  });
});

test('S-RACE: two independent DB connections, paused channel lookup ownership loss, and post-transport ambiguity preservation', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 'srace.db');
    const nowRef = { ms: BASE_DUE };
    const h1 = makeHarness('maple', dir, dbPath, nowRef);
    const h2 = makeHarness('maple', dir, dbPath, nowRef);
    let postCount = 0;
    let releaseLookup: (() => void) | null = null;
    let lookupStartedResolve: (() => void) | null = null;
    const lookupStarted = new Promise<void>((r) => {
      lookupStartedResolve = r;
    });
    let failPostAfterCross = false;

    setNetTransport(async (url, init) => {
      if (String(url).endsWith('/users/@me')) return Response.json({ id: ACCOUNT, bot: true });
      if (init?.method === 'GET') {
        if (lookupStartedResolve) {
          lookupStartedResolve();
          lookupStartedResolve = null;
          await new Promise<void>((r) => {
            releaseLookup = r;
          });
        }
        return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
      }
      if (init?.method === 'POST') {
        postCount++;
        if (failPostAfterCross) throw Error('Simulated network timeout after POST crossed transport');
        return Response.json({ id: String(930000000000000900 + postCount), channel_id: CHANNEL });
      }
      throw Error('Unexpected URL');
    });

    try {
      await h1.dc.restart();
      await h2.dc.restart();
      const ctrl1 = new CutoverController('maple', h1.host.db);
      ctrl1.stageImport(FP_A, new Date(BASE_DUE - 4000));
      enroll(h1.host, compileNotice('maple', 'race_lookup', BASE_DUE));
      handover(ctrl1, 1, FP_A, BASE_DUE - 3000);
      changeProgram(h1.host, 'race_lookup', 'resume', BASE_DUE);

      // Start execution on connection 1; pause during Discord GET channel lookup
      const p1 = nativeTick(h1.app, new Date(BASE_DUE));
      await lookupStarted;
      // Roll back ownership via independent connection 2 while lookup is in-flight!
      const ctrl2 = new CutoverController('maple', h2.host.db);
      ctrl2.rollbackToSource({ expectedEpoch: 2, now: new Date(BASE_DUE - 1000) });
      // Release lookup -> MUST NOT POST!
      releaseLookup!();
      await p1;
      assert.equal(postCount, 0, 'Ownership loss during paused channel lookup must prevent POST');

      // Now test post-transport ambiguity: restage B, hand over, enroll a job whose POST crosses transport and times out
      ctrl2.stageImport(FP_B, new Date(BASE_DUE - 500));
      handover(ctrl2, 4, FP_B, BASE_DUE - 100);
      enroll(h2.host, compileNotice('maple', 'post_ambig', BASE_DUE));
      changeProgram(h2.host, 'post_ambig', 'resume', BASE_DUE);
      failPostAfterCross = true;
      await nativeTick(h2.app, new Date(BASE_DUE));
      assert.equal(postCount, 1, 'POST crossed transport once');
      assert.deepEqual(deliveryHistory(h2.host, 'post_ambig').map((r) => r.status), ['uncertain']);

      // Roll back, reopen, and tick again -> MUST preserve uncertain receipt with ZERO automatic retry!
      ctrl2.rollbackToSource({ expectedEpoch: 5, now: new Date(BASE_DUE + 1000) });
      await h2.reopen();
      failPostAfterCross = false;
      await nativeTick(h2.app, new Date(BASE_DUE + 60_000));
      assert.equal(postCount, 1, 'Zero automatic retry of ambiguous post-transport delivery after restart');
      assert.deepEqual(deliveryHistory(h2.host, 'post_ambig').map((r) => r.status), ['uncertain']);
    } finally {
      setNetTransport();
      h1.close();
      h2.close();
      cleanup();
    }
  });
});
