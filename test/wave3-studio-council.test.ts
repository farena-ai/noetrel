// 7.15.0 Wave 3: Multi-Companion Co-Dev Studio, Peer Collaboration Tools, and Blinded Council.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runCompanionStudio } from '../src/companion-studio.ts';
import { CompanionManager } from '../src/companions.ts';
import { runBlindedCouncil } from '../src/council.ts';
import { GROUP_CHANNEL, GroupRooms } from '../src/group.ts';
import type { RoundMember } from '../src/group-round.ts';
import { innerMindOf } from '../src/inner-mind.ts';
import { relationshipGraphOf } from '../src/relationship-graph.ts';
import { createCompanionCollabTools } from '../src/tools/companion-collab.ts';
import { makeApp, tempDir, text } from './helpers.ts';

function fakeCompanion(id: string, app: ReturnType<typeof makeApp>) {
  app.companionId = id;
  return { id, app, server: {} as never, start() {}, async stop() {} };
}

test('Wave 3: Peer collaboration tools (ask_companion, peer_code_review, handoff_work) run across companions and evolve relationships', async (t) => {
  const { dir: dirRoot, cleanup: cleanRoot } = tempDir();
  const { dir: dirA, cleanup: cleanA } = tempDir();
  const { dir: dirB, cleanup: cleanB } = tempDir();
  const { dir: wsDir, cleanup: cleanWs } = tempDir();
  const now = new Date('2026-12-21T10:00:00Z');
  const sara = makeApp(dirA, { now });
  const stacy = makeApp(dirB, { now });
  t.after(() => {
    sara.store.close();
    stacy.store.close();
    cleanA();
    cleanB();
    cleanRoot();
    cleanWs();
  });

  sara.persona = { ...sara.persona, name: 'Sara' };
  stacy.persona = { ...stacy.persona, name: 'Stacy' };
  const cm = new CompanionManager(dirRoot);
  cm.add(fakeCompanion('main', sara));
  cm.add(fakeCompanion('stacy', stacy));
  sara.companions = cm;
  stacy.companions = cm;

  writeFileSync(join(wsDir, 'widget.ts'), 'export const add = (a: number, b: number) => a + b;\n');

  const tools = createCompanionCollabTools({
    getApp: () => sara,
    askPeerModel: async (peer, system, prompt, job) => {
      if (job === 'review') return `Checked ${peer.persona.name}'s files cleanly.\nVERDICT: APPROVE`;
      if (job === 'coding') return `Handoff plan from ${peer.persona.name}: update widget.ts and run tests.`;
      assert.match(system, /Stacy/);
      assert.match(prompt, /layout/);
      return 'Use CSS grid with two responsive columns — clean catch!';
    },
  });

  const byName = Object.fromEntries(tools.map((tl) => [tl.spec.name, tl]));
  const sig = new AbortController().signal;
  const askOut = await byName.ask_companion.run({ companion: 'Stacy', question: 'Best layout for the dashboard?' }, { workspaceDir: wsDir, sandbox: sara.sandbox, signal: sig });
  assert.match(askOut, /\[Stacy\]: Use CSS grid/);

  const revOut = await byName.peer_code_review.run({ companion: 'Stacy', goal: 'Verify widget.ts', files: ['widget.ts'] }, { workspaceDir: wsDir, sandbox: sara.sandbox, signal: sig });
  assert.match(revOut, /VERDICT: APPROVE/);

  const handOut = await byName.handoff_work.run({ companion: 'Stacy', task: 'Add subtraction helper', files: ['widget.ts'] }, { workspaceDir: wsDir, sandbox: sara.sandbox, signal: sig });
  assert.match(handOut, /Handoff Deliverable from Stacy/);

  // Both sides recorded companion-to-companion relationship evolution
  assert.equal(relationshipGraphOf(sara.store.db).getEdge('companion', 'stacy')?.interactions, 3);
  assert.equal(relationshipGraphOf(stacy.store.db).getEdge('companion', 'main')?.interactions, 3);
});

test('Wave 3: Co-Dev Studio orchestrates Plan -> Execute -> Peer Review in a Work Studio room', async (t) => {
  const { dir: dirRoot, cleanup: cleanRoot } = tempDir();
  const { dir: dirA, cleanup: cleanA } = tempDir();
  const { dir: dirB, cleanup: cleanB } = tempDir();
  const now = new Date('2026-12-21T10:00:00Z');
  const sara = makeApp(dirA, { now });
  const stacy = makeApp(dirB, { now });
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

  sara.script.push(
    text('Plan: Sara handles API schema, Stacy handles UI panel and tests.'),
    text('Peer review complete: Stacy’s UI panel matches the API schema cleanly. Ready for Frank!'),
  );
  stacy.script.push(text('Built the UI panel cleanly with accessible controls and verified zero inline styles.'));

  const rooms = new GroupRooms(dirRoot);
  const workRoom = rooms.create({
    title: 'Release Studio',
    members: ['main', 'stacy'],
    turnStyle: 'fits',
    banter: 0,
    private: false,
    roomKind: 'work',
    workspace: 'main',
  }, now);

  const saraConv = sara.store.createConversation({ title: workRoom.title, channel: GROUP_CHANNEL, channelKey: workRoom.id, mode: 'coding', workspace: 'main' });
  const stacyConv = stacy.store.createConversation({ title: workRoom.title, channel: GROUP_CHANNEL, channelKey: workRoom.id, mode: 'coding', workspace: 'main' });
  const members: RoundMember[] = [
    { id: 'main', app: sara, convId: saraConv.id, speaker: { id: 'main', name: 'Sara', color: 0 } },
    { id: 'stacy', app: stacy, convId: stacyConv.id, speaker: { id: 'stacy', name: 'Stacy', color: 1 } },
  ];

  const phases: string[] = [];
  let replies = 0;
  for await (const ev of runCompanionStudio({
    room: workRoom,
    rooms,
    members,
    viewerId: 'main',
    goal: 'Build the new Community Pulse view',
    signal: new AbortController().signal,
  })) {
    if (ev.type === 'studio_phase') phases.push(ev.phase);
    if (ev.type === 'group_done') replies = ev.replies;
  }

  assert.deepEqual(phases, ['plan', 'execute', 'review', 'done']);
  assert.equal(replies, 3);
  assert.ok(relationshipGraphOf(sara.store.db).getEdge('companion', 'stacy')!.interactions >= 1);
});

test('Wave 3: Blinded Council isolates Stage 1 stances, tracks debate shifts, and preserves Minority Dissent', async (t) => {
  const { dir: dirRoot, cleanup: cleanRoot } = tempDir();
  const { dir: dirA, cleanup: cleanA } = tempDir();
  const { dir: dirB, cleanup: cleanB } = tempDir();
  const now = new Date('2026-12-21T10:30:00Z');
  const sara = makeApp(dirA, { now });
  const stacy = makeApp(dirB, { now });
  t.after(() => {
    sara.store.close();
    stacy.store.close();
    cleanA();
    cleanB();
    cleanRoot();
  });

  sara.persona = { ...sara.persona, name: 'Sara' };
  stacy.persona = { ...stacy.persona, name: 'Stacy' };
  const cSara = fakeCompanion('main', sara);
  const cStacy = fakeCompanion('stacy', stacy);

  const stage1Prompts: string[] = [];
  let calls = 0;
  const gen = runBlindedCouncil({
    question: 'Should we run autonomous community hangouts on local Ollama or cloud API?',
    companions: [cSara, cStacy],
    rounds: 1,
    runModel: async (peer, messages) => {
      calls++;
      const sys = messages[0]?.content ?? '';
      const usr = messages[1]?.content ?? '';
      if (sys.includes('BLINDED Council')) {
        stage1Prompts.push(usr);
        return peer.persona.name === 'Sara'
          ? JSON.stringify({ stance: 'Default to local Ollama with strict daily token caps.', reasoning: 'Zero surprise API bills and full privacy.', topRisk: 'Slower generation on busy GPU.', confidence: 'high' })
          : JSON.stringify({ stance: 'Use a fast low-cost cloud model with a hard $0.50/day ceiling.', reasoning: 'Much richer dialogue quality for multi-companion banter.', topRisk: 'Requires an active API key.', confidence: 'high' });
      }
      if (sys.includes('Council debate')) {
        return peer.persona.name === 'Sara'
          ? JSON.stringify({ response: 'Stacy has a fair point on dialogue quality, but letting users choose either under a hard cap solves both.', shifted: true, revisedStance: 'Provide a dedicated model picker defaulting to local Ollama with hard daily USD & token caps.' })
          : JSON.stringify({ response: 'I still prefer cloud quality when available, though Sara is right that hard caps are non-negotiable.', shifted: false, revisedStance: '' });
      }
      return JSON.stringify({
        consensus: 'Expose a dedicated Community Life Model picker (local or cheap cloud) strictly off by default, guarded by hard daily token and USD ceilings.',
        dissent: ['Stacy noted that local small models can feel flatter in lively group banter compared to fast cloud models.'],
      });
    },
  });

  let finalResult;
  for (;;) {
    const step = await gen.next();
    if (step.done) {
      finalResult = step.value;
      break;
    }
  }

  // Stage 1 was truly blinded: neither prompt contained the other companion's stance
  assert.equal(stage1Prompts.length, 2);
  assert.ok(stage1Prompts.every((p) => !p.includes('Default to local Ollama') && !p.includes('$0.50/day')));
  assert.equal(finalResult.blinded.length, 2);
  assert.equal(finalResult.debate.length, 2);
  assert.equal(finalResult.shifts.length, 1);
  assert.equal(finalResult.shifts[0].name, 'Sara');
  assert.match(finalResult.consensus, /hard daily token and USD ceilings/);
  assert.equal(finalResult.dissent.length, 1);
  assert.match(finalResult.dissent[0], /Stacy/);
  // Decision memory logged in both companions' Inner Mind
  assert.ok(innerMindOf(sara.store.db).recentThoughts({ kind: 'decision' }).length >= 1);
  assert.ok(innerMindOf(stacy.store.db).recentThoughts({ kind: 'decision' }).length >= 1);
  assert.ok(calls >= 5);
});
