// 7.15.0 Wave 4: Living Community (opt-in guardrails, hard daily caps, autonomous hangouts,
// House Noticeboard, isolated sandbox side projects, Glass House Pulse) & UI hygiene checks.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildGlassHousePulse,
  cleanCommunitySettings,
  closeCommunityStore,
  communitySettingsOf,
  communityStore,
  DEFAULT_COMMUNITY_SETTINGS,
  runAutonomousHangout,
} from '../src/community.ts';
import { CompanionManager } from '../src/companions.ts';
import { innerMindOf } from '../src/inner-mind.ts';
import { MemoryStore } from '../src/memory.ts';
import { narrativeStoreOf } from '../src/narrative-memory.ts';
import { PeopleStore } from '../src/people.ts';
import { relationshipGraphOf } from '../src/relationship-graph.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';

function fakeCompanion(id: string, app: ReturnType<typeof makeApp>) {
  app.companionId = id;
  return { id, app, server: {} as never, start() {}, async stop() {} };
}

test('Wave 4: Community defaults OFF and enforces hard daily token, USD, and hangout caps', (t) => {
  const { dir, cleanup } = tempDir();
  t.after(() => {
    closeCommunityStore(dir);
    cleanup();
  });

  const def = communitySettingsOf({});
  assert.equal(def.enabled, false);
  assert.equal(def.allowSandboxProjects, false);
  assert.equal(def.sleepConsolidation, false);
  assert.equal(def.dailyTokenCap, 50_000);
  assert.equal(def.dailyUsdCap, 0.5);

  const custom = cleanCommunitySettings({
    enabled: true,
    model: { providerId: 'ollama-local', model: 'llama3.2' },
    dailyTokenCap: 5000,
    dailyUsdCap: 0.25,
    maxHangoutsPerDay: 2,
    maxTurnsPerHangout: 4,
    cadenceMinutes: 60,
  });
  assert.equal(custom.enabled, true);
  assert.deepEqual(custom.model, { providerId: 'ollama-local', model: 'llama3.2' });

  const store = communityStore(dir);
  const nowIso = '2026-12-21T12:00:00Z';
  assert.equal(store.budgetAllows(custom, '2026-12-21', nowIso, { isHangout: true }).ok, true);

  // Exceeding token cap stops further calls
  store.recordBudget('2026-12-21', { tokens: 5100, usd: 0.02, hangouts: 1 }, nowIso);
  const tokenBlocked = store.budgetAllows(custom, '2026-12-21', nowIso, { isHangout: true });
  assert.equal(tokenBlocked.ok, false);
  assert.match(tokenBlocked.reason ?? '', /token cap/i);

  // Exceeding USD cap stops further calls
  const usdCfg = { ...custom, dailyTokenCap: 99_999, dailyUsdCap: 0.1 };
  store.recordBudget('2026-12-21', { tokens: 100, usd: 0.12 }, nowIso);
  const usdBlocked = store.budgetAllows(usdCfg, '2026-12-21', nowIso);
  assert.equal(usdBlocked.ok, false);
  assert.match(usdBlocked.reason ?? '', /budget cap/i);
});

test('Wave 4: Autonomous hangout evolves relationships, updates Noticeboard + Sandbox Project, and powers Glass House Pulse', async (t) => {
  const { dir: dirRoot, cleanup: cleanRoot } = tempDir();
  const { dir: dirA, cleanup: cleanA } = tempDir();
  const { dir: dirB, cleanup: cleanB } = tempDir();
  const now = new Date('2026-12-21T14:00:00Z');
  const sara = makeApp(dirA, { now });
  const stacy = makeApp(dirB, { now });
  t.after(() => {
    closeCommunityStore(dirRoot);
    sara.store.close();
    stacy.store.close();
    cleanA();
    cleanB();
    cleanRoot();
  });

  sara.persona = { ...sara.persona, name: 'Sara' };
  stacy.persona = { ...stacy.persona, name: 'Stacy' };
  sara.settings.update({ ownerName: 'Frank', timeZone: 'America/Chicago', communityOptIn: true });
  stacy.settings.update({ ownerName: 'Frank', timeZone: 'America/Chicago', communityOptIn: true });

  const cm = new CompanionManager(dirRoot);
  cm.add(fakeCompanion('main', sara));
  cm.add(fakeCompanion('stacy', stacy));
  const store = communityStore(dirRoot);

  const cfg = {
    ...DEFAULT_COMMUNITY_SETTINGS,
    enabled: true,
    maxTurnsPerHangout: 2,
    allowSandboxProjects: true,
    allowOrganicGossip: true,
  };

  let turnIdx = 0;
  const res = await runAutonomousHangout({
    cm,
    store,
    cfg,
    topic: 'Weekend Surprise Story',
    dontSpoil: true,
    runModel: async (peer) => {
      turnIdx++;
      return peer.id === 'main'
        ? { text: '<inner_thought>Hope Stacy likes this idea!</inner_thought>\nStacy, let us build a short collaborative story prototype for Frank as a surprise project!', tokens: 240, usd: 0.002 }
        : { text: '<inner_thought>That is such a fun plan.</inner_thought>\nLove it, Sara! Let us draft chapter one right now and vote on the title.', tokens: 210, usd: 0.002 };
    },
  });

  assert.equal(res.ran, true);
  assert.equal(turnIdx, 2);
  assert.equal(res.messages.length, 2);
  assert.equal(res.hangout?.dontSpoil, true);
  assert.ok(res.boardItem, 'Hangout with plan/vote language posts to House Noticeboard');
  assert.ok(res.project, 'Hangout with build/story/project language creates isolated sandbox project when enabled');

  // Sandbox side project files are isolated inside community-projects/<slug>/
  const files = store.listProjectFiles(res.project!.slug);
  assert.equal(files.length, 1);
  assert.equal(files[0].name, 'notes.md');
  assert.match(files[0].preview, /Weekend Surprise Story/);

  // Relationship graph and Inner Mind updated organically
  assert.equal(relationshipGraphOf(sara.store.db).getEdge('companion', 'stacy')?.interactions, 1);
  assert.equal(relationshipGraphOf(stacy.store.db).getEdge('companion', 'main')?.interactions, 1);
  assert.ok(innerMindOf(sara.store.db).recentThoughts().some((x) => x.text.includes('Hope Stacy likes')));

  // Glass House Pulse exposes nodes, edges, budget meter, and spoiler-shielded digest
  const pulse = buildGlassHousePulse(cm, store) as {
    nodes: Array<{ id: string }>;
    edges: Array<{ from: string; to: string }>;
    budget: { tokens: number; hangouts: number };
    digest: Array<{ title: string; summary: string }>;
  };
  assert.ok(pulse.nodes.some((n) => n.id === 'main'));
  assert.ok(pulse.nodes.some((n) => n.id === 'stacy'));
  assert.equal(pulse.edges.length, 2);
  assert.equal(pulse.budget.tokens, 450);
  assert.equal(pulse.budget.hangouts, 1);
  assert.match(pulse.digest[0].summary, /Don’t spoil me/);
});

test('Wave 4 UI hygiene: community.css uses theme tokens only and zero inline styles exist in new web code', () => {
  const css = readFileSync(join(ROOT, 'web', 'community.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const js = readFileSync(join(ROOT, 'web', 'community.js'), 'utf8');
  const html = readFileSync(join(ROOT, 'web', 'index.html'), 'utf8');

  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b(?![\w-])/i, 'community.css must use theme tokens only (no hardcoded hex)');
  assert.doesNotMatch(js, /\bstyle\s*=/i, 'community.js must not inject inline style attributes');
  assert.match(html, /id="community-dialog"/);
  assert.match(html, /id="solo-persona-dialog"/);
  assert.match(html, /id="director-bar"/);
  assert.match(html, /id="studio-bar"/);
  assert.match(html, /id="cmp-organic-arrival"/);
});

test('Wave 4: Hangouts surface model failures cleanly and still run for opted-in companions under NOETREL_STRICT_AGENTS=1', async (t) => {
  const { dir: dirRoot, cleanup: cleanRoot } = tempDir();
  const { dir: dirA, cleanup: cleanA } = tempDir();
  const { dir: dirB, cleanup: cleanB } = tempDir();
  const now = new Date('2026-12-21T14:30:00Z');
  const sara = makeApp(dirA, { now });
  const stacy = makeApp(dirB, { now });
  const prevStrict = process.env.NOETREL_STRICT_AGENTS;
  t.after(() => {
    if (prevStrict === undefined) delete process.env.NOETREL_STRICT_AGENTS;
    else process.env.NOETREL_STRICT_AGENTS = prevStrict;
    closeCommunityStore(dirRoot);
    sara.store.close();
    stacy.store.close();
    cleanA();
    cleanB();
    cleanRoot();
  });

  process.env.NOETREL_STRICT_AGENTS = '1';
  sara.persona = { ...sara.persona, name: 'Sara' };
  stacy.persona = { ...stacy.persona, name: 'Stacy' };
  sara.settings.update({ ownerName: 'Frank', timeZone: 'America/Chicago', communityOptIn: true });
  stacy.settings.update({ ownerName: 'Frank', timeZone: 'America/Chicago', communityOptIn: true });

  const cm = new CompanionManager(dirRoot);
  cm.add(fakeCompanion('main', sara));
  cm.add(fakeCompanion('stacy', stacy));
  const store = communityStore(dirRoot);

  // Failing model call cleans up the empty hangout row and returns a clear error reason
  const failed = await runAutonomousHangout({
    cm,
    store,
    cfg: { ...DEFAULT_COMMUNITY_SETTINGS, enabled: true, maxTurnsPerHangout: 2 },
    runModel: async () => {
      throw new Error('Model qwen4 not loaded on Basalt');
    },
  });
  assert.equal(failed.ran, false);
  assert.match(failed.reason ?? '', /Model call failed.*qwen4 not loaded/i);
  assert.equal(store.listHangouts(10).length, 0, 'Empty failed hangout row must be removed');

  // Successful hangout runs cleanly even with NOETREL_STRICT_AGENTS=1
  const ok = await runAutonomousHangout({
    cm,
    store,
    cfg: { ...DEFAULT_COMMUNITY_SETTINGS, enabled: true, maxTurnsPerHangout: 2 },
    runModel: async (peer) => ({ text: `Hey from ${peer.app.persona.name}!`, tokens: 90, usd: 0 }),
  });
  assert.equal(ok.ran, true);
  assert.equal(ok.messages.length, 2);
});

test('Wave 4: Hangouts hydrate full own memory, active+proposed People cards, past chat recall, and write back evolution across hangouts', async (t) => {
  const { dir: dirRoot, cleanup: cleanRoot } = tempDir();
  const { dir: dirA, cleanup: cleanA } = tempDir();
  const { dir: dirB, cleanup: cleanB } = tempDir();
  const now = new Date('2026-12-21T16:00:00Z');
  const sara = makeApp(dirA, { now });
  const stacy = makeApp(dirB, { now });
  t.after(() => {
    closeCommunityStore(dirRoot);
    sara.store.close();
    stacy.store.close();
    cleanA();
    cleanB();
    cleanRoot();
  });

  sara.persona = { ...sara.persona, name: 'Sara' };
  stacy.persona = { ...stacy.persona, name: 'Stacy' };
  sara.settings.update({ ownerName: 'Frank', timeZone: 'America/Chicago', communityOptIn: true });
  stacy.settings.update({ ownerName: 'Frank', timeZone: 'America/Chicago', communityOptIn: true });

  sara.memory = new MemoryStore(sara.store.db, () => now);
  stacy.memory = new MemoryStore(stacy.store.db, () => now);
  sara.people = new PeopleStore(sara.store.db, { now: () => now });
  stacy.people = new PeopleStore(stacy.store.db, { now: () => now });

  // Sara knows Jake as an active People card + memories + web conversation (plus a private chat that must stay private!)
  sara.people.create({ name: 'Jake', relation: 'my brother', circle: 'family', notes: 'Always testing loyalties', status: 'active' });
  sara.memory.add({ kind: 'fact', content: 'Jake is Frank’s brother who visited from Chicago last month.', conversationId: null, sourceMessageId: null, happenedOn: '2026-12-10' });
  const saraWeb = sara.store.createConversation({ title: 'About Jake' });
  sara.store.addMessage(saraWeb.id, 'user', 'Jake called again asking for advice about his truck.');
  const saraPriv = sara.store.createConversation({ title: 'Private Vault', private: true });
  sara.memory.add({ kind: 'fact', content: 'PRIVATE_JAKE_SECRET_DO_NOT_LEAK_991', conversationId: saraPriv.id, sourceMessageId: null, happenedOn: '2026-12-18' });

  // Stacy knows Jake via a proposed People card + her own memories + group history
  const stacyJake = stacy.people.create({ name: 'Jake', relation: 'enemy', circle: 'other', status: 'proposed' });
  assert.equal(stacyJake.status, 'proposed');
  stacy.memory.add({ kind: 'fact', content: 'Jake tried to stir up drama in the group room and Stacy does not trust him.', conversationId: null, sourceMessageId: null, happenedOn: '2026-12-19' });
  const stacyGrp = stacy.store.createConversation({ channel: 'group', title: 'Group with Jake' });
  stacy.store.addMessage(stacyGrp.id, 'user', 'Jake tried to flirt in the room and Stacy shut him down.');

  const cm = new CompanionManager(dirRoot);
  cm.add(fakeCompanion('main', sara));
  cm.add(fakeCompanion('stacy', stacy));
  const store = communityStore(dirRoot);

  const promptsBySpeaker: Record<string, string> = {};
  const run1 = await runAutonomousHangout({
    cm,
    store,
    cfg: { ...DEFAULT_COMMUNITY_SETTINGS, enabled: true, maxTurnsPerHangout: 2 },
    topic: 'Jake',
    runModel: async (peer, messages) => {
      promptsBySpeaker[peer.id] = messages[0].content;
      return peer.id === 'main'
        ? { text: '<inner_thought>Jake is always stirring something up.</inner_thought>\nHonestly I feel like Jake tests boundaries every time he visits from Chicago, Stacy.', tokens: 180, usd: 0 }
        : { text: '<inner_thought>I knew Sara noticed too.</inner_thought>\nI wonder what Jake is actually trying to prove — we should stay sharp around him.', tokens: 170, usd: 0 };
    },
  });

  assert.equal(run1.ran, true);
  assert.equal(run1.messages.length, 2);

  // Sara got her own active People card, memory, and web recall — and NEVER got her private secret or Stacy's DB!
  assert.match(promptsBySpeaker.main, /Jake — your brother/i);
  assert.match(promptsBySpeaker.main, /visited from Chicago/i);
  assert.match(promptsBySpeaker.main, /advice about his truck/i);
  assert.doesNotMatch(promptsBySpeaker.main, /PRIVATE_JAKE_SECRET_DO_NOT_LEAK_991/);
  assert.doesNotMatch(promptsBySpeaker.main, /Stacy does not trust him/);

  // Stacy got her own proposed People card, memory, and group recall — and NEVER got Sara's DB!
  assert.match(promptsBySpeaker.stacy, /Jake — enemy/i);
  assert.match(promptsBySpeaker.stacy, /stir up drama/i);
  assert.match(promptsBySpeaker.stacy, /shut him down/i);
  assert.doesNotMatch(promptsBySpeaker.stacy, /advice about his truck/);

  // Post-hangout write-back persisted episodic memory, Story Arc, and Inner Mind evolution for BOTH companions
  assert.ok(sara.memory.list({ kind: 'summary', limit: 10 }).some((m) => /Hung out with Stacy about "Jake"/i.test(m.content)));
  assert.ok(stacy.memory.list({ kind: 'summary', limit: 10 }).some((m) => /Hung out with Sara about "Jake"/i.test(m.content)));
  assert.ok(narrativeStoreOf(sara.store.db).listArcs({ status: 'open' }).some((a) => a.title === 'Jake'));
  assert.ok(narrativeStoreOf(stacy.store.db).listArcs({ status: 'open' }).some((a) => a.title === 'Jake'));
  assert.ok(innerMindOf(sara.store.db).listStances(10).some((s) => s.topic === 'Jake'));
  assert.ok(innerMindOf(stacy.store.db).openCuriosities(10).some((c) => c.topic === 'Jake'));

  // Hangout #2 receives prior hangout continuity automatically
  let run2SaraPrompt = '';
  const run2 = await runAutonomousHangout({
    cm,
    store,
    cfg: { ...DEFAULT_COMMUNITY_SETTINGS, enabled: true, maxTurnsPerHangout: 2 },
    topic: 'Jake follow-up',
    bypassBudgetCheck: true,
    runModel: async (peer, messages) => {
      if (peer.id === 'main') run2SaraPrompt = messages[0].content;
      return { text: 'Picking right back up on what we talked about regarding Jake.', tokens: 120, usd: 0 };
    },
  });
  assert.equal(run2.ran, true);
  assert.match(run2SaraPrompt, /Previous hangouts you already had together/i);
  assert.match(run2SaraPrompt, /"Jake"/);

  // Continuing an existing hangout appends turns seamlessly with full 1024-token headroom
  let seenMaxTokens = 0;
  const cont = await runAutonomousHangout({
    cm,
    store,
    cfg: { ...DEFAULT_COMMUNITY_SETTINGS, enabled: true, maxTurnsPerHangout: 2 },
    continueHangoutId: run1.hangout!.id,
    turns: 2,
    bypassBudgetCheck: true,
    runModel: async (peer, _messages, maxTokens) => {
      seenMaxTokens = maxTokens;
      return { text: `${peer.app.persona.name} continuing the Jake conversation with a complete closing thought.`, tokens: 110, usd: 0 };
    },
  });
  assert.equal(cont.ran, true);
  assert.equal(seenMaxTokens, 1024);
  assert.equal(cont.hangout!.id, run1.hangout!.id);
  assert.equal(cont.messages.length, 4);
  assert.equal(store.messageCount(run1.hangout!.id), 4);

  // Continuing updates the existing hangout memory & Digest row in place (no duplicate memories or "Continued:" rows)
  const hangout1Mems = sara.memory.list({ kind: 'summary', limit: 20 }).filter((m) => m.evidence === `Between-Us Hangout #${run1.hangout!.id}`);
  assert.equal(hangout1Mems.length, 1, 'Continuing a hangout must update its episodic memory in place');
  const hangout1Digests = store.listDigest(20).filter((d) => d.kind === 'hangout' && d.refId === String(run1.hangout!.id));
  assert.equal(hangout1Digests.length, 1, 'Continuing a hangout must update its Digest entry in place');
});

test('Wave 4: Live-session polish filters duplicate/stopword People, avoids casual Board/Project spam, and varies speakers organically', async (t) => {
  const { dir: dirRoot, cleanup: cleanRoot } = tempDir();
  const { dir: dirA, cleanup: cleanA } = tempDir();
  const { dir: dirB, cleanup: cleanB } = tempDir();
  const { dir: dirC, cleanup: cleanC } = tempDir();
  const now = new Date('2026-12-21T18:00:00Z');
  const sara = makeApp(dirA, { now });
  const stacy = makeApp(dirB, { now });
  const andrew = makeApp(dirC, { now });
  t.after(() => {
    closeCommunityStore(dirRoot);
    sara.store.close();
    stacy.store.close();
    andrew.store.close();
    cleanA();
    cleanB();
    cleanC();
    cleanRoot();
  });

  sara.persona = { ...sara.persona, name: 'Sara' };
  stacy.persona = { ...stacy.persona, name: 'Stacy' };
  andrew.persona = { ...andrew.persona, name: 'Andrew' };
  for (const app of [sara, stacy, andrew]) {
    app.settings.update({ ownerName: 'Frank', timeZone: 'America/Chicago', communityOptIn: true });
    app.people = new PeopleStore(app.store.db, { now: () => now });
  }

  // Seed junk stopword ("my") + companion-duplicate ("Stacy") + real person ("Jake") in Sara's People & Graph
  sara.people!.create({ name: 'my', relation: 'noise', status: 'proposed' });
  sara.people!.create({ name: 'Stacy', relation: 'duplicate', status: 'proposed' });
  sara.people!.create({ name: 'Jake', relation: 'friend', status: 'active' });
  const saraGraph = relationshipGraphOf(sara.store.db);
  saraGraph.observeInteraction({ entityKind: 'person', entityId: 'person:1', entityName: 'Stacy', text: 'hey', nowIso: now.toISOString() });
  saraGraph.observeInteraction({ entityKind: 'person', entityId: 'person:2', entityName: 'my', text: 'hey', nowIso: now.toISOString() });
  saraGraph.observeInteraction({ entityKind: 'person', entityId: 'person:3', entityName: 'Jake', text: 'hey', nowIso: now.toISOString() });

  const cm = new CompanionManager(dirRoot);
  cm.add(fakeCompanion('main', sara));
  cm.add(fakeCompanion('stacy', stacy));
  cm.add(fakeCompanion('andrew', andrew));
  const store = communityStore(dirRoot);

  // Casual chat mentioning "idea" / "story" must NOT spam Noticeboard or Sandbox Projects,
  // and directly naming a companion at the end of a turn hands them the floor organically.
  const speakersOrder: string[] = [];
  const res = await runAutonomousHangout({
    cm,
    store,
    cfg: { ...DEFAULT_COMMUNITY_SETTINGS, enabled: true, maxTurnsPerHangout: 3, allowSandboxProjects: true },
    topic: 'Andrew and coffee stories',
    runModel: async (peer) => {
      speakersOrder.push(peer.app.persona.name);
      if (peer.id === 'andrew') {
        return { text: 'Wild coffee story today — Stacy, what is your take on that idea?', tokens: 100, usd: 0 };
      }
      if (peer.id === 'stacy') {
        return { text: 'Andrew — I’d rather drink clean dark roast than burnt office drip. Sara, back me up here.', tokens: 100, usd: 0 };
      }
      return { text: 'My rule is simple: fresh beans every morning, no debate.', tokens: 100, usd: 0 };
    },
  });

  assert.equal(res.ran, true);
  // Topic named Andrew first -> Andrew opens, addresses Stacy -> Stacy replies, addresses Sara -> Sara replies!
  assert.deepEqual(speakersOrder, ['Andrew', 'Stacy', 'Sara']);
  assert.equal(res.boardItem, undefined, 'Casual mention of idea/story should not spam Noticeboard');
  assert.equal(res.project, undefined, 'Casual mention of story should not spawn a Sandbox Project');

  // Stacy's curly-apostrophe stance ("I’d rather...") stripped the leading "Andrew —" vocative cleanly
  const stacyStance = innerMindOf(stacy.store.db).listStances(5)[0];
  assert.ok(stacyStance, 'Stacy stance with curly apostrophe should be captured');
  assert.doesNotMatch(stacyStance.stance, /^Andrew\b/);
  assert.match(stacyStance.stance, /clean dark roast/i);

  // Glass House Pulse excludes stopword ("my") and duplicate companion ("Stacy") person edges while keeping real people ("Jake")
  const pulse = buildGlassHousePulse(cm, store) as {
    nodes: Array<{ id: string; kind: string; name: string }>;
    edges: Array<{ toKind: string; toName: string }>;
  };
  assert.ok(!pulse.nodes.some((n) => n.kind === 'person' && (n.name === 'my' || n.name === 'Stacy')));
  assert.ok(!pulse.edges.some((e) => e.toKind === 'person' && (e.toName === 'my' || e.toName === 'Stacy')));
  assert.ok(pulse.nodes.some((n) => n.kind === 'person' && n.name === 'Jake'));
});
