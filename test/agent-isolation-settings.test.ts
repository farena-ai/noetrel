// Agent isolation audit: per-agent settings never bleed across companions;
// inheriting settings follow Main until customized and reset cleanly; strictAgents is reported.
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import { CompanionManager, CompanionSettings, LinkedToolRegistry, MAIN_ID, type Companion } from '../src/companions.ts';
import { CompanionHub, EventHub } from '../src/events.ts';
import { LibraryStore } from '../src/library/store.ts';
import { loadPersona } from '../src/persona.ts';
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
  app.library = new LibraryStore(app.store.db, cdir);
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

const json = async (path: string, opts: Parameters<typeof call>[1] = {}) =>
  (await call(path, opts)).json() as Promise<Record<string, unknown>>;

test('Tier 1 isolation: Discord intelligence, expressiveCalls, alerts, memoryTidy, defaultLook, and talkLanguage never bleed across agents', async () => {
  const stacyApp = companions.get(stacy)!.app;

  // Discord intelligence via real API route
  const rMain = await call('/api/bridges/intelligence', {
    method: 'PUT',
    body: { channels: ['111111111111111111'], awareness: 'media', participation: 'selective', depth: 'deep', recall: 'strict', delay: 800 },
  });
  assert.equal(rMain.status, 200);
  const rStacy = await call('/api/bridges/intelligence', {
    method: 'PUT',
    companion: stacy,
    body: { channels: ['222222222222222222'], awareness: 'context', participation: 'direct', depth: 'quick', recall: 'rich', delay: 2000 },
  });
  assert.equal(rStacy.status, 200);

  const mainInt = (await json('/api/bridges/intelligence')).settings as Record<string, unknown>;
  const stacyInt = (await json('/api/bridges/intelligence', { companion: stacy })).settings as Record<string, unknown>;
  assert.deepEqual(mainInt.channels, ['111111111111111111']);
  assert.deepEqual(stacyInt.channels, ['222222222222222222']);
  assert.equal(mainInt.awareness, 'media');
  assert.equal(stacyInt.awareness, 'context');
  assert.equal(mainInt.participation, 'selective');
  assert.equal(stacyInt.participation, 'direct');

  // expressiveCalls, alerts, memoryTidy, defaultLook, talkLanguage
  mainApp.settings.update({
    expressiveCalls: true,
    alerts: { feeds: { reminders: { where: 'chat', conversationId: 'main-chat' } } },
    memoryTidy: { on: true, model: 'local' },
    defaultLook: 'she',
    talkLanguage: 'en',
  });
  assert.equal(stacyApp.settings.get().expressiveCalls, undefined);
  assert.equal(stacyApp.settings.get().alerts, undefined);
  assert.equal(stacyApp.settings.get().memoryTidy, undefined);
  assert.equal(stacyApp.settings.get().defaultLook, undefined);
  assert.equal(stacyApp.settings.get().talkLanguage, undefined);

  stacyApp.settings.update({
    expressiveCalls: false,
    alerts: { feeds: { reminders: { where: 'chat', conversationId: 'stacy-chat' } } },
    memoryTidy: { on: false, model: 'any' },
    defaultLook: 'they',
    talkLanguage: 'es',
  });
  assert.equal(mainApp.settings.get().expressiveCalls, true);
  assert.equal(mainApp.settings.get().alerts?.feeds?.reminders?.conversationId, 'main-chat');
  assert.equal(mainApp.settings.get().memoryTidy?.on, true);
  assert.equal(mainApp.settings.get().defaultLook, 'she');
  assert.equal(mainApp.settings.get().talkLanguage, 'en');
  assert.equal(stacyApp.settings.get().expressiveCalls, false);
  assert.equal(stacyApp.settings.get().alerts?.feeds?.reminders?.conversationId, 'stacy-chat');
  assert.equal(stacyApp.settings.get().memoryTidy?.on, false);
  assert.equal(stacyApp.settings.get().defaultLook, 'they');
  assert.equal(stacyApp.settings.get().talkLanguage, 'es');
});

test('Tier 2 inheriting settings follow Main until customized per agent and reset via DELETE /api/companions/current/own', async () => {
  const stacyApp = companions.get(stacy)!.app;
  const st = stacyApp.settings as CompanionSettings;

  // Main updates propagate while Stacy has no override.
  mainApp.settings.update({
    historyBudgetMode: 'full',
    nextAsk: { mode: 'on', paid: false },
    contradict: { on: true, mode: 'mention' },
    lean: { tools: { mode: 'off' } as never },
    turnBudgets: { coding: { on: true, tokens: 120_000, steps: 20 } },
    sandboxGate: { mode: 'every' },
  });
  assert.equal(stacyApp.settings.get().historyBudgetMode, 'full');
  assert.equal(stacyApp.settings.get().nextAsk?.mode, 'on');
  assert.equal(stacyApp.settings.get().contradict?.mode, 'mention');
  assert.equal(stacyApp.settings.get().sandboxGate?.mode, 'every');
  assert.deepEqual(st.ownKeys(), []);

  // Customizing for Stacy leaves Main unchanged.
  stacyApp.settings.update({
    historyBudgetMode: 'fixed',
    historyBudgetChars: 64_000,
    nextAsk: { mode: 'off', paid: false },
    sandboxGate: { mode: 'off' },
  });
  assert.equal(mainApp.settings.get().historyBudgetMode, 'full');
  assert.equal(mainApp.settings.get().nextAsk?.mode, 'on');
  assert.equal(mainApp.settings.get().sandboxGate?.mode, 'every');
  assert.equal(stacyApp.settings.get().historyBudgetMode, 'fixed');
  assert.equal(stacyApp.settings.get().historyBudgetChars, 64_000);
  assert.equal(stacyApp.settings.get().nextAsk?.mode, 'off');
  assert.equal(stacyApp.settings.get().sandboxGate?.mode, 'off');

  const own = (await json('/api/companions/current/own', { companion: stacy })).own as string[];
  for (const k of ['historyBudgetMode', 'historyBudgetChars', 'nextAsk', 'sandboxGate']) {
    assert.ok(own.includes(k), `expected ${k} in ownKeys`);
  }

  // Resetting returns Stacy to Main's values.
  const del = await call('/api/companions/current/own?keys=historyBudgetMode,historyBudgetChars,nextAsk,sandboxGate', {
    method: 'DELETE',
    companion: stacy,
  });
  assert.equal(del.status, 200);
  assert.equal(stacyApp.settings.get().historyBudgetMode, 'full');
  assert.equal(stacyApp.settings.get().nextAsk?.mode, 'on');
  assert.equal(stacyApp.settings.get().sandboxGate?.mode, 'every');
});

test('strict isolation status is reported on companion, memory, library, and access endpoints', async () => {
  const prev = process.env.NOETREL_STRICT_AGENTS;
  try {
    delete process.env.NOETREL_STRICT_AGENTS;
    assert.equal((await json('/api/companions')).strict, false);
    assert.equal((await json('/api/memory/settings')).strict, false);
    assert.equal((await json('/api/library/settings')).strict, false);
    assert.equal((await json('/api/companion-access')).strict, false);

    process.env.NOETREL_STRICT_AGENTS = '1';
    assert.equal((await json('/api/companions')).strict, true);
    assert.equal((await json('/api/memory/settings')).strict, true);
    assert.equal((await json('/api/library/settings')).strict, true);
    assert.equal((await json('/api/companion-access')).strict, true);
  } finally {
    if (prev === undefined) delete process.env.NOETREL_STRICT_AGENTS;
    else process.env.NOETREL_STRICT_AGENTS = prev;
  }
});
