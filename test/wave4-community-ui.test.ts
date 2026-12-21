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
