// Noetrel 9.1.0: end-to-end tests for Live Pilot ("Skydive"-class model-agnostic Computer Use),
// native Windows/macOS overlay contracts, MCP catalog repair route, and expanded safe hotkeys.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import { HandsHub } from '../src/hands.ts';
import { TestDesktop } from '../src/hands-desktop.ts';
import { HandsRef } from '../src/hands-ref.ts';
import { detectImmediateSteer, formatSpatialGrounding, LivePilotHub } from '../src/live-pilot.ts';
import { catalogDeps } from '../src/mcp-catalog.ts';
import { createSaraServer } from '../src/server.ts';
import { createComputerTools } from '../src/tools/computer.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';

const { dir, cleanup } = tempDir();
const clock = { now: new Date('2026-12-27T20:00:00Z') };
const app = makeApp(dir, clock);
app.settings.update({
  providers: [{ id: 'p', label: 'P', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434' }],
  defaultProviderId: 'p',
  defaultModel: 'local-model',
  ownerName: 'Frank',
  disclosureAcceptedAt: clock.now.toISOString(),
  computerUse: { approvals: 'task', level: 'task' },
});
const auth = new OwnerAuth(dir, () => clock.now);
const owner = auth.newToken!;
app.hands = new HandsHub({ events: app.events!, known: () => auth.devices().filter((d) => d.kind === 'hands') });
for (const tool of createComputerTools(app)) if (!app.tools.get(tool.spec.name)) app.tools.add(tool);
const server = createSaraServer({ app, auth, webDir: join(ROOT, 'web') });
const desktop = new TestDesktop({ takeover: 'pause' });
desktop.clipboardText = 'Hello sk-fixturesecret1234567890 world';

let base = '';
let handsRef: HandsRef | undefined;

const ownerApi = async (path: string, init: { method?: string; body?: unknown } = {}) => {
  const r = await fetch(`${base}/api${path}`, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${owner}`,
      origin: base,
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, unknown> };
};

before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const pr = await ownerApi('/hands/pair', { method: 'POST', body: { name: 'Frank Desktop', token: owner } });
  assert.equal(pr.status, 200);
  handsRef = new HandsRef({
    server: base,
    token: String(pr.body.token),
    name: 'Frank Desktop',
    desktop,
    optIn: { browser: true, desktop: true },
    reconnect: false,
    desktopConsent: async () => 'task',
  });
  handsRef.start();
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && !app.hands?.devices().some((d) => d.connected && d.optIn?.desktop)) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(app.hands?.devices().some((d) => d.connected && d.optIn?.desktop), 'desktop hands connected');
});

after(async () => {
  await handsRef?.stop();
  await new Promise((r) => server.close(r));
  app.store.close();
  cleanup();
});

test('9.1.0 LivePilotHub: immediate verbal steers, mode/speed switching and spatial grounding', () => {
  assert.equal(detectImmediateSteer('stop right now'), 'stop');
  assert.equal(detectImmediateSteer('switch to guide me mode'), 'guide');
  assert.equal(detectImmediateSteer('do it for me now'), 'execute');
  assert.equal(detectImmediateSteer('go faster please'), 'fast');
  assert.equal(detectImmediateSteer('turbo speed'), 'turbo');
  assert.equal(detectImmediateSteer('slow down'), 'careful');

  const hub = new LivePilotHub();
  hub.configure('c1', { mode: 'guide', speed: 'fast' });
  assert.match(hub.promptNote('c1'), /GUIDE ME MODE/);
  hub.pushSteer('c1', 'Actually pick the second option and execute mode', 'voice');
  assert.equal(hub.get('c1').mode, 'execute');
  const drained = hub.consumeSteers('c1');
  assert.equal(drained.length, 1);
  assert.equal(drained[0].source, 'voice');
  assert.equal(hub.consumeSteers('c1').length, 0);

  const map = formatSpatialGrounding([{ ref: 'e1', role: 'button', name: 'Dark Mode', box: [100, 200, 120, 32] }], { w: 1280, h: 720 });
  assert.match(map, /e1 \[button\] "Dark Mode" @\(100,200 120x32\)/);
});

test('9.1.0 Live Pilot tools end-to-end: Guide overlays, wait, window manage, masked clipboard & batching', async () => {
  const conv = app.store.createConversation({ title: 'Live Pilot Test' });
  app.store.addMessage(conv.id, 'user', 'Show me where Save is and update Name');
  const ctx = { workspaceDir: dir, sandbox: app.sandbox, signal: AbortSignal.timeout(15_000), conversationId: conv.id, canSee: false };

  // 1. Text-only pc_look gets dense spatial grounding map
  const lookRes = String(await app.tools.get('pc_look')!.run({}, ctx));
  assert.match(lookRes, /Spatial element map/);

  // 2. Guide Me mode: pc_guide_point resolves element ref -> box & draws click-through overlay with zero mouse takeover
  await app.tools.get('pc_pilot_mode')!.run({ mode: 'guide', speed: 'fast' }, ctx);
  const ptRes = String(await app.tools.get('pc_guide_point')!.run({ annotations: [{ kind: 'box', ref: 'e5', step: 1, label: 'Click Save here' }] }, ctx));
  assert.match(ptRes, /click-through guide overlay/i);
  assert.equal(desktop.annotations.length, 1);
  assert.equal(desktop.annotations[0].label, 'Click Save here');

  // 3. Batch execution is refused while in Guide Me mode
  const guidePrep = await app.tools.get('pc_pilot_batch')!.prepare!({ steps: [{ op: 'd.click', ref: 'e5' }] }, ctx);
  assert.match(guidePrep.refuse ?? '', /Guide Me mode/i);

  // 4. Clear overlays
  await app.tools.get('pc_guide_clear')!.run({}, ctx);
  assert.equal(desktop.annotations.length, 0);

  // 5. Switch to Execute mode and run a compound pc_pilot_batch (type + safe Ctrl+C hotkey + click)
  await app.tools.get('pc_pilot_mode')!.run({ mode: 'execute', speed: 'fast' }, ctx);
  const batchRes = String(await app.tools.get('pc_pilot_batch')!.run({
    steps: [
      { op: 'd.type', ref: 'e2', text: 'Alex' },
      { op: 'd.keys', ref: 'e2', combo: 'Ctrl+C' },
      { op: 'd.click', ref: 'e5' },
    ],
  }, ctx));
  assert.match(batchRes, /completed 3\/3 step/);
  assert.equal(desktop.clicked, 'Save');
  assert.ok(desktop.keyEvents.includes('ctrl+c'));

  // 6. Wait locally for text on screen
  const waitRes = String(await app.tools.get('pc_wait')!.run({ watchText: 'Alex', timeoutMs: 1000 }, ctx));
  assert.match(waitRes, /Detected change/);

  // 7. Masked clipboard read & secret-blocked write
  const clipRead = String(await app.tools.get('pc_clipboard')!.run({ action: 'read' }, ctx));
  assert.match(clipRead, /\[hidden\]/);
  assert.doesNotMatch(clipRead, /sk-fixturesecret/);
  const secretWrite = await app.tools.get('pc_clipboard')!.prepare!({ action: 'write', text: 'sk-1234567890abcdefghijklmnop' }, ctx);
  assert.match(secretWrite.refuse ?? '', /secret/i);
  const safeWrite = String(await app.tools.get('pc_clipboard')!.run({ action: 'write', text: 'Noetrel Live Pilot' }, ctx));
  assert.match(safeWrite, /Copied 18 characters/);
  assert.equal(desktop.clipboardText, 'Noetrel Live Pilot');

  // 8. Window management (snap_left on Notes, KeePass stays blocked)
  const snapRes = String(await app.tools.get('pc_window_manage')!.run({ window: 'w101', action: 'snap_left' }, ctx));
  assert.match(snapRes, /snap_left done/);
  assert.equal(desktop.windows[0].bounds[2], 550);

  // 9. Dangerous key Alt+F4 remains strictly refused on a fresh view
  const fresh = desktop.elements({ window: 'w101' });
  assert.throws(() => desktop.act('d.keys', { viewId: String(fresh.viewId), ref: 'e2', combo: 'Alt+F4' }), /not an allowed desktop key/i);
});

test('9.1.0 HTTP routes: Live Pilot config, live steering, annotation clear & MCP cache repair', async () => {
  const conv = app.store.createConversation({ title: 'Pilot HTTP' });
  const g1 = await ownerApi(`/computer/pilot/${conv.id}`);
  assert.equal(g1.status, 200);
  assert.equal(g1.body.connectedDesktops, 1);
  assert.equal(g1.body.supportsOverlay, true);
  assert.equal(g1.body.supportsBatch, true);

  const p1 = await ownerApi(`/computer/pilot/${conv.id}`, { method: 'PUT', body: { mode: 'guide', speed: 'turbo' } });
  assert.equal(p1.status, 200);
  assert.equal(p1.body.mode, 'guide');
  assert.equal(p1.body.speed, 'turbo');

  const st = await ownerApi(`/computer/steer/${conv.id}`, { method: 'POST', body: { text: 'Slow down and pick the second button', source: 'voice' } });
  assert.equal(st.status, 200);
  assert.equal((st.body.pilot as { speed: string }).speed, 'careful');

  const clr = await ownerApi(`/computer/pilot/${conv.id}/annotations`, { method: 'DELETE' });
  assert.equal(clr.status, 200);
  assert.equal(clr.body.annotationsActive, false);

  // MCP cache repair route warms an installed catalog server
  const repaired: string[] = [];
  const origPrefetch = catalogDeps.prefetch;
  catalogDeps.prefetch = async (item) => { repaired.push(item.id); return ''; };
  try {
    app.settings.update({ mcpServers: [{ name: 'time', enabled: false, transport: 'stdio', command: 'uvx', args: ['mcp-server-time==2026.11.18'], network: false }] });
    const rep = await ownerApi('/mcp/catalog/time/repair', { method: 'POST', body: {} });
    assert.equal(rep.status, 200);
    assert.equal(rep.body.repaired, true);
    assert.deepEqual(repaired, ['time']);
  } finally {
    catalogDeps.prefetch = origPrefetch;
  }
});

test('9.1.0 Native overlay privacy contracts: Windows and macOS exclude overlays from capture and clicks', () => {
  const winOverlay = readFileSync(join(ROOT, 'desktop', 'windows', 'src', 'hands-overlay.cpp'), 'utf8');
  assert.match(winOverlay, /WDA_EXCLUDEFROMCAPTURE/);
  assert.match(winOverlay, /WS_EX_TRANSPARENT/);
  assert.match(winOverlay, /WS_EX_NOACTIVATE/);

  const macOverlay = readFileSync(join(ROOT, 'desktop', 'mac', 'Sources', 'HandsOverlay.swift'), 'utf8');
  assert.match(macOverlay, /ignoresMouseEvents = true/);
  assert.match(macOverlay, /sharingType = \.none/);
});
