/**
 * Noetrel 8.4.0 test suite:
 * - Pillar 1: Multi-Node Compute Mesh, warm-model affinity, Private Local probe guard & Local Savings Ledger.
 * - Pillar 2: Two-Tier Doctrine (Frontier Architect -> Local Swarm Worker -> Local QA -> Oracle Escalation).
 * - Pillar 3: Overnight Realism Coach (6 metrics, 0..100 score, 1-click apply) & Autobiographical Life Timeline.
 * - Pillar 4: Owner-only `/api/mesh/*`, `/api/factory/*`, `/api/coach/*` routes & Living Community UI wiring.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  beginMeshTurn,
  buildComputeMeshSnapshot,
  classifyComputeTier,
  meshSavingsSummary,
  probeComputeNode,
  recordMeshTelemetry,
  resetComputeNode,
  selectWarmCandidate,
} from '../src/compute-mesh.ts';
import { communityStore } from '../src/community.ts';
import { setPrivateLocal } from '../src/net-guard.ts';
import { applyRealismRecommendation, distillLifeTimeline, RealismCoachStore, runRealismAudit } from '../src/realism-coach.ts';
import { resolveTwoTierModels, runTwoTierMission, TwoTierFactoryStore } from '../src/two-tier-factory.ts';
import { makeApp, tempDir } from './helpers.ts';

const ROOT = join(import.meta.dirname, '..');

test('8.4.0 Pillar 1: Compute Mesh classifies tiers, probes warm VRAM models, prioritizes warm idle nodes, and tracks local USD savings', async (t) => {
  const { dir, cleanup } = tempDir();
  const clock = { now: new Date('2026-12-25T09:00:00Z') };
  const app = makeApp(dir, clock);
  t.after(() => {
    setPrivateLocal(false);
    resetComputeNode(undefined, dir);
    app.store.close();
    cleanup();
  });

  const gb10 = { id: 'gb10', label: 'Great-Spirit', kind: 'openai-compatible' as const, local: false, baseUrl: 'https://great-spirit.tale-lydian.ts.net/v1' };
  const basalt = { id: 'basalt', label: 'Basalt 5090', kind: 'openai-compatible' as const, local: true, baseUrl: 'http://127.0.0.1:11434/v1' };
  const claude = { id: 'claude-sub', label: 'Claude', kind: 'claude-code' as const, baseUrl: 'https://api.anthropic.com' };

  assert.equal(classifyComputeTier(gb10, 'qwen4-35b-a3b-unbound'), 'local', 'Tailscale GPU node counts as local hardware');
  assert.equal(classifyComputeTier(basalt, 'qwen4'), 'local');
  assert.equal(classifyComputeTier(claude, 'claude-opus-5-5'), 'subscription');

  app.settings.update({ providers: [gb10, basalt, claude] } as never);

  const fakeFetch: typeof fetch = (async (url: string | URL) => {
    const s = String(url);
    if (s.includes('127.0.0.1:11434/api/ps')) {
      return new Response(JSON.stringify({ models: [{ name: 'qwen4' }] }), { status: 200 });
    }
    if (s.includes('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'qwen4' }, { id: 'qwen4-35b-a3b-unbound' }] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const pBasalt = await probeComputeNode(basalt, { scope: dir, force: true, fetchImpl: fakeFetch, nowMs: clock.now.getTime() });
  assert.equal(pBasalt.reachable, true);
  assert.deepEqual(pBasalt.warmModels, ['qwen4']);

  // Warm + idle node beats cold or busy node
  const endBusy = beginMeshTurn('gb10', dir);
  const ordered = selectWarmCandidate(
    [
      { providerId: 'gb10', model: 'qwen4-35b-a3b-unbound' },
      { providerId: 'basalt', model: 'qwen4' },
    ],
    (x) => x,
    dir,
    clock.now.getTime(),
  );
  endBusy();
  assert.equal(ordered[0]!.providerId, 'basalt', 'warm idle node prioritized ahead of busy cold node');

  // Savings ledger tracks local vs frontier tokens & USD saved
  recordMeshTelemetry(app.store.db, { providerId: 'gb10', model: 'qwen4-35b-a3b-unbound', tier: 'local', tokensIn: 100_000, tokensOut: 25_000, latencyMs: 5000, now: clock.now, scope: dir });
  recordMeshTelemetry(app.store.db, { providerId: 'claude-sub', model: 'claude-opus-5-5', tier: 'subscription', tokensIn: 20_000, tokensOut: 5_000, latencyMs: 3000, now: clock.now, scope: dir });

  const sav = meshSavingsSummary(app.store.db, clock.now);
  assert.equal(sav.localTokens7d, 125_000);
  assert.equal(sav.frontierTokens7d, 25_000);
  assert.equal(sav.localSharePct, 83);
  assert.equal(sav.todayUsdSaved, 1.0);

  // Private Local mode blocks probing non-local Tailscale/remote nodes
  setPrivateLocal(true);
  const blocked = await probeComputeNode(gb10, { scope: dir, force: true, fetchImpl: fakeFetch, nowMs: clock.now.getTime() });
  assert.equal(blocked.reachable, false);
  assert.match(blocked.note ?? '', /Private Local/);

  setPrivateLocal(false);
  const snap = await buildComputeMeshSnapshot(app, { probe: true, forceProbe: true, fetchImpl: fakeFetch });
  assert.equal(snap.nodes.length, 3);
  assert.equal(snap.warmNodeCount, 1);
});

test('8.4.0 Pillar 2: Two-Tier Factory runs Frontier Architect -> Local Worker -> Local QA and escalates to Oracle only on CHANGES_REQUESTED', async (t) => {
  const { dir, cleanup } = tempDir();
  const clock = { now: new Date('2026-12-25T09:10:00Z') };
  const app = makeApp(dir, clock);
  const cStore = communityStore(dir);
  const factory = new TwoTierFactoryStore(cStore.db);
  t.after(() => {
    setPrivateLocal(false);
    cStore.close();
    app.store.close();
    cleanup();
  });

  app.settings.update({
    providers: [
      { id: 'chatgpt', label: 'ChatGPT', kind: 'chatgpt', baseUrl: 'https://api.openai.com/v1' },
      { id: 'gb10', label: 'Great-Spirit', kind: 'openai-compatible', local: false, baseUrl: 'https://great-spirit.tale-lydian.ts.net/v1' },
    ],
    routes: {
      planning: { providerId: 'chatgpt', model: 'gpt-6.3-astra' },
      chat: { providerId: 'gb10', model: 'qwen4-35b-a3b-unbound' },
    },
  } as never);

  const plan = resolveTwoTierModels(app.settings.get());
  assert.equal(plan.frontier?.providerId, 'chatgpt');
  assert.equal(plan.localWorker?.providerId, 'gb10');
  assert.equal(plan.privateLocalForced, false);

  // Case A: Local QA PASS -> no Oracle escalation
  const callsA: string[] = [];
  const fakeCm = { main: { app } } as never;
  const m1 = await runTwoTierMission(
    fakeCm,
    factory,
    { title: 'VRAM Gauge', goal: 'Build a live GPU VRAM gauge component' },
    {
      runner: async (req) => {
        callsA.push(`${req.tier}:${req.providerId}`);
        if (callsA.length === 3) return { text: 'All invariants hold.\nVERDICT: PASS', tokensIn: 400, tokensOut: 100, latencyMs: 200 };
        return { text: `Output for ${req.tier}`, tokensIn: 500, tokensOut: 300, latencyMs: 300 };
      },
    },
  );
  assert.deepEqual(callsA, ['frontier:chatgpt', 'local:gb10', 'local:gb10']);
  assert.equal(m1.status, 'ready');
  assert.equal(m1.qaVerdict, 'PASS');
  assert.equal(m1.oracleOutput, '');
  assert.equal(m1.frontierTokens, 800);
  assert.equal(m1.localTokens, 1300);

  // Case B: Local QA CHANGES_REQUESTED -> escalates to Frontier Oracle
  const callsB: string[] = [];
  const m2 = await runTwoTierMission(
    fakeCm,
    factory,
    { title: 'Auth Guard', goal: 'Add rate limiter to login endpoint' },
    {
      runner: async (req) => {
        callsB.push(`${req.tier}:${req.providerId}`);
        if (callsB.length === 3) return { text: '- Missing sliding window cleanup\nVERDICT: CHANGES_REQUESTED', tokensIn: 400, tokensOut: 120, latencyMs: 200 };
        return { text: `Patch for ${req.tier}`, tokensIn: 500, tokensOut: 250, latencyMs: 250 };
      },
    },
  );
  assert.deepEqual(callsB, ['frontier:chatgpt', 'local:gb10', 'local:gb10', 'frontier:chatgpt']);
  assert.equal(m2.status, 'needs_review');
  assert.equal(m2.qaVerdict, 'CHANGES_REQUESTED');
  assert.match(m2.oracleOutput, /Patch for frontier/);

  // Private Local forces both tiers onto local hardware
  setPrivateLocal(true);
  const privPlan = resolveTwoTierModels(app.settings.get());
  assert.equal(privPlan.privateLocalForced, true);
  assert.equal(privPlan.frontier?.providerId, 'gb10');
});

test('8.4.0 Pillar 3: Overnight Realism Coach scores transcripts, applies 1-click fixes, and distills privacy-walled Life Timeline', (t) => {
  const { dir, cleanup } = tempDir();
  const clock = { now: new Date('2026-12-25T09:20:00Z') };
  const app = makeApp(dir, clock);
  const cStore = communityStore(dir);
  const coach = new RealismCoachStore(app.store.db);
  t.after(() => {
    cStore.close();
    app.store.close();
    cleanup();
  });

  app.settings.update({ fallbackAfterSec: 30 } as never);
  const dc = app.store.createConversation({ title: 'Discord room', channel: 'discord-nsfw', channelKey: 'ch-1', partner: 'guests' });
  app.store.addMessage(dc.id, 'user', 'Home finally');
  app.store.addMessage(dc.id, 'notice', 'fallback:Great-Spirit timed out');
  app.store.addMessage(
    dc.id,
    'assistant',
    'Home, unpacked, bourbon in hand after eight hours on the road — that is a huge relief. Say so and I will pull the real notes for you. What else did you pick up on the way home?',
  );
  app.store.addMessage(dc.id, 'user', 'Just bourbon');
  app.store.addMessage(
    dc.id,
    'assistant',
    'Home, unpacked, bourbon in hand after eight hours on the road — maple finish is sweet. Let me know if you want me to check anything else?',
  );

  const audit = runRealismAudit(app, coach, { lookbackDays: 7 });
  assert.ok(audit.score < 85, `expected realism deductions, got ${audit.score}`);
  assert.equal(audit.metrics.fallbackFlipCount, 1);
  assert.ok(audit.metrics.helpdeskOfferRate > 0);
  assert.ok(audit.metrics.echoCount >= 1);
  assert.ok(audit.recommendations.some((r) => r.id === 'raise-fallback-timeout'));

  const applied = applyRealismRecommendation(app, coach, audit.id, 'raise-fallback-timeout');
  assert.equal(app.settings.get().fallbackAfterSec, 60);
  assert.equal(applied.audit.recommendations.find((r) => r.id === 'raise-fallback-timeout')?.applied, true);

  // Distill Life Timeline: includes owner project chat, excludes partner/guest Discord chat
  const ownerConv = app.store.createConversation({ title: 'GB10 Architecture Planning', channel: 'web' });
  app.store.addMessage(ownerConv.id, 'user', 'Let us map out the two-tier GB10 workflow.');
  app.store.addMessage(ownerConv.id, 'assistant', 'Frontier architects the contract, GB10 runs the workers locally.');

  const tl = distillLifeTimeline(app, coach, cStore);
  assert.ok(tl.entries.some((e) => e.title === 'GB10 Architecture Planning'));
  assert.ok(!tl.entries.some((e) => e.title === 'Discord room'), 'guest/partner chats must never leak into owner Life Timeline');

  // Verify Living Community UI & server wiring
  const html = readFileSync(join(ROOT, 'web/index.html'), 'utf8');
  assert.match(html, /id="comm-tab-mesh"/);
  const srv = readFileSync(join(ROOT, 'src/server.ts'), 'utf8');
  assert.match(srv, /createMeshRoutes/);
});
