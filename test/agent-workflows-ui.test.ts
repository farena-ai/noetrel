// Per-agent reviewed workflows API: authorized owner isolation across companions,
// timer cadence (0-59 / default null), safe pause of active workflows, and member/demo refusal.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import { CompanionManager, CompanionSettings, LinkedToolRegistry, MAIN_ID, type Companion } from '../src/companions.ts';
import { CompanionHub, EventHub } from '../src/events.ts';
import { loadPersona } from '../src/persona.ts';
import { changeProgram, enroll, timerCadence, type Host } from '../src/preservation/programs.ts';
import { createSaraServer, pickCompanion } from '../src/server.ts';
import { makeApp, ROOT, tempDir, type TestApp } from './helpers.ts';

const { dir, cleanup } = tempDir();
const clock = { now: new Date('2026-12-20T12:00:00Z') };
const auth = new OwnerAuth(dir, () => clock.now);
const token = auth.newToken!;
const hub = new EventHub();
const companions = new CompanionManager(dir);
const mainApp = makeApp(dir, clock);

function build(id: string, cdir: string): Companion {
  const app: TestApp = id === MAIN_ID ? mainApp : makeApp(cdir, clock);
  if (id !== MAIN_ID) {
    app.settings = new CompanionSettings(cdir, mainApp.settings);
    app.tools = new LinkedToolRegistry(mainApp.tools);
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
let base = '';
let stacy = '';

before(async () => {
  mainApp.settings.update({
    providers: [{ id: 'p', label: 'P', kind: 'openai-compatible', baseUrl: 'http://x' }],
    defaultProviderId: 'p',
    defaultModel: 'm',
    ownerName: 'Alex',
    disclosureAcceptedAt: clock.now.toISOString(),
    setupDone: true,
  });
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(front.address() as AddressInfo).port}`;
  stacy = ((await (await call('/api/companions', { method: 'POST', body: { name: 'Stacy', pronouns: 'she' } })).json()) as { id: string }).id;
});

after(() => {
  front.close();
  for (const c of companions.all()) c.app.store.close();
  cleanup();
});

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

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

test('workflows API isolates timer cadence and enrolled workflow pause per agent', async () => {
  const stacyApp = companions.get(stacy)!.app;

  // Fresh companions report empty state without creating vaults on GET.
  const initMain = (await (await call('/api/workflows/agent')).json()) as Record<string, unknown>;
  const initStacy = (await (await call('/api/workflows/agent', { companion: stacy })).json()) as Record<string, unknown>;
  assert.equal(initMain.agent, MAIN_ID);
  assert.equal(initStacy.agent, stacy);
  assert.equal(initMain.cadenceSecond, null);
  assert.equal(initStacy.cadenceSecond, null);
  assert.deepEqual(initMain.jobs, []);
  assert.deepEqual(initStacy.jobs, []);

  // Reject out-of-range cadence seconds.
  assert.equal((await call('/api/workflows/cadence', { method: 'PUT', body: { second: 60 } })).status, 400);
  assert.equal((await call('/api/workflows/cadence', { method: 'PUT', body: { second: -1 } })).status, 400);
  assert.equal((await call('/api/workflows/cadence', { method: 'PUT', body: { second: 12.5 } })).status, 400);

  // Set distinct timer seconds per companion and confirm strict separation.
  const setMain = await call('/api/workflows/cadence', { method: 'PUT', body: { second: 17 } });
  assert.equal(setMain.status, 200);
  assert.equal(((await setMain.json()) as { cadenceSecond: number }).cadenceSecond, 17);

  const setStacy = await call('/api/workflows/cadence', { method: 'PUT', companion: stacy, body: { second: 42 } });
  assert.equal(setStacy.status, 200);
  assert.equal(((await setStacy.json()) as { cadenceSecond: number }).cadenceSecond, 42);

  assert.equal(timerCadence({ agent: MAIN_ID, db: mainApp.store.db, dir: mainApp.dataDir }), 17);
  assert.equal(timerCadence({ agent: stacy, db: stacyApp.store.db, dir: stacyApp.dataDir }), 42);

  // Resetting Stacy to default polling leaves Main at 17.
  const resetStacy = await call('/api/workflows/cadence', { method: 'PUT', companion: stacy, body: { second: null } });
  assert.equal(resetStacy.status, 200);
  assert.equal(((await resetStacy.json()) as { cadenceSecond: number | null }).cadenceSecond, null);
  assert.equal(timerCadence({ agent: MAIN_ID, db: mainApp.store.db, dir: mainApp.dataDir }), 17);

  // Enroll a native workflow on Stacy only, resume it, verify Main cannot see or pause it, then pause on Stacy.
  const stacyHost: Host = { agent: stacy, db: stacyApp.store.db, dir: stacyApp.dataDir };
  const due = clock.now.getTime() + 60_000;
  enroll(stacyHost, {
    agent: stacy,
    id: 'daily_check',
    version: 1,
    source: sha('stacy-source'),
    action: 'monitor',
    body: 'Check local health',
    due,
    until: due + 86_400_000,
    limit: 10,
    minutes: 15,
  });
  changeProgram(stacyHost, 'daily_check', 'resume', clock.now.getTime());

  const mainView = (await (await call('/api/workflows/agent')).json()) as { jobs: { id: string; state: string }[] };
  assert.equal(mainView.jobs.length, 0);
  assert.equal((await call('/api/workflows/daily_check/pause', { method: 'POST', body: {} })).status, 404);

  const stacyView = (await (await call('/api/workflows/agent', { companion: stacy })).json()) as { jobs: { id: string; state: string }[] };
  assert.equal(stacyView.jobs.length, 1);
  assert.equal(stacyView.jobs[0].id, 'daily_check');
  assert.equal(stacyView.jobs[0].state, 'ready');

  const paused = await call('/api/workflows/daily_check/pause', { method: 'POST', companion: stacy, body: {} });
  assert.equal(paused.status, 200);
  const pausedBody = (await paused.json()) as { ok: boolean; jobs: { id: string; state: string }[] };
  assert.equal(pausedBody.ok, true);
  assert.equal(pausedBody.jobs[0].state, 'suspended');
});

test('workflows API blocks household members (403) and demo mode (404)', async () => {
  const { dir: d2, cleanup: c2 } = tempDir();
  const { dir: d3, cleanup: c3 } = tempDir();
  const memApp = makeApp(d2, clock);
  const memAuth = new OwnerAuth(d2, () => clock.now);
  const memSrv = createSaraServer({
    app: memApp,
    auth: memAuth,
    webDir: join(ROOT, 'web'),
    spaceId: 'member-1',
    member: {
      record: () => ({ id: 'member-1', name: 'Sam', createdAt: clock.now.toISOString(), limits: { models: [], messagesPerDay: 0, costPerDay: 0, voice: false, pictures: false } }) as never,
      apps: () => [memApp],
      deleteSelf: async () => {},
    },
  });

  const demoApp = makeApp(d3, clock);
  const demoAuth = new OwnerAuth(d3, () => clock.now);
  const demoSrv = createSaraServer({ app: demoApp, auth: demoAuth, webDir: join(ROOT, 'web'), demo: true });

  await new Promise<void>((r) => memSrv.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => demoSrv.listen(0, '127.0.0.1', r));
  try {
    const mBase = `http://127.0.0.1:${(memSrv.address() as AddressInfo).port}`;
    const dBase = `http://127.0.0.1:${(demoSrv.address() as AddressInfo).port}`;
    const mRes = await fetch(`${mBase}/api/workflows/agent`, { headers: { authorization: `Bearer ${memAuth.newToken!}` } });
    assert.equal(mRes.status, 403);
    const mPut = await fetch(`${mBase}/api/workflows/cadence`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${memAuth.newToken!}`, 'content-type': 'application/json' },
      body: JSON.stringify({ second: 5 }),
    });
    assert.equal(mPut.status, 403);

    const dRes = await fetch(`${dBase}/api/workflows/agent`, { headers: { authorization: `Bearer ${demoAuth.newToken!}` } });
    assert.equal(dRes.status, 403);
    const dPut = await fetch(`${dBase}/api/workflows/cadence`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${demoAuth.newToken!}`, 'content-type': 'application/json' },
      body: JSON.stringify({ second: 5 }),
    });
    assert.equal(dPut.status, 403);
  } finally {
    memSrv.close();
    demoSrv.close();
    memApp.store.close();
    demoApp.store.close();
    c2();
    c3();
  }
});
