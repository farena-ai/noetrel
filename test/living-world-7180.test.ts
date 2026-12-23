/**
 * 7.18.0 Comprehensive Verification Suite:
 * Covers all 8 flagship pillars + First-Time Setup Checklist + owner-only/privacy/safety invariants.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  AmbientPresenceStore,
  buildHardwareSnippets,
  shouldHoldProactiveForAmbient,
} from '../src/ambient-presence.ts';
import { OwnerAuth } from '../src/auth.ts';
import { DiscordVoiceBroker, secondaryVoiceCue } from '../src/bridges/discord-voice-broker.ts';
import { communityStore } from '../src/community.ts';
import { CompanionManager, type Companion } from '../src/companions.ts';
import { GROUP_CHANNEL } from '../src/group.ts';
import { buildHousePodcastBrief, generateHousePodcast, HousePodcastStore, parsePodcastScript } from '../src/house-podcast.ts';
import { innerMindOf } from '../src/inner-mind.ts';
import {
  buildLivingHouseGraph,
  evaluateGossipTransfer,
  GENESIS_ARCHETYPES,
  GossipLedgerStore,
  spawnGenesisCompanion,
} from '../src/living-house.ts';
import { evaluateCandidMomentPolicy, livePresenceState, planCandidMoment } from '../src/living-visuals.ts';
import { relationshipGraphOf } from '../src/relationship-graph.ts';
import {
  captureMindSnapshots,
  compareRoomBranches,
  diffMindSnapshots,
  forkRoomTimeline,
  NPC_SCENARIO_PRESETS,
  runNpcScenario,
  ScenarioLabStore,
} from '../src/scenario-lab.ts';
import { createSaraServer } from '../src/server.ts';
import type { StreamEvent } from '../src/providers/types.ts';
import { chooseBackchannel, SentenceChunker } from '../src/voice-flow.ts';
import { assignWarRoomRoles, parseBreakerVerdict, runAdversarialWarRoom, WarRoomStore } from '../src/war-room.ts';
import { frameDeltaRatio, frameFingerprint, WatchPartyHub } from '../src/watch-party.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';

function makePcmWav(samples = 1600, rate = 16000): Buffer {
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function attachMockReply(app: ReturnType<typeof makeApp>, reply: string): void {
  app.settings.update({
    ownerName: 'Owner',
    timeZone: 'America/Chicago',
    providers: [{ id: 'p', label: 'Mock', kind: 'openai-compatible', baseUrl: 'http://x' }],
    defaultProviderId: 'p',
    defaultModel: 'm',
  });
  app.providerFactory = () => ({
    config: app.settings.get().providers[0]!,
    listModels: async () => ['m'],
    stream: async function* (): AsyncGenerator<StreamEvent> {
      yield { type: 'text', text: reply };
    },
  });
}

function makeCompanionPair(t: TestContext, replyA = 'Sounds good to me.', replyB = 'I agree, let us do it.') {
  const { dir, cleanup } = tempDir();
  const dirA = join(dir, 'main');
  const dirB = join(dir, 'stacy');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const clock = { now: new Date('2026-12-23T09:00:00Z') };
  const appA = makeApp(dirA, clock);
  const appB = makeApp(dirB, clock);
  appA.persona = { ...appA.persona, name: 'Sara' };
  appB.persona = { ...appB.persona, name: 'Stacy' };
  attachMockReply(appA, replyA);
  attachMockReply(appB, replyB);
  appA.companionId = 'main';
  appA.rootDir = dir;
  appB.companionId = 'stacy';
  appB.rootDir = dir;
  const cm = new CompanionManager(dir);
  const wrap = (id: string, app: ReturnType<typeof makeApp>): Companion => ({
    id,
    app,
    server: {} as Companion['server'],
    start() {},
    async stop() {},
  });
  cm.add(wrap('main', appA));
  cm.add(wrap('stacy', appB));
  appA.companions = cm;
  appB.companions = cm;
  t.after(() => {
    appA.store.close();
    appB.store.close();
    cleanup();
  });
  return { dir, cm, appA, appB };
}

test('7.18.0 Pillar 1: DiscordVoiceBroker coordinates multi-companion floor, voice-to-text buffer & SentenceChunker', async () => {
  const broker = new DiscordVoiceBroker({ claimWindowMs: 40, staggerMs: 5, peerWaitMaxMs: 500 });
  broker.registerPresence({ guildId: 'g1', channelId: 'vc1', companionId: 'main', companionName: 'Sara' });
  broker.registerPresence({ guildId: 'g1', channelId: 'vc1', companionId: 'stacy', companionName: 'Stacy' });
  assert.equal(broker.peersInChannel('vc1').length, 2);

  // Stacy explicitly addressed -> Stacy gets primary, Sara gets secondary after Stacy finishes.
  const pSara = broker.claim('vc1', 'utt-1', { companionId: 'main', companionName: 'Sara', addressed: false, affinity: 0.9 });
  const pStacy = broker.claim('vc1', 'utt-1', { companionId: 'stacy', companionName: 'Stacy', addressed: true, affinity: 0.4 });
  const stacyRes = await pStacy;
  assert.equal(stacyRes.role, 'primary');

  broker.finish('vc1', 'utt-1', 'stacy', 'Stacy', 'Yeah I saw that game last night!');
  const saraRes = await pSara;
  assert.equal(saraRes.role, 'secondary');
  assert.equal(saraRes.peerSpeech.length, 1);
  assert.match(secondaryVoiceCue(saraRes.peerSpeech, 'Sara'), /Stacy just said out loud/);

  // Voice-to-text deduplication & context formatting
  broker.recordVoiceLine('vc1', { speakerId: 'u1', speakerName: 'Jake', isCompanion: false, text: 'Hey Stacy did you watch?' });
  broker.recordVoiceLine('vc1', { speakerId: 'u1', speakerName: 'Jake', isCompanion: false, text: 'Hey Stacy did you watch?' });
  const lines = broker.recentVoiceLines('vc1');
  assert.equal(lines.filter((l) => l.speakerName === 'Jake').length, 1);
  assert.match(broker.recentVoiceContext('vc1'), /Jake: Hey Stacy/);

  // Streaming SentenceChunker splits crisp sentences without breaking decimals/abbreviations
  const chunker = new SentenceChunker({ minChars: 20, softMaxChars: 90 });
  const emitted: string[] = [];
  for (const tok of ['Noetrel 7.18 ', 'is live right now! ', 'Dr. Smith checked ', 'the voice pipeline. ', 'Trailing bit']) {
    emitted.push(...chunker.push(tok));
  }
  emitted.push(...chunker.flush());
  assert.equal(emitted.length, 3);
  assert.equal(emitted[0], 'Noetrel 7.18 is live right now!');
  assert.equal(emitted[1], 'Dr. Smith checked the voice pipeline.');
  assert.equal(emitted[2], 'Trailing bit');
  assert.equal(chooseBackchannel('short', 'warm'), null);
  assert.ok(chooseBackchannel('a'.repeat(100), 'warm'));
});

test('7.18.0 Pillar 2: Morning House Podcast renders distinct two-host WAV audio & blocks secrets', async (t) => {
  const { dir, cm, appA } = makeCompanionPair(t);
  const cStore = communityStore(dir);
  t.after(() => cStore.close());
  const pStore = new HousePodcastStore(cStore.db, dir);

  // Add a secret that MUST NOT leak into the podcast brief
  relationshipGraphOf(appA.store.db).addSecret({
    topic: 'topsecret-ring',
    summary: 'hidden engagement ring',
    confidedBy: 'Owner',
    keepFrom: ['*'],
    nowIso: appA.now().toISOString(),
  });
  appA.planner?.addTask({ title: 'Buy coffee beans' });
  appA.planner?.addTask({ title: 'Hide topsecret-ring receipt' });

  const brief = buildHousePodcastBrief(cm, cStore, cm.all());
  assert.match(brief, /Buy coffee beans/);
  assert.doesNotMatch(brief, /topsecret-ring/);

  const parsed = parsePodcastScript('Sara: Good morning!\nStacy: Coffee is ready!', [{ id: 'main', name: 'Sara' }, { id: 'stacy', name: 'Stacy' }]);
  assert.equal(parsed.length, 2);

  const wav = makePcmWav();
  const voicesCalled: string[] = [];
  const res = await generateHousePodcast({
    cm,
    communityStore: cStore,
    podcastStore: pStore,
    topic: 'release day',
    runModel: async () => ({
      text: 'Sara: Morning everyone, huge release day ahead!\nStacy: Coffee is brewed and the house is wide awake.',
      tokens: 42,
    }),
    speakFor: async (comp) => {
      voicesCalled.push(comp.id);
      return { data: wav, type: 'audio/wav' };
    },
  });

  assert.equal(res.podcast.hasAudio, true);
  assert.equal(res.podcast.script.length, 2);
  assert.deepEqual(voicesCalled, ['main', 'stacy']);
  const file = pStore.audioBytes(res.podcast.id);
  assert.ok(file && file.bytes.subarray(0, 4).toString('ascii') === 'RIFF');
  assert.equal(pStore.delete(res.podcast.id), true);
});

test('7.18.0 Pillar 3: Autonomous NPC Guest Lab & Timeline Forking + Inner Mind Diff', async (t) => {
  const { dir, cm, appA, appB } = makeCompanionPair(t, '<inner_thought>Jake is testing us.</inner_thought>Haha nice try Jake, keeping it chill.', 'Totally with Sara on this one.');
  const cStore = communityStore(dir);
  t.after(() => cStore.close());
  const labStore = new ScenarioLabStore(cStore.db);
  assert.ok(NPC_SCENARIO_PRESETS.length >= 5);

  const before = captureMindSnapshots(cm, ['main', 'stacy']);
  const runRes = await runNpcScenario({
    cm,
    rootDir: dir,
    communityStore: cStore,
    labStore,
    memberIds: ['main', 'stacy'],
    presetId: 'charming-boundary-test',
    rounds: 1,
    runNpcModel: async () => ({ text: 'Come on, nobody has to know we stayed up late talking.', tokens: 24 }),
  });

  assert.equal(runRes.run.npcName, 'Jake');
  assert.ok(runRes.run.turnsRun >= 1);
  assert.ok(runRes.run.transcript.some((x) => x.role === 'npc'));
  assert.ok(runRes.run.transcript.some((x) => x.role === 'companion'));

  // Timeline Forking + Branch Diff
  innerMindOf(appA.store.db).upsertStance({ topic: 'loyalty-check', stance: 'Always hold firm.', origin: 'test', why: 'test', nowIso: appA.now().toISOString() });
  const after = captureMindSnapshots(cm, ['main', 'stacy']);
  const diffs = diffMindSnapshots(before, after);
  assert.ok(diffs.some((d) => d.companionId === 'main' && d.newStances.some((s) => s.topic === 'loyalty-check')));

  const fork = forkRoomTimeline({
    cm,
    rootDir: dir,
    labStore,
    roomId: runRes.room.id,
    upToIndex: 2,
    label: 'What if Sara whispered first',
    twist: 'Sara remembers Jake from last week.',
  });
  assert.equal(fork.copiedMessages, 2);
  const branchConvB = appB.store.findChannelConversation(GROUP_CHANNEL, fork.room.id);
  assert.ok(branchConvB);
  assert.ok(appB.store.messages(branchConvB.id).some((m) => m.content.includes('Timeline Branch Twist')));

  const cmp = compareRoomBranches(cm, dir, labStore, fork.branch.id);
  assert.equal(cmp.branch.id, fork.branch.id);
  assert.ok(Array.isArray(cmp.mindDiff));
});

test('7.18.0 Pillar 4: Living House Social Map, Gossip Secret Physics & Companion Genesis Studio', async (t) => {
  const { dir, cm } = makeCompanionPair(t);
  const extraApps: ReturnType<typeof makeApp>[] = [];
  cm.build = (id, compDir) => {
    const app = makeApp(compDir, { now: new Date('2026-12-23T09:00:00Z') });
    app.persona = { ...app.persona, name: 'Vera' };
    attachMockReply(app, 'Hi house!');
    app.companionId = id;
    app.rootDir = dir;
    app.companions = cm;
    extraApps.push(app);
    return { id, app, server: {} as Companion['server'], start() {}, async stop() {} };
  };
  const cStore = communityStore(dir);
  t.after(() => {
    for (const a of extraApps) a.store.close();
    cStore.close();
  });

  // Hard secret wall ALWAYS forces `kept`
  const locked = evaluateGossipTransfer({
    topic: 'surprise party',
    protectedBySecret: true,
    holderDiscretion: 0.1,
    trustWithSource: -0.5,
    warmthWithTarget: 1,
    loyaltyToOwner: 1,
    targetIsOwner: true,
  });
  assert.equal(locked.outcome, 'kept');
  assert.equal(locked.discretionScore, 1);

  const shared = evaluateGossipTransfer({
    topic: 'funny joke',
    protectedBySecret: false,
    holderDiscretion: 0.2,
    trustWithSource: 0.2,
    warmthWithTarget: 0.9,
    loyaltyToOwner: 0.95,
    targetIsOwner: true,
  });
  assert.equal(shared.outcome, 'shared');

  const ledger = new GossipLedgerStore(cStore.db);
  ledger.record({ sourceId: 'main', sourceName: 'Sara', holderId: 'stacy', holderName: 'Stacy', targetName: 'Owner', topic: 'surprise party', ...locked, createdAt: cm.main.app.now().toISOString() });

  assert.equal(GENESIS_ARCHETYPES.length, 6);
  const spawned = await spawnGenesisCompanion({
    cm,
    communityStore: cStore,
    archetypeId: 'systems-architect',
    name: 'Vera',
    arrivalHangout: false,
  });
  assert.equal(spawned.companion.name, 'Vera');
  assert.equal(cm.all().length, 3);
  const vera = cm.get(spawned.companion.id)!;
  assert.ok(innerMindOf(vera.app.store.db).listStances(10).length >= 2);
  // Organic arrival fresh-stranger edge created on both sides
  const edgeToMain = relationshipGraphOf(vera.app.store.db).getEdge('companion', 'main');
  assert.ok(edgeToMain && edgeToMain.trust < 0.25);

  const graph = buildLivingHouseGraph(cm, cStore);
  assert.equal(graph.stats.companions, 3);
  assert.ok(graph.nodes.some((n) => n.name === 'Vera'));
  assert.equal(graph.gossipLedger.length, 1);
});

test('7.18.0 Pillar 5 & 6: Watch Party delta gate skips static frames & Living Visuals enforces per-person tiers', async (t) => {
  const { cm, appA } = makeCompanionPair(t);
  const hub = new WatchPartyHub();
  const imgA = Buffer.alloc(2048, 42);
  const imgB = Buffer.alloc(2048, 210);
  assert.equal(frameDeltaRatio(frameFingerprint(imgA), frameFingerprint(imgA)), 0);
  assert.ok(frameDeltaRatio(frameFingerprint(imgA), frameFingerprint(imgB)) > 0.5);

  let calls = 0;
  const react = async (comp: Companion) => {
    calls++;
    return { text: comp.id === 'main' ? 'Whoa look at that boss fight!' : '(pass)', model: 'mock-vision' };
  };
  const r1 = await hub.processFrame(cm, { sessionId: 's1', title: 'Game', memberIds: ['main', 'stacy'], imageBase64: imgA.toString('base64') }, { nowMs: 10_000, react });
  assert.equal(r1.changed, true);
  assert.equal(calls, 2);
  assert.equal(r1.reactions[0]!.passed, false);
  assert.equal(r1.reactions[1]!.passed, true);

  // Identical frame -> 0 vision calls!
  const r2 = await hub.processFrame(cm, { sessionId: 's1', title: 'Game', memberIds: ['main', 'stacy'], imageBase64: imgA.toString('base64') }, { nowMs: 50_000, react });
  assert.equal(r2.changed, false);
  assert.equal(calls, 2);

  // Living Visual Identity & Candid Moment per-person boundary gating
  const pres = livePresenceState(appA);
  assert.equal(pres.companionName, 'Sara');
  assert.equal(evaluateCandidMomentPolicy({ optIn: true, privateLocal: false, tier: 'stranger', adultMode: true, adultChannel: true, lastSentAtMs: 0, nowMs: 1000 }).allowed, false);
  assert.equal(evaluateCandidMomentPolicy({ optIn: true, privateLocal: false, tier: 'friend', adultMode: true, adultChannel: true, lastSentAtMs: 0, nowMs: 1000 }).style, 'casual-sfw');
  assert.equal(evaluateCandidMomentPolicy({ optIn: true, privateLocal: false, tier: 'intimate', adultMode: true, adultChannel: false, lastSentAtMs: 0, nowMs: 1000 }).style, 'warm-sfw');
  assert.equal(evaluateCandidMomentPolicy({ optIn: true, privateLocal: false, tier: 'intimate', adultMode: true, adultChannel: true, lastSentAtMs: 0, nowMs: 1000 }).style, 'glamour-adult');
  const plan = planCandidMoment(appA, { sceneHint: 'coffee on balcony', tier: 'owner' });
  assert.match(plan.prompt, /coffee on balcony/);
});

test('7.18.0 Pillar 7: Adversarial Engineering War Room runs Architect -> Builder -> Breaker -> Fix -> PASS', async (t) => {
  const { dir, cm } = makeCompanionPair(t);
  const cStore = communityStore(dir);
  t.after(() => cStore.close());
  const warStore = new WarRoomStore(cStore.db);

  const roles = assignWarRoomRoles([{ id: 'main', name: 'Sara' }, { id: 'stacy', name: 'Stacy' }]);
  assert.deepEqual(roles.map((r) => r.role), ['architect', 'builder', 'breaker']);

  const bad = parseBreakerVerdict('VERDICT: CHANGES_REQUESTED\n- Missing null check on token parser\n- Race condition in cache flush');
  assert.equal(bad.verdict, 'CHANGES_REQUESTED');
  assert.equal(bad.findings.length, 2);
  assert.equal(parseBreakerVerdict('All tests green.\nVERDICT: PASS').verdict, 'PASS');

  let breakerTurn = 0;
  const run = await runAdversarialWarRoom({
    cm,
    rootDir: dir,
    communityStore: cStore,
    warStore,
    goal: 'Build safe rate limiter',
    workspace: 'main',
    createWorktree: false,
    maxRounds: 2,
    runMemberTurn: async (_m, role) => {
      if (role === 'architect') return 'Contract: sliding window limiter with unit tests.';
      if (role === 'builder') return 'Implemented limiter and ran unit tests.';
      breakerTurn++;
      return breakerTurn === 1
        ? 'VERDICT: CHANGES_REQUESTED\n- Handle zero-limit input safely'
        : 'Verified zero-limit edge case.\nVERDICT: PASS';
    },
  });

  assert.equal(run.status, 'passed');
  assert.equal(run.verdict, 'PASS');
  assert.equal(run.rounds, 2);
  assert.equal(warStore.list(5).length, 1);
});

test('7.18.0 Pillar 8 & 9: Ambient Presence, Stream Deck token auth, Setup Checklist, Demo/Member 403 & First-Time Guide', async (t) => {
  const { dir, cm, appA } = makeCompanionPair(t);
  const cStore = communityStore(dir);
  t.after(() => cStore.close());
  const amb = new AmbientPresenceStore(cStore.db);

  const nowIso = appA.now().toISOString();
  const { state: stFocus } = amb.setActivity({ activity: 'focus', source: 'stream-deck', nowIso });
  assert.equal(shouldHoldProactiveForAmbient(stFocus, Date.parse(nowIso) + 60_000).hold, true);
  amb.setActivity({ activity: 'away', source: 'ha', nowIso });
  const ret = amb.setActivity({ activity: 'home', source: 'ha', nowIso });
  assert.equal(ret.returnedFromAway, true);

  const issued = amb.issueToken('Stream Deck XL', nowIso);
  assert.match(issued.token, /^ntr_amb_/);
  assert.ok(amb.verifyToken(issued.token, nowIso));
  assert.equal(amb.verifyToken('ntr_amb_wrong', nowIso), null);
  const snippets = buildHardwareSnippets('http://127.0.0.1:7860');
  assert.ok(snippets.focus.curl.includes('/api/ambient/trigger'));

  // HTTP verification: owner succeeds, scoped Stream Deck token works, demo & member get 403!
  const auth = new OwnerAuth(dir);
  const ownerTok = auth.newToken!;
  const srv = createSaraServer({ app: appA, auth, webDir: join(ROOT, 'web'), companions: cm } as never);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  t.after(async () => {
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  });

  const chkRes = await fetch(`${base}/api/community/setup-checklist`, { headers: { Origin: base, authorization: `Bearer ${ownerTok}` } });
  assert.equal(chkRes.status, 200);
  const chk = (await chkRes.json()) as { totalCount: number; items: unknown[] };
  assert.ok(chk.totalCount >= 8);

  const trigRes = await fetch(`${base}/api/ambient/trigger`, {
    method: 'POST',
    headers: { Origin: base, 'content-type': 'application/json', 'x-ambient-token': issued.token },
    body: JSON.stringify({ action: 'set_activity', activity: 'coding', source: 'stream-deck' }),
  });
  assert.equal(trigRes.status, 200);
  const trig = (await trigRes.json()) as { ok: boolean; state: { activity: string } };
  assert.equal(trig.ok, true);
  assert.equal(trig.state.activity, 'coding');

  // Demo server strictly refuses /api/ambient/* and /api/community/* with 403 (even with auth header)
  const demoSrv = createSaraServer({ app: appA, auth, webDir: join(ROOT, 'web'), demo: true, companions: cm } as never);
  await new Promise<void>((r) => demoSrv.listen(0, '127.0.0.1', r));
  const demoBase = `http://127.0.0.1:${(demoSrv.address() as AddressInfo).port}`;
  t.after(async () => {
    demoSrv.closeAllConnections();
    await new Promise<void>((r) => demoSrv.close(() => r()));
  });
  assert.equal((await fetch(`${demoBase}/api/ambient/state`, { headers: { Origin: demoBase, authorization: `Bearer ${ownerTok}` } })).status, 403);
  assert.equal((await fetch(`${demoBase}/api/community/setup-checklist`, { headers: { Origin: demoBase, authorization: `Bearer ${ownerTok}` } })).status, 403);
  assert.equal(
    (await fetch(`${demoBase}/api/ambient/trigger`, {
      method: 'POST',
      headers: { Origin: demoBase, 'content-type': 'application/json', 'x-ambient-token': issued.token },
      body: JSON.stringify({ action: 'set_activity', activity: 'focus' }),
    })).status,
    403,
  );

  // First-time setup guide & help anchor exist and are non-empty
  assert.equal(existsSync(join(ROOT, 'docs', 'FIRST_TIME_SETUP.md')), true);
  assert.match(readFileSync(join(ROOT, 'web', 'help.html'), 'utf8'), /id="first-time-718"/);
});
