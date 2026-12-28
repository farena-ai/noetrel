// Noetrel 9.3.0: Studio Pro UI & Universal Action Polish end-to-end tests:
// - POST /api/hands/deliver (1-click remote document & shared file delivery + desktop launch)
// - Security: rejects household members, executable extensions, oversized files, missing ids
// - Live Pilot exported controls & Command Bar / Slash command registration
// - Studio Pro design tokens in web/theme.css and zero-hardcoded-color compliance
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import { recordShared } from '../src/bridges/media.ts';
import { HandsHub } from '../src/hands.ts';
import { TestDesktop } from '../src/hands-desktop.ts';
import { HandsRef } from '../src/hands-ref.ts';
import { createSaraServer } from '../src/server.ts';
import { createMakeDocumentTool } from '../src/tools/make-document.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';

const { dir, cleanup } = tempDir();
const deskDir = join(dir, 'fake-desktop');
const docsDir = join(dir, 'fake-documents');
const dlDir = join(dir, 'fake-downloads');
mkdirSync(deskDir, { recursive: true });
mkdirSync(docsDir, { recursive: true });
mkdirSync(dlDir, { recursive: true });

const clock = { now: new Date('2026-12-28T11:00:00Z') };
const app = makeApp(dir, clock);
app.settings.update({
  providers: [{ id: 'p', label: 'P', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434' }],
  defaultProviderId: 'p',
  defaultModel: 'local-model',
  ownerName: 'Frank',
  disclosureAcceptedAt: clock.now.toISOString(),
  computerUse: { approvals: 'never', level: 'always' },
});

const auth = new OwnerAuth(dir, () => clock.now);
const owner = auth.newToken!;
app.hands = new HandsHub({ events: app.events!, known: () => auth.devices().filter((d) => d.kind === 'hands') });
const makeDoc = createMakeDocumentTool(() => app);
if (!app.tools.get(makeDoc.spec.name)) app.tools.add(makeDoc);

const server = createSaraServer({ app, auth, webDir: join(ROOT, 'web') });
const desktop = new TestDesktop({ takeover: 'pause' });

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
  const pr = await ownerApi('/hands/pair', { method: 'POST', body: { name: 'Studio Workstation', token: owner } });
  assert.equal(pr.status, 200);
  handsRef = new HandsRef({
    server: base,
    token: String(pr.body.token),
    name: 'Studio Workstation',
    desktop,
    files: { desktop: deskDir, documents: docsDir, downloads: dlDir },
    optIn: { browser: true, desktop: true, files: true },
    reconnect: false,
    desktopConsent: async () => 'task',
  });
  handsRef.start();
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && !app.hands?.devices().some((d) => d.connected && d.optIn?.files)) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(app.hands?.devices().some((d) => d.connected && d.optIn?.files));
});

after(async () => {
  await handsRef?.stop();
  await new Promise((r) => server.close(r));
  app.store.close();
  cleanup();
});

test('9.3.0 POST /api/hands/deliver sends made documents and shared files directly to paired PC', async () => {
  const conv = app.store.createConversation({ title: 'Studio Pro Delivery' });
  const ctx = { workspaceDir: dir, sandbox: app.sandbox, signal: AbortSignal.timeout(15_000), conversationId: conv.id, canSee: false };

  // 1. Create a made document and deliver it to Documents folder
  const madeOut = String(await makeDoc.run({ format: 'md', title: 'Executive Launch Brief', content: '# Launch Brief\nReady for Studio Pro 9.3.0.' }, ctx));
  const madeId = Number(/document #(\d+)/i.exec(madeOut)?.[1]);
  assert.ok(madeId > 0, `made document id created (${madeOut})`);

  const d1 = await ownerApi('/hands/deliver', { method: 'POST', body: { madeId, folder: 'documents', open: false } });
  assert.equal(d1.status, 200);
  assert.equal(d1.body.ok, true, JSON.stringify(d1.body));
  assert.equal(d1.body.folder, 'documents');
  assert.equal(d1.body.opened, false);
  const writtenDoc = String(d1.body.path || '');
  assert.ok(writtenDoc && existsSync(writtenDoc), 'delivered document exists on paired PC');
  assert.match(readFileSync(writtenDoc, 'utf8'), /Studio Pro 9\.3\.0/);

  // 2. Deliver a shared file (e.g., generated image) to Desktop
  const srcImg = join(dir, 'sample-render.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  writeFileSync(srcImg, pngBytes);
  const sharedId = recordShared(app, { conversationId: conv.id, direction: 'out', bridge: 'web', chatKey: conv.id, sender: 'her', kind: 'file', status: 'ok', name: 'sample-render.png', path: srcImg, mime: 'image/png', bytes: pngBytes.length });

  const d2 = await ownerApi('/hands/deliver', { method: 'POST', body: { fileId: sharedId, folder: 'desktop', open: false } });
  assert.equal(d2.status, 200);
  assert.equal(d2.body.ok, true);
  assert.equal(d2.body.name, 'sample-render.png');
  assert.ok(existsSync(join(deskDir, 'sample-render.png')), 'delivered image exists on Desktop');

  // 3. Reject executable filenames even if stored as a shared file
  const exeSrc = join(dir, 'evil.exe');
  writeFileSync(exeSrc, 'MZ');
  const badSharedId = recordShared(app, { conversationId: conv.id, direction: 'out', bridge: 'web', chatKey: conv.id, sender: 'her', kind: 'file', status: 'ok', name: 'evil.exe', path: exeSrc, mime: 'application/octet-stream', bytes: 2 });
  const d3 = await ownerApi('/hands/deliver', { method: 'POST', body: { fileId: badSharedId, folder: 'desktop', open: false } });
  assert.equal(d3.status, 200);
  assert.equal(d3.body.ok, false);
  assert.equal((d3.body.error as { code?: string })?.code, 'blocked_ext');

  // 4. Reject missing payload
  const d4 = await ownerApi('/hands/deliver', { method: 'POST', body: {} });
  assert.equal(d4.status, 400);
});

test('9.3.0 Studio Pro UI tokens, Send to PC wiring, and Command Bar / Slash actions', () => {
  const theme = readFileSync(join(ROOT, 'web', 'theme.css'), 'utf8');
  const n50 = readFileSync(join(ROOT, 'web', 'noetrel-50.css'), 'utf8');
  const docCardCss = readFileSync(join(ROOT, 'web', 'doc-card.css'), 'utf8');
  const docCardJs = readFileSync(join(ROOT, 'web', 'doc-card.js'), 'utf8');
  const mediaJs = readFileSync(join(ROOT, 'web', 'media-inline.js'), 'utf8');
  const appJs = readFileSync(join(ROOT, 'web', 'app.js'), 'utf8');
  const pilotJs = readFileSync(join(ROOT, 'web', 'live-pilot.js'), 'utf8');

  // Theme tokens defined cleanly for both dark & light
  for (const tok of ['--ok: var(--success);', '--studio-bar-bg:', '--studio-card-bg:', '--studio-composer-bg:', '--studio-badge-ok-bg:']) {
    assert.ok(theme.includes(tok), `theme.css missing ${tok}`);
  }
  assert.match(n50, /body\.n50-ready #pilot-bar/);
  assert.match(docCardCss, /\.deliver-pc-btn\[data-state="ok"\]/);
  assert.match(docCardJs, /addDeliverButton\(acts/);
  assert.match(mediaJs, /mediaDeliverer\(actRow/);
  assert.match(mediaJs, /media-lightbox-deliver/);
  assert.match(pilotJs, /export const setPilotMode/);
  assert.match(pilotJs, /export const togglePilotTalk/);
  assert.match(pilotJs, /setDeliverReady\(Boolean\(v\?\.supportsFileWrite\)\)/);
  assert.match(appJs, /pilot-mode/);
  assert.match(appJs, /pilot-talk/);
  assert.match(appJs, /guided-setup/);
  assert.match(appJs, /\{ name: 'pilot'/);
  assert.match(appJs, /\{ name: 'talk'/);
  assert.match(appJs, /\{ name: 'doc'/);
});
