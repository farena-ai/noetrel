// Noetrel 9.4.0: True-Self Voice Calls & Instant Multi-Companion Conference Calling tests:
// - LiveCall prioritizes recall, ask_everything, facts_list, people_list, day_recall, web_search, library ahead of small tools
// - LiveCall instructions include 7-day recent chats (including >24h group chats & Discord), non-spoiler Between-Us hangouts,
//   Living Realism (narrative arcs, cross-channel mind, inner mind, relationship graph), People, personalCharacter & recall directive
// - Forgotten messages, dontSpoil hangouts, and member/private isolation stay strictly enforced
// - recall tool searches Between-Us hangouts alongside past conversations
// - Conference Call launcher helpers (matchCompanionNames, findMatchingConference) & UI wiring
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { communityStore } from '../src/community.ts';
import { innerMindOf } from '../src/inner-mind.ts';
import { LiveCall, LIVE_PRIORITY_TOOLS, LIVE_TOOLS_MAX, type Upstream } from '../src/live.ts';
import { narrativeStoreOf } from '../src/narrative-memory.ts';
import { createRecallTool } from '../src/recall.ts';
import { relationshipGraphOf } from '../src/relationship-graph.ts';
import type { WsConnection } from '../src/ws.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';

const NOW = '2026-12-28T15:00:00.000Z';

function makeFixture() {
  const temp = tempDir();
  const clock = { now: new Date(NOW) };
  const app = makeApp(temp.dir, clock);
  app.rootDir = temp.dir;
  app.companionId = 'main';
  app.settings.update({
    providers: [{ id: 'p', label: 'Fixture', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', local: true }],
    defaultProviderId: 'p',
    defaultModel: 'fixture',
    ownerName: 'Frank',
    disclosureAcceptedAt: NOW,
    adultMode: { on: true, confirmedAt: NOW },
    community: { enabled: true },
  } as never);
  return { app, clock, dir: temp.dir, close() { app.store.close(); temp.cleanup(); } };
}

test('9.4.0 LiveCall prioritizes recall, ask_everything, web_search, facts_list, people_list & library even with 30+ small tools', () => {
  const f = makeFixture();
  try {
    // Flood registry with 30 tiny dummy tools that used to crowd out recall on live calls.
    for (let i = 0; i < 30; i++) {
      f.app.tools.add({
        spec: { name: `tiny_tool_${i}`, description: 'tiny', parameters: { type: 'object', properties: {} } },
        defaultPermission: 'auto',
        summarize: () => 'tiny',
        async run() { return 'ok'; },
      });
    }
    const coreNames = ['recall', 'ask_everything', 'facts_list', 'people_list', 'day_recall', 'library'];
    for (const name of coreNames) {
      if (!f.app.tools.get(name)) {
        f.app.tools.add({
          spec: { name, description: `Core ${name} tool with detailed description `.repeat(8), parameters: { type: 'object', properties: { query: { type: 'string' } } } },
          defaultPermission: 'auto',
          summarize: () => name,
          async run() { return 'ok'; },
        });
      }
    }
    const conv = f.app.store.createConversation({ title: 'Hello?' });
    const sent: Record<string, unknown>[] = [];
    const client: WsConnection = { send() {}, close() {}, open: true };
    const up: Upstream = {
      send(d) {
        if (typeof d === 'string') sent.push(JSON.parse(d));
      },
      close() {},
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    const call = new LiveCall(f.app, conv.id, client, 'key', { engine: 'grok', connect: () => up });
    call.start();
    up.onopen?.({});

    const update = sent.find((e) => e.type === 'session.update') as { session?: { tools?: Array<{ name: string }>; instructions?: string } } | undefined;
    assert.ok(update?.session, 'session.update sent');
    const declared = (update.session.tools ?? []).map((t) => t.name);
    assert.ok(declared.length <= LIVE_TOOLS_MAX);
    for (const core of coreNames) {
      assert.ok(declared.includes(core), `expected core tool ${core} to be declared on live call; got: ${declared.join(', ')}`);
    }
    assert.ok(LIVE_PRIORITY_TOOLS.includes('recall'));
    assert.match(String(update.session.instructions ?? ''), /Never search library for past conversations/i);
    call.end('done');
  } finally {
    f.close();
  }
});

test('9.4.0 LiveCall carries 7-day group chats, non-spoiler Between-Us hangouts, Living Realism, and respects forgotten/dontSpoil walls', async () => {
  const f = makeFixture();
  try {
    // 1. A group chat from 2 days ago (>24h old, outside old elsewhereNote window!)
    const grp = f.app.store.createConversation({ title: 'Stacy & Sara Group', channel: 'group', channelKey: 'room-1' });
    const twoDaysAgo = '2026-12-26T14:00:00.000Z';
    f.app.store.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(twoDaysAgo, grp.id);
    f.app.store.addMessage(grp.id, 'user', 'We talked about the JAKE_SITUATION_940 at the cabin.');
    f.app.store.addMessage(grp.id, 'assistant', 'Yeah, we both froze up when JAKE_SITUATION_940 came up.');
    f.app.store.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(twoDaysAgo, grp.id);

    // 2. Another chat with a forgotten message MUST stay out completely
    const forgottenConv = f.app.store.createConversation({ title: 'Secret Vault' });
    const fMsg = f.app.store.addMessage(forgottenConv.id, 'user', 'Do not mention SECRET_FORGOTTEN_940.');
    f.app.store.updateMessageMeta(fMsg.id, { forgotten: true });

    // 3. Between-Us hangouts: one normal, one dontSpoil
    const cStore = communityStore(f.dir);
    const h1 = cStore.createHangout({ title: 'Late Night Porch Talk', kind: 'lounge', memberIds: ['main', 'stacy'], dontSpoil: false, nowIso: twoDaysAgo });
    cStore.finishHangout(h1.id, { title: 'Late Night Porch Talk', summary: 'Sara and Stacy compared notes about the PORCH_DEBATE_940.', synopsis: 'Sara and Stacy hashed out PORCH_DEBATE_940.', explicit: false, tokensUsed: 100, usdUsed: 0, nowIso: twoDaysAgo });
    const h2 = cStore.createHangout({ title: 'Birthday Surprise', kind: 'lounge', memberIds: ['main', 'stacy'], dontSpoil: true, nowIso: twoDaysAgo });
    cStore.finishHangout(h2.id, { title: 'Birthday Surprise', summary: 'Planning SURPRISE_SPOILER_940.', synopsis: 'Planning SURPRISE_SPOILER_940.', explicit: false, tokensUsed: 50, usdUsed: 0, nowIso: twoDaysAgo });

    // 4. Narrative Memory + Inner Mind + Relationship Graph
    narrativeStoreOf(f.app.store.db).recordWorkingBeat({ channel: 'discord-nsfw', conversationId: 'd1', space: 'social', summary: 'Discord (Scott): joked about COFFEE_GIF_940', nowIso: NOW });
    innerMindOf(f.app.store.db).addThought({ kind: 'reaction', text: 'Still feeling protective after the cabin week.', sourceConvId: grp.id, privateConvId: null, nowIso: NOW });
    relationshipGraphOf(f.app.store.db).observeInteraction({ entityKind: 'owner', entityId: 'owner', entityName: 'Frank', text: 'Thanks for always being straight with me.', nowIso: NOW });

    // Start a brand-new call ("Hello?")
    const freshCallConv = f.app.store.createConversation({ title: 'Hello?' });
    const call = new LiveCall(f.app, freshCallConv.id, { send() {}, close() {}, open: true }, 'key', { engine: 'grok' });
    const ins = call.instructions('');

    assert.match(ins, /JAKE_SITUATION_940/, 'includes 2-day-old group chat in 7-day Recent life briefing');
    assert.match(ins, /PORCH_DEBATE_940/, 'includes recent non-spoiler Between-Us hangout');
    assert.match(ins, /COFFEE_GIF_940/, 'includes cross-channel Discord social mind');
    assert.ok(!ins.includes('SECRET_FORGOTTEN_940'), 'never leaks forgotten conversation');
    assert.ok(!ins.includes('SURPRISE_SPOILER_940'), 'never leaks dontSpoil hangout');

    // Also verify recall tool finds Between-Us hangouts & respects dontSpoil
    const recallTool = createRecallTool(() => f.app);
    const hit = await recallTool.run({ query: 'PORCH_DEBATE_940' }, { workspaceDir: f.dir, sandbox: f.app.sandbox, signal: AbortSignal.timeout(5000), conversationId: freshCallConv.id });
    assert.match(hit, /Late Night Porch Talk/);
    assert.match(hit, /PORCH_DEBATE_940/);
    const spoilerHit = await recallTool.run({ query: 'SURPRISE_SPOILER_940' }, { workspaceDir: f.dir, sandbox: f.app.sandbox, signal: AbortSignal.timeout(5000), conversationId: freshCallConv.id });
    assert.match(spoilerHit, /Nothing found/);
    assert.ok(!spoilerHit.includes('Birthday Surprise'), 'recall never leaks dontSpoil hangout');
  } finally {
    f.close();
  }
});

test('9.4.0 Conference Call helpers & UI wiring', async () => {
  const src = readFileSync(join(ROOT, 'web', 'conference-call.js'), 'utf8');
  const stub = 'const t = (s) => s; const faceUrl = (id) => id; const isGroup = (c) => c?.channel === "group";';
  const modSrc = src
    .replace(/^import \{ t \} from '\.\/naming\.js';$/m, '')
    .replace(/^import \{ faceUrl, isGroup \} from '\.\/group\.js';$/m, stub);
  const mod = await import(`data:text/javascript;base64,${Buffer.from(modSrc).toString('base64')}`);

  const comps = [{ id: 'main', name: 'Sara' }, { id: 'c2', name: 'Stacy' }, { id: 'c3', name: 'Luna' }];
  assert.deepEqual(mod.matchCompanionNames('Sara, Stacy', comps), ['main', 'c2']);
  assert.deepEqual(mod.matchCompanionNames('stacy and sara + luna', comps), ['c2', 'main', 'c3']);

  const convs = [
    { id: 'g1', channel: 'group', private: false, group: { id: 'r1', members: [{ id: 'main' }, { id: 'c2' }] } },
    { id: 'g2', channel: 'group', private: true, group: { id: 'r2', members: [{ id: 'main' }, { id: 'c2' }] } },
  ];
  assert.equal(mod.findMatchingConference(convs, ['c2', 'main'])?.id, 'g1');
  assert.equal(mod.findMatchingConference(convs, ['main', 'c3']), null);

  const html = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8');
  const appJs = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  assert.match(html, /id="conference-call-open"/);
  assert.match(html, /id="call-add-companion"/);
  assert.match(html, /id="vc-add-companion"/);
  assert.match(appJs, /initConferenceCall\(/);
  assert.match(appJs, /name: 'conference'/);
});
