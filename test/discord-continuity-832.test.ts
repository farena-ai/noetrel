/**
 * Regression tests for 8.3.2 Discord continuity, routing, social broker, and hard-error rescue fixes:
 * 1. Bridge chats (Discord/Telegram) never trigger web-only `restate` stalls or unsolicited Project Brief spam.
 * 2. Casual first-person remarks ("have to look up the bookmarks") don't hijack chat turns onto `routes.research`.
 * 3. `DiscordSocialBroker` waits long enough for local GPU/GB10 turns (35s) and deduplicates `finish()` calls.
 * 4. Error notices are never mirrored into shared room history by Discord or Telegram bridges.
 * 5. Hard provider failures (e.g., renamed/missing model) with no explicit fallback rescue onto a proven healthy model.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { RESEARCH_RE, runTurn, type ChatEvent } from '../src/chat.ts';
import { forgetStats } from '../src/auto-route.ts';
import { DiscordSocialBroker } from '../src/bridges/discord-social-broker.ts';
import { copyOwnerTurnToRoom } from '../src/bridges/room.ts';
import { intentPins, intentTurn } from '../src/intent/turn.ts';
import { updateBrief } from '../src/project-brief.ts';
import type { ChatRequest, StreamEvent } from '../src/providers/types.ts';
import { RunStore } from '../src/runs.ts';
import { makeApp, tempDir } from './helpers.ts';

const ROOT = join(import.meta.dirname, '..');

test('8.3.2: Discord/Telegram bridge chats never stall on web-only restate or spam brief habits on casual banter', async (t) => {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date('2026-12-25T02:10:00Z') });
  app.settings.update({ ownerName: 'Frank', timeZone: 'America/Chicago' } as never);
  t.after(() => {
    app.store.close();
    cleanup();
  });

  // Simulate a user-created non-builtin "Discord" project folder with a populated brief.
  const pid = app.planner!.projectId('Discord')!;
  updateBrief(app, pid, { goal: 'Track Discord ideas', notDoing: ['Spam'] }, 'owner');
  const bigCasual =
    'There is nothing on a 128GB GB10 that is going to beat Astra even though I feel the intelligence changed, ' +
    'but there is nothing in open source that gets frontier level capabilities. These local models are for talking, ' +
    'building smaller apps, web design, and games — not developing full systems from scratch in my opinion. ' +
    'You build the harness and brain with frontier models and run day-to-day chat locally on your own box.';

  // 1. Casual Discord & Telegram bridge conversations (not in coding mode) skip Project Brief intent entirely.
  for (const channel of ['discord-work-nsfw', 'discord-work', 'telegram-work']) {
    const conv = app.store.createConversation({ title: 'Bridge chat', channel, channelKey: '1487288323264352346', projectId: pid });
    assert.equal(intentTurn(app, conv, {}, bigCasual), undefined, `${channel} casual chat must not trigger intentTurn`);
    assert.deepEqual(intentPins(app, conv, {}, bigCasual), [], `${channel} casual chat must not pin brief/restate tools`);
  }

  // 2. Even in explicit coding mode on Discord, `restate` must stay false because Discord cannot render OK/Change cards.
  const codingDiscord = app.store.createConversation({ title: 'Discord coding', channel: 'discord-work', channelKey: '1487288323264352346', projectId: pid, mode: 'coding' });
  const codingTurn = intentTurn(app, codingDiscord, {}, bigCasual);
  assert.ok(codingTurn, 'coding-mode bridge chat still gets project brief context');
  assert.equal(codingTurn!.restate, false, 'bridge chat must never trigger web-only restate tool holdback');
  assert.ok(!intentPins(app, codingDiscord, {}, bigCasual).includes('restate'));

  // 3. Normal web project chat keeps restate behavior unchanged.
  const webConv = app.store.createConversation({ title: 'Web work', channel: 'web', projectId: pid });
  const webTurn = intentTurn(app, webConv, {}, bigCasual)!;
  assert.equal(webTurn.restate, true, 'web project chat still restates big requests');
});

test('8.3.2: RESEARCH_RE ignores first-person self-intent remarks while preserving real research asks', () => {
  const casualSelfIntent = [
    'I have also debated GLM 5.3 Flash for coding but have to look up the bookmarks as to what is better and more powerful.',
    'I have to look up my bookmarks tonight.',
    'I need to look up the specs when I get home.',
    "I'll look it up later.",
    "I'm going to look up the docs after dinner.",
    'gonna find out tomorrow when they open.',
    'I want to dig into that over the weekend.',
    'Still have to search for that old benchmark link.',
  ];
  for (const msg of casualSelfIntent) {
    assert.equal(RESEARCH_RE.test(msg), false, `should stay in chat: ${msg}`);
  }

  const realResearchAsks = [
    'Look up how much a heat pump costs to run.',
    'Can you look up GLM 5.3 Flash vs Qwen3.8 Flash Next?',
    'Please look it up for me.',
    'I need you to look up how much a GB10 draws at idle.',
    'Find out when the store closes.',
    'What are people saying about GLM 5.3 Flash?',
    'Compare prices for 128GB unified memory boxes.',
    'Research the best local coding models right now.',
  ];
  for (const msg of realResearchAsks) {
    assert.equal(RESEARCH_RE.test(msg), true, `should route to research: ${msg}`);
  }
});

test('8.3.2: DiscordSocialBroker deduplicates finish() and waits long enough for local GPU/GB10 replies', async () => {
  // Default broker waits >= 30s so 15-25s local GPU replies don't time out blind.
  const src = readFileSync(join(ROOT, 'src/bridges/discord-social-broker.ts'), 'utf8');
  assert.match(src, /peerWaitMaxMs\s*\?\?\s*35_000/);

  // Idempotent finish(): calling finish() twice for the same companion must not duplicate peerReplies.
  const broker = new DiscordSocialBroker({ claimWindowMs: 25, staggerMs: 5, peerWaitMaxMs: 2000 });
  broker.registerChannel('sara', 'ch-1');
  broker.registerChannel('stacy', 'ch-1');

  const p1 = broker.claim('ch-1', 'm-1', { companionId: 'sara', companionName: 'Sara', addressed: true, affinity: 1.0 });
  const p2 = broker.claim('ch-1', 'm-1', { companionId: 'stacy', companionName: 'Stacy', addressed: false, affinity: 1.0 });
  const r1 = await p1;
  assert.equal(r1.role, 'primary');
  broker.finish('ch-1', 'm-1', 'sara', 'Sara', 'Primary reply text.');
  broker.finish('ch-1', 'm-1', 'sara', 'Sara', 'Primary reply text.'); // duplicate finally call

  const r2 = await p2;
  assert.equal(r2.role, 'secondary');
  assert.equal(r2.peerReplies.length, 1, 'duplicate finish() must not duplicate peer reply');
  assert.equal(r2.peerReplies[0]!.text, 'Primary reply text.');
  broker.reset();
});

test('8.3.2: Discord and Telegram bridges never copy error notices into shared room history', (t) => {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date('2026-12-25T02:00:00Z') });
  t.after(() => {
    app.store.close();
    cleanup();
  });

  const room = app.store.createConversation({ title: 'Room', channel: 'discord-nsfw', channelKey: 'ch-err', partner: 'people in a Discord channel' });
  copyOwnerTurnToRoom(app, room, '[Frank]: testing gb10', '');
  const msgs = app.store.messages(room.id);
  assert.equal(msgs.length, 1, 'empty/filtered error reply adds only the owner line, not an error assistant turn');
  assert.equal(msgs[0]!.role, 'user');

  const discordSrc = readFileSync(join(ROOT, 'src/bridges/discord.ts'), 'utf8');
  assert.match(discordSrc, /const roomReply = outgoing\.filter\(\(l\) => !errorLines\.has\(l\)\)\.join\('\\n\\n'\)/);
  assert.match(discordSrc, /copyOwnerTurnToRoom\([\s\S]{0,160}roomReply/);
  // 8.3.2: Always Respond override must never split-brain owner-work channels, override @mentions/photos, or use dead providers.
  assert.match(discordSrc, /alwaysPersonality && !explicitMention && !pictures\.length \? alwaysRespondModelFor/);
  assert.match(discordSrc, /validArProvider && cfg\.ownerWorkInServers !== true \? rawArModel : undefined/);

  const telegramSrc = readFileSync(join(ROOT, 'src/bridges/telegram.ts'), 'utf8');
  assert.match(telegramSrc, /copyOwnerTurnToRoom\(app, room, content, outgoing\.filter\(\(l\) => !errorLines\.has\(l\)\)\.join\('\\n\\n'\)\)/);
});

test('8.3.2: Hard provider error (missing model) with no explicit fallback rescues onto a proven healthy model', async (t) => {
  const { dir, cleanup } = tempDir();
  const clock = { now: new Date('2026-12-25T02:00:00Z') };
  const app = makeApp(dir, clock);
  t.after(() => {
    app.store.close();
    cleanup();
  });

  let rescueCalls = 0;
  new RunStore(app.store.db, () => clock.now);
  app.providerFactory = (cfg) => ({
    config: cfg,
    async *stream(req: ChatRequest): AsyncIterable<StreamEvent> {
      if (cfg.id === 'gb10') {
        throw new Error(`Great-Spirit doesn't have the model "${req.model}".`);
      }
      rescueCalls++;
      yield { type: 'text', text: 'Rescued cleanly from Basalt.' };
    },
    async listModels() {
      return [];
    },
  });

  app.settings.update({
    providers: [
      { id: 'gb10', kind: 'openai-compatible', label: 'Great-Spirit', baseUrl: 'http://127.0.0.1:8080/v1', local: true },
      { id: 'basalt', kind: 'ollama', label: 'Basalt', baseUrl: 'http://127.0.0.1:11434', local: true },
    ],
    defaultProviderId: 'basalt',
    defaultModel: 'qwen4',
    routes: {
      chat: { providerId: 'gb10', model: 'Qwen4-35B-A3B-Unbound v2.0' }, // no explicit fallbacks
    },
    autoJobs: [],
    ownerName: 'Frank',
    timeZone: 'America/Chicago',
    disclosureAcceptedAt: clock.now.toISOString(),
  } as never);

  // Seed 4 healthy runs on Basalt/qwen4 so rescueChoice treats it as proven.
  for (let i = 0; i < 4; i++) {
    const r = app.store.db.prepare("INSERT INTO runs (kind, title, started_at, status) VALUES ('turn', 't', ?, 'ok')").run(clock.now.toISOString());
    app.store.db.prepare('INSERT INTO run_steps (run_id, idx, at, calls) VALUES (?, 0, ?, ?)').run(
      r.lastInsertRowid,
      clock.now.toISOString(),
      JSON.stringify([{ model: 'qwen4', providerId: 'basalt', provider: 'Basalt', in: 1, out: 1, cached: 0, usd: 0, reported: true, ms: 900, firstMs: 400, ok: true }]),
    );
  }
  forgetStats(app.store.db);

  const conv = app.store.createConversation({ title: 'Stacy Discord', channel: 'discord-work-nsfw', channelKey: '1487288323264352346' });
  const events: ChatEvent[] = [];
  for await (const ev of runTurn(app, conv.id, 'Quick check on the box', new AbortController().signal)) {
    events.push(ev);
  }

  assert.equal(rescueCalls, 1, 'proven model took over once');
  assert.ok(!events.some((e) => e.type === 'error'), 'turn succeeded without crashing with error');
  const fallback = events.find((e) => e.type === 'notice' && e.kind === 'fallback') as { text: string } | undefined;
  assert.ok(fallback, 'owner receives a transparent fallback notice');
  assert.match(fallback!.text, /Great-Spirit \(Qwen4-35B-A3B-Unbound v2\.0\) failed:.*Basalt \(qwen4\) took over/);
  assert.ok(events.some((e) => e.type === 'token' && e.text.includes('Rescued cleanly from Basalt.')));
});
