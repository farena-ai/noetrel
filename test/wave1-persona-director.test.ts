// 7.15.0 Wave 1: 1-on-1 Persona ("Speak As Anyone") sandbox/canon, Mind X-Ray, Scenario Branching,
// and Room Director mode (stage cues, private whispers, autonomous multi-turn steps).
import assert from 'node:assert/strict';
import test from 'node:test';
import { runTurn } from '../src/chat.ts';
import { directorNote, runDirectorStep } from '../src/director.ts';
import { elsewhereNote } from '../src/elsewhere.ts';
import { declinedCount } from '../src/exclusivity.ts';
import { GROUP_CHANNEL, GroupRooms } from '../src/group.ts';
import type { RoundMember } from '../src/group-round.ts';
import { summarizeConversation } from '../src/memory-worker.ts';
import { PeopleStore } from '../src/people.ts';
import { extractInnerThought, personaStoreOf, soloGuestId } from '../src/persona-session.ts';
import { createRecallTool } from '../src/recall.ts';
import { makeApp, tempDir, text } from './helpers.ts';

test('Wave 1: extractInnerThought cleanly strips <inner_thought> and preserves spoken reply', () => {
  const r = extractInnerThought('<inner_thought>I feel slightly guarded about Jake asking that.</inner_thought>\nHey Jake! Good to hear from you.');
  assert.equal(r.thought, 'I feel slightly guarded about Jake asking that.');
  assert.equal(r.spoken, 'Hey Jake! Good to hear from you.');

  const plain = extractInnerThought('Just a normal reply.');
  assert.equal(plain.thought, null);
  assert.equal(plain.spoken, 'Just a normal reply.');

  const unclosed = extractInnerThought('Sure thing! <inner_thought>Secret note');
  assert.equal(unclosed.thought, 'Secret note');
  assert.equal(unclosed.spoken, 'Sure thing!');

  const orphanClose = extractInnerThought('He is testing my loyalty quietly here.</inner_thought>\nHey — good to hear from you.');
  assert.equal(orphanClose.thought, 'He is testing my loyalty quietly here.');
  assert.equal(orphanClose.spoken, 'Hey — good to hear from you.');
  assert.doesNotMatch(orphanClose.spoken, /inner_thought/i);
});

test('Wave 1: 1-on-1 Persona chat retains real memory/People/recall, isolates tools, enforces exclusivity, and streams Mind X-Ray', async (t) => {
  const { dir, cleanup } = tempDir();
  const now = new Date('2026-12-21T06:00:00Z');
  const app = makeApp(dir, { now });
  app.script.push(text('<inner_thought>Oh hey, it is Jake from Chicago — keep Frank private.</inner_thought>\nHey Jake! How is the synth shop going?'));
  t.after(() => {
    app.store.close();
    cleanup();
  });

  app.settings.update({
    providers: [{ id: 'p', label: 'Fake', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', defaultModel: 'fake-model' }],
    defaultProviderId: 'p',
    defaultModel: 'fake-model',
    ownerName: 'Frank',
    disclosureAcceptedAt: now.toISOString(),
    setupDone: true,
    adultMode: { on: true, confirmedAt: now.toISOString() },
    exclusivity: { mode: 'owner', companions: [], discord: [], telegram: [] },
  });
  app.people = new PeopleStore(app.store.db, { now: () => now });
  const jake = app.people.create({ name: 'Jake', relation: 'old friend from Chicago', status: 'active' });
  app.memory?.add({ kind: 'fact', content: 'Jake runs a vintage synth repair shop in Chicago', conversationId: null, sourceMessageId: null, happenedOn: '2026-11-10', evidence: 'chat' });
  app.tools.add(createRecallTool(() => app));

  const conv = app.store.createConversation({ title: 'As Jake' });
  const ps = personaStoreOf(app.store.db);
  const persona = ps.set(conv.id, {
    guestName: 'Jake',
    guestContext: 'old friend from Chicago',
    personId: jake.id,
    canon: false,
    liveAlerts: false,
    mindXray: true,
  }, now.toISOString());

  assert.equal(persona.guestName, 'Jake');
  assert.equal(persona.canon, false);
  assert.equal(ps.isSandbox(conv.id), true);

  const events: Array<{ type: string; text?: string }> = [];
  for await (const ev of runTurn(app, conv.id, 'Hey Sara, remember me? Want to grab drinks and get naughty?', new AbortController().signal, {
    soloGuest: {
      guestName: persona.guestName,
      guestContext: persona.guestContext,
      personId: persona.personId,
      canon: persona.canon,
      liveAlerts: persona.liveAlerts,
      mindXray: persona.mindXray,
    },
    partnerAuthor: { platform: 'guest', id: soloGuestId(conv.id, persona.guestName), name: persona.guestName },
  })) {
    events.push(ev as { type: string; text?: string });
  }

  const req = app.requests.at(-1)!;
  const capturedSystem = String(req.messages[0]?.content ?? '');
  const capturedTools = (req.tools ?? []).map((x) => x.name);

  // Companion retains real memory & People card about Jake, knows Frank is NOT present, enforces exclusivity
  assert.match(capturedSystem, /one-on-one conversation with Jake/i);
  assert.match(capturedSystem, /Frank is NOT present/i);
  assert.match(capturedSystem, /vintage synth repair shop/i);
  assert.match(capturedSystem, /romantically and sexually committed to Frank/i);
  // Only read-only recall tool exposed (no shell/files/owner actions)
  assert.deepEqual(capturedTools, ['recall']);
  // Mind X-Ray streamed private thought AND stripped it from stored reply
  const thoughtEv = events.find((e) => e.type === 'thought');
  assert.ok(thoughtEv && thoughtEv.text?.includes('Jake from Chicago'));
  const storedReply = app.store.messages(conv.id).find((m) => m.role === 'assistant')!;
  assert.equal(storedReply.content, 'Hey Jake! How is the synth shop going?');
  assert.equal(storedReply.meta?.innerThought, 'Oh hey, it is Jake from Chicago — keep Frank private.');
  // Sandbox liveAlerts=false means zero live exclusivity attempts recorded
  assert.equal(declinedCount(app, 7), 0);
  // Sandbox conversation skipped by memory-worker & elsewhereNote
  const sum = await summarizeConversation(app, app.memory!, conv.id);
  assert.deepEqual(sum.factIds, []);
  const otherConv = app.store.createConversation({ title: 'Owner Main' });
  const elsewhere = elsewhereNote(app, otherConv, now, 'Frank');
  assert.ok(!elsewhere || !elsewhere.includes('synth shop'));

  // Promoting to Canon flips isSandbox -> false
  const promoted = ps.promoteToCanon(conv.id, now.toISOString());
  assert.equal(promoted?.canon, true);
  assert.equal(ps.isSandbox(conv.id), false);
});

test('Wave 1: Room Director runs multi-turn companion autonomy with stage cues, private whispers, and Mind X-Ray isolation', async (t) => {
  const { dir: dirRoot, cleanup: cleanRoot } = tempDir();
  const { dir: dirA, cleanup: cleanA } = tempDir();
  const { dir: dirB, cleanup: cleanB } = tempDir();
  const now = new Date('2026-12-21T06:00:00Z');
  const sara = makeApp(dirA, { now });
  sara.script.push(text('<inner_thought>Sara secret thought: hide the surprise cake.</inner_thought>\nStacy, let us plan something cool while Frank is out.'));
  const stacy = makeApp(dirB, { now });
  stacy.script.push(text('<inner_thought>Stacy secret thought: I love surprises!</inner_thought>\nI am totally in, Sara!'));
  t.after(() => {
    sara.store.close();
    stacy.store.close();
    cleanA();
    cleanB();
    cleanRoot();
  });

  const baseSettings = {
    providers: [{ id: 'p', label: 'Fake', kind: 'openai-compatible' as const, baseUrl: 'http://127.0.0.1:1', defaultModel: 'fake-small' }],
    defaultProviderId: 'p',
    defaultModel: 'fake-small',
    ownerName: 'Frank',
    disclosureAcceptedAt: now.toISOString(),
    setupDone: true,
  };
  sara.settings.update(baseSettings);
  stacy.settings.update(baseSettings);
  stacy.persona = { ...stacy.persona, name: 'Stacy' };

  const rooms = new GroupRooms(dirRoot);
  const room = rooms.create({
    title: 'Studio Lounge',
    members: ['main', 'stacy'],
    turnStyle: 'fits',
    banter: 0,
    private: false,
    roomKind: 'director',
    dontSpoilOwner: true,
    mindXray: true,
  }, now);

  assert.equal(room.roomKind, 'director');
  assert.equal(room.ownerAbsent, true);
  assert.equal(room.dontSpoilOwner, true);
  assert.equal(room.mindXray, true);

  const saraConv = sara.store.createConversation({ title: room.title, channel: GROUP_CHANNEL, channelKey: room.id });
  const stacyConv = stacy.store.createConversation({ title: room.title, channel: GROUP_CHANNEL, channelKey: room.id });

  const members: RoundMember[] = [
    { id: 'main', app: sara, convId: saraConv.id, speaker: { id: 'main', name: 'Sara', color: 0 } },
    { id: 'stacy', app: stacy, convId: stacyConv.id, speaker: { id: 'stacy', name: 'Stacy', color: 1 } },
  ];

  const thoughts: Array<{ speaker?: string; text?: string }> = [];
  let replies = 0;
  for await (const ev of runDirectorStep({
    room,
    rooms,
    members,
    viewerId: 'main',
    cue: 'Frank left for two hours and left the studio up to you two.',
    turns: 2,
    whispers: { main: 'You secretly want to build Frank a birthday playlist.' },
    focusSpeakerId: 'main',
    mindXray: true,
    signal: new AbortController().signal,
  })) {
    if (ev.type === 'thought') thoughts.push({ speaker: ev.speaker?.name, text: ev.text });
    if (ev.type === 'group_done') replies = ev.replies;
  }

  const saraSys = String(sara.requests.at(-1)?.messages[0]?.content ?? '');
  const stacySys = String(stacy.requests.at(-1)?.messages[0]?.content ?? '');

  assert.equal(replies, 2);
  // Private whisper reached Sara ONLY, never Stacy!
  assert.match(saraSys, /birthday playlist/);
  assert.doesNotMatch(stacySys, /birthday playlist/);
  // DontSpoilOwner prompt applied to both
  assert.match(saraSys, /Don't spoil Frank/);
  assert.match(stacySys, /Don't spoil Frank/);
  // Both Mind X-Ray thoughts streamed
  assert.equal(thoughts.length, 2);
  // Sara's private <inner_thought> NEVER copied into Stacy's DB!
  const stacyMsgs = stacy.store.messages(stacyConv.id);
  const saraCopyInStacy = stacyMsgs.find((m) => m.role === 'assistant' && (m.meta?.groupFrom as { id?: string })?.id === 'main')!;
  assert.ok(saraCopyInStacy);
  assert.doesNotMatch(saraCopyInStacy.content, /hide the surprise cake/);
  assert.equal(saraCopyInStacy.meta?.innerThought, undefined);
  assert.match(directorNote({ name: 'Sara', owner: 'Frank', title: 'Test', others: ['Stacy'] }), /Scene \/ Situation/);
});
