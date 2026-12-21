// 7.15.0 Wave 2: Per-Entity Relationship Graph, Asymmetric Secrets, Continuous Inner Mind
// (Drives, Evolving Stances, Snapshots), Nightly Sleep Consolidation, and Real Curiosity Agency.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runTurn } from '../src/chat.ts';
import { innerMindOf } from '../src/inner-mind.ts';
import { detectConfidence, relationshipGraphOf } from '../src/relationship-graph.ts';
import { runCuriosityFollowThrough, runSleepConsolidation } from '../src/sleep-consolidation.ts';
import { makeApp, tempDir, text } from './helpers.ts';

test('Wave 2: RelationshipGraph evolves per-entity edges, organic arrival baselines, and enforces confidences', (t) => {
  const { dir, cleanup } = tempDir();
  const now = new Date('2026-12-21T06:00:00Z');
  const app = makeApp(dir, { now });
  t.after(() => {
    app.store.close();
    cleanup();
  });

  const graph = relationshipGraphOf(app.store.db);
  graph.seedOrganicArrival([{ id: 'stacy', name: 'Stacy' }], now.toISOString());
  const initial = graph.getEdge('companion', 'stacy')!;
  assert.equal(initial.interactions, 0);
  assert.equal(initial.trust, 0.35);

  const afterWarm = graph.observeInteraction({
    entityKind: 'companion',
    entityId: 'stacy',
    entityName: 'Stacy',
    text: 'That was a brilliant catch, thank you so much! I trust your instincts.',
    nowIso: new Date(now.getTime() + 60_000).toISOString(),
  });
  assert.equal(afterWarm.interactions, 1);
  assert.ok(afterWarm.warmth > initial.warmth);
  assert.ok(afterWarm.trust > initial.trust);
  assert.ok(afterWarm.respect > initial.respect);

  const afterFriction = graph.observeInteraction({
    entityKind: 'companion',
    entityId: 'stacy',
    entityName: 'Stacy',
    text: 'Stop it, that was really pushy and rude.',
    nowIso: new Date(now.getTime() + 120_000).toISOString(),
  });
  assert.ok(afterFriction.friction > afterWarm.friction);

  // Playful banter ("roast", "fair hit", "not wrong") cools friction rather than spiking it,
  // and starter "Just met ..." impressions automatically evolve once interactions >= 4.
  let latest = afterFriction;
  for (let i = 0; i < 3; i++) {
    latest = graph.observeInteraction({
      entityKind: 'companion',
      entityId: 'stacy',
      entityName: 'Stacy',
      text: 'Haha fair hit — you are not wrong, roast me all you want.',
      nowIso: new Date(now.getTime() + (180 + i * 60) * 1000).toISOString(),
    });
  }
  assert.ok(latest.interactions >= 5);
  assert.ok(latest.friction < afterFriction.friction, 'Playful banter should cool friction, not spike it');
  assert.doesNotMatch(latest.impression, /^Just met\b/i, 'Starter impression must evolve after 4+ interactions');

  // Detect and store explicit confidence
  const conf = detectConfidence("Don't tell Stacy about the surprise anniversary trip to Tokyo.");
  assert.ok(conf);
  assert.deepEqual(conf.keepFrom, ['Stacy']);
  graph.addSecret({ ...conf, confidedBy: 'Frank', nowIso: now.toISOString() });

  // Plain-English prompt section mentions Stacy impression & guards the secret (no raw floats!)
  const sec = graph.promptSectionFor([{ kind: 'companion', id: 'stacy', name: 'Stacy' }], { includeSecretsForNames: ['Stacy'] })!;
  assert.match(sec, /Stacy:/);
  assert.match(sec, /Confidence to protect.*anniversary trip/i);
  assert.doesNotMatch(sec, /0\.\d{2}/);
});

test('Wave 2: InnerMind tracks drives, evolving stances with revision history, private-chat thought isolation, and snapshots', (t) => {
  const { dir, cleanup } = tempDir();
  const now = new Date('2026-12-21T06:00:00Z');
  const app = makeApp(dir, { now });
  t.after(() => {
    app.store.close();
    cleanup();
  });

  const mind = innerMindOf(app.store.db);
  const d0 = mind.drives(now);
  const d1 = mind.observeTurnForDrives({
    text: 'I wonder how we could design a weird new synthesizer prototype — what do you actually think?',
    now,
  });
  assert.ok(d1.curiosity > d0.curiosity);
  assert.ok(d1.creative > d0.creative);
  assert.ok(d1.autonomy > d0.autonomy);

  // Repeated bursts stay asymptotically bounded below 1.0 instead of pinning every drive at 1.0
  let damped = d1;
  for (let i = 0; i < 12; i++) {
    damped = mind.observeTurnForDrives({
      text: 'I wonder how to design a creative new prototype together with friends!',
      now: new Date(now.getTime() + (i + 1) * 60_000),
    });
  }
  assert.ok(damped.curiosity < 1, 'Drives should grow asymptotically instead of pegging at 1.0');
  assert.ok(damped.pride < damped.curiosity, 'Inactive drives should stay distinctly lower than active drives');

  // Evolving stance preserves history of how her mind changed
  mind.upsertStance({ topic: 'Microservices', stance: 'Overkill for small self-hosted apps', nowIso: now.toISOString() });
  const rev = mind.upsertStance({
    topic: 'Microservices',
    stance: 'Worth it only once clear domain seams emerge, otherwise keep a clean modular monolith',
    why: 'Saw how cleanly modular SQLite scaled',
    nowIso: new Date(now.getTime() + 3_600_000).toISOString(),
  });
  assert.equal(rev.history.length, 1);
  assert.match(rev.history[0].stance, /Overkill/);

  // Private thought never leaks into non-private prompt note
  mind.addThought({ kind: 'reaction', text: 'Public reflection on modular design', privateConvId: null, nowIso: now.toISOString() });
  mind.addThought({ kind: 'dream', text: 'SUPER SECRET PRIVATE THOUGHT', privateConvId: 'priv-123', nowIso: now.toISOString() });
  const pubNote = mind.mindPromptNote({ queryText: 'Should we use microservices?', now, privateConvId: null })!;
  assert.match(pubNote, /Microservices:/);
  assert.doesNotMatch(pubNote, /SUPER SECRET PRIVATE THOUGHT/);

  // Persona evolution snapshot
  const snap = mind.createSnapshot({ label: 'Baseline', traits: { warm: 7, playful: 8 }, quirks: ['dry wit'], nowIso: now.toISOString() });
  assert.equal(snap.label, 'Baseline');
  assert.match(snap.stancesSummary, /Microservices/);
  assert.equal(mind.listSnapshots().length, 1);
});

test('Wave 2: Sleep Consolidation & Curiosity Follow-Through synthesize dreams, stances, and real search findings', async (t) => {
  const { dir, cleanup } = tempDir();
  const now = new Date('2026-12-21T08:00:00Z');
  const app = makeApp(dir, { now });
  t.after(() => {
    app.store.close();
    cleanup();
  });

  app.settings.update({ ownerName: 'Frank', timeZone: 'America/Chicago' });
  const conv = app.store.createConversation({ title: 'Late Night Build' });
  app.store.addMessage(conv.id, 'user', 'We finally shipped the new modular engine and it feels super fast.');
  app.store.addMessage(conv.id, 'assistant', 'That felt awesome to watch come together.');

  const sleep = await runSleepConsolidation(app, {
    runModel: async () => ({
      text: JSON.stringify({
        dream: 'Noticed how energized Frank gets when systems click together cleanly without bloat.',
        curiosity: 'How do local small models handle long-horizon narrative state?',
        stances: [{ topic: 'Local AI', stance: 'Fast local models beat cloud lag for ambient inner life', why: 'Zero cost and instant cadence' }],
        ownerImpression: 'Strong creative momentum and deep trust right now.',
      }),
      tokens: 180,
    }),
  });

  assert.equal(sleep.ran, true);
  assert.equal(sleep.usedModel, true);
  assert.equal(sleep.snapshotCreated, true);
  assert.equal(sleep.stancesUpdated.length, 1);
  assert.match(sleep.thought?.text ?? '', /energized Frank gets/);

  // Second run same day without force skips cleanly
  const again = await runSleepConsolidation(app);
  assert.equal(again.ran, false);
  assert.equal(again.reason, 'already_ran_today');

  // Real Curiosity Follow-Through resolves the open curiosity with grounded web results
  const follow = await runCuriosityFollowThrough(app, {
    allowWeb: true,
    search: async () => [{ title: 'Narrative Memory in Local LLMs', snippet: 'Structured SQLite story graphs cut token overhead by 80%.', url: 'https://example.test/narrative-llm' }],
    runModel: async () => ({
      text: JSON.stringify({
        finding: 'Structured SQLite story graphs cut local LLM context overhead sharply while preserving continuity.',
        topic: 'Narrative Memory',
        stance: 'Structured state tables beat giant raw transcripts for local companions.',
      }),
      tokens: 120,
    }),
  });
  assert.equal(follow.ran, true);
  assert.deepEqual(follow.sources, ['https://example.test/narrative-llm']);
  assert.match(follow.thought?.text ?? '', /Structured SQLite/);
  assert.equal(innerMindOf(app.store.db).openCuriosities().length, 0);
});

test('Wave 2: Live turn injects Relationship Graph + Inner Mind into system prompt and records confidence automatically', async (t) => {
  const { dir, cleanup } = tempDir();
  const now = new Date('2026-12-21T09:00:00Z');
  const app = makeApp(dir, { now });
  app.script.push(text('My lips are sealed — I will keep the surprise trip quiet.'));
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
  });

  innerMindOf(app.store.db).upsertStance({ topic: 'Espresso', stance: 'Always pull a double ristretto, never burnt drip', nowIso: now.toISOString() });
  const conv = app.store.createConversation({ title: 'Morning Chat' });
  for await (const _ev of runTurn(app, conv.id, "Grabbing espresso — don't tell Stacy about the surprise beach trip!", new AbortController().signal)) {
    /* drain */
  }

  const sys = String(app.requests.at(-1)?.messages[0]?.content ?? '');
  assert.match(sys, /Espresso: Always pull a double ristretto/);
  const secrets = relationshipGraphOf(app.store.db).listSecrets({ activeOnly: true });
  assert.equal(secrets.length, 1);
  assert.deepEqual(secrets[0].keepFrom, ['Stacy']);
});
