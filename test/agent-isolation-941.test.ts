// Noetrel 9.4.1: Three-agent cross-agent memory/voice isolation & equal-agent capability parity tests.
// Covers every row of the strict isolation matrix:
// - Third companion NEVER recalls or receives voice instructions for a hangout between companions A & B
// - Participants A & B CAN recall and receive voice instructions for their own non-hidden hangout
// - Hidden (`dontSpoil: true`) hangouts stay blocked even for participants
// - Community opt-out (`communityOptIn: false` or space `community.enabled: false`) blocks hangout recall & voice
// - Explicit hangouts stay blocked when adult mode is off
// - Separate storage root never reads another root's hangouts and never creates a spurious community.db
// - Autobiographical Life Timeline distillation (`distillLifeTimeline`) enforces the same participation wall
// - Under NOETREL_STRICT_AGENTS=1, CompanionSettings keeps model/thinking parity while isolating per-agent mcpServers
//   and per-agent SshManager / ToolRegistry capabilities
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentSecrets } from '../src/companion-accounts.ts';
import { authorizedHangoutsFor, closeCommunityStore, communityStore } from '../src/community.ts';
import { CompanionManager, CompanionSettings, MAIN_ID } from '../src/companions.ts';
import { LiveCall } from '../src/live.ts';
import { distillLifeTimeline, RealismCoachStore } from '../src/realism-coach.ts';
import { createRecallTool } from '../src/recall.ts';
import { SshManager } from '../src/ssh.ts';
import { createSshTools } from '../src/tools/ssh.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { makeApp, tempDir } from './helpers.ts';

const NOW = '2026-12-28T15:00:00.000Z';
const RECENT = '2026-12-27T20:00:00.000Z';

function withStrict<T>(fn: () => Promise<T> | T): Promise<T> {
  const prev = process.env.NOETREL_STRICT_AGENTS;
  process.env.NOETREL_STRICT_AGENTS = '1';
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev === undefined) delete process.env.NOETREL_STRICT_AGENTS;
      else process.env.NOETREL_STRICT_AGENTS = prev;
    });
}

test('9.4.1 three-agent hangout & voice isolation matrix under NOETREL_STRICT_AGENTS=1', async () => {
  await withStrict(async () => {
    const shared = tempDir();
    const isolated = tempDir();
    const clock = { now: new Date(NOW) };
    const dirB = join(shared.dir, 'companions', 'agent-b');
    const dirC = join(shared.dir, 'companions', 'agent-c');
    mkdirSync(dirB, { recursive: true });
    mkdirSync(dirC, { recursive: true });

    const cm = new CompanionManager(shared.dir);
    const appA = makeApp(shared.dir, clock);
    appA.rootDir = shared.dir;
    appA.companionId = MAIN_ID;
    appA.companions = cm;
    appA.settings.update({
      providers: [{ id: 'p', label: 'Local', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', local: true }],
      defaultProviderId: 'p',
      defaultModel: 'local-model',
      ownerName: 'Frank',
      disclosureAcceptedAt: NOW,
      adultMode: { on: true, confirmedAt: NOW },
      community: { enabled: true },
    } as never);

    const appB = makeApp(dirB, clock);
    appB.rootDir = shared.dir;
    appB.companionId = 'agent-b';
    appB.companions = cm;
    appB.settings = new CompanionSettings(dirB, appA.settings);
    appB.settings.update({ disclosureAcceptedAt: NOW, adultMode: { on: false } } as never);

    const appC = makeApp(dirC, clock);
    appC.rootDir = shared.dir;
    appC.companionId = 'agent-c';
    appC.companions = cm;
    appC.settings = new CompanionSettings(dirC, appA.settings);
    appC.settings.update({ disclosureAcceptedAt: NOW, adultMode: { on: true, confirmedAt: NOW } } as never);

    // 4th agent in a completely separate storage root
    const appD = makeApp(isolated.dir, clock);
    appD.rootDir = isolated.dir;
    appD.companionId = 'agent-d';
    appD.settings.update({
      ownerName: 'Frank',
      disclosureAcceptedAt: NOW,
      community: { enabled: true },
    } as never);

    cm.add({ id: MAIN_ID, app: appA, server: {} as never, start() {}, async stop() {} });
    cm.add({ id: 'agent-b', app: appB, server: {} as never, start() {}, async stop() {} });
    cm.add({ id: 'agent-c', app: appC, server: {} as never, start() {}, async stop() {} });

    try {
      const cStore = communityStore(shared.dir);
      const hShared = cStore.createHangout({
        title: 'Porch Strategy',
        kind: 'lounge',
        memberIds: [MAIN_ID, 'agent-b'],
        dontSpoil: false,
        nowIso: RECENT,
      });
      cStore.finishHangout(hShared.id, {
        title: 'Porch Strategy',
        summary: 'Main and Agent B discussed COBALT_LANTERN_941 on the porch.',
        synopsis: 'Discussed COBALT_LANTERN_941 together.',
        explicit: false,
        tokensUsed: 90,
        usdUsed: 0,
        nowIso: RECENT,
      });

      const hHidden = cStore.createHangout({
        title: 'Secret Birthday Plan',
        kind: 'lounge',
        memberIds: [MAIN_ID, 'agent-b'],
        dontSpoil: true,
        nowIso: RECENT,
      });
      cStore.finishHangout(hHidden.id, {
        title: 'Secret Birthday Plan',
        summary: 'Hidden SURPRISE_CAKE_941 plan.',
        synopsis: 'Hidden SURPRISE_CAKE_941 plan.',
        explicit: false,
        tokensUsed: 40,
        usdUsed: 0,
        nowIso: RECENT,
      });

      const hExplicit = cStore.createHangout({
        title: 'After Dark',
        kind: 'lounge',
        memberIds: [MAIN_ID, 'agent-b'],
        dontSpoil: false,
        nowIso: RECENT,
      });
      cStore.finishHangout(hExplicit.id, {
        title: 'After Dark',
        summary: 'Explicit VELVET_ROOM_941 scene.',
        synopsis: 'Explicit VELVET_ROOM_941 scene.',
        explicit: true,
        tokensUsed: 40,
        usdUsed: 0,
        nowIso: RECENT,
      });

      const runRecall = async (app: typeof appA, query: string) => {
        const conv = app.store.createConversation({ title: 'Check' });
        const tool = createRecallTool(() => app);
        return tool.run(
          { query },
          { workspaceDir: app.dataDir, sandbox: app.sandbox, signal: AbortSignal.timeout(5000), conversationId: conv.id },
        );
      };

      const voiceInstructions = (app: typeof appA) => {
        const conv = app.store.createConversation({ title: 'Hello?' });
        const call = new LiveCall(app, conv.id, { send() {}, close() {}, open: true }, 'key', { engine: 'grok' });
        return call.instructions('');
      };

      // 1. Third agent (agent-c) NEVER attended A+B hangout: blocked in recall, voice, and timeline distillation.
      const cRecall = await runRecall(appC, 'Porch');
      assert.ok(!cRecall.includes('COBALT_LANTERN_941'), '3rd agent recall must never leak un-attended hangout body');
      assert.ok(!cRecall.includes('From Between-Us hangouts'), '3rd agent recall must not return Between-Us hangouts section');
      assert.match(cRecall, /Nothing found/);
      const cVoice = voiceInstructions(appC);
      assert.ok(!cVoice.includes('COBALT_LANTERN_941'), '3rd agent voice instructions must block un-attended hangout');
      const cTimeline = distillLifeTimeline(appC, new RealismCoachStore(appC.store.db), cStore);
      assert.equal(cTimeline.added, 0, '3rd agent timeline distillation must not import un-attended hangouts');

      // 2. Hidden (`dontSpoil`) hangout blocked even for participants A & B.
      const aHidden = await runRecall(appA, 'Birthday');
      assert.ok(!aHidden.includes('SURPRISE_CAKE_941'));
      assert.match(aHidden, /Nothing found/);
      assert.ok(!voiceInstructions(appA).includes('SURPRISE_CAKE_941'));

      // 3. Participants A & B CAN recall and see their own non-hidden hangout in voice instructions.
      const aRecall = await runRecall(appA, 'Porch');
      assert.match(aRecall, /COBALT_LANTERN_941/);
      assert.match(voiceInstructions(appA), /COBALT_LANTERN_941/);
      const bRecall = await runRecall(appB, 'Porch');
      assert.match(bRecall, /COBALT_LANTERN_941/);
      assert.match(voiceInstructions(appB), /COBALT_LANTERN_941/);

      // 4. Explicit hangout allowed for participant with adultMode ON (A), blocked for participant with adultMode OFF (B).
      assert.match(await runRecall(appA, 'After Dark'), /VELVET_ROOM_941/);
      assert.ok(!(await runRecall(appB, 'After Dark')).includes('VELVET_ROOM_941'));
      assert.ok(!voiceInstructions(appB).includes('VELVET_ROOM_941'));

      // 5. Community opt-out on participant B blocks hangout recall & voice even for her own prior hangout.
      appB.settings.update({ communityOptIn: false } as never);
      assert.ok(!(await runRecall(appB, 'Porch')).includes('COBALT_LANTERN_941'));
      assert.ok(!voiceInstructions(appB).includes('COBALT_LANTERN_941'));
      appB.settings.update({ communityOptIn: true } as never);

      // 6. Disabling community globally blocks hangout recall & voice for everyone (including participant A).
      appA.settings.update({ community: { enabled: false } } as never);
      assert.ok(!(await runRecall(appA, 'Porch')).includes('COBALT_LANTERN_941'));
      assert.ok(!voiceInstructions(appA).includes('COBALT_LANTERN_941'));
      assert.deepEqual(authorizedHangoutsFor(appA), []);
      appA.settings.update({ community: { enabled: true } } as never);

      // 7. Separate storage root (agent-d) never sees shared root hangouts and does not create community.db.
      assert.ok(!(await runRecall(appD, 'Porch')).includes('COBALT_LANTERN_941'));
      assert.ok(!voiceInstructions(appD).includes('COBALT_LANTERN_941'));
      assert.equal(existsSync(join(isolated.dir, 'community.db')), false, 'must not create spurious community.db in isolated root');
    } finally {
      closeCommunityStore(shared.dir);
      closeCommunityStore(isolated.dir);
      appA.store.close();
      appB.store.close();
      appC.store.close();
      appD.store.close();
      shared.cleanup();
      isolated.cleanup();
    }
  });
});

test('9.4.1 equal-agent capability parity under NOETREL_STRICT_AGENTS=1 with isolated MCP & SSH', async () => {
  await withStrict(async () => {
    const shared = tempDir();
    const clock = { now: new Date(NOW) };
    const dirAli = join(shared.dir, 'companions', 'ali-test');
    mkdirSync(dirAli, { recursive: true });

    const appMain = makeApp(shared.dir, clock);
    appMain.companionId = MAIN_ID;
    appMain.settings.update({
      providers: [{ id: 'p', label: 'Basalt', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', local: true }],
      defaultProviderId: 'p',
      defaultModel: 'qwen4-unbound',
      thinking: 'high',
      mcpServers: [{ name: 'main-only-mcp', transport: 'stdio', command: 'echo', args: [], enabled: false }],
    } as never);

    const aliSettings = new CompanionSettings(dirAli, appMain.settings);
    // 1. Model & intelligence parity: secondary agent inherits model/provider/thinking equally.
    assert.equal(aliSettings.get().defaultProviderId, 'p');
    assert.equal(aliSettings.get().defaultModel, 'qwen4-unbound');
    assert.equal(aliSettings.get().thinking, 'high');

    // 2. MCP server list is strictly isolated per companion under NOETREL_STRICT_AGENTS=1 (no cross-agent leak, full own capability).
    assert.equal(aliSettings.get().mcpServers, undefined, 'main mcpServers must not bleed into secondary agent under strict mode');
    aliSettings.update({
      mcpServers: [{ name: 'ali-own-mcp', transport: 'stdio', command: 'echo', args: [], enabled: false }],
    } as never);
    assert.deepEqual(
      (aliSettings.get().mcpServers ?? []).map((m) => m.name),
      ['ali-own-mcp'],
    );
    assert.deepEqual(
      (appMain.settings.get().mcpServers ?? []).map((m) => m.name),
      ['main-only-mcp'],
      'secondary agent mcpServers update must not overwrite main',
    );

    // 3. Isolated SSH managers + SSH tools parity: both agents get identical SSH tool surface backed by their own dir & vault.
    const mainSsh = new SshManager({ dir: shared.dir, vault: agentSecrets(appMain.vault, MAIN_ID) });
    const aliSsh = new SshManager({ dir: dirAli, vault: agentSecrets(appMain.vault, 'ali-test') });
    const mainReg = new ToolRegistry();
    const aliReg = new ToolRegistry();
    for (const t of createSshTools(() => mainSsh)) mainReg.add(t);
    for (const t of createSshTools(() => aliSsh)) aliReg.add(t);
    assert.deepEqual(
      aliReg.list().map((t) => t.spec.name).sort(),
      mainReg.list().map((t) => t.spec.name).sort(),
      'secondary agent must have identical built-in + SSH tool surface as main',
    );

    appMain.store.close();
    shared.cleanup();
  });
});
