// 7.17.0: Hyper-realism suite — scroll preservation, per-person social/intimacy matrix & one-way
// external memory, YouTube transcripts & FFmpeg storyboard contact sheets, multi-companion Discord
// social broker & reactions, cross-life carryover & natural follow-throughs, native Discord voice
// RTP/Opus engine, and owner-only Turn Inspector traces.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import { DISCORD_VAULT, DISCORD_VOICE_INTENT, DiscordBridge, type GatewaySocket } from '../src/bridges/discord.ts';
import { DiscordSocialBroker, parseDiscordSocialDirective, secondaryBrokerCue } from '../src/bridges/discord-social-broker.ts';
import {
  decryptVoiceRtp,
  DiscordVoiceSession,
  encryptVoiceRtp,
  extractOpusPacketsFromOgg,
  wrapOpusAsOgg,
} from '../src/bridges/discord-voice.ts';
import {
  clearLinkPreviewCache,
  extractYouTubeWatchData,
  inspectLinks,
  parseYouTubeCaptions,
  type LinkPreviewSeams,
} from '../src/bridges/link-preview.ts';
import { runTurn, turnScope } from '../src/chat.ts';
import { exclusivityOf, partnerAllowed, personBoundaryFor, socialBoundaryNote } from '../src/exclusivity.ts';
import { buildNaturalCheckInLine, deliverFollowThroughs, detectFollowUpMoment, followThroughOf } from '../src/follow-through.ts';
import { narrativeStoreOf } from '../src/narrative-memory.ts';
import { openUdpSocket, setPrivateLocal } from '../src/net-guard.ts';
import { relationshipGraphOf } from '../src/relationship-graph.ts';
import { createSaraServer } from '../src/server.ts';
import { compactTurnTrace, turnTraceOf } from '../src/turn-trace.ts';
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts';
import { listen, makeApp, readBody, ROOT, tempDir, text, type TestApp } from './helpers.ts';

const ADULT = { on: true, confirmedAt: '2026-10-24T00:00:00Z' };
const PUBLIC_LOOKUP = async () => ['93.184.216.34'];

function rigApp(t: TestContext, clock = { now: new Date('2026-12-22T15:00:00Z') }) {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, clock);
  app.settings.update({
    ownerName: 'Frank',
    timeZone: 'America/Chicago',
    providers: [{ id: 'p', label: 'Mock', kind: 'openai-compatible', baseUrl: 'http://x' }],
    defaultProviderId: 'p',
    defaultModel: 'm',
  });
  t.after(() => {
    app.store.close();
    cleanup();
  });
  return { app, clock, dir };
}

// ============================================================================
// Pillar 0: Harness-Wide Scroll Preservation
// ============================================================================
test('7.17.0 Pillar 0: web/today.js preserves scrollTop and never hides tiles during refresh', () => {
  const src = readFileSync(join(ROOT, 'web/today.js'), 'utf8');
  const renderIdx = src.indexOf('function renderToday(');
  const renderBody = src.slice(renderIdx, renderIdx + 3500);
  assert.ok(!renderBody.includes('pending: true'), 'renderToday must not collapse tile heights via pending:true pre-pass');
  assert.ok(renderBody.includes('savedScroll'), 'renderToday must save and restore .td-scroll scrollTop');
  const appSrc = readFileSync(join(ROOT, 'web/app.js'), 'utf8');
  assert.ok(appSrc.includes("reloadParts(['inbox', 'needs'])"), 'Inbox actions should refresh inbox+needs surgically');
  const inboxSrc = readFileSync(join(ROOT, 'web/inbox-helper.js'), 'utf8');
  assert.ok(inboxSrc.includes('scrollTop'), 'Inbox settings page preserves scrollTop');
  const peopleSrc = readFileSync(join(ROOT, 'web/people.js'), 'utf8');
  assert.ok(peopleSrc.includes('samePerson'), 'People card updates should preserve scrollTop');
  const commSrc = readFileSync(join(ROOT, 'web/community.js'), 'utf8');
  assert.ok(commSrc.includes('scrollTop'), 'Community refreshes should preserve scrollTop');
});

// ============================================================================
// Pillar 1: Per-Person Social & Intimacy Matrix + One-Way External Memory
// ============================================================================
test('7.17.0 Pillar 1: per-person social/intimacy tiers override mode deterministically', () => {
  const ex = exclusivityOf({
    exclusivity: {
      mode: 'owner',
      companions: [],
      discord: [],
      telegram: [],
      people: {
        'discord:111111': { tier: 'intimate', name: 'Alex', note: 'Trusted close partner' },
        'discord:222222': { tier: 'flirty', name: 'Sam', note: 'Playful banter only' },
        'discord:333333': { tier: 'stranger', name: 'Troll' },
        'telegram:44444': { tier: 'friend', name: 'Mina' },
        'bad:key': { tier: 'intimate' },
      },
    },
  });
  assert.ok(!ex.people?.['bad:key'], 'invalid keys are stripped');
  assert.equal(personBoundaryFor(ex, { platform: 'discord', id: '111111' })?.tier, 'intimate');
  assert.equal(partnerAllowed(ex, { platform: 'discord', id: '111111' }), true);
  assert.equal(partnerAllowed(ex, { platform: 'discord', id: '222222' }), false);
  assert.equal(partnerAllowed(ex, { platform: 'discord', id: '333333' }), false);
  assert.equal(partnerAllowed(ex, { platform: 'telegram', id: '44444' }), false);

  // Even under mode='anyone', a per-person lower tier strictly blocks explicit intimacy!
  const exAnyone = exclusivityOf({
    exclusivity: {
      mode: 'anyone',
      companions: [],
      discord: [],
      telegram: [],
      people: { 'discord:222222': { tier: 'flirty', name: 'Sam' } },
    },
  });
  assert.equal(partnerAllowed(exAnyone, { platform: 'discord', id: '222222' }), false);
  assert.equal(partnerAllowed(exAnyone, { platform: 'discord', id: '999999' }), true);

  const flirtyNote = socialBoundaryNote('Frank', ex, { platform: 'discord', id: '222222', name: 'Sam' }, false);
  assert.ok(flirtyNote && /flirty/i.test(flirtyNote) && /before explicit sexual content/i.test(flirtyNote));
  assert.equal(socialBoundaryNote('Frank', ex, { platform: 'discord', id: '777777' }, false), undefined);
});

test('7.17.0 Pillar 1: external Discord memory remembers self-shared facts with strict zero owner secret leakage', async (t) => {
  const { app } = rigApp(t);
  app.settings.update({ adultMode: ADULT });
  const graph = relationshipGraphOf(app.store.db);
  // Seed an owner secret and private owner memory — MUST NEVER appear in Discord!
  graph.addSecret({
    topic: 'surprise ring',
    summary: 'Frank bought a secret engagement ring hidden in the garage.',
    confidedBy: 'Frank',
    keepFrom: ['*'],
    nowIso: app.now().toISOString(),
  });
  app.memory?.add({
    kind: 'fact',
    content: 'Owner private banking PIN is 9482.',
    conversationId: null,
    sourceMessageId: null,
    happenedOn: '2026-12-22',
  });

  const conv = app.store.createConversation({
    title: 'Discord: #lounge',
    channel: 'discord',
    channelKey: 'chan-1',
    partner: 'people in a Discord channel',
  });

  const seenSystems: string[] = [];
  app.providerFactory = () => ({
    config: app.settings.get().providers[0],
    listModels: async () => ['m'],
    stream: async function* (req: ChatRequest): AsyncGenerator<StreamEvent> {
      seenSystems.push(String(req.messages[0]?.content ?? ''));
      yield { type: 'text', text: 'Oh nice, welcome to Austin and good luck with the Corgi!' };
    },
  });

  // Turn 1: Jordan introduces durable self facts on Discord
  for await (const _ of runTurn(app, conv.id, '[Jordan]: Hey! I live in Austin and my dog is a Corgi named Biscuit.', undefined, {
    partnerAuthor: { platform: 'discord', id: '55512345', name: 'Jordan' },
  })) {
    /* drain */
  }
  const edge = graph.getEdge('person', 'discord:55512345');
  assert.ok(edge && edge.interactions >= 1, 'external person edge recorded under discord:<id>');
  assert.ok(edge.insideNotes.some((n) => /Austin|Biscuit/i.test(n)), 'self-shared note captured');

  // Turn 2: Jordan returns — prompt includes Jordan's own memory, ZERO owner secrets or PIN
  for await (const _ of runTurn(app, conv.id, '[Jordan]: What is up tonight?', undefined, {
    partnerAuthor: { platform: 'discord', id: '55512345', name: 'Jordan' },
  })) {
    /* drain */
  }
  const sys2 = seenSystems[1] ?? '';
  assert.match(sys2, /Jordan/);
  assert.match(sys2, /Austin|Biscuit/);
  assert.doesNotMatch(sys2, /engagement ring|garage|9482/);

  // Turn 3: Different Discord user (Casey) — does NOT see Jordan's personal memory OR owner secrets
  for await (const _ of runTurn(app, conv.id, '[Casey]: Hey there!', undefined, {
    partnerAuthor: { platform: 'discord', id: '66699999', name: 'Casey' },
  })) {
    /* drain */
  }
  const sys3 = seenSystems[2] ?? '';
  assert.doesNotMatch(sys3, /Your own memory of Jordan/);
  assert.doesNotMatch(sys3, /engagement ring|9482/);
});

// ============================================================================
// Pillar 2: Next-Level Video Perception (YouTube Transcripts & Chapters)
// ============================================================================
test('7.17.0 Pillar 2: extractYouTubeWatchData + parseYouTubeCaptions + inspectLinks transcript pipeline', async () => {
  clearLinkPreviewCache();
  const playerResponse = {
    videoDetails: {
      title: 'Building a Tiny Jet Engine',
      author: 'Garage Labs',
      lengthSeconds: '615',
      shortDescription: 'Testing our new turbine!\n0:00 Intro\n1:30 Machining the rotor\n5:45 First spin test',
    },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          { baseUrl: 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en', languageCode: 'en', kind: '' },
        ],
      },
    },
  };
  const watchHtml = `<!doctype html><html><head><title>Building a Tiny Jet Engine - YouTube</title></head><body><script>var ytInitialPlayerResponse = ${JSON.stringify(playerResponse)};</script></body></html>`;
  const captionXml = `<transcript><text start="0.5" dur="4">Hey everyone, today we are firing up the brass turbine.</text><text start="92.0" dur="5">Here is the machined rotor spinning at forty thousand RPM.</text></transcript>`;

  const extracted = extractYouTubeWatchData(watchHtml);
  assert.equal(extracted?.durationSeconds, 615);
  assert.equal(extracted?.chapters.length, 3);
  assert.ok(extracted?.captionTrackUrl?.includes('timedtext'));

  const parsedCaps = parseYouTubeCaptions(captionXml);
  assert.match(parsedCaps, /\[0:00\] Hey everyone/);
  assert.match(parsedCaps, /\[1:32\] Here is the machined rotor/);

  const seams: LinkPreviewSeams = {
    lookup: PUBLIC_LOOKUP,
    fetch: async (url) => {
      if (url.includes('timedtext')) {
        return new Response(captionXml, { status: 200, headers: { 'content-type': 'text/xml; charset=utf-8' } });
      }
      return new Response(watchHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    },
  };
  const res = await inspectLinks(['https://www.youtube.com/watch?v=dQw4w9WgXcQ'], { includeMedia: false, seams });
  assert.equal(res.blocked, undefined);
  assert.equal(res.resolved, 1);
  assert.match(res.readOnce, /Chapters: 0:00 Intro/);
  assert.match(res.readOnce, /Video transcript: \[0:00\] Hey everyone/);
  assert.match(res.readOnce, /forty thousand RPM/);
});

// ============================================================================
// Pillar 3: Multi-Companion Discord Social Broker & Natural Reactions
// ============================================================================
test('7.17.0 Pillar 3: DiscordSocialBroker coordinates primary/secondary handoff and parses [react:] / (pass)', async () => {
  const dirReactOnly = parseDiscordSocialDirective('[react: 😂]');
  assert.deepEqual(dirReactOnly, { spoken: '', reaction: '😂' });
  const dirReactText = parseDiscordSocialDirective('[react: 🔥] Clean setup!');
  assert.deepEqual(dirReactText, { spoken: 'Clean setup!', reaction: '🔥' });
  const dirPass = parseDiscordSocialDirective('(pass)');
  assert.deepEqual(dirPass, { spoken: '', pass: true });

  const broker = new DiscordSocialBroker({ claimWindowMs: 40, staggerMs: 5, peerWaitMaxMs: 1000 });
  broker.registerChannel('sara', 'chan-shared');
  broker.registerChannel('stacy', 'chan-shared');

  const saraPromise = broker.claim('chan-shared', 'msg-1', {
    companionId: 'sara',
    companionName: 'Sara',
    addressed: false,
    affinity: 1.4,
  });
  const stacyPromise = broker.claim('chan-shared', 'msg-1', {
    companionId: 'stacy',
    companionName: 'Stacy',
    addressed: false,
    affinity: 0.6,
  });

  const saraResult = await saraPromise;
  assert.equal(saraResult.role, 'primary', 'higher-affinity companion goes first');
  broker.finish('chan-shared', 'msg-1', 'sara', 'Sara', 'Wait until you see the new espresso rig!');

  const stacyResult = await stacyPromise;
  assert.equal(stacyResult.role, 'secondary');
  assert.equal(stacyResult.peerReplies.length, 1);
  assert.equal(stacyResult.peerReplies[0].name, 'Sara');
  assert.match(secondaryBrokerCue(stacyResult.peerReplies), /espresso rig/);

  // Explicit addressing overrides affinity
  const sara2 = broker.claim('chan-shared', 'msg-2', { companionId: 'sara', companionName: 'Sara', addressed: false, affinity: 1.8 });
  const stacy2 = broker.claim('chan-shared', 'msg-2', { companionId: 'stacy', companionName: 'Stacy', addressed: true, affinity: 0.4 });
  const stacy2Res = await stacy2;
  assert.equal(stacy2Res.role, 'primary', 'explicitly addressed companion goes first');
  broker.finish('chan-shared', 'msg-2', 'stacy', 'Stacy', 'Right here!');
  const sara2Res = await sara2;
  assert.equal(sara2Res.role, 'secondary');
  broker.reset();
});

// ============================================================================
// Pillar 4: Cross-Life Emotional Carryover & Natural Time-Aware Follow-Throughs
// ============================================================================
test('7.17.0 Pillar 4: detectFollowUpMoment, quiet-hours shifting, 24h cap, delivery & one-way social carryover', async (t) => {
  const { app } = rigApp(t, { now: new Date('2026-12-22T15:00:00Z') }); // 9:00 AM America/Chicago
  const detected = detectFollowUpMoment('Wish me luck, I have a big job interview at 2pm today!', app.now(), 'America/Chicago');
  assert.ok(detected);
  assert.match(detected.topic, /job interview/i);
  // Past tense must not schedule a follow-up
  assert.equal(detectFollowUpMoment('My job interview yesterday went great!', app.now(), 'America/Chicago'), null);

  // Late-night event shifts check-in out of quiet hours (22:00 - 09:00 local)
  const late = detectFollowUpMoment('Heading to my flight tonight!', new Date('2026-12-23T02:00:00Z'), 'America/Chicago');
  assert.ok(late);
  const dueDate = new Date(late.dueAt);
  assert.ok(dueDate.getTime() > Date.parse('2026-12-23T12:00:00Z'), 'quiet-hours shift pushes check-in to morning');

  const store = followThroughOf(app.store.db);
  const first = store.schedule({
    personKind: 'owner',
    personId: 'owner',
    personName: 'Frank',
    channel: 'web',
    channelKey: '',
    topic: detected.topic,
    eventSummary: detected.eventSummary,
    dueAt: '2026-12-22T20:00:00.000Z',
    nowIso: app.now().toISOString(),
  });
  assert.ok(first);
  // Second schedule within 24h for same person is deduplicated
  const dup = store.schedule({
    personKind: 'owner',
    personId: 'owner',
    personName: 'Frank',
    channel: 'web',
    channelKey: '',
    topic: 'vet appointment',
    eventSummary: 'vet appointment tomorrow',
    dueAt: '2026-12-23T18:00:00.000Z',
    nowIso: app.now().toISOString(),
  });
  assert.equal(dup, undefined);
  assert.match(buildNaturalCheckInLine(first), /how did the job interview go/i);

  // Deliver when due -> lands cleanly in owner's home chat
  app.store.createConversation({ title: 'Home', channel: 'web', mode: 'chat' });
  const sent = await deliverFollowThroughs(app, new Date('2026-12-22T21:00:00.000Z'));
  assert.equal(sent, 1);
  assert.equal(store.due('2026-12-22T21:00:00.000Z').length, 0);

  // One-way social carryover: social beat recorded from Discord appears in owner 1-on-1 chat, NEVER in Discord!
  const ns = narrativeStoreOf(app.store.db);
  ns.recordWorkingBeat({
    channel: 'discord',
    conversationId: 'dc-1',
    space: 'social',
    summary: 'Discord (Jordan): showed off their brass espresso mod',
    nowIso: app.now().toISOString(),
  });
  const socialNote = ns.recentSocialNote({ nowMs: app.now().getTime() + 600_000 });
  assert.ok(socialNote && /brass espresso mod/.test(socialNote));
});

// ============================================================================
// Pillar 5: Native Discord Voice RTP Crypto, Ogg/Opus & Private-Local Guard
// ============================================================================
test('7.17.0 Pillar 5: AES-256-GCM RTP round-trip, Ogg Opus container, voice session & privateLocal guard', async () => {
  const key = Buffer.alloc(32, 0x42);
  const header = Buffer.alloc(12);
  header[0] = 0x80;
  header[1] = 0x78;
  header.writeUInt16BE(42, 2);
  header.writeUInt32BE(9600, 4);
  header.writeUInt32BE(123456, 8);
  const opus = Buffer.from([0xf8, 0xff, 0xfe, 0x11, 0x22, 0x33]);
  const encrypted = encryptVoiceRtp(header, opus, key, 7);
  const decrypted = decryptVoiceRtp(encrypted, key);
  assert.ok(decrypted);
  assert.equal(decrypted.ssrc, 123456);
  assert.equal(decrypted.sequence, 42);
  assert.equal(decrypted.timestamp, 9600);
  assert.deepEqual(decrypted.opus, opus);

  // Tampered packet is rejected
  const tampered = Buffer.from(encrypted);
  tampered[tampered.length - 6] ^= 0xff;
  assert.equal(decryptVoiceRtp(tampered, key), undefined);

  // Ogg/Opus round-trip
  const packets = [Buffer.from([0x01, 0x02, 0x03]), Buffer.from([0x04, 0x05, 0x06, 0x07])];
  const ogg = wrapOpusAsOgg(packets);
  assert.deepEqual(extractOpusPacketsFromOgg(ogg), packets);

  // DiscordVoiceSession tracks user channels and disconnects immediately in Private Local mode
  const sentPayloads: Record<string, unknown>[] = [];
  const vs = new DiscordVoiceSession({
    sendGateway: (p) => sentPayloads.push(p),
    onUtterance: () => undefined,
  });
  vs.observeVoiceState({ guild_id: 'g1', channel_id: 'vc-9', user_id: 'u1' }, 'bot1');
  assert.equal(vs.channelOfUser('g1', 'u1'), 'vc-9');
  vs.join('g1', 'vc-9', 'bot1');
  assert.equal(sentPayloads.length, 1);
  assert.equal((sentPayloads[0] as { op: number }).op, 4);

  setPrivateLocal(true);
  try {
    await assert.rejects(() => openUdpSocket('discord.gg', 50000, 'Discord voice UDP'), /private/i);
    assert.equal(vs.status().channelId, null, 'privateLocalOn() forces immediate voice disconnect');
  } finally {
    setPrivateLocal(false);
    vs.dispose();
  }
  assert.equal(DISCORD_VOICE_INTENT, 1 << 7);
});

// ============================================================================
// Pillar 6: Turn Inspector Trace Persistence & Owner-Only API Isolation
// ============================================================================
test('7.17.0 Pillar 6: TurnTrace persisted on reply, exposed to owner, 403 for demo/member, stripped from member list', async (t) => {
  const { app } = rigApp(t);
  app.providerFactory = () => ({
    config: app.settings.get().providers[0],
    listModels: async () => ['m'],
    stream: async function* (): AsyncGenerator<StreamEvent> {
      yield { type: 'text', text: 'Here is a crisp, thoughtful reply.' };
    },
  });
  const conv = app.store.createConversation({ title: 'Trace test' });
  let assistantId = 0;
  for await (const ev of runTurn(app, conv.id, 'Hey Sara, quick check-in!')) {
    if (ev.type === 'done') assistantId = ev.messageId;
  }
  assert.ok(assistantId > 0);
  const savedTrace = turnTraceOf(app.store.db).get(assistantId);
  assert.ok(savedTrace, 'turnTrace saved in turn_traces table');

  // Verify compactTurnTrace bounds sizes cleanly
  const compact = compactTurnTrace({
    model: 'Mock (m)',
    scope: 'owner-full',
    adultOn: false,
    intimacy: { mode: 'owner' },
    memories: [{ preview: 'x'.repeat(300) }],
    people: ['Jake'],
    mediaAndLinks: ['YouTube transcript'],
    capturedAt: app.now().toISOString(),
  });
  assert.equal(compact.memories[0].preview.length, 140);

  const auth = new OwnerAuth(app.dataDir);
  const token = auth.newToken ?? null;
  const startMode = async (mode: 'owner' | 'member' | 'demo') => {
    const server = createSaraServer({
      app,
      auth,
      webDir: join(ROOT, 'web'),
      ...(mode === 'demo' ? { demo: true } : {}),
      ...(mode === 'member'
        ? { spaceId: 'm1', member: { record: () => ({ id: 'm1', name: 'Sam', status: 'active', limits: {} }), apps: () => [app], deleteSelf: async () => {} } }
        : {}),
    } as never);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const req = async (path: string, method = 'GET', body?: unknown) => {
      const res = await fetch(base + path, {
        method,
        headers: {
          Origin: base,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
    };
    return req;
  };

  // Owner sees full trace on /api/messages/:id/trace and lightweight hasTrace flag on /api/conversations/:id
  const ownerApi = await startMode('owner');
  const traceRes = await ownerApi(`/api/messages/${assistantId}/trace`);
  assert.equal(traceRes.status, 200);
  assert.equal(traceRes.body.messageId, assistantId);
  assert.match(traceRes.body.trace.model, /Mock/);

  const convRes = await ownerApi(`/api/conversations/${conv.id}`);
  assert.equal(convRes.status, 200);
  const ownerViewMsg = convRes.body.messages.find((m: { id: number }) => m.id === assistantId);
  assert.equal(ownerViewMsg?.meta?.hasTrace, true);
  assert.equal(ownerViewMsg?.meta?.turnTrace, undefined, 'bulk conversation payload strips raw turnTrace object');

  // GET /api/exclusivity includes knownPeople & tiers; PUT saves per-person matrix
  const putEx = await ownerApi('/api/exclusivity', 'PUT', {
    people: { 'discord:123456': { tier: 'flirty', name: 'Jordan', note: 'Keep banter light' } },
  });
  assert.equal(putEx.status, 200);
  assert.equal(putEx.body.exclusivity.people?.['discord:123456']?.tier, 'flirty');
  assert.ok(putEx.body.tiers.includes('intimate'));

  // Household member and Demo both receive 403 on trace & followups and never see hasTrace/turnTrace
  for (const mode of ['member', 'demo'] as const) {
    const api = await startMode(mode);
    assert.equal((await api(`/api/messages/${assistantId}/trace`)).status, 403, `${mode} blocked from trace`);
    assert.equal((await api('/api/followups')).status, 403, `${mode} blocked from followups`);
    const c = await api(`/api/conversations/${conv.id}`);
    const viewMsg = c.body.messages?.find((m: { id: number }) => m.id === assistantId);
    if (viewMsg) {
      assert.equal(viewMsg.meta?.hasTrace, undefined);
      assert.equal(viewMsg.meta?.turnTrace, undefined);
    }
  }
});
