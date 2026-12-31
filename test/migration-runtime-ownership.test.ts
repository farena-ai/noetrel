// Blocker 1 Permanent Regression & Integration Suite: OWN-01 through OWN-14
// Enforces exclusive-writer migration ownership throughout the real production runtime,
// scheduler (nativeTick / dispatch), manual resume, HTTP API, timer, async destination validation,
// consequential database writes, rollback, restart recovery, multi-instance concurrency, and 3-agent isolation.
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import { DiscordBridge } from '../src/bridges/discord.ts';
import type { AppContext } from '../src/chat.ts';
import { CompanionManager, CompanionSettings, MAIN_ID, type Companion } from '../src/companions.ts';
import { CompanionHub, EventHub } from '../src/events.ts';
import { setNetTransport } from '../src/net-guard.ts';
import { loadPersona } from '../src/persona.ts';
import { CutoverController, migrationExecutionGate } from '../src/preservation/cutover.ts';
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
import { ToolRegistry } from '../src/tools/registry.ts';
import { Vault } from '../src/vault.ts';
import { makeApp, ROOT, tempDir, type TestApp } from './helpers.ts';

const GUILD = '123456789012345678';
const CHANNEL = '234567890123456789';
const ACCOUNT = '345678901234567890';
const BASE_DUE = Date.UTC(2026, 11, 29, 14, 0, 0);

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

function makeRoomHarness(agent: string, dir: string, dbPath: string, nowRef: { ms: number }) {
  const db = new DatabaseSync(dbPath);
  const server = { id: GUILD, channelIds: [CHANNEL], skipChannelIds: [] as string[] };
  const cfg = {
    timeZone: 'UTC',
    proactive: { enabled: true, quietStart: 0, quietEnd: 0 },
    discord: { enabled: true, allowServers: true, ownerUserId: '33333', servers: [server] },
  };
  const store = { db, bridgeMenu: () => null };
  const vault = new Vault(dir);
  vault.get = () => 'synthetic-bot-token';
  const app = {
    companionId: agent,
    dataDir: dir,
    store,
    settings: { get: () => cfg },
    redactor: { redact: (x: string) => x },
    vault,
    now: () => new Date(nowRef.ms),
  } as unknown as AppContext;
  const api = 'https://ownership-capture.invalid';
  const dc = new DiscordBridge(app, {
    api,
    connect: () => ({ send() {}, close() {}, onmessage: null, onclose: null }),
  });
  app.bridges = { discord: dc };
  const host: Host = { agent, dir, db };
  return {
    app,
    dc,
    host,
    api,
    server,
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

function compileRoomProgram(agent: string, id: string, due: number, opts?: { migrationEpoch?: number; migrationSourceFingerprint?: string; minutes?: number }) {
  const job = { id: digest(`src-${agent}-${id}`), revision: digest(`rev-${agent}-${id}`), flags: ['outbound'], destination: 'discord' };
  const inv = { agent, fingerprint: digest(`inv-${agent}`), jobs: [job], files: {} };
  const program: Program = {
    id,
    agent,
    version: 1,
    action: 'notify',
    source: job.id,
    body: `Approved notice for ${agent}`,
    route: { channel: 'discord-room', account: ACCOUNT, guild: GUILD, recipient: CHANNEL },
    limit: 5,
    due,
    until: due + 7_200_000,
    ...(opts?.minutes ? { minutes: opts.minutes } : {}),
    ...(opts?.migrationEpoch !== undefined
      ? { migration: { sourceFingerprint: opts.migrationSourceFingerprint ?? digest(`mig-${agent}-${id}`), epoch: opts.migrationEpoch } }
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
    purpose: 'synthetic room delivery',
    fallback: 'hold',
    effects: [{ kind: 'send', outcome: 'preserve', approved: true, channel: 'discord-room', account: ACCOUNT, guild: GUILD, recipient: CHANNEL, proof: digest('proof') }],
  });
}

test('OWN-01: newly staged migrated program remains inactive; resume attempt + nativeTick produces zero transport calls, writes, or acks', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 'store.db');
    const nowRef = { ms: BASE_DUE };
    const h = makeRoomHarness('maple', dir, dbPath, nowRef);
    let gets = 0, posts = 0;
    setNetTransport(async (url, init) => {
      if (String(url) === h.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
      if (init?.method === 'GET') gets++;
      if (init?.method === 'POST') posts++;
      return Response.json({ id: '999', channel_id: CHANNEL });
    });
    try {
      await h.dc.restart();
      const ctrl = new CutoverController('maple', h.host.db);
      ctrl.stageImport(digest('source-snapshot-v1'), new Date(BASE_DUE));
      const compiled = compileRoomProgram('maple', 'staged_notice', BASE_DUE);
      enroll(h.host, compiled);

      // Manual resume must fail closed while staged-inactive / source owns lease (reproduces Mac Probe CASE 4!)
      assert.throws(() => changeProgram(h.host, 'staged_notice', 'resume', BASE_DUE), /held by source|staged/i);

      // Even if someone tampers with native_work state directly in SQLite, nativeTick STILL enforces lease!
      h.host.db.prepare("UPDATE native_work SET state='ready' WHERE id='staged_notice'").run();
      await nativeTick(h.app, new Date(BASE_DUE));

      assert.equal(gets, 0, 'zero channel GET calls while staged inactive');
      assert.equal(posts, 0, 'zero message POST calls while staged inactive');
      assert.deepEqual(deliveryHistory(h.host, 'staged_notice'), [], 'zero delivery receipts while staged inactive');
      // Scheduled occurrence must NOT be consumed while blocked for lack of ownership
      const state = reviewState(h.host).find((r) => r.id === 'staged_notice')!;
      assert.equal(state.runs, 0);
      assert.equal(state.next, BASE_DUE);
    } finally {
      setNetTransport();
      h.close();
      cleanup();
    }
  });
});

test('OWN-02: migrated program with candidate ownership and valid final synchronization executes exactly once through nativeTick', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 'store.db');
    const nowRef = { ms: BASE_DUE };
    const h = makeRoomHarness('maple', dir, dbPath, nowRef);
    let posts = 0;
    setNetTransport(async (url, init) => {
      if (String(url) === h.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
      if (String(url) === h.api + '/channels/' + CHANNEL && init?.method === 'GET') {
        return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
      }
      if (String(url) === h.api + '/channels/' + CHANNEL + '/messages' && init?.method === 'POST') {
        posts++;
        return Response.json({ id: '900000000000000002', channel_id: CHANNEL });
      }
      throw Error('Unexpected URL: ' + String(url));
    });
    try {
      await h.dc.restart();
      const ctrl = new CutoverController('maple', h.host.db);
      ctrl.stageImport(digest('src-02'), new Date(BASE_DUE - 1000));
      const active = ctrl.handoverToCandidate({
        expectedEpoch: 1,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('quiescence-02'),
        finalDeltaDigest: digest('delta-02'),
        now: new Date(BASE_DUE - 500),
      });
      assert.equal(active.holder, 'candidate');
      assert.equal(active.epoch, 2);

      enroll(h.host, compileRoomProgram('maple', 'active_notice', BASE_DUE, { migrationEpoch: 2, migrationSourceFingerprint: digest('src-02') }));
      changeProgram(h.host, 'active_notice', 'resume', BASE_DUE);

      await nativeTick(h.app, new Date(BASE_DUE));
      await nativeTick(h.app, new Date(BASE_DUE + 100));

      assert.equal(posts, 1, 'exactly one intercepted delivery');
      assert.deepEqual(
        deliveryHistory(h.host, 'active_notice').map((r) => r.status),
        ['acknowledged'],
      );
    } finally {
      setNetTransport();
      h.close();
      cleanup();
    }
  });
});

test('OWN-03: stage, hand over, enable workflow, roll back to source, then nativeTick produces zero deliveries and zero new acks', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 'store.db');
    const nowRef = { ms: BASE_DUE };
    const h = makeRoomHarness('maple', dir, dbPath, nowRef);
    let posts = 0;
    setNetTransport(async (url, init) => {
      if (String(url) === h.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
      if (String(url) === h.api + '/channels/' + CHANNEL && init?.method === 'GET') {
        return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
      }
      if (init?.method === 'POST') {
        posts++;
        return Response.json({ id: 'msg-bad', channel_id: CHANNEL });
      }
      throw Error('Unexpected URL');
    });
    try {
      await h.dc.restart();
      const ctrl = new CutoverController('maple', h.host.db);
      ctrl.stageImport(digest('src-03'));
      ctrl.handoverToCandidate({
        expectedEpoch: 1,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('quiescence-03'),
        finalDeltaDigest: digest('delta-03'),
      });
      enroll(h.host, compileRoomProgram('maple', 'rb_notice', BASE_DUE));
      changeProgram(h.host, 'rb_notice', 'resume', BASE_DUE);

      // Roll back to source before due tick (reproduces Mac Probe CASE 3!)
      const rb = ctrl.rollbackToSource({ expectedEpoch: 2 });
      assert.equal(rb.lease.holder, 'source');
      assert.equal(rb.lease.phase, 'rolled-back');

      await nativeTick(h.app, new Date(BASE_DUE));
      assert.equal(posts, 0, 'zero deliveries after rollback');
      assert.deepEqual(deliveryHistory(h.host, 'rb_notice'), [], 'zero new acknowledgements after rollback');
    } finally {
      setNetTransport();
      h.close();
      cleanup();
    }
  });
});

test('OWN-04: execution with a captured stale candidate epoch is rejected before any effect after ownership transitions', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 'store.db');
    const nowRef = { ms: BASE_DUE };
    const h = makeRoomHarness('maple', dir, dbPath, nowRef);
    let posts = 0;
    setNetTransport(async (url, init) => {
      if (String(url) === h.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
      if (init?.method === 'POST') posts++;
      return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
    });
    try {
      await h.dc.restart();
      const ctrl = new CutoverController('maple', h.host.db);
      ctrl.stageImport(digest('src-04'));
      const lease2 = ctrl.handoverToCandidate({
        expectedEpoch: 1,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('q-04a'),
        finalDeltaDigest: digest('d-04a'),
      });
      assert.equal(lease2.epoch, 2);
      // Bind workflow explicitly to epoch 2 & snapshot src-04
      enroll(h.host, compileRoomProgram('maple', 'epoch_bound', BASE_DUE, { migrationEpoch: 2, migrationSourceFingerprint: digest('src-04') }));
      changeProgram(h.host, 'epoch_bound', 'resume', BASE_DUE);

      // Transition ownership: rollback -> epoch 3, then re-handover -> epoch 4 (candidate active, but old epoch 2 is STALE!)
      ctrl.rollbackToSource({ expectedEpoch: 2 });
      const lease4 = ctrl.handoverToCandidate({
        expectedEpoch: 3,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('q-04b'),
        finalDeltaDigest: digest('d-04b'),
      });
      assert.equal(lease4.epoch, 4);

      await nativeTick(h.app, new Date(BASE_DUE));
      assert.equal(posts, 0, 'stale epoch 2 rejected before any transport effect');
      assert.deepEqual(deliveryHistory(h.host, 'epoch_bound'), []);
    } finally {
      setNetTransport();
      h.close();
      cleanup();
    }
  });
});

test('OWN-05: pause execution during async destination validation, roll back before releasing validation promise, assert zero POST', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 'store.db');
    const nowRef = { ms: BASE_DUE };
    const h = makeRoomHarness('maple', dir, dbPath, nowRef);
    let gets = 0, posts = 0;
    let releaseGet!: () => void;
    const getStarted = new Promise<void>((resolve) => {
      setNetTransport(async (url, init) => {
        if (String(url) === h.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
        if (String(url) === h.api + '/channels/' + CHANNEL && init?.method === 'GET') {
          gets++;
          resolve();
          await new Promise<void>((r) => {
            releaseGet = r;
          });
          return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
        }
        if (init?.method === 'POST') {
          posts++;
          return Response.json({ id: 'should-never-send', channel_id: CHANNEL });
        }
        throw Error('Unexpected URL');
      });
    });
    try {
      await h.dc.restart();
      const ctrl = new CutoverController('maple', h.host.db);
      ctrl.stageImport(digest('src-05'));
      ctrl.handoverToCandidate({
        expectedEpoch: 1,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('q-05'),
        finalDeltaDigest: digest('d-05'),
      });
      enroll(h.host, compileRoomProgram('maple', 'race_validate', BASE_DUE));
      changeProgram(h.host, 'race_validate', 'resume', BASE_DUE);

      const tickPromise = nativeTick(h.app, new Date(BASE_DUE));
      await getStarted;
      assert.equal(gets, 1);

      // Roll back while GET /channels/:id is still in flight!
      ctrl.rollbackToSource({ expectedEpoch: 2 });
      releaseGet();
      await tickPromise;

      assert.equal(posts, 0, 'no message POST may occur when ownership is revoked mid-validation');
      const hist = deliveryHistory(h.host, 'race_validate');
      assert.ok(!hist.some((r) => r.status === 'acknowledged'), 'never acknowledged');
    } finally {
      setNetTransport();
      h.close();
      cleanup();
    }
  });
});

test('OWN-06: pause immediately before consequential DB write, revoke ownership and resume, assert unauthorized write is prevented', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 'store.db');
    const nowRef = { ms: BASE_DUE };
    const h = makeRoomHarness('maple', dir, dbPath, nowRef);
    try {
      const ctrl = new CutoverController('maple', h.host.db);
      ctrl.stageImport(digest('src-06'));
      ctrl.handoverToCandidate({
        expectedEpoch: 1,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('q-06'),
        finalDeltaDigest: digest('d-06'),
      });
      h.host.db.exec('CREATE TABLE IF NOT EXISTS memories(id INTEGER PRIMARY KEY, kind TEXT, content TEXT, happened_on TEXT, superseded_by INTEGER)');
      h.host.db.prepare("INSERT INTO memories VALUES(1,'fact','Duplicate fact','2026-12-28',NULL)").run();
      h.host.db.prepare("INSERT INTO memories VALUES(2,'fact','Duplicate fact','2026-12-29',NULL)").run();

      const job = { id: digest('src-op-06'), revision: digest('rev-op-06'), flags: [], destination: 'local' };
      const inv = { agent: 'maple', fingerprint: digest('inv-06'), jobs: [job], files: {} };
      const compiled = compileWork(inv, {
        agent: 'maple',
        inventory: inv.fingerprint,
        revision: job.revision,
        reviewedFlags: [],
        inputs: [],
        writes: ['ops_execution_history'],
        permissions: ['monitor'],
        delivery: 'none',
        fallback: 'hold',
        purpose: 'consequential db write check',
        program: {
          agent: 'maple',
          id: 'db_write_race',
          version: 1,
          source: job.id,
          action: 'monitor',
          body: 'Consolidate memory',
          due: BASE_DUE,
          until: BASE_DUE + 3_600_000,
          limit: 3,
          operation: { area: 'memory-consolidation', params: {} },
        },
      });
      enroll(h.host, compiled);
      changeProgram(h.host, 'db_write_race', 'resume', BASE_DUE);

      // Wrap handle only to pause right before the real production runtime executes the consequential processor write
      const realRt = productionRuntime(h.app);
      let releaseBeforeWrite!: () => void;
      const reachedHandle = new Promise<void>((resolve) => {
        const origHandle = realRt.handle!;
        realRt.handle = async (p, signal) => {
          resolve();
          await new Promise<void>((r) => {
            releaseBeforeWrite = r;
          });
          return origHandle(p, signal);
        };
      });

      const runPromise = dispatch(realRt, 'timer', BASE_DUE);
      await reachedHandle;
      // Revoke ownership right before the DB write runs
      ctrl.rollbackToSource({ expectedEpoch: 2 });
      releaseBeforeWrite();
      await runPromise;

      const runs = h.host.db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name='ops_execution_history'").get() as { n: number };
      const histCount = runs.n ? Number((h.host.db.prepare('SELECT count(*) n FROM ops_execution_history').get() as { n: number }).n) : 0;
      assert.equal(histCount, 0, 'unauthorized consequential DB write must be prevented');
    } finally {
      h.close();
      cleanup();
    }
  });
});

test('OWN-07: restart synthetic application after rollback and reopen DB; migrated work remains inactive', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 'store.db');
    const nowRef = { ms: BASE_DUE };
    const h = makeRoomHarness('maple', dir, dbPath, nowRef);
    let posts = 0;
    setNetTransport(async (url, init) => {
      if (String(url) === h.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
      if (init?.method === 'POST') posts++;
      return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
    });
    try {
      await h.dc.restart();
      const ctrl = new CutoverController('maple', h.host.db);
      ctrl.stageImport(digest('src-07'));
      ctrl.handoverToCandidate({
        expectedEpoch: 1,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('q-07'),
        finalDeltaDigest: digest('d-07'),
      });
      enroll(h.host, compileRoomProgram('maple', 'restart_rb', BASE_DUE));
      changeProgram(h.host, 'restart_rb', 'resume', BASE_DUE);
      ctrl.rollbackToSource({ expectedEpoch: 2 });

      // Full DB close & reopen (simulated application restart)
      h.reopen();
      assert.equal(migrationExecutionGate(h.host.db, 'maple').allowed, false);
      await nativeTick(h.app, new Date(BASE_DUE));
      assert.equal(posts, 0);
      assert.deepEqual(deliveryHistory(h.host, 'restart_rb'), []);
    } finally {
      setNetTransport();
      h.close();
      cleanup();
    }
  });
});

test('OWN-08: direct dispatch, manual resume, timer, API resume, manual execution, and retry all fail closed while source owns lease', async () => {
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
    let posts = 0;
    const api = 'https://own08-capture.invalid';
    const dc = new DiscordBridge(mainApp, { api, connect: () => ({ send() {}, close() {}, onmessage: null, onclose: null }) });
    mainApp.bridges = { discord: dc };
    mainApp.vault.get = () => 'synthetic-token';
    setNetTransport(async (url, init) => {
      if (String(url) === api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
      if (init?.method === 'POST') posts++;
      return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
    });

    try {
      mainApp.settings.update({
        providers: [{ id: 'p', label: 'P', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', local: true }],
        defaultProviderId: 'p',
        defaultModel: 'm',
        ownerName: 'Alex',
        disclosureAcceptedAt: clock.now.toISOString(),
        setupDone: true,
        proactive: { enabled: true, quietStart: 0, quietEnd: 0 },
        discord: { enabled: true, allowServers: true, ownerUserId: '33333', servers: [{ id: GUILD, channelIds: [CHANNEL], skipChannelIds: [] }] },
      });
      await dc.restart();
      await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${(front.address() as AddressInfo).port}`;

      const host: Host = { agent: MAIN_ID, dir, db: mainApp.store.db };
      const ctrl = new CutoverController(MAIN_ID, mainApp.store.db);
      ctrl.stageImport(digest('src-08'));

      // Enroll a timer workflow AND a command-triggered workflow
      enroll(host, compileRoomProgram(MAIN_ID, 'own08_job', BASE_DUE, { minutes: 5 }));

      // 1. Manual changeProgram('resume') fails closed
      assert.throws(() => changeProgram(host, 'own08_job', 'resume', BASE_DUE), /held by source|staged/i);

      // 2. HTTP API POST /api/workflows/:id/resume fails closed with 403
      const apiRes = await fetch(`${base}/api/workflows/own08_job/resume`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(apiRes.status, 403);

      // Force state='ready' to test every execution trigger directly
      mainApp.store.db.prepare("UPDATE native_work SET state='ready' WHERE id='own08_job'").run();

      // 3. Direct dispatch('timer'), dispatch('command'), dispatch('tool'), dispatch('startup'), nativeTick, and retry tick
      const rt = productionRuntime(mainApp);
      assert.equal(await dispatch(rt, 'timer', BASE_DUE), 0);
      assert.equal(await dispatch(rt, 'command', BASE_DUE, 'own08_job'), 0);
      assert.equal(await dispatch(rt, 'tool', BASE_DUE, 'own08_job'), 0);
      assert.equal(await dispatch(rt, 'startup', BASE_DUE), 0);
      await nativeTick(mainApp, new Date(BASE_DUE));
      await nativeTick(mainApp, new Date(BASE_DUE + 300_000));

      assert.equal(posts, 0, 'zero transport attempts across all 6 paths');
      assert.deepEqual(deliveryHistory(host, 'own08_job'), []);
    } finally {
      front.close();
      dc.stop();
      setNetTransport();
      mainApp.store.close();
      cleanup();
    }
  });
});

test('OWN-09: corrupt or removed migration lease metadata for enrolled migration fails closed and reports reason', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 'store.db');
    const nowRef = { ms: BASE_DUE };
    const h = makeRoomHarness('maple', dir, dbPath, nowRef);
    let posts = 0;
    setNetTransport(async (url, init) => {
      if (String(url) === h.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
      if (init?.method === 'POST') posts++;
      return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
    });
    try {
      await h.dc.restart();
      const ctrl = new CutoverController('maple', h.host.db);
      ctrl.stageImport(digest('src-09'));
      ctrl.handoverToCandidate({
        expectedEpoch: 1,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('q-09'),
        finalDeltaDigest: digest('d-09'),
      });
      enroll(h.host, compileRoomProgram('maple', 'corrupt_lease_job', BASE_DUE, { migrationEpoch: 2, migrationSourceFingerprint: digest('src-09') }));
      changeProgram(h.host, 'corrupt_lease_job', 'resume', BASE_DUE);

      // Corrupt 1: invalid phase / missing quiescence digest
      h.host.db.prepare("UPDATE migration_lease SET quiescence_digest = NULL WHERE agent = 'maple'").run();
      const g1 = migrationExecutionGate(h.host.db, 'maple', { expectedEpoch: 2, migrationBound: true });
      assert.equal(g1.allowed, false);
      assert.match(g1.reason ?? '', /quiescence/i);
      await nativeTick(h.app, new Date(BASE_DUE));
      assert.equal(posts, 0);

      // Corrupt 2: delete the lease row entirely for a migration-bound workflow
      h.host.db.prepare("DELETE FROM migration_lease WHERE agent = 'maple'").run();
      const g2 = migrationExecutionGate(h.host.db, 'maple', { expectedEpoch: 2, migrationBound: true });
      assert.equal(g2.allowed, false);
      assert.match(g2.reason ?? '', /missing/i);
      await nativeTick(h.app, new Date(BASE_DUE));
      assert.equal(posts, 0);
    } finally {
      setNetTransport();
      h.close();
      cleanup();
    }
  });
});

test('OWN-10: simultaneous execution of the same due occurrence from two independent runtime instances commits at most one effect', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 'shared.db');
    const nowRef = { ms: BASE_DUE };
    const h1 = makeRoomHarness('maple', dir, dbPath, nowRef);
    const h2 = makeRoomHarness('maple', dir, dbPath, nowRef);
    let posts = 0;
    setNetTransport(async (url, init) => {
      if (String(url) === h1.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
      if (String(url) === h1.api + '/channels/' + CHANNEL && init?.method === 'GET') {
        await new Promise((r) => setTimeout(r, 20));
        return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
      }
      if (String(url) === h1.api + '/channels/' + CHANNEL + '/messages' && init?.method === 'POST') {
        posts++;
        return Response.json({ id: '900000000000000010', channel_id: CHANNEL });
      }
      throw Error('Unexpected URL');
    });
    try {
      await h1.dc.restart();
      await h2.dc.restart();
      const ctrl = new CutoverController('maple', h1.host.db);
      ctrl.stageImport(digest('src-10'));
      ctrl.handoverToCandidate({
        expectedEpoch: 1,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('q-10'),
        finalDeltaDigest: digest('d-10'),
      });
      enroll(h1.host, compileRoomProgram('maple', 'concurrent_job', BASE_DUE));
      changeProgram(h1.host, 'concurrent_job', 'resume', BASE_DUE);

      await Promise.all([nativeTick(h1.app, new Date(BASE_DUE)), nativeTick(h2.app, new Date(BASE_DUE))]);
      assert.equal(posts, 1, 'at most one committed effect across two independent runtime instances');
      assert.deepEqual(
        deliveryHistory(h1.host, 'concurrent_job').map((r) => r.status),
        ['acknowledged'],
      );
    } finally {
      setNetTransport();
      h1.close();
      h2.close();
      cleanup();
    }
  });
});

test('OWN-11: already-started external POST whose outcome becomes unknown during rollback preserves uncertain receipt with zero auto-retry or false ack', async () => {
  await withStrict(async () => {
    const { dir, cleanup } = tempDir();
    const dbPath = join(dir, 'store.db');
    const nowRef = { ms: BASE_DUE };
    const h = makeRoomHarness('maple', dir, dbPath, nowRef);
    let posts = 0;
    let releasePost!: () => void;
    const postCrossed = new Promise<void>((resolve) => {
      setNetTransport(async (url, init) => {
        if (String(url) === h.api + '/users/@me') return Response.json({ id: ACCOUNT, bot: true });
        if (String(url) === h.api + '/channels/' + CHANNEL && init?.method === 'GET') {
          return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
        }
        if (String(url) === h.api + '/channels/' + CHANNEL + '/messages' && init?.method === 'POST') {
          posts++;
          resolve();
          await new Promise<void>((r) => {
            releasePost = r;
          });
          throw Error('Connection reset after request crossed wire');
        }
        throw Error('Unexpected URL');
      });
    });
    try {
      await h.dc.restart();
      const ctrl = new CutoverController('maple', h.host.db);
      ctrl.stageImport(digest('src-11'));
      ctrl.handoverToCandidate({
        expectedEpoch: 1,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('q-11'),
        finalDeltaDigest: digest('d-11'),
      });
      enroll(h.host, compileRoomProgram('maple', 'inflight_post', BASE_DUE, { minutes: 5 }));
      changeProgram(h.host, 'inflight_post', 'resume', BASE_DUE);

      const tickPromise = nativeTick(h.app, new Date(BASE_DUE));
      await postCrossed;
      // Roll back while POST is already in flight across the transport boundary
      ctrl.rollbackToSource({ expectedEpoch: 2 });
      releasePost();
      await tickPromise;

      assert.equal(posts, 1);
      const hist1 = deliveryHistory(h.host, 'inflight_post');
      assert.deepEqual(hist1.map((r) => r.status), ['uncertain'], 'must preserve uncertain receipt, never claim cancelled or acked');

      // Re-handover and tick again: uncertain delivery MUST remain held with zero automatic retry!
      ctrl.handoverToCandidate({
        expectedEpoch: 3,
        sourcePausedConfirmed: true,
        sourceQuiescenceDigest: digest('q-11b'),
        finalDeltaDigest: digest('d-11b'),
      });
      await nativeTick(h.app, new Date(BASE_DUE + 600_000));
      assert.equal(posts, 1, 'zero automatic retry of uncertain delivery');
    } finally {
      setNetTransport();
      h.close();
      cleanup();
    }
  });
});

test('OWN-12: three isolated companions — roll back one while second remains authorized and third is ordinary non-migrated companion', async () => {
  await withStrict(async () => {
    const t1 = tempDir(), t2 = tempDir(), t3 = tempDir();
    const nowRef = { ms: BASE_DUE };
    const hRolled = makeRoomHarness('alpha-one', t1.dir, join(t1.dir, 's.db'), nowRef);
    const hActive = makeRoomHarness('beta-two', t2.dir, join(t2.dir, 's.db'), nowRef);
    const hNormal = makeRoomHarness('gamma-three', t3.dir, join(t3.dir, 's.db'), nowRef);
    const sentBodies: string[] = [];
    setNetTransport(async (url, init) => {
      if (String(url).endsWith('/users/@me')) return Response.json({ id: ACCOUNT, bot: true });
      if (init?.method === 'GET') return Response.json({ id: CHANNEL, type: 0, guild_id: GUILD });
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { content: string };
        sentBodies.push(body.content);
        return Response.json({ id: String(900000000000000100 + sentBodies.length), channel_id: CHANNEL });
      }
      throw Error('Unexpected URL');
    });
    try {
      await Promise.all([hRolled.dc.restart(), hActive.dc.restart(), hNormal.dc.restart()]);

      // Agent 1: migrated & rolled back
      const c1 = new CutoverController('alpha-one', hRolled.host.db);
      c1.stageImport(digest('s1'));
      c1.handoverToCandidate({ expectedEpoch: 1, sourcePausedConfirmed: true, sourceQuiescenceDigest: digest('q1'), finalDeltaDigest: digest('d1') });
      enroll(hRolled.host, compileRoomProgram('alpha-one', 'job_a', BASE_DUE));
      changeProgram(hRolled.host, 'job_a', 'resume', BASE_DUE);
      c1.rollbackToSource({ expectedEpoch: 2 });

      // Agent 2: migrated & active candidate
      const c2 = new CutoverController('beta-two', hActive.host.db);
      c2.stageImport(digest('s2'));
      c2.handoverToCandidate({ expectedEpoch: 1, sourcePausedConfirmed: true, sourceQuiescenceDigest: digest('q2'), finalDeltaDigest: digest('d2') });
      enroll(hActive.host, compileRoomProgram('beta-two', 'job_b', BASE_DUE));
      changeProgram(hActive.host, 'job_b', 'resume', BASE_DUE);

      // Agent 3: ordinary non-migrated companion (no migration_lease row!)
      enroll(hNormal.host, compileRoomProgram('gamma-three', 'job_c', BASE_DUE));
      changeProgram(hNormal.host, 'job_c', 'resume', BASE_DUE);

      await Promise.all([
        nativeTick(hRolled.app, new Date(BASE_DUE)),
        nativeTick(hActive.app, new Date(BASE_DUE)),
        nativeTick(hNormal.app, new Date(BASE_DUE)),
      ]);

      assert.equal(sentBodies.length, 2);
      assert.ok(!sentBodies.some((s) => s.includes('alpha-one')), 'rolled-back companion blocked');
      assert.ok(sentBodies.some((s) => s.includes('beta-two')), 'active migrated companion succeeded');
      assert.ok(sentBodies.some((s) => s.includes('gamma-three')), 'ordinary non-migrated companion unaffected');
    } finally {
      setNetTransport();
      hRolled.close(); hActive.close(); hNormal.close();
      t1.cleanup(); t2.cleanup(); t3.cleanup();
    }
  });
});

test('OWN-13: handover without confirmed source quiescence or final synchronization evidence is rejected', () => {
  const { dir, cleanup } = tempDir();
  const db = new DatabaseSync(join(dir, 's.db'));
  try {
    const ctrl = new CutoverController('maple', db);
    ctrl.stageImport(digest('src-13'));
    assert.throws(
      () => ctrl.handoverToCandidate({ expectedEpoch: 1, sourcePausedConfirmed: false, finalDeltaDigest: digest('d'), sourceQuiescenceDigest: digest('q') }),
      /paused/,
    );
    assert.throws(
      () => ctrl.handoverToCandidate({ expectedEpoch: 1, sourcePausedConfirmed: true, finalDeltaDigest: 'not-a-digest', sourceQuiescenceDigest: digest('q') }),
      /final delta/i,
    );
    assert.throws(
      () => ctrl.handoverToCandidate({ expectedEpoch: 1, sourcePausedConfirmed: true, finalDeltaDigest: digest('d') }),
      /quiescence/i,
    );
    assert.throws(
      () =>
        ctrl.handoverToCandidate({
          expectedEpoch: 1,
          sourcePausedConfirmed: true,
          finalDeltaDigest: digest('d'),
          sourceQuiescenceEvidence: {
            pausedAt: '2026-12-29T10:00:00.000Z',
            lastSourceEventAt: '2026-12-29T10:05:00.000Z', // Activity AFTER pause!
            verificationDigest: digest('v'),
          },
        }),
      /after declared pause/i,
    );
    assert.equal(ctrl.lease().holder, 'source');
  } finally {
    db.close();
    cleanup();
  }
});

test('OWN-14: post-cutover records preserved and revoked permissions never resurrected after rollback + older snapshot restore', () => {
  const { dir, cleanup } = tempDir();
  const db = new DatabaseSync(join(dir, 's.db'));
  try {
    const ctrl = new CutoverController('maple', db);
    ctrl.stageImport(digest('src-14'));
    ctrl.handoverToCandidate({
      expectedEpoch: 1,
      sourcePausedConfirmed: true,
      finalDeltaDigest: digest('delta-14'),
      sourceQuiescenceEvidence: {
        pausedAt: '2026-12-29T12:00:00.000Z',
        lastSourceEventAt: '2026-12-29T11:59:00.000Z',
        verificationDigest: digest('verified-quiet'),
      },
    });
    ctrl.recordPostCutoverData({ epoch: 2, recordId: 'mem-post-1', kind: 'memory', payload: { text: 'Learned after cutover' } });
    ctrl.recordPostCutoverData({ epoch: 2, recordId: 'msg-post-2', kind: 'message', payload: { text: 'Reply after cutover' } });
    ctrl.revokePermission(`discord-room:${GUILD}:${CHANNEL}`);

    const rb = ctrl.rollbackToSource({ expectedEpoch: 2 });
    assert.equal(rb.preservedPostCutover.length, 2);
    assert.equal(rb.preservedPostCutover[0].id, 'mem-post-1');
    assert.equal(rb.preservedPostCutover[1].id, 'msg-post-2');

    // Simulate restoring an older snapshot where the revoked permission had been true
    const olderPerms = ctrl.applyRestoredPermissions({
      [`discord-room:${GUILD}:${CHANNEL}`]: true,
      'telegram:owner': true,
    });
    assert.equal(olderPerms.applied[`discord-room:${GUILD}:${CHANNEL}`], false);
    assert.deepEqual(olderPerms.blockedRevoked, [`discord-room:${GUILD}:${CHANNEL}`]);
    assert.equal(olderPerms.applied['telegram:owner'], true);
  } finally {
    db.close();
    cleanup();
  }
});
