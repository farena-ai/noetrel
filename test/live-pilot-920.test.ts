// Noetrel 9.2.0: Live Pilot 2.0 ("Skydive 2.0" Unrestricted Co-Pilot) end-to-end tests:
// - "Allowed means allowed" (in-app Delete/Remove allowed under allowAll; hard limits remain)
// - Expanded pro keyboard chords (Ctrl+Shift+P, F5, F12, Alt+Tab, Ctrl+B, Ctrl+Enter; Alt+F4 blocked)
// - Smart text/role/fuzzy target grounding & automatic stale-view recovery
// - Inline post-batch verification (returns fresh viewId + controls without extra pc_look)
// - Code file reading + direct desktop file write (pc_write_file) & artifact delivery (pc_deliver_file)
// - Cross-capability Talk-Through prompt playbook & HTTP allowAll / supportsFileWrite metadata
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setAlwaysAllow } from '../src/always-allow.ts';
import { OwnerAuth } from '../src/auth.ts';
import { desktopActionVerdict } from '../src/computer-policy.ts';
import { HandsHub } from '../src/hands.ts';
import { ALLOWED_DESKTOP_KEYS_RE, TestDesktop } from '../src/hands-desktop.ts';
import { DesktopConsent } from '../src/hands-desktop-consent.ts';
import { TEXT_TYPES } from '../src/hands-files.ts';
import { HandsRef } from '../src/hands-ref.ts';
import { formatSpatialGrounding, LivePilotHub, PILOT_SPEED_PROFILES, resolveDesktopTarget } from '../src/live-pilot.ts';
import { createSaraServer } from '../src/server.ts';
import { createComputerTools } from '../src/tools/computer.ts';
import { createMakeDocumentTool } from '../src/tools/make-document.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';

const { dir, cleanup } = tempDir();
const deskDir = join(dir, 'fake-desktop');
const docsDir = join(dir, 'fake-documents');
const dlDir = join(dir, 'fake-downloads');
mkdirSync(deskDir, { recursive: true });
mkdirSync(docsDir, { recursive: true });
mkdirSync(dlDir, { recursive: true });
writeFileSync(join(deskDir, 'app.ts'), 'export const hello = "live-pilot-920";\n', 'utf8');

const clock = { now: new Date('2026-12-28T10:00:00Z') };
const app = makeApp(dir, clock);
app.settings.update({
  providers: [{ id: 'p', label: 'P', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434' }],
  defaultProviderId: 'p',
  defaultModel: 'local-model',
  ownerName: 'Frank',
  disclosureAcceptedAt: clock.now.toISOString(),
  computerUse: { approvals: 'never', level: 'always' },
});
setAlwaysAllow(app as never, { on: true, for: '1d', warned: true });

const auth = new OwnerAuth(dir, () => clock.now);
const owner = auth.newToken!;
app.hands = new HandsHub({ events: app.events!, known: () => auth.devices().filter((d) => d.kind === 'hands') });
for (const tool of [...createComputerTools(app), createMakeDocumentTool(() => app)]) {
  if (!app.tools.get(tool.spec.name)) app.tools.add(tool);
}
const server = createSaraServer({ app, auth, webDir: join(ROOT, 'web') });
const desktop = new TestDesktop({ takeover: 'pause' });
desktop.windows[0].elements.push(
  { role: 'button', name: 'Delete Layer', box: [260, 230, 110, 32] },
  { role: 'button', name: 'Export PDF', box: [380, 230, 110, 32] },
);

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
  const pr = await ownerApi('/hands/pair', { method: 'POST', body: { name: 'Frank Workstation', token: owner } });
  assert.equal(pr.status, 200);
  handsRef = new HandsRef({
    server: base,
    token: String(pr.body.token),
    name: 'Frank Workstation',
    desktop,
    files: { desktop: deskDir, documents: docsDir, downloads: dlDir },
    optIn: { browser: true, desktop: true, files: true },
    reconnect: false,
    desktopConsent: async () => 'task',
  });
  handsRef.start();
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && !app.hands?.devices().some((d) => d.connected && d.optIn?.desktop && d.optIn?.files)) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(app.hands?.devices().some((d) => d.connected && d.optIn?.desktop && d.optIn?.files));
});

after(async () => {
  await handsRef?.stop();
  await new Promise((r) => server.close(r));
  app.store.close();
  cleanup();
});

test('9.2.0 "Allowed means allowed": allowAll permits in-app Delete/Remove while hard limits stand', async () => {
  // Without allowAll, Delete Layer stays blocked.
  assert.equal(desktopActionVerdict({ site: 'desktop:x', kind: 'click', target: { role: 'button', name: 'Delete Layer' }, level: 'always' }).act, 'block');
  // With allowAll: true, normal in-app Delete/Remove/Trash buttons are ALLOWED.
  assert.equal(desktopActionVerdict({ site: 'desktop:x', kind: 'click', target: { role: 'button', name: 'Delete Layer' }, level: 'always', allowAll: true }).act, 'allow');
  assert.equal(desktopActionVerdict({ site: 'desktop:x', kind: 'click', target: { role: 'button', name: 'Remove Slide' }, level: 'ask', allowAll: true }).act, 'allow');
  // True hard limits STILL block even under allowAll.
  assert.equal(desktopActionVerdict({ site: 'desktop:x', kind: 'type', target: { role: 'edit', name: 'Password', secret: true }, text: 'abc', level: 'always', allowAll: true }).act, 'block');
  assert.equal(desktopActionVerdict({ site: 'desktop:x', kind: 'click', target: { role: 'button', name: 'Run as administrator' }, level: 'always', allowAll: true }).act, 'block');
  assert.equal(desktopActionVerdict({ site: 'desktop:x', kind: 'click', target: { role: 'button', name: 'Format drive' }, level: 'always', allowAll: true }).act, 'block');
  assert.equal(desktopActionVerdict({ site: 'desktop:x', kind: 'type', target: { role: 'edit', name: 'Notes' }, text: 'sk-' + 'a'.repeat(24), level: 'always', allowAll: true }).act, 'block');

  // DesktopConsent passes confirmed allowAll into desktopActionVerdict cleanly.
  const c = new DesktopConsent();
  assert.equal(await c.allow({ op: 'd.click', task: 't1', target: { role: 'button', name: 'Save' }, allowAll: 'aa:owner:920', allowAllMs: 3600_000 }, async () => 'task'), true);
  assert.equal(await c.allow({ op: 'd.click', task: 't1', target: { role: 'button', name: 'Delete Layer' }, allowAll: 'aa:owner:920' }), true);
});

test('9.2.0 expanded pro shortcuts and smart spatial target resolver', () => {
  for (const good of ['Ctrl+Shift+P', 'Ctrl+Shift+S', 'Ctrl+B', 'Ctrl+I', 'Ctrl+U', 'Ctrl+K', 'Ctrl+Enter', 'Shift+Enter', 'F2', 'F5', 'F12', 'Alt+Tab', 'Alt+Left', 'Cmd+Shift+Z']) {
    assert.ok(ALLOWED_DESKTOP_KEYS_RE.test(good), `expected allowed key: ${good}`);
  }
  for (const bad of ['Alt+F4', 'Ctrl+Alt+Delete', 'Win+L']) {
    assert.ok(!ALLOWED_DESKTOP_KEYS_RE.test(bad), `expected blocked key: ${bad}`);
  }
  const items = [
    { ref: 'e1', role: 'text', name: 'Document Title', box: [10, 10, 200, 24] as [number, number, number, number] },
    { ref: 'e2', role: 'button', name: 'Export PDF', box: [380, 230, 110, 32] as [number, number, number, number] },
    { ref: 'e3', role: 'edit', name: 'Search', hint: 'Filter files...', box: [20, 60, 200, 28] as [number, number, number, number] },
  ];
  assert.equal(resolveDesktopTarget(items, { target: 'Export PDF' })?.item.ref, 'e2');
  assert.equal(resolveDesktopTarget(items, { target: 'export as pdf', role: 'button' })?.item.ref, 'e2');
  assert.equal(resolveDesktopTarget(items, { target: 'Filter files...' })?.item.ref, 'e3');

  const map = formatSpatialGrounding(items, { w: 1280, h: 720 });
  assert.match(map, /e2 \[button\] "Export PDF" @\(380,230 110x32\) ctr\(435,246\)/);
  assert.equal(PILOT_SPEED_PROFILES.turbo.maxBatchSteps, 16);

  const hub = new LivePilotHub();
  hub.configure('c920', { mode: 'execute', speed: 'turbo' });
  const note = hub.promptNote('c920', { allowAll: true });
  assert.match(note, /Always Allow Everything is ON/);
  assert.match(note, /pc_deliver_file/);
  assert.match(note, /pc_write_file/);
});

test('9.2.0 smart target pc_click, auto-verified pc_pilot_batch, code pc_files & pc_write_file / pc_deliver_file', async () => {
  const conv = app.store.createConversation({ title: 'Live Pilot 2.0 E2E' });
  app.store.addMessage(conv.id, 'user', 'Build a doc, write code, and click Export PDF and Delete Layer');
  const ctx = { workspaceDir: dir, sandbox: app.sandbox, signal: AbortSignal.timeout(15_000), conversationId: conv.id, canSee: false };

  // 1. pc_click by visible target text WITHOUT calling pc_look first (auto-refreshes!)
  const clickPrep = await app.tools.get('pc_click')!.prepare!({ target: 'Export PDF', role: 'button' }, ctx);
  assert.equal(clickPrep.refuse, undefined);
  const clickRes = String(await app.tools.get('pc_click')!.run({ target: 'Export PDF', role: 'button' }, ctx));
  assert.match(clickRes, /Completed click/);
  assert.equal(desktop.clicked, 'Export PDF');

  // 2. pc_pilot_batch with target text + pro Ctrl+Shift+P chord + Delete Layer under allowAll + inline auto-verify!
  await app.tools.get('pc_pilot_mode')!.run({ mode: 'execute', speed: 'turbo' }, ctx);
  const batchArgs = {
    steps: [
      { op: 'd.type', target: 'Name', text: 'Frank' },
      { op: 'd.keys', target: 'Name', combo: 'Ctrl+Shift+P' },
      { op: 'd.click', target: 'Delete Layer' },
    ],
  };
  const batchPrep = await app.tools.get('pc_pilot_batch')!.prepare!(batchArgs, ctx);
  assert.equal(batchPrep.refuse, undefined, batchPrep.refuse);
  const batchRes = String(await app.tools.get('pc_pilot_batch')!.run(batchArgs, ctx));
  assert.match(batchRes, /completed 3\/3 step/);
  assert.match(batchRes, /Fresh verified view/);
  assert.ok(desktop.keyEvents.includes('ctrl+shift+p'));
  assert.equal(desktop.clicked, 'Delete Layer');

  // 3. pc_files now reads source code files (.ts, .py, etc.)
  assert.ok(TEXT_TYPES.has('.ts') && TEXT_TYPES.has('.py') && TEXT_TYPES.has('.rs'));
  const readCode = String(await app.tools.get('pc_files')!.run({ action: 'read', folder: 'desktop', path: 'app.ts' }, ctx));
  assert.match(readCode, /live-pilot-920/);

  // 4. pc_write_file creates files directly on Desktop (and rejects executables / secrets)
  const writeRes = String(await app.tools.get('pc_write_file')!.run({ folder: 'desktop', path: 'notes/demo.ts', text: 'export const ok = true;\n' }, ctx));
  assert.match(writeRes, /Saved "Desktop\/notes\/demo\.ts"/);
  assert.equal(readFileSync(join(deskDir, 'notes', 'demo.ts'), 'utf8'), 'export const ok = true;\n');
  await assert.rejects(() => app.tools.get('pc_write_file')!.run({ folder: 'desktop', path: 'evil.exe', text: 'nope' }, ctx), /executable|refused/i);
  await assert.rejects(() => app.tools.get('pc_write_file')!.run({ folder: 'desktop', path: '.env', text: 'SECRET=1' }, ctx), /hidden|secret/i);

  // 5. make_document + pc_deliver_file bridges a created document directly onto Desktop
  const docOut = String(await app.tools.get('make_document')!.run({ format: 'md', title: 'Project Brief', content: '# Project Brief\n\nLive Pilot 2.0 delivers docs directly to Desktop.' }, ctx));
  const docId = Number(/document #(\d+)/i.exec(docOut)?.[1]);
  assert.ok(docId > 0, `expected docId in: ${docOut}`);
  const deliverRes = String(await app.tools.get('pc_deliver_file')!.run({ docId, folder: 'documents', open: false }, ctx));
  assert.match(deliverRes, /Delivered "Documents\/Project Brief\.md"/);
  assert.ok(existsSync(join(docsDir, 'Project Brief.md')));

  // 6. HTTP /api/computer/pilot/:conv reports allowAll & supportsFileWrite
  const httpRes = await ownerApi(`/computer/pilot/${conv.id}`);
  assert.equal(httpRes.status, 200);
  assert.equal(httpRes.body.allowAll, true);
  assert.equal(httpRes.body.supportsFileWrite, true);
  assert.equal(httpRes.body.connectedFiles, 1);
});
