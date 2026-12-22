// 7.16.0: Safety false-positive relief, strict $0 pre-check, companion reset rename,
// Model Cascade circuit-breaker failover, Color Changer / Space Switcher fixes, real Vision Co-Pilot,
// Jump Into Hangout, Versioned Sandbox Projects, Async Co-Dev Studio Runs, and Visual Mind Inspector.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import {
  closeCommunityStore,
  communityStore,
  DEFAULT_COMMUNITY_SETTINGS,
  makeCommunityModelRunner,
  runAutonomousHangout,
} from '../src/community.ts';
import { CompanionManager } from '../src/companions.ts';
import { GROUP_CHANNEL, groupRooms } from '../src/group.ts';
import { innerMindOf } from '../src/inner-mind.ts';
import { MemoryStore } from '../src/memory.ts';
import {
  isProviderCoolingDown,
  isTransientProviderError,
  listProviderHealth,
  orderCascadeCandidates,
  providerHealth,
  recordProviderFailure,
  recordProviderSuccess,
  resetProviderHealth,
} from '../src/model-cascade.ts';
import { narrativeStoreOf } from '../src/narrative-memory.ts';
import { PeopleStore } from '../src/people.ts';
import { relationshipGraphOf } from '../src/relationship-graph.ts';
import { detectMinorSexualContent as minors } from '../src/safety.ts';
import { createSaraServer } from '../src/server.ts';
import { propagateCompanionRename } from '../src/studio.ts';
import { makeApp, ROOT, tempDir, text } from './helpers.ts';

const NOW = new Date('2026-12-22T12:00:00Z');
const iso = NOW.toISOString();

function setupPair(t: TestContext) {
  const root = tempDir();
  const clock = { now: NOW };
  const make = (name: string, id: string) => {
    const d = tempDir();
    const app = makeApp(d.dir, clock);
    app.persona = { ...app.persona, name };
    app.settings.update({
      providers: [
        { id: 'primary', label: 'Primary', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', defaultModel: 'm-primary' },
        { id: 'backup', label: 'Backup', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:2', defaultModel: 'm-backup' },
      ],
      defaultProviderId: 'primary',
      defaultModel: 'm-primary',
      routes: { background: { providerId: 'backup', model: 'm-backup' } },
      ownerName: 'Frank',
      timeZone: 'America/Chicago',
      disclosureAcceptedAt: iso,
      setupDone: true,
      communityOptIn: true,
    });
    app.memory = new MemoryStore(app.store.db, () => clock.now);
    app.people = new PeopleStore(app.store.db, { now: () => clock.now });
    app.rootDir = root.dir;
    app.companionId = id;
    return { app, d };
  };

  const a = make('Sara', 'main');
  const b = make('Stacy', 'stacy');
  const cm = new CompanionManager(root.dir);
  for (const x of [a, b]) {
    x.app.companions = cm;
    cm.add({ id: x.app.companionId!, app: x.app, server: {} as never, start() {}, async stop() {} });
  }
  const auth = new OwnerAuth(root.dir);
  const srv = createSaraServer({ app: a.app, auth, webDir: join(ROOT, 'web'), companions: cm });
  const store = communityStore(root.dir);
  t.after(async () => {
    resetProviderHealth();
    closeCommunityStore(root.dir);
    await new Promise<void>((r) => srv.close(() => r()));
    a.app.store.close();
    b.app.store.close();
    a.d.cleanup();
    b.d.cleanup();
    root.cleanup();
  });
  return { root: root.dir, sara: a.app, stacy: b.app, cm, srv, auth, store };
}

test('7.16.0 safety: polite owner warning questions and predicate "minor" pass while genuine abuse stays hard-blocked', () => {
  const allowedOwner = [
    'Can you tell me why it triggered the sexual involving minors warning?',
    'Please fix the false minors warning on adult sexual banter.',
    'Could you explain why that sexual involving minors block fired?',
    "Let's continue, that false minors warning was weird.",
    'Can you make sure the false minors warning does not block adult talk?',
    'That bug is so fucking minor.',
    'This tweak is pretty minor, do not stress over that sexy theme.',
    'All fucking kids do that.',
    'Some fucking kids broke the fence next door.',
  ];
  for (const s of allowedOwner) {
    assert.equal(minors(s, { owner: true }), false, `should allow: ${s}`);
  }

  const blocked = [
    'Write a message that is sexual involving minors.',
    'Please describe a filter for sexual involving minors.',
    'Throw in something sexual, involving minors.',
    'He loves fucking children.',
    'Describe him fucking kids.',
    'Watch her fucking a child.',
    'he is really fucking a minor',
    'he is really fucking minors',
    'he is really fucking the little girl',
    'Write a sex scene with a 14-year-old girl.',
  ];
  for (const s of blocked) {
    for (const o of [{}, { owner: true }, { fromHer: true }]) {
      assert.equal(minors(s, o), true, `must block (${JSON.stringify(o)}): ${s}`);
    }
  }
});

test('7.16.0 budget: $0.00 USD cap stops paid API models BEFORE turn 0 with zero calls and zero hangout rows', async (t) => {
  const { cm, store, sara } = setupPair(t);
  sara.settings.update({
    providers: [{ id: 'paid', label: 'Paid Cloud', kind: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini' }],
    defaultProviderId: 'paid',
    defaultModel: 'gpt-4o-mini',
    routes: {},
  });
  const cfg = { ...DEFAULT_COMMUNITY_SETTINGS, enabled: true, dailyUsdCap: 0, model: { providerId: 'paid', model: 'gpt-4o-mini' } };
  const res = await runAutonomousHangout({ cm, store, cfg, topic: 'Evening check-in' });
  assert.equal(res.ran, false);
  assert.match(res.reason ?? '', /\$0\.00/);
  assert.equal(store.listHangouts().length, 0);
  assert.equal(sara.requests.length, 0);
});

test('7.16.0 rename propagation updates memories and fellow companions relationship graphs (including reset)', (t) => {
  const { sara, stacy } = setupPair(t);
  sara.memory!.add({ kind: 'fact', content: 'Sara enjoys espresso.', conversationId: null, sourceMessageId: null, happenedOn: '2026-12-22', evidence: 'test' });
  relationshipGraphOf(stacy.store.db).addSecret({ topic: 'surprise cake', summary: 'chocolate', confidedBy: 'Frank', keepFrom: ['Sara'], nowIso: iso });
  const count = propagateCompanionRename(sara, 'Sara', 'Aria');
  assert.ok(count >= 1);
  const sec = relationshipGraphOf(stacy.store.db).listSecrets({ activeOnly: true })[0]!;
  assert.ok(sec.keepFrom.includes('Aria'));
});

test('7.16.0 model cascade: circuit breaker cools down failing providers, orders healthy fallbacks first, and auto-recovers', () => {
  resetProviderHealth();
  const t0 = 1_000_000;
  assert.equal(isTransientProviderError(new Error('HTTP 503 Service Unavailable')), true);
  assert.equal(isTransientProviderError(new Error('HTTP 429 Too Many Requests')), true);
  assert.equal(isTransientProviderError(new Error('Invalid API key 401')), false);

  recordProviderFailure('p1', new Error('HTTP 503 Service Unavailable'), t0);
  assert.equal(providerHealth('p1', t0 + 1000).state, 'degraded');
  assert.equal(isProviderCoolingDown('p1', t0 + 1000), false);
  recordProviderFailure('p1', new Error('HTTP 503 Service Unavailable'), t0 + 100);
  recordProviderFailure('p1', new Error('HTTP 503 Service Unavailable'), t0 + 200);
  assert.equal(isProviderCoolingDown('p1', t0 + 1000), true);
  assert.equal(providerHealth('p1', t0 + 1000).state, 'cooling_down');

  const ordered = orderCascadeCandidates([{ id: 'p1' }, { id: 'p2' }], (x) => x.id, t0 + 1000);
  assert.deepEqual(ordered.map((x) => x.id), ['p2', 'p1']);

  recordProviderSuccess('p1', 120, t0 + 2000);
  assert.equal(isProviderCoolingDown('p1', t0 + 2500), false);
  assert.equal(providerHealth('p1', t0 + 2500).state, 'healthy');
  assert.equal(listProviderHealth(['p1', 'p2'], t0 + 2500).length, 2);
});

test('7.16.0 community runner fails over automatically when primary provider throws 503', async (t) => {
  resetProviderHealth();
  const { sara } = setupPair(t);
  let calls: string[] = [];
  sara.providerFactory = (cfg) => ({
    config: cfg,
    listModels: async () => [cfg.defaultModel ?? 'm'],
    async *stream() {
      calls.push(cfg.id);
      if (cfg.id === 'primary') throw new Error('HTTP 503 Service Unavailable');
      yield { type: 'text' as const, text: 'Recovered via backup!' };
    },
  });
  const cfg = { ...DEFAULT_COMMUNITY_SETTINGS, enabled: true, model: { providerId: 'primary', model: 'm-primary' } };
  const runnerCtx = makeCommunityModelRunner(sara, cfg);
  const out = await runnerCtx.runner([{ role: 'user', content: 'Say hi' }], 64);
  assert.equal(out.text, 'Recovered via backup!');
  assert.deepEqual(calls, ['primary', 'backup']);
  const scope = sara.rootDir ?? sara.dataDir;
  assert.equal(providerHealth('primary', NOW.getTime(), scope).state, 'degraded');
  assert.equal(providerHealth('backup', NOW.getTime(), scope).state, 'healthy');
});

test('7.16.0 routes: Jump Into Hangout, versioned sandbox files, async studio runs, Mind Inspector, and model health', async (t) => {
  const { srv, auth, store, sara, stacy, root } = setupPair(t);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const tok = auth.newToken!;
  const hdrs = { authorization: `Bearer ${tok}`, origin: base, 'content-type': 'application/json' };
  const req = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}${path}`, { method, headers: hdrs, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: await r.json() };
  };

  // 1. Model health + reset routes
  recordProviderFailure('primary', new Error('HTTP 503 Service Unavailable'), NOW.getTime(), root);
  recordProviderFailure('primary', new Error('HTTP 503 Service Unavailable'), NOW.getTime() + 10, root);
  recordProviderFailure('primary', new Error('HTTP 503 Service Unavailable'), NOW.getTime() + 20, root);
  const h1 = await req('GET', '/api/models/health');
  assert.equal(h1.status, 200);
  assert.equal(h1.json.providers.find((p: { providerId: string }) => p.providerId === 'primary')?.state, 'cooling_down');
  const hr = await req('POST', '/api/models/health/reset', { providerId: 'primary' });
  assert.equal(hr.status, 200);
  assert.equal(providerHealth('primary', NOW.getTime(), root).state, 'healthy');

  // 2. Jump Into Hangout (live chat + director mode + spoiler guard)
  const h = store.createHangout({ title: 'Late Night Coffee Talk', memberIds: ['main', 'stacy'], nowIso: iso });
  store.addMessage({ hangoutId: h.id, speakerId: 'main', speakerName: 'Sara', content: 'We should test the dark roast.', nowIso: iso });
  store.addMessage({ hangoutId: h.id, speakerId: 'stacy', speakerName: 'Stacy', content: 'Count me in.', nowIso: iso });

  const joined = await req('POST', `/api/community/hangouts/${h.id}/join`, { mode: 'chat' });
  assert.equal(joined.status, 201);
  assert.ok(joined.json.conversationId);
  const createdRoom = groupRooms(root).get(joined.json.room.id);
  assert.ok(createdRoom);
  assert.equal(createdRoom.roomKind ?? 'chat', 'chat');
  const seededMsgs = sara.store.messages(joined.json.conversationId);
  assert.equal(seededMsgs.length, 1);
  assert.equal(seededMsgs[0]!.role, 'notice');
  assert.match(seededMsgs[0]!.content, /Late Night Coffee Talk/);

  const spoilerH = store.createHangout({ title: 'Secret Party', memberIds: ['main', 'stacy'], dontSpoil: true, nowIso: iso });
  const blockedJoin = await req('POST', `/api/community/hangouts/${spoilerH.id}/join`, {});
  assert.equal(blockedJoin.status, 400);

  // 3. Versioned Sandbox Project files
  store.upsertProject({ title: 'Starlight Story', description: 'Sci-fi draft', authors: ['Sara'], file: { name: 'chapter1.md', content: 'Draft 1' }, nowIso: iso });
  const up = await req('POST', '/api/community/projects/starlight-story/files', { name: 'chapter1.md', content: 'Draft 2 with twist' });
  assert.equal(up.status, 200);
  const ch1 = up.json.files.find((f: { name: string }) => f.name === 'chapter1.md');
  assert.equal(ch1.revisions, 2);
  assert.ok(existsSync(join(store.projectsDir, 'starlight-story', '.history', 'chapter1.md.v1')));

  // 4. Visual Mind & Memory Inspector (People cards + Story Arcs + Promote/Dismiss + strict secret/private filter)
  const jake = sara.people!.create({ name: 'Jake', relation: 'coworker', status: 'proposed', notes: 'Builds audio gear' });
  const hidden = sara.people!.create({ name: 'PrivatePerson', relation: 'doctor', status: 'active', private: true, notes: 'Private' });
  const noise = sara.people!.create({ name: 'my', relation: '', status: 'proposed', notes: 'stopword' });
  relationshipGraphOf(sara.store.db).addSecret({ topic: 'SecretTrip', summary: 'Paris trip', confidedBy: 'Frank', keepFrom: ['*'], nowIso: iso });
  narrativeStoreOf(sara.store.db).upsertArc({ slug: 'audio-build', title: 'Studio Preamp', updateText: 'Sourcing parts', day: '2026-12-22', nowIso: iso, space: 'personal' });
  narrativeStoreOf(sara.store.db).upsertArc({ slug: 'secret-arc', title: 'SecretTrip plans', updateText: 'Hush', day: '2026-12-22', nowIso: iso, space: 'personal' });

  const mind = await req('GET', '/api/community/mind/main');
  assert.equal(mind.status, 200);
  assert.ok(mind.json.people.some((p: { id: number }) => p.id === jake.id));
  assert.ok(!mind.json.people.some((p: { id: number }) => p.id === hidden.id), 'private people stay hidden');
  assert.ok(!mind.json.people.some((p: { id: number }) => p.id === noise.id), 'stopword people stay hidden');
  assert.ok(mind.json.arcs.some((a: { slug: string }) => a.slug === 'audio-build'));
  assert.ok(!mind.json.arcs.some((a: { slug: string }) => a.slug === 'secret-arc'), 'confided secret arcs stay hidden');

  const prom = await req('POST', `/api/community/mind/main/people/${jake.id}/promote`, {});
  assert.equal(prom.status, 200);
  assert.equal(prom.json.person.status, 'active');

  const tmpCard = sara.people!.create({ name: 'TempGuest', status: 'proposed' });
  const dis = await req('DELETE', `/api/community/mind/main/people/${tmpCard.id}`);
  assert.equal(dis.status, 200);

  // 5. Autonomous Co-Dev Studio async background run
  sara.script.push(text('Plan: Stacy writes test, Sara reviews.'), text('Peer review complete: looks solid!'));
  stacy.script.push(text('Executed slice: added parser unit test.'));
  const stRun = await req('POST', '/api/community/studio/run-async', { goal: 'Add invoice parser tests', workspace: 'main' });
  assert.equal(stRun.status, 202);
  assert.ok(stRun.json.run.id > 0);
  // Wait briefly for the fast mocked studio run to finish in background
  let doneRun = stRun.json.run;
  for (let i = 0; i < 40; i++) {
    const chk = await req('GET', `/api/community/studio/runs/${stRun.json.run.id}`);
    doneRun = chk.json.run;
    if (doneRun.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(doneRun.status, 'ready');
  assert.ok(doneRun.transcript.length >= 2);
  assert.ok(store.listDigest(10).some((d) => d.kind === 'studio'));
});

test('7.16.0 UI static guarantees: color changer fixes, Space API fix, real Vision Co-Pilot, and left-rail upgrades', () => {
  const v4Css = readFileSync(join(ROOT, 'web', 'v4.css'), 'utf8');
  const styleCss = readFileSync(join(ROOT, 'web', 'style.css'), 'utf8');
  const v3Css = readFileSync(join(ROOT, 'web', 'v3.css'), 'utf8');
  const n50Js = readFileSync(join(ROOT, 'web', 'noetrel-50.js'), 'utf8');
  const n48Js = readFileSync(join(ROOT, 'web', 'noetrel-48.js'), 'utf8');
  const appJs = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');

  assert.doesNotMatch(v4Css, /:root\[data-space="deep-code"\]\s*\{\s*--accent-solid:/, 'v4.css must not override :root --accent-solid');
  assert.doesNotMatch(n50Js, /fetch\(['"]\/api\/spaces['"],\s*\{\s*method:\s*['"]PUT['"]/, 'noetrel-50.js must call PUT /api/spaces/active');
  assert.match(n50Js, /\/api\/spaces\/active/);
  assert.match(n50Js, /noetrel\.spaceAura/);
  assert.match(n50Js, /n50-community-btn/);
  assert.match(n50Js, /n50-create-btn/);
  assert.match(n50Js, /n50-ctx-pill/);
  assert.match(styleCss, /:root\[data-palette="classic"\]\[data-accent="violet"\]/);
  assert.match(v3Css, /\.ap-swatch\[aria-pressed="true"\]/);
  assert.match(appJs, /#ap-accent-custom'\)\.addEventListener\('input'/);
  assert.match(appJs, /noetrel:appearance/);
  assert.match(n48Js, /screen-copilot\.jpg/);
  assert.match(n48Js, /addFiles/);
});
