// 7.14.0: Comprehensive tests for Conversational Realism, Narrative Memory, Implicit Atmosphere,
// Living Day progression, Voice Flow (EOT, barge-in truncation, prosody), and per-agent isolation.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import { atmosphereCue, atmosphereStoreOf, observeDeterministicAtmosphere } from '../src/atmosphere.ts';
import { CompanionSettings } from '../src/companions.ts';
import { analyzeRhythm, buildTurnFlowBrief, cleanRealism, CONVERSATION_FLOW_MARK, realismScope, splitNaturalBeats, stripSpeakerPrefix } from '../src/conversation-flow.ts';
import { naturalParts } from '../src/bridges/pace.ts';
import { runTurn } from '../src/chat.ts';
import { dayPhaseNote } from '../src/life.ts';
import { MemoryStore } from '../src/memory.ts';
import { scoreCandidates } from '../src/memory-rank.ts';
import { expandAssociativeRecall, inferSalience, narrativeStoreOf } from '../src/narrative-memory.ts';
import { createSaraServer } from '../src/server.ts';
import { SettingsStore } from '../src/settings.ts';
import { Store, type StoredMessage } from '../src/store.ts';
import { assessEndOfTurn, BARGE_IN_MARK, prosodyForTurn, truncateAtSpoken } from '../src/voice-flow.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';

const fakeMsg = (id: number, role: 'user' | 'assistant' | 'tool', content: string, meta?: Record<string, unknown>): StoredMessage =>
  ({ id, conversationId: 'c1', role, content, createdAt: '2026-12-20T12:00:00Z', meta: meta ?? {} }) as StoredMessage;

test('Conversation Flow: Rhythm Governor catches question streaks, repeated openers, length mismatch, and register reset', () => {
  const recent: StoredMessage[] = [
    fakeMsg(1, 'user', 'hey long day'),
    fakeMsg(2, 'assistant', 'Yeah, that sounds rough! Tell me everything that happened today, did your boss push the deadline again or was it something else with the team? I am here for all of it, what do you think we should do?'),
    fakeMsg(3, 'user', 'just tired'),
    fakeMsg(4, 'assistant', 'Yeah, I totally get being worn out after a week like that. Have you eaten dinner yet or had a chance to sit down and breathe for a minute, or are you still stuck running errands around the house?'),
  ];
  const res = analyzeRhythm(recent, 'couch time', { casual: true, taskFocused: false });
  assert.equal(res.questionStreak, 2);
  assert.equal(res.repeatedOpener, 'yeah');
  assert.equal(res.lengthMismatch, true);
  assert.ok(res.cues.some((c) => /ended with questions/i.test(c)));
  assert.ok(res.cues.some((c) => /Avoid opening with "yeah"/i.test(c)));

  const toolHist: StoredMessage[] = [
    fakeMsg(10, 'user', 'fix the bug'),
    fakeMsg(11, 'tool', '{"ok":true}'),
    fakeMsg(12, 'assistant', 'Fixed the bug.\n```ts\nconst x = 1;\nconsole.log(x, "patched cleanly in src/app.ts");\n```'),
  ];
  const reset = analyzeRhythm(toolHist, 'awesome thanks, grabbing tacos now', { casual: true, taskFocused: false });
  assert.equal(reset.registerReset, true);
  assert.ok(reset.cues.some((c) => /natural conversational voice/i.test(c)));

  // Task-focused turns suppress casual rhythm nudges cleanly.
  const quietTask = analyzeRhythm(recent, 'refactor src/foo.ts', { casual: true, taskFocused: true });
  assert.equal(quietTask.cues.length, 0);
});

test('Conversation Flow: Unified Turn Brief caps length and splitNaturalBeats respects opt-in and never splits code', () => {
  const brief = buildTurnFlowBrief({
    atmosphere: 'Their reply suddenly got shorter; keep it gentle.',
    topOfMind: 'Top of mind from your telegram chat 8m ago: dinner plans',
    arcs: 'Ongoing threads in their life: Job interview (2026-12-20: final round Tuesday).',
    lore: 'Shared callback (joke): Pineapple belongs on every pizza',
    dayPhase: dayPhaseNote('Had coffee and walked.', 20),
  });
  assert.ok(brief?.startsWith(CONVERSATION_FLOW_MARK));
  assert.ok(brief!.length <= 750);

  // Off by default -> single beat.
  assert.equal(splitNaturalBeats('Wait seriously?? You have to tell me how that happened right now.', { enabled: false, casual: true }).length, 1);
  // Enabled on casual reply -> 2 natural beats with realistic delay.
  const beats = splitNaturalBeats('Wait seriously?? You have to tell me how that happened right now.', { enabled: true, casual: true });
  assert.equal(beats.length, 2);
  assert.equal(beats[0].delayMs, 0);
  assert.ok(beats[1].delayMs >= 650 && beats[1].delayMs <= 1600);
  // Code blocks are never split.
  assert.equal(splitNaturalBeats('Here is the snippet:\n```js\nconsole.log(1)\n```', { enabled: true, casual: true }).length, 1);
});

test('Narrative Memory: salience inference, living story arcs lifecycle, shared lore cooldown, cross-channel working mind, and 1-hop recall', () => {
  const { dir, cleanup } = tempDir();
  try {
    const store = new Store(join(dir, 'store.db'));
    const mem = new MemoryStore(store.db);
    const ns = narrativeStoreOf(store.db);

    // Salience inference & ranking impact (without altering neutral salience=3 memories).
    assert.equal(inferSalience('My mom had surgery at the hospital today', 'fact').salience, 5);
    assert.equal(inferSalience('Prefers dark mode in the editor', 'fact').salience, 2);
    const high = mem.add({ kind: 'fact', content: 'My sister Maya lives in Austin and had surgery last spring', conversationId: 'c1', sourceMessageId: 1, happenedOn: '2026-10-01' });
    const low = mem.add({ kind: 'fact', content: 'Prefers dark mode while reading late', conversationId: 'c1', sourceMessageId: 2, happenedOn: '2026-10-01' });
    assert.equal(high.salience, 5);
    assert.equal(low.salience, 2);
    const ranked = scoreCandidates([{ memory: low }, { memory: high }], { halfLifeDays: 120, reuseWeight: 0.1, minStanding: 0.1 }, '2026-12-20', 0);
    assert.equal(ranked[0].memory.id, high.id, 'higher-salience memory stays stronger over time');

    // 1-hop associative recall finds sister Maya's Austin fact when only "Maya" is expanded.
    const assoc = expandAssociativeRecall(mem, { entityNames: ['Maya'], alreadyIds: new Set() });
    assert.ok(assoc.some((m) => m.id === high.id));

    // Living Story Arcs open -> update -> resolve + private isolation.
    const opened = ns.observeMessage('I have a big job interview on Tuesday and I am nervous.', {
      day: '2026-12-18', nowIso: '2026-12-18T14:00:00Z', space: 'personal', privateConvId: null,
    });
    assert.equal(opened.length, 1);
    assert.equal(opened[0].status, 'open');
    assert.equal(opened[0].slug, 'job-interview');

    // Due for proactive check-in after 4+ hours.
    const due = ns.dueProactiveArc(Date.parse('2026-12-19T12:00:00Z'));
    assert.equal(due?.id, opened[0].id);

    // Private chat arc never leaks into non-private activeArcsNote.
    ns.observeMessage('My doctor scheduled an MRI scan next week.', {
      day: '2026-12-19', nowIso: '2026-12-19T10:00:00Z', space: 'personal', privateConvId: 'priv-1',
    });
    const pubNote = ns.activeArcsNote({ space: 'personal', privateConvId: null, userText: 'doctor scan', nowMs: Date.parse('2026-12-19T15:00:00Z') });
    assert.ok(pubNote && !/MRI/i.test(pubNote), 'private arc never leaks outside its private chat');

    // Outcome cue automatically resolves the open arc.
    const resolved = ns.observeMessage('Update on my job interview: it went really well and I got the offer!', {
      day: '2026-12-20', nowIso: '2026-12-20T16:00:00Z', space: 'personal', privateConvId: null,
    });
    assert.equal(resolved[0].status, 'resolved');

    // Shared Lore matches once then honors cooldown.
    ns.addLore({ kind: 'joke', content: 'Pineapple belongs on every pizza', triggers: ['pizza'], cooldownDays: 7, nowIso: '2026-12-10T10:00:00Z' });
    const hit1 = ns.matchingLoreNote({ userText: 'ordering pizza tonight', privateConvId: null, nowMs: Date.parse('2026-12-20T18:00:00Z'), markUsed: true });
    assert.ok(hit1 && /Pineapple/i.test(hit1));
    const hit2 = ns.matchingLoreNote({ userText: 'leftover pizza for lunch', privateConvId: null, nowMs: Date.parse('2026-12-21T12:00:00Z'), markUsed: true });
    assert.equal(hit2, undefined, 'cooldown prevents overusing inside joke');

    // Cross-channel Top-of-Mind buffer bridges channels within 4h without leaking across work/personal.
    ns.recordWorkingBeat({ channel: 'telegram', conversationId: 'tg-1', space: 'personal', summary: 'picking a movie for Friday', nowIso: '2026-12-20T18:00:00Z' });
    const bridge = ns.topOfMindNote({ channel: 'web', conversationId: 'web-1', space: 'personal', nowMs: Date.parse('2026-12-20T18:15:00Z') });
    assert.ok(bridge && /telegram/i.test(bridge) && /picking a movie/i.test(bridge));
    const workBridge = ns.topOfMindNote({ channel: 'web', conversationId: 'web-work', space: 'work', nowMs: Date.parse('2026-12-20T18:15:00Z') });
    assert.equal(workBridge, undefined, 'personal working mind never crosses into work space');

    store.close();
  } finally {
    cleanup();
  }
});

test('Implicit Atmosphere & Voice Flow: brevity drop, semantic EOT, exact barge-in truncation, and mood/time prosody', () => {
  const { dir, cleanup } = tempDir();
  try {
    const store = new Store(join(dir, 'store.db'));
    const now = new Date('2026-12-20T21:00:00Z');
    const recent: StoredMessage[] = [
      fakeMsg(1, 'user', 'I spent the whole afternoon working through the garage boxes and found a ton of old photos from college, it was honestly super fun.'),
      fakeMsg(2, 'assistant', 'Oh nice, what a great find.'),
      fakeMsg(3, 'user', 'Yeah we used to take road trips every summer and I completely forgot half of those diners we stopped at along the highway.'),
      fakeMsg(4, 'assistant', 'Those sound like great memories.'),
      fakeMsg(5, 'user', 'fine'),
    ];
    const snap = observeDeterministicAtmosphere(store.db, { conversationId: 'c1', recent, userText: 'fine', localHour: 21, now });
    assert.equal(snap?.tone, 'quiet-terse');
    assert.equal(snap?.wants, 'listen');
    assert.ok(atmosphereCue(atmosphereStoreOf(store.db).get('c1', now.getTime()))?.includes('shorter'));
    store.close();
  } finally {
    cleanup();
  }

  // Semantic EOT: mid-thought pause extends wait; crisp short turn shortens wait.
  assert.ok(assessEndOfTurn('So I was thinking about...', 1100).waitMs > 1500);
  assert.equal(assessEndOfTurn('and then', 1100).state, 'incomplete');
  assert.ok(assessEndOfTurn('yeah', 1100).waitMs < 900);
  assert.equal(assessEndOfTurn('What time is it?', 1100).state, 'complete');

  // Barge-in truncation snaps cleanly to word boundary.
  const cut = truncateAtSpoken('Hey I checked your calendar and you have three meetings tomorrow morning starting at nine.', 28);
  assert.equal(cut.truncated, true);
  assert.ok(cut.text.endsWith(BARGE_IN_MARK));
  assert.ok(!cut.text.includes('tomorrow morning'));

  // Mood + late-night prosody stays gently bounded.
  const late = prosodyForTurn(1.0, { valence: 0.2, concern: 0.4, irritation: 0, tension: 0 }, null, 23, true);
  assert.ok(late.speed < 1.0 && late.speed >= 0.75);
  assert.equal(late.mood, 'soft');
});

test('Per-agent isolation & HTTP API: realism settings, arcs, lore, and barge-in stay strictly isolated per companion', async (t) => {
  const { dir, cleanup } = tempDir();
  mkdirSync(join(dir, 'companions', 'sara'), { recursive: true });
  mkdirSync(join(dir, 'companions', 'stacy'), { recursive: true });
  const base = new SettingsStore(dir);
  const saraCfg = new CompanionSettings(join(dir, 'companions', 'sara'), base);
  const stacyCfg = new CompanionSettings(join(dir, 'companions', 'stacy'), base);
  saraCfg.update({ realism: cleanRealism({ multiBeat: true, coalesceMs: 2500 }) });
  assert.equal(saraCfg.get().realism?.multiBeat, true);
  assert.equal(saraCfg.get().realism?.coalesceMs, 2500);
  assert.equal(stacyCfg.get().realism, undefined, 'Stacy never inherits Sara realism choices');

  const app = makeApp(dir, { now: new Date('2026-12-20T18:00:00Z') });
  const auth = new OwnerAuth(dir);
  const token = auth.newToken!;
  const server = createSaraServer({ app, auth, webDir: join(ROOT, 'web'), info: { version: '7.14.0', revision: null, startedAt: '2026-12-20T18:00:00Z' } } as never);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    app.store.close();
    cleanup();
  });

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}/api${path}`, {
      method,
      headers: { Origin: baseUrl, authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };

  // PUT & GET /api/realism
  const put = await api('PUT', '/realism', { realism: { multiBeat: true, coalesceMs: 1500, asyncAtmosphere: true } });
  assert.equal(put.status, 200);
  assert.equal(put.json.realism.multiBeat, true);
  assert.equal(put.json.realism.coalesceMs, 1500);
  const got = await api('GET', '/realism');
  assert.equal(got.json.realism.asyncAtmosphere, true);

  // POST, GET, DELETE /api/realism/lore
  const addLore = await api('POST', '/realism/lore', { kind: 'joke', content: 'Always blame the gremlins when Wi-Fi drops' });
  assert.equal(addLore.status, 201);
  const listLore = await api('GET', '/realism/lore');
  assert.equal(listLore.json.items.length, 1);
  const delLore = await api('DELETE', `/realism/lore/${addLore.json.item.id}`);
  assert.equal(delLore.status, 200);

  // POST /api/chat/barge-in truncates assistant message cleanly
  const conv = app.store.createConversation({ channel: 'web', mode: 'chat' });
  const msg = app.store.addMessage(conv.id, 'assistant', 'Here is a very long spoken explanation that got interrupted right after the opening words.');
  const barge = await api('POST', '/chat/barge-in', { messageId: msg.id, spokenChars: 34 });
  assert.equal(barge.status, 200);
  assert.equal(barge.json.truncated, true);
  assert.ok(app.store.messageById(msg.id)!.content.endsWith(BARGE_IN_MARK));

  // HTML + CSS + UI wiring sanity
  const html = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8');
  assert.ok(html.includes('id="rl-box"') && html.includes('id="rl-coalesce"') && html.includes('id="rl-lore-add"'));
});

test('7.14.1: realismScope matrix, speaker-prefix stripping, groupFrom filtering, and bridge multiBeat', () => {
  const baseApp = { demo: false, member: undefined, offRecord: false };
  assert.equal(realismScope(baseApp, { mode: 'chat', channel: 'web', partner: null }, {}, true), 'owner-full');
  assert.equal(realismScope(baseApp, { mode: 'chat', channel: 'discord-nsfw', partner: null }, {}, true), 'owner-full');
  assert.equal(realismScope(baseApp, { mode: 'chat', channel: 'discord-work-nsfw', partner: null }, {}, false), 'owner-work');
  assert.equal(realismScope(baseApp, { mode: 'chat', channel: 'discord-work', partner: null }, {}, false), 'owner-work');
  assert.equal(realismScope(baseApp, { mode: 'chat', channel: 'discord-work-nsfw', partner: null }, { partnerAuthor: { platform: 'discord', id: 'u2' } }, false), 'none');
  assert.equal(realismScope(baseApp, { mode: 'chat', channel: 'discord-nsfw', partner: 'people in a Discord channel' }, {}, false), 'room');
  assert.equal(realismScope(baseApp, { mode: 'chat', channel: 'telegram', partner: 'group chat' }, {}, false), 'room');
  assert.equal(realismScope(baseApp, { mode: 'chat', channel: 'group', partner: null }, { group: { ownerTurn: true, crisis: false, adult: false, others: ['Stacy'], otherIds: ['stacy'], approvals: true, note: 'room' } }, false), 'room');
  assert.equal(realismScope(baseApp, { mode: 'chat', channel: 'group', partner: null }, { group: { ownerTurn: false, crisis: false, adult: false, others: ['Stacy'], otherIds: ['stacy'], approvals: false, handoff: true, note: 'handoff' } }, false), 'none');
  assert.equal(realismScope(baseApp, { mode: 'chat', channel: 'discord-nsfw', partner: 'people in a Discord channel' }, { discordTurn: { bot: true, social: true, direct: false, farewell: false } }, false), 'none');
  assert.equal(realismScope(baseApp, { mode: 'chat', channel: 'discord-nsfw', partner: 'people in a Discord channel' }, { discordTurn: { bot: false, social: true, direct: false, farewell: true } }, false), 'none');
  assert.equal(realismScope({ ...baseApp, demo: true }, { mode: 'chat', channel: 'discord-nsfw', partner: 'people' }, {}, false), 'none');

  assert.equal(stripSpeakerPrefix('[Frank]: lol that is wild'), 'lol that is wild');
  assert.equal(stripSpeakerPrefix('plain message'), 'plain message');

  // Group chat rhythm tracks only this companion's own assistant rows (ignoring groupFrom peers)
  const groupHist: StoredMessage[] = [
    fakeMsg(1, 'user', 'how is everyone?'),
    fakeMsg(2, 'assistant', 'Stacy asks: what are you up to?', { groupFrom: { id: 'stacy', name: 'Stacy' } }),
    fakeMsg(3, 'assistant', 'Stacy asks again: did you eat?', { groupFrom: { id: 'stacy', name: 'Stacy' } }),
    fakeMsg(4, 'assistant', 'Good over here, just chilling.'),
  ];
  const groupRhythm = analyzeRhythm(groupHist, 'same here', { casual: true, taskFocused: false });
  assert.equal(groupRhythm.questionStreak, 0);

  // Discord/Telegram naturalParts honors opt-in multiBeat without changing default behavior
  const casual = 'Oh wait really? That actually sounds way better than what we had planned.';
  assert.deepEqual(naturalParts(casual, 5, false), [casual]);
  const split = naturalParts(casual, 5, true);
  assert.equal(split.length, 2);
  assert.equal(split[0], 'Oh wait really?');
});

test('7.14.1: Discord server channel & group chat get room-scoped realism with zero owner leakage; discord-work stays strictly work-scoped', async (t) => {
  const { dir, cleanup } = tempDir();
  const fixedNow = new Date('2026-12-20T18:00:00Z');
  const app = makeApp(dir, { now: fixedNow });
  app.settings.update({
    providers: [{ id: 'p', label: 'Fake', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', defaultModel: 'fake-small' }],
    defaultProviderId: 'p',
    defaultModel: 'fake-small',
    disclosureAcceptedAt: fixedNow.toISOString(),
    setupDone: true,
  });
  t.after(() => {
    app.store.close();
    cleanup();
  });

  // Seed private personal lore, personal story arc, and personal working mind (must NEVER leak to Discord server or work rooms)
  const ns = narrativeStoreOf(app.store.db);
  ns.addLore({ kind: 'joke', content: 'SECRET_PERSONAL_LORE_PENGUIN', triggers: ['penguin', 'coffee'], nowIso: fixedNow.toISOString() });
  ns.observeMessage('I have a huge dental surgery coming up next week and I am anxious about penguin recovery', {
    day: '2026-12-20',
    nowIso: fixedNow.toISOString(),
    space: 'personal',
    privateConvId: null,
  });
  ns.recordWorkingBeat({
    channel: 'web',
    conversationId: 'private-web-1',
    space: 'personal',
    summary: 'SECRET_PERSONAL_MIND_TOPIC -> comforted about dental surgery',
    nowIso: fixedNow.toISOString(),
  });
  // Seed a work-space working beat from web (should be visible in discord-work-nsfw, NEVER in discord-nsfw partner room)
  ns.recordWorkingBeat({
    channel: 'web',
    conversationId: 'work-web-1',
    space: 'work',
    summary: 'WORK_MIND_DEPLOY_CHECK -> verified release checklist',
    nowIso: fixedNow.toISOString(),
  });

  // 1) Discord server channel (partner room: discord-nsfw)
  const serverConv = app.store.createConversation({
    title: 'Discord: lounge',
    channel: 'discord-nsfw',
    channelKey: 'chan-999',
    partner: 'people in a Discord channel',
    mode: 'chat',
  });
  app.store.addMessage(serverConv.id, 'user', '[Frank]: hey');
  app.store.addMessage(serverConv.id, 'assistant', 'Yeah totally! What are you up to today?');
  app.store.addMessage(serverConv.id, 'user', '[Frank]: grabbing coffee');
  app.store.addMessage(serverConv.id, 'assistant', 'Yeah nice! Did you try that new roast?');

  app.requests.length = 0;
  for await (const _ev of runTurn(app, serverConv.id, '[Frank]: haha penguin coffee!!', new AbortController().signal, {
    partnerAuthor: { platform: 'discord', id: 'u-frank', name: 'Frank', owner: true },
  })) { /* drain */ }

  const serverSys = String(app.requests.at(-1)?.messages[0]?.content ?? '');
  assert.ok(serverSys.includes(CONVERSATION_FLOW_MARK), 'Discord server channel should receive room-scoped flow brief');
  assert.ok(/ended with questions/i.test(serverSys), 'Discord server channel should receive Rhythm Governor cues');
  assert.ok(/playful/i.test(serverSys), 'Discord server channel should receive room-scoped deterministic atmosphere');
  assert.ok(!serverSys.includes('SECRET_PERSONAL_LORE_PENGUIN'), 'Personal lore must NEVER leak into Discord server channel');
  assert.ok(!serverSys.includes('SECRET_PERSONAL_MIND_TOPIC'), 'Personal working_mind must NEVER leak into Discord server channel');
  assert.ok(!serverSys.includes('WORK_MIND_DEPLOY_CHECK'), 'Work working_mind must NEVER leak into Discord partner room');
  assert.ok(!serverSys.includes('dental surgery'), 'Personal story arcs must NEVER leak into Discord server channel');
  // Atmosphere row created for serverConv, but no working_mind row written from serverConv
  assert.ok(atmosphereStoreOf(app.store.db).get(serverConv.id, fixedNow.getTime()));
  const serverMindRows = app.store.db.prepare('SELECT COUNT(*) AS c FROM working_mind WHERE conversation_id = ?').get(serverConv.id) as { c: number };
  assert.equal(serverMindRows.c, 0);

  // 2) Discord owner work room (discord-work-nsfw, partner: null)
  const workConv = app.store.createConversation({
    title: 'Discord work: ops',
    channel: 'discord-work-nsfw',
    channelKey: 'chan-work-1',
    partner: null,
    mode: 'chat',
  });
  app.store.addMessage(workConv.id, 'user', '[Frank]: checking servers');
  app.store.addMessage(workConv.id, 'assistant', 'Yeah looks clean! Want me to check logs?');
  app.store.addMessage(workConv.id, 'user', '[Frank]: sure');
  app.store.addMessage(workConv.id, 'assistant', 'Yeah on it! Should I check metrics too?');

  app.requests.length = 0;
  for await (const _ev of runTurn(app, workConv.id, '[Frank]: penguin coffee check', new AbortController().signal, {
    roomNote: 'Room context',
  })) { /* drain */ }

  const workSys = String(app.requests.at(-1)?.messages[0]?.content ?? '');
  assert.ok(workSys.includes(CONVERSATION_FLOW_MARK), 'discord-work-nsfw should receive work-scoped flow brief');
  assert.ok(/ended with questions/i.test(workSys), 'discord-work-nsfw should receive Rhythm Governor cues');
  assert.ok(workSys.includes('WORK_MIND_DEPLOY_CHECK'), 'discord-work-nsfw should bridge work-space working_mind');
  assert.ok(!workSys.includes('SECRET_PERSONAL_LORE_PENGUIN'), 'Personal lore must NEVER leak into discord-work-nsfw');
  assert.ok(!workSys.includes('SECRET_PERSONAL_MIND_TOPIC'), 'Personal working_mind must NEVER leak into discord-work-nsfw');
  assert.ok(!workSys.includes('dental surgery'), 'Personal arcs must NEVER leak into discord-work-nsfw');
  const workMindRows = app.store.db.prepare("SELECT space FROM working_mind WHERE conversation_id = ?").all(workConv.id) as { space: string }[];
  assert.equal(workMindRows.length, 1);
  assert.equal(workMindRows[0].space, 'work');

  // 3) Multi-companion group chat
  const groupConv = app.store.createConversation({
    title: 'Lounge Group',
    channel: 'group',
    partner: null,
    mode: 'chat',
  });
  app.store.addMessage(groupConv.id, 'user', 'hey team');
  app.store.addMessage(groupConv.id, 'assistant', 'Oh hey! How was your morning?');
  app.store.addMessage(groupConv.id, 'assistant', 'Stacy here, ready to roll.', { groupFrom: { id: 'stacy', name: 'Stacy' } });
  app.store.addMessage(groupConv.id, 'user', 'good so far');
  app.store.addMessage(groupConv.id, 'assistant', 'Oh nice! Did you grab lunch yet?');
  app.store.addMessage(groupConv.id, 'user', 'haha yeah penguin coffee!!', { group: true });

  app.requests.length = 0;
  for await (const _ev of runTurn(app, groupConv.id, 'haha yeah penguin coffee!!', new AbortController().signal, {
    group: { ownerTurn: true, crisis: false, adult: false, others: ['Stacy'], otherIds: ['stacy'], approvals: true, note: 'Group lounge' },
  })) { /* drain */ }

  const groupSys = String(app.requests.at(-1)?.messages[0]?.content ?? '');
  assert.ok(groupSys.includes(CONVERSATION_FLOW_MARK), 'Group chat should receive room-scoped flow brief');
  assert.ok(/ended with questions/i.test(groupSys), 'Group chat should catch companion own question streak');
  assert.ok(!groupSys.includes('SECRET_PERSONAL_LORE_PENGUIN'), 'Personal lore must NEVER leak into group chat');
  assert.ok(!groupSys.includes('SECRET_PERSONAL_MIND_TOPIC'), 'Personal working_mind must NEVER leak into group chat');
});
