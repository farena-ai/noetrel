// 7.16.1: Group-chat simulated-AGI realism — bare inner_thought stripping, casual banter claim-check relief,
// Mind X-Ray HTTP hydration across peers, RelationshipGraph duplicate/noise pruning, owner-group realism scope,
// room-wide anti-mirroring & loop-breaking rhythm governance, and addressed-first turn ordering.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { makeApp, ROOT, tempDir, text } from './helpers.ts';
import { extractInnerThought, hasInnerThought } from '../src/persona-session.ts';
import { relationshipGraphOf } from '../src/relationship-graph.ts';
import { analyzeRhythm, realismScope } from '../src/conversation-flow.ts';
import { GROUP_CHANNEL, groupNote, groupRooms, leadingAddressed, planSpeakers } from '../src/group.ts';
import { runGroupRound, type RoundMember } from '../src/group-round.ts';
import { narrativeStoreOf } from '../src/narrative-memory.ts';
import { CompanionManager } from '../src/companions.ts';
import { createSaraServer } from '../src/server.ts';
import { OwnerAuth } from '../src/auth.ts';
import type { StoredMessage } from '../src/store.ts';
import type { AppContext } from '../src/chat.ts';

function mkMsg(id: number, role: 'user' | 'assistant', content: string, meta: Record<string, unknown> = {}): StoredMessage {
  return { id, conversationId: 'c1', role, content, createdAt: '2026-12-22T12:00:00Z', meta } as StoredMessage;
}

test('7.16.1: extractInnerThought strips bare inner_thought:, inner thought:, bolded, and bracketed forms without touching prose', () => {
  const bare1 = 'inner_thought: he genuinely loves this, so keep it soft.\n\nokay... fine.';
  assert.equal(hasInnerThought(bare1), true);
  assert.deepEqual(extractInnerThought(bare1), {
    thought: 'he genuinely loves this, so keep it soft.',
    spoken: 'okay... fine.',
  });

  const bare2 = 'inner thought: honestly fine where i am — he told me my lane.\n\nsara, you are doing great.';
  assert.equal(hasInnerThought(bare2), true);
  assert.deepEqual(extractInnerThought(bare2), {
    thought: 'honestly fine where i am — he told me my lane.',
    spoken: 'sara, you are doing great.',
  });

  const bolded = '**inner_thought:** wait before teasing him\n\nFair enough, Frank.';
  assert.equal(hasInnerThought(bolded), true);
  assert.deepEqual(extractInnerThought(bolded), {
    thought: 'wait before teasing him',
    spoken: 'Fair enough, Frank.',
  });

  const bracketed = '[inner_thought]stay calm here[/inner_thought]\nAll good.';
  assert.equal(hasInnerThought(bracketed), true);
  assert.deepEqual(extractInnerThought(bracketed), {
    thought: 'stay calm here',
    spoken: 'All good.',
  });

  const thoughtOnly = 'inner_thought: just keeping this quiet to myself';
  assert.deepEqual(extractInnerThought(thoughtOnly), {
    thought: 'just keeping this quiet to myself',
    spoken: '',
  });

  const normalProse = 'I had an inner thought about dinner earlier, nothing deep.';
  assert.equal(hasInnerThought(normalProse), false);
  assert.deepEqual(extractInnerThought(normalProse), {
    thought: null,
    spoken: normalProse,
  });
});

test('7.16.1: RelationshipGraph prunes noise stopwords and duplicate companion person edges', () => {
  const { dir, cleanup } = tempDir();
  const now = new Date('2026-12-22T12:00:00Z');
  const app = makeApp(dir, { now });
  try {
    const graph = relationshipGraphOf(app.store.db);
    graph.ensureEdge('companion', 'stacy', 'Stacy', now.toISOString());
    // Seed legacy dirty rows directly in SQLite to simulate pre-7.16.1 DBs
    app.store.db.prepare(
      `INSERT INTO relationship_edges (entity_kind, entity_id, entity_name, trust, warmth, respect, friction, loyalty, impression, inside_notes, interactions, first_met_at, last_interaction_at)
       VALUES ('person', 'person:dup', 'Stacy', 0.4, 0.4, 0.5, 0, 0.2, '', '[]', 8, ?, ?),
              ('person', 'person:noise', 'my', 0.4, 0.4, 0.5, 0, 0.2, '', '[]', 8, ?, ?),
              ('person', 'person:jake', 'Jake', 0.6, 0.6, 0.6, 0, 0.3, '', '[]', 5, ?, ?)`,
    ).run(now.toISOString(), now.toISOString(), now.toISOString(), now.toISOString(), now.toISOString(), now.toISOString());

    const removed = graph.pruneNoiseAndDuplicates(['Stacy', 'Frank']);
    assert.equal(removed, 2, 'should remove duplicate person:Stacy and noise person:my');

    // Observing noise person name must NOT recreate a row
    graph.observeInteraction({ entityKind: 'person', entityId: 'person:my2', entityName: 'my', text: 'thanks!', nowIso: now.toISOString() });
    // Observing person:Stacy must route onto existing companion:Stacy edge instead of duplicating
    graph.observeInteraction({ entityKind: 'person', entityId: 'person:stacy2', entityName: 'Stacy', text: 'awesome work!', nowIso: now.toISOString() });

    const edges = graph.listEdges();
    assert.ok(!edges.some((e) => e.entityKind === 'person' && (e.entityName === 'my' || e.entityName === 'Stacy')));
    assert.ok(edges.some((e) => e.entityKind === 'person' && e.entityName === 'Jake'));
    const stacyEdge = graph.getEdge('companion', 'stacy');
    assert.equal(stacyEdge?.interactions, 1, 'companion edge received redirected interaction');
  } finally {
    app.store.close();
    cleanup();
  }
});

test('7.16.1: room-wide analyzeRhythm catches quoted-retort loops, repeated catchphrases, peer mirroring, stage directions, and banter length', () => {
  const recent: StoredMessage[] = [
    mkMsg(1, 'user', 'See you at 7, no sushi tonight.'),
    mkMsg(2, 'assistant', 'Stacy, "forty minutes left" — forty minutes no sushi, deal.', { groupFrom: { id: 'stacy', name: 'Stacy' } }),
    mkMsg(3, 'assistant', '(Steps back instantly, face going cold)\n\n"forty minutes left" — forty minutes no sushi then.'),
  ];

  const r = analyzeRhythm(recent, 'Alright heading home soon', {
    casual: true,
    taskFocused: false,
    groupRoom: { mode: 'owner', replyIndex: 1, previousSpeaker: 'Stacy' },
  });
  assert.equal(r.quotedOpenerLoop, true);
  assert.ok(r.repeatedRoomPhrase && /forty minutes/i.test(r.repeatedRoomPhrase));
  assert.equal(r.peerMirroring, true);
  assert.equal(r.stageDirectionDrift, true);
  assert.ok(r.cues.some((c) => /Do not mirror, paraphrase, or invert what Stacy/.test(c)));
  assert.ok(r.cues.some((c) => /skip parenthetical stage directions/i.test(c)));
  assert.ok(r.cues.some((c) => /keep your follow-up tight/i.test(c)));

  const banter = analyzeRhythm(recent, 'Alright heading home soon', {
    casual: true,
    taskFocused: false,
    groupRoom: { mode: 'banter', replyIndex: 2, previousSpeaker: 'Sara' },
  });
  assert.ok(banter.cues.some((c) => /Keep banter punchy.*\(pass\)/i.test(c)));
});

test('7.16.1: leadingAddressed, planSpeakers priority, natural groupNote, and owner-group realismScope', () => {
  const members = [
    { id: 'stacy', name: 'Stacy' },
    { id: 'sara', name: 'Sara' },
    { id: 'andrew', name: 'Andrew' },
  ];
  assert.deepEqual(leadingAddressed('Sara, Stacy is there with you right?', members), ['sara']);
  assert.deepEqual(leadingAddressed('Hey Andrew — quick question', members), ['andrew']);
  assert.deepEqual(leadingAddressed('What do you all want for dinner?', members), []);

  const ordered = planSpeakers({
    style: 'everyone',
    memberIds: ['stacy', 'sara', 'andrew'],
    mentioned: [],
    addressed: ['sara'],
    next: 0,
    crisis: false,
  });
  assert.deepEqual(ordered.speakers, ['sara', 'stacy', 'andrew']);

  const note = groupNote({ name: 'Sara', owner: 'Frank', title: 'Lounge', others: ['Stacy'], mode: 'owner' });
  assert.ok(!note.includes('several AI companions'), 'drops repetitive AI-framing phrase');
  assert.ok(note.includes('never meta-narrate'), 'keeps grounded human conversation cue');

  const repeatBanter = groupNote({ name: 'Sara', owner: 'Frank', title: 'Lounge', others: ['Stacy'], mode: 'banter', lastSpeaker: 'Stacy', alreadySpoke: true });
  assert.ok(repeatBanter.includes('already spoke in this round'));
  assert.ok(repeatBanter.includes('(pass)'));

  const baseApp = { demo: false, member: undefined, offRecord: false } as unknown as Pick<AppContext, 'demo' | 'member' | 'offRecord'>;
  assert.equal(
    realismScope(
      baseApp,
      { mode: 'chat', channel: 'group', partner: null },
      { group: { ownerTurn: true, crisis: false, adult: false, others: ['Stacy'], otherIds: ['stacy'], localOwnerRoom: true, note: 'room' } },
      false,
    ),
    'owner-group',
  );
  // Owner-absent and linked rooms stay strictly 'room'
  assert.equal(
    realismScope(
      baseApp,
      { mode: 'chat', channel: 'group', partner: null },
      { group: { ownerTurn: false, crisis: false, adult: false, others: ['Stacy'], otherIds: ['stacy'], ownerAbsent: true, localOwnerRoom: false, note: 'room' } },
      false,
    ),
    'room',
  );
});

test('7.16.1 end-to-end: owner-group realism (owner bond, arcs, secret protection, working beat), casual banter skips claim_check, bare thought stripping, addressed-first order, and Mind X-Ray HTTP hydration', async (t) => {
  const root = tempDir();
  const dirSara = tempDir();
  const dirStacy = tempDir();
  const now = new Date('2026-12-22T12:00:00Z');
  const clock = { now };
  const sara = makeApp(dirSara.dir, clock);
  const stacy = makeApp(dirStacy.dir, clock);
  sara.rootDir = root.dir;
  stacy.rootDir = root.dir;
  sara.companionId = 'main';
  stacy.companionId = 'stacy';

  const baseSettings = {
    providers: [{ id: 'p', label: 'Fake', kind: 'openai-compatible' as const, baseUrl: 'http://127.0.0.1:1', defaultModel: 'fake-small' }],
    defaultProviderId: 'p',
    defaultModel: 'fake-small',
    ownerName: 'Frank',
    timeZone: 'America/Chicago',
    disclosureAcceptedAt: now.toISOString(),
    setupDone: true,
  };
  sara.settings.update(baseSettings);
  stacy.settings.update(baseSettings);
  sara.persona = { ...sara.persona, name: 'Sara' };
  stacy.persona = { ...stacy.persona, name: 'Stacy' };

  const cm = new CompanionManager(root.dir);
  sara.companions = cm;
  stacy.companions = cm;
  cm.add({ id: 'main', app: sara, server: {} as never, start() {}, async stop() {} });
  cm.add({ id: 'stacy', app: stacy, server: {} as never, start() {}, async stop() {} });

  const auth = new OwnerAuth(root.dir);
  const srv = createSaraServer({ app: sara, auth, webDir: join(ROOT, 'web'), companions: cm });
  t.after(async () => {
    await new Promise<void>((r) => srv.close(() => r()));
    sara.store.close();
    stacy.store.close();
    dirSara.cleanup();
    dirStacy.cleanup();
    root.cleanup();
  });

  // Seed Sara's owner bond, non-secret arc, and secret arc/confidence to verify owner-group injects bond+safe arc while blocking secret!
  const saraGraph = relationshipGraphOf(sara.store.db);
  saraGraph.observeInteraction({ entityKind: 'owner', entityId: 'owner', entityName: 'Frank', text: 'love talking with you', nowIso: now.toISOString() });
  saraGraph.addSecret({ topic: 'Kyoto surprise trip', summary: 'Planning a secret Kyoto surprise trip', confidedBy: 'Frank', keepFrom: ['Stacy'], nowIso: now.toISOString() });
  const saraNarr = narrativeStoreOf(sara.store.db);
  saraNarr.upsertArc({ slug: 'weekend-barbecue', title: 'Weekend barbecue plan', updateText: 'Picking brisket rubs for Saturday', day: '2026-12-22', nowIso: now.toISOString(), entities: ['Frank'], salience: 5, space: 'personal' });
  saraNarr.upsertArc({ slug: 'kyoto-secret', title: 'Kyoto surprise trip', updateText: 'Booking flights for the Kyoto surprise trip', day: '2026-12-22', nowIso: now.toISOString(), entities: ['Frank'], salience: 5, space: 'personal' });

  // Sara uses XML <inner_thought> + playful repo metaphor (must NOT trigger claim_check!).
  // Stacy uses bare `inner_thought:` (must be stripped before broadcast and still hydrated for owner UI!).
  sara.script.push(
    text('<inner_thought>He addressed me first and this is playful banter.</inner_thought>\nHaha, I just updated the whole repo in my head and wrote three scripts for Saturday brisket.'),
    text('<inner_thought>Nothing more needed.</inner_thought>\n(pass)'),
  );
  stacy.script.push(
    text('inner_thought: Sara took the brisket joke cleanly, let me riff from my own angle.\n\nNo way, I am bringing the smoked mac and cheese.'),
  );

  const rooms = groupRooms(root.dir);
  // Deliberately list Stacy FIRST, Sara SECOND to prove addressing "Sara, ..." flips Sara to speak first!
  const room = rooms.create({
    title: 'Backyard Lounge',
    members: ['stacy', 'main'],
    turnStyle: 'everyone',
    banter: 1,
    private: false,
    mindXray: true,
  }, now);
  const saraConv = sara.store.createConversation({ title: room.title, channel: GROUP_CHANNEL, channelKey: room.id });
  const stacyConv = stacy.store.createConversation({ title: room.title, channel: GROUP_CHANNEL, channelKey: room.id });

  // Seed a legacy pre-7.16.1 peer copy without `groupFrom.msgId` to verify fallback hydration too!
  stacy.store.addMessage(stacyConv.id, 'assistant', 'Legacy hi before upgrade.', { speaker: { id: 'stacy', name: 'Stacy', color: 0 }, innerThought: 'Legacy private thought from Stacy.' });
  sara.store.addMessage(saraConv.id, 'assistant', 'Legacy hi before upgrade.', { groupFrom: { id: 'stacy', name: 'Stacy' }, speaker: { id: 'stacy', name: 'Stacy', color: 0 } });

  const members: RoundMember[] = [
    { id: 'stacy', app: stacy, convId: stacyConv.id, speaker: { id: 'stacy', name: 'Stacy', color: 0 } },
    { id: 'main', app: sara, convId: saraConv.id, speaker: { id: 'main', name: 'Sara', color: 1 } },
  ];

  const events: Array<{ type: string; speaker?: { name: string } | null }> = [];
  for await (const ev of runGroupRound({
    room,
    rooms,
    members,
    viewerId: 'main',
    text: 'Sara, what are we cooking for the weekend barbecue?',
    signal: new AbortController().signal,
  })) {
    events.push(ev as { type: string; speaker?: { name: string } | null });
  }

  // 1. Addressed-first order: Sara spoke first, then Stacy, then Sara passed on banter
  const spokenOrder = events.filter((e) => e.type === 'speaker').map((e) => e.speaker?.name);
  assert.deepEqual(spokenOrder, ['Sara', 'Stacy', 'Sara']);
  assert.ok(events.some((e) => e.type === 'retract'), 'Sara banter (pass) retracted cleanly');

  // 2. Casual banter with "updated the whole repo" & "wrote three scripts" NEVER triggered claim_check!
  assert.ok(!events.some((e) => e.type === 'claim_check'), 'casual group banter must not trigger false claim_check');

  // 3. owner-group prompt injected owner bond & safe arc, and protected the Kyoto secret from arcs
  const saraSys = String(sara.requests[0]?.messages[0]?.content ?? '');
  assert.ok(saraSys.includes('Frank:'), 'owner relationship edge injected in local web group room');
  assert.ok(saraSys.includes('Weekend barbecue plan'), 'safe active arc injected in local web group room');
  assert.ok(!saraSys.includes('Booking flights for the Kyoto surprise trip'), 'secret-matching arc must be filtered out');

  // 4. Stacy's prompt got anti-mirroring cue for Sara (replyIndex 1)
  const stacySys = String(stacy.requests[0]?.messages[0]?.content ?? '');
  assert.ok(stacySys.includes('Do not mirror, paraphrase, or invert what Sara'), 'second speaker gets anti-mirroring cue');

  // 5. Working Mind beat recorded back into Sara's store so 1-on-1 DMs carry group continuity
  const top = saraNarr.topOfMindNote({ channel: 'web', conversationId: 'other-dm', space: 'personal', nowMs: now.getTime() + 60_000 });
  assert.ok(top && top.includes('Backyard Lounge'), 'local group room writes working-mind beat for cross-channel continuity');

  // 6. Bare `inner_thought:` stripped from Stacy's spoken message everywhere, and Sara's DB stays strictly isolated
  const saraMsgs = sara.store.messages(saraConv.id).filter((m) => m.role === 'assistant');
  assert.equal(saraMsgs.length, 3); // legacy + Sara + Stacy
  const stacyCopyInSaraDb = saraMsgs.find((m) => m.content.includes('smoked mac and cheese'))!;
  assert.ok(stacyCopyInSaraDb, 'Stacy copy present in Sara DB');
  assert.ok(!stacyCopyInSaraDb.content.includes('inner_thought'), 'bare inner_thought stripped from spoken chat');
  assert.equal(stacyCopyInSaraDb.meta?.innerThought, undefined, 'Stacy private thought is NEVER stored in Sara DB');

  // 7. Real HTTP server hydrates Sara's, Stacy's (msgId), AND legacy Stacy's (content+timestamp fallback) Mind X-Ray thoughts on reload!
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const res = await fetch(`${base}/api/conversations/${saraConv.id}`, {
    headers: { authorization: `Bearer ${auth.newToken!}`, origin: base },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { messages: Array<{ role: string; content: string; meta?: { innerThought?: string; groupFrom?: { id: string } } }> };
  const viewSara = body.messages.find((m) => m.role === 'assistant' && !m.meta?.groupFrom);
  const viewStacy = body.messages.find((m) => m.content.includes('smoked mac and cheese'));
  const viewLegacy = body.messages.find((m) => m.content.includes('Legacy hi before upgrade.'));
  assert.equal(viewSara?.meta?.innerThought, 'He addressed me first and this is playful banter.');
  assert.equal(viewStacy?.meta?.innerThought, 'Sara took the brisket joke cleanly, let me riff from my own angle.');
  assert.equal(viewLegacy?.meta?.innerThought, 'Legacy private thought from Stacy.');
});
