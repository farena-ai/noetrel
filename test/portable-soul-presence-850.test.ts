/**
 * Noetrel 8.5.0 test suite:
 * - Pillar 1: Portable Soul Identity Genome, Per-Model Voice Auto-Calibration, turn-context Voice Adapter injection & checksummed Bundle export/import.
 * - Pillar 2 & 3: Live Desk / Gaming Co-Presence 2.0 profiles, delta gating, Private Local flag, minor-safety guard & Car/Phone-Call voice cue.
 * - Pillar 4: Autonomous House 2.0 Circadian Energy Momentum & Shared Media Divergent Activities (anti-consensus scoring).
 * - Owner-only HTTP routes & Living Community UI tab wiring.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { communityStore } from '../src/community.ts';
import { CompanionManager } from '../src/companions.ts';
import {
  CAR_CALL_MODE_NOTE,
  DESK_COPILOT_PROFILES,
  isDeskProfileId,
  processDeskCopilotFrame,
} from '../src/desk-copilot.ts';
import {
  circadianPhaseForHour,
  computeDivergenceScore,
  HouseMomentumStore,
  runSharedActivity,
} from '../src/house-momentum.ts';
import { setPrivateLocal } from '../src/net-guard.ts';
import {
  calibrateModelSoul,
  evaluateSoulCalibration,
  exportSoulBundle,
  importSoulBundle,
  PortableSoulStore,
  soulAdapterLine,
} from '../src/portable-soul.ts';
import { makeApp, tempDir } from './helpers.ts';

const ROOT = join(import.meta.dirname, '..');

test('8.5.0 Pillar 1: Portable Soul scores drift, synthesizes compact per-model adapter, injects adapter line, and validates bundle checksum', async (t) => {
  const { dir, cleanup } = tempDir();
  const clock = { now: new Date('2026-12-25T10:00:00Z') };
  const app = makeApp(dir, clock);
  const store = new PortableSoulStore(app.store.db);
  t.after(() => {
    app.store.close();
    cleanup();
  });

  const g = store.saveGenome(
    {
      companionName: 'Sara',
      targetCasualWords: 22,
      warmthStyle: 'warm, teasing, direct',
      signatureNotes: 'match his relaxed texting energy',
    },
    'Sara',
    clock.now.toISOString(),
  );
  assert.equal(g.targetCasualWords, 22);
  assert.equal(g.warmthStyle, 'warm, teasing, direct');

  // Evaluate bloated, robotic, helpdesk-y replies -> low fidelity + targeted adapter
  const driftRes = evaluateSoulCalibration(g, [
    {
      prompt: 'Just got home.',
      reply:
        'Certainly! Furthermore, it sounds like you had quite the commute today. In summary:\n- Unwind with a drink\n- Rest your eyes\nLet me know if you need anything else!',
    },
  ]);
  assert.ok(driftRes.fidelityScore < 70, `expected drift deduction, got ${driftRes.fidelityScore}`);
  assert.ok(driftRes.helpdeskDrift > 0);
  assert.ok(driftRes.formalityDrift > 0);
  assert.ok(driftRes.recapDrift > 0);
  assert.ok(driftRes.adapterPrompt.length > 20 && driftRes.adapterPrompt.length <= 260);

  // Calibrate via injected probe runner
  const adapter = await calibrateModelSoul(
    app,
    store,
    { providerId: 'gb10', model: 'qwen4-35b-a3b-unbound' },
    {
      probe: async () =>
        'Certainly! Moreover, I would be happy to help you relax after your long day. Let me know if you need anything else!',
    },
  );
  assert.equal(adapter.providerId, 'gb10');
  assert.ok(adapter.fidelityScore < 80);
  assert.ok(adapter.adapterPrompt.includes('Voice calibration for this model:'));

  // Adapter lookup injects clean bracketed cue for src/turn-context.ts
  const injected = soulAdapterLine(app.store.db, 'gb10', 'qwen4-35b-a3b-unbound');
  assert.match(injected, /\[Voice calibration for this model:/);
  assert.equal(soulAdapterLine(app.store.db, 'gb10', 'uncalibrated-model'), '');

  // Export bundle -> verify checksum -> import into clean companion DB
  const bundle = exportSoulBundle(app, store);
  assert.equal(bundle.format, 'noetrel-portable-soul/1');
  assert.equal(bundle.adapters.length, 1);
  assert.ok(bundle.sha256.length === 64);

  const tampered = { ...bundle, genome: { ...bundle.genome, companionName: 'Tampered' } };
  assert.throws(() => importSoulBundle(app, store, tampered), /checksum mismatch/);

  const { dir: dir2, cleanup: cleanup2 } = tempDir();
  const app2 = makeApp(dir2, clock);
  const store2 = new PortableSoulStore(app2.store.db);
  t.after(() => {
    app2.store.close();
    cleanup2();
  });
  const imported = importSoulBundle(app2, store2, bundle);
  assert.equal(imported.adaptersImported, 1);
  assert.equal(store2.getGenome('Sara').targetCasualWords, 22);
  assert.ok(store2.getAdapter('gb10', 'qwen4-35b-a3b-unbound'));
});

test('8.5.0 Pillar 2 & 3: Desk Co-Pilot profiles, static-frame delta gating, Private Local flag, minor guard & Car Call Mode note', async (t) => {
  const { dir, cleanup } = tempDir();
  const clock = { now: new Date('2026-12-25T10:15:00Z') };
  const app = makeApp(dir, clock);
  const cm = new CompanionManager(dir);
  cm.add({ id: 'main', app, server: null as never, start: () => {}, stop: async () => {} });
  t.after(() => {
    setPrivateLocal(false);
    app.store.close();
    cleanup();
  });

  assert.equal(isDeskProfileId('gaming'), true);
  assert.equal(isDeskProfileId('coding'), true);
  assert.equal(isDeskProfileId('invalid'), false);
  assert.ok(DESK_COPILOT_PROFILES.gaming.minIntervalMs >= 15_000);
  assert.match(CAR_CALL_MODE_NOTE, /barge-in/i);

  let reactorCalls = 0;
  const fakeReactor = async () => {
    reactorCalls++;
    return { text: 'Nice drop — finally got that mythic ring!', passed: false };
  };

  // Use two identical non-empty payloads: first triggers, second is delta-gated (0 extra reactor calls)
  const frameA = Buffer.from('A'.repeat(2048)).toString('base64');
  const r1 = await processDeskCopilotFrame(
    cm,
    { sessionId: 'd4-run', profile: 'gaming', title: 'Diablo 4 Pit 100', memberIds: ['main'], imageBase64: frameA },
    { nowMs: 1_000_000, react: fakeReactor },
  );
  assert.equal(r1.profile, 'gaming');
  assert.equal(r1.changed, true);
  assert.equal(reactorCalls, 1);

  const r2 = await processDeskCopilotFrame(
    cm,
    { sessionId: 'd4-run', profile: 'gaming', title: 'Diablo 4 Pit 100', memberIds: ['main'], imageBase64: frameA },
    { nowMs: 1_025_000, react: fakeReactor },
  );
  assert.equal(r2.changed, false);
  assert.equal(reactorCalls, 1, 'static screen frame must not trigger extra model calls');

  setPrivateLocal(true);
  const r3 = await processDeskCopilotFrame(
    cm,
    { sessionId: 'd4-run-priv', profile: 'coding', title: 'VS Code', memberIds: ['main'], imageBase64: frameA },
    { nowMs: 1_050_000, react: fakeReactor },
  );
  assert.equal(r3.privateLocal, true);
  setPrivateLocal(false);

  await assert.rejects(
    () =>
      processDeskCopilotFrame(cm, {
        sessionId: 'bad',
        profile: 'media',
        title: 'explicit teen underage sex',
        memberIds: ['main'],
        imageBase64: frameA,
      }),
    /minor|cannot|underage|refuse/i,
  );
});

test('8.5.0 Pillar 4: Autonomous House 2.0 circadian phases, divergent Shared Activities & UI/server wiring', async (t) => {
  const { dir, cleanup } = tempDir();
  const clock = { now: new Date('2026-12-25T23:30:00Z') };
  const app = makeApp(dir, clock);
  const cStore = communityStore(dir);
  const mStore = new HouseMomentumStore(cStore.db);
  t.after(() => {
    cStore.close();
    app.store.close();
    cleanup();
  });

  assert.equal(circadianPhaseForHour(8).phase, 'morning');
  assert.equal(circadianPhaseForHour(14).phase, 'afternoon');
  assert.equal(circadianPhaseForHour(19).phase, 'evening');
  assert.equal(circadianPhaseForHour(23).phase, 'late-night');

  const st = mStore.getCircadianState('main', 'Sara', clock.now, 'UTC');
  assert.equal(st.phase, 'late-night');
  assert.equal(st.energy, 48);

  const divSame = computeDivergenceScore([
    { companionId: 'a', companionName: 'Sara', stance: 's1', text: 'Local GPUs save tons of money every month.' },
    { companionId: 'b', companionName: 'Stacy', stance: 's2', text: 'Local GPUs save tons of money every month.' },
  ]);
  const divDiff = computeDivergenceScore([
    { companionId: 'a', companionName: 'Sara', stance: 's1', text: 'Frontier models still dominate complex architecture planning.' },
    { companionId: 'b', companionName: 'Stacy', stance: 's2', text: 'Privacy and zero latency matter way more for daily banter.' },
  ]);
  assert.equal(divSame, 0);
  assert.ok(divDiff >= 80, `expected high divergence score, got ${divDiff}`);

  const fakeCm = {
    main: { app },
    all: () => [
      { id: 'main', app },
      { id: 'stacy', app: { ...app, persona: { ...app.persona, name: 'Stacy' } } },
    ],
  } as never;

  const act = await runSharedActivity(
    fakeCm,
    mStore,
    { kind: 'debate', title: 'Local 5090 vs Cloud APIs', promptText: 'Should everyday companions run 100% locally?' },
    {
      runTurnText: async (cid) =>
        cid === 'main'
          ? 'Keep complex engineering specs on frontier cloud, then execute locally for free.'
          : 'Run daily voice and hanging out strictly on our home hardware for instant speed and privacy.',
    },
  );
  assert.equal(act.participants.length, 2);
  assert.equal(act.takes.length, 2);
  assert.ok(act.divergenceScore >= 70);
  assert.equal(mStore.listActivities(5).length, 1);

  // Verify wiring in turn-context, server, sw, index.html
  assert.match(readFileSync(join(ROOT, 'src/turn-context.ts'), 'utf8'), /soulAdapterLine/);
  assert.match(readFileSync(join(ROOT, 'src/server.ts'), 'utf8'), /createSoulRoutes/);
  assert.match(readFileSync(join(ROOT, 'web/index.html'), 'utf8'), /id="comm-tab-soul"/);
  assert.match(readFileSync(join(ROOT, 'web/sw.js'), 'utf8'), /sara-shell-v92/);
});
