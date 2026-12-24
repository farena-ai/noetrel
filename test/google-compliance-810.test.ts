// 8.1.0: Google Gemini subscription (official @google/gemini-cli + AI Studio preset + optional
// approved Google AI Ultra 3P partner OAuth) and Google Workspace AI Tools Addendum compliance
// (February 1, 2027 mandate: official Workspace MCP servers, AI-powered agent OAuth client,
// dual-mode transition, hard <= 30-day retention cap, and full purge on disconnect).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { OwnerAuth } from '../src/auth.ts';
import { DataRights } from '../src/data-rights.ts';
import { runDoctor } from '../src/doctor.ts';
import { GOOGLE_TOKEN_VAULT, GoogleAccount } from '../src/google.ts';
import { setupSteps } from '../src/google-setup.ts';
import {
  cleanGoogleWorkspaceSettings,
  GOOGLE_WORKSPACE_DEADLINE,
  GOOGLE_WORKSPACE_MCP_SERVERS,
  GOOGLE_WORKSPACE_RETENTION_DAYS,
  googleWorkspaceComplianceStatus,
  isGoogleWorkspaceMcpServer,
  provisionGoogleWorkspaceMcp,
  purgeGoogleTechnicalInfo,
} from '../src/google-workspace-mcp.ts';
import { INBOX } from '../src/inbox/helper.ts';
import { MCP_CATALOG } from '../src/mcp-catalog.ts';
import { CliAgentProvider, ensureGeminiBridge, GEMINI_FALLBACK } from '../src/providers/cli-agent.ts';
import { createProvider, PROVIDER_PRESETS } from '../src/providers/registry.ts';
import { BLIND_KINDS, SUBSCRIPTION_KINDS } from '../src/providers/types.ts';
import { runSafetyCheck } from '../src/safety-check.ts';
import { createSaraServer } from '../src/server.ts';
import { GEMINI_ULTRA_INFERENCE_SCOPE, Subscriptions } from '../src/subscriptions/index.ts';
import { McpManager } from '../src/tools/mcp.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';

const NOW = new Date('2026-12-23T18:00:00Z');

test('8.1.0 Gemini presets & provider kind: gemini-sub and google-ai-studio are registered cleanly', () => {
  assert.ok(SUBSCRIPTION_KINDS.includes('gemini-cli'));
  assert.ok(BLIND_KINDS.includes('gemini-cli'));
  const studio = PROVIDER_PRESETS.find((p) => p.id === 'google-ai-studio');
  const sub = PROVIDER_PRESETS.find((p) => p.id === 'gemini-sub');
  assert.ok(studio && studio.kind === 'openai-compatible' && studio.baseUrl.includes('generativelanguage.googleapis.com'));
  assert.ok(sub && sub.kind === 'gemini-cli' && sub.needsKey === false);
});

test('8.1.0 Gemini CLI provider streams official stream-json output and isolates built-in tools behind Sara MCP bridge', async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const home = join(dir, 'home');
  mkdirSync(join(home, '.gemini'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'oauth_creds.json'), JSON.stringify({ access_token: 'tok' }));

  // Fake official `@google/gemini-cli` script speaking `--output-format stream-json`
  const fakeBin = join(dir, 'fake-gemini.mjs');
  writeFileSync(
    fakeBin,
    `import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const outFmt = args[args.indexOf('--output-format') + 1];
const model = args[args.indexOf('--model') + 1];
const sys = process.env.GEMINI_SYSTEM_MD ? readFileSync(process.env.GEMINI_SYSTEM_MD, 'utf8') : '';
if (outFmt !== 'stream-json') { console.error('expected stream-json'); process.exit(2); }
console.log(JSON.stringify({ type: 'init', session_id: 's1', model }));
console.log(JSON.stringify({ type: 'message', role: 'assistant', content: 'Hello from ' + model + ' (sys:' + sys.slice(0, 12) + ')' }));
console.log(JSON.stringify({ type: 'result', status: 'success', stats: { input_tokens: 15, output_tokens: 10, total_tokens: 25, duration_ms: 42 } }));
`,
  );

  const preset = PROVIDER_PRESETS.find((p) => p.id === 'gemini-sub')!;
  const p = new CliAgentProvider(preset, {
    kind: 'gemini',
    bin: process.execPath,
    binArgs: [fakeBin],
    home,
    tmpDir: join(dir, 'tmp'),
    env: () => ({}),
    tools: true,
  });

  const models = await p.listModels();
  assert.deepEqual(models, GEMINI_FALLBACK);

  let text = '';
  for await (const ev of p.stream({
    model: 'gemini-2.5-pro',
    messages: [
      { role: 'system', content: 'You are Sara.' },
      { role: 'user', content: 'Say hi' },
    ],
    tools: [{ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }],
  })) {
    if (ev.type === 'text') text += ev.text;
  }
  assert.match(text, /Hello from gemini-2\.5-pro \(sys:You are Sara/);

  // Verify `.gemini/settings.json` excludes built-in shell/fs tools and registers only Sara's MCP bridge
  const settings = JSON.parse(readFileSync(join(home, '.gemini', 'settings.json'), 'utf8')) as {
    tools: { exclude: string[] };
    mcpServers: Record<string, unknown>;
  };
  assert.ok(settings.tools.exclude.includes('run_shell_command'));
  assert.ok(settings.tools.exclude.includes('write_file'));
  assert.deepEqual(Object.keys(settings.mcpServers), ['sara']);

  // Calling ensureGeminiBridge without a command strips any leftover MCP servers
  ensureGeminiBridge(home);
  const stripped = JSON.parse(readFileSync(join(home, '.gemini', 'settings.json'), 'utf8')) as { mcpServers: Record<string, unknown> };
  assert.deepEqual(stripped.mcpServers, {});
});

test('8.1.0 Gemini Subscriptions: CLI OAuth login & Google AI Ultra 3P partner inference-only OAuth PKCE flow', async (t) => {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: NOW });
  t.after(() => {
    app.store.close();
    cleanup();
  });

  // Fake Gemini CLI interactive login
  const fakeLogin = join(dir, 'fake-gemini-login.mjs');
  writeFileSync(
    fakeLogin,
    `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
console.log('Open this URL to sign in:\\nhttps://accounts.google.com/o/oauth2/v2/auth?client_id=test&scope=openid');
console.log('Enter the authorization code:');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (line.trim() === 'GOODCODE') {
    mkdirSync(join(process.env.HOME, '.gemini'), { recursive: true });
    writeFileSync(join(process.env.HOME, '.gemini', 'oauth_creds.json'), JSON.stringify({ access_token: 'cli-tok' }));
    console.log('Signed in!');
    process.exit(0);
  } else {
    console.error('OAuth error: invalid_grant');
    process.exit(1);
  }
});
`,
  );

  let revokedTokens: string[] = [];
  const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = String(input);
    if (u.includes('oauth2.googleapis.com/token')) {
      const body = String(init?.body ?? '');
      assert.match(body, /code=ULTRA-CODE/);
      assert.match(body, /code_verifier=/);
      const idPayload = Buffer.from(JSON.stringify({ email: 'frank@gmail.com' })).toString('base64url');
      return new Response(
        JSON.stringify({
          access_token: 'ultra-access-123',
          refresh_token: 'ultra-refresh-456',
          expires_in: 3600,
          scope: `${GEMINI_ULTRA_INFERENCE_SCOPE} openid email`,
          id_token: `hdr.${idPayload}.sig`,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.includes('oauth2.googleapis.com/revoke')) {
      revokedTokens.push(u);
      return new Response('', { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const subs = new Subscriptions(app.vault, dir, {
    pty: false,
    fetch: fakeFetch,
    bins: { gemini: { bin: process.execPath, args: [fakeLogin] } },
  });

  // 1. CLI OAuth login
  assert.equal(subs.geminiStatus().signedIn, false);
  const login = await subs.startGeminiLogin();
  assert.match(login.url, /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth/);
  const afterCli = await subs.finishGeminiLogin('GOODCODE');
  assert.equal(afterCli.signedIn, true);
  assert.equal(afterCli.mode, 'cli');
  assert.ok(existsSync(join(dir, 'agents', 'gemini', '.gemini', 'oauth_creds.json')));

  // 2. Approved Google AI Ultra 3P partner OAuth client (inference-only scope, never spoofed)
  assert.throws(() => subs.setGeminiUltraClient('not-a-google-id'), /apps\.googleusercontent\.com/);
  const st1 = subs.setGeminiUltraClient('12345-partner.apps.googleusercontent.com', 'GOCSPX-partnersecret');
  assert.equal(st1.ultraConfigured, true);
  const started = subs.startGeminiUltraOAuth('https://noetrel.example/api/subscriptions/gemini/ultra/callback');
  assert.match(started.url, /cloudcode\.agent\.inference/);
  assert.match(started.url, /code_challenge_method=S256/);
  assert.equal(subs.hasGeminiUltraPending(started.state), true);

  const afterUltra = await subs.finishGeminiUltraOAuth('ULTRA-CODE', started.state);
  assert.equal(afterUltra.signedIn, true);
  assert.equal(afterUltra.mode, 'ultra-oauth');
  assert.equal(afterUltra.ultraEmail, 'frank@gmail.com');
  assert.equal(subs.agent('gemini').env().GOOGLE_OAUTH_ACCESS_TOKEN, 'ultra-access-123');

  // Adapter creation works
  const adapter = createProvider(PROVIDER_PRESETS.find((p) => p.id === 'gemini-sub')!, undefined, subs);
  assert.equal(adapter.config.kind, 'gemini-cli');

  // Logout revokes Ultra token and removes CLI creds
  const loggedOut = await subs.geminiLogout();
  assert.equal(loggedOut.signedIn, false);
  assert.equal(loggedOut.ultraConfigured, true);
  assert.equal(revokedTokens.length, 1);
  assert.equal(existsSync(join(dir, 'agents', 'gemini', '.gemini', 'oauth_creds.json')), false);
});

test('8.1.0 Google Workspace MCP Feb 1, 2027 compliance: endpoints, dual-mode, 30-day retention cap, and purge-on-disconnect', async (t) => {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: NOW });
  app.settings.update({ disclosureAcceptedAt: NOW.toISOString() });
  const google = new GoogleAccount(app.vault, { now: () => NOW.getTime() });
  app.google = google;
  const mcp = new McpManager(app.tools, {
    dataDir: dir,
    sandbox: app.sandbox,
    secrets: () => ({}),
  });
  app.mcp = mcp;
  const auth = new OwnerAuth(dir, () => NOW);
  const srv = createSaraServer({ app, auth, webDir: join(ROOT, 'web') });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const tok = auth.newToken!;
  const hdrs = { authorization: `Bearer ${tok}`, origin: base, 'content-type': 'application/json' };
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}${path}`, { method, headers: hdrs, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  };
  t.after(async () => {
    mcp.stopAll();
    await new Promise<void>((r) => srv.close(() => r()));
    app.store.close();
    cleanup();
  });

  // 1. Official endpoints & catalog entries
  assert.equal(GOOGLE_WORKSPACE_DEADLINE, '2027-02-01');
  assert.equal(GOOGLE_WORKSPACE_RETENTION_DAYS, 30);
  assert.equal(INBOX.keepDays, 30);
  assert.deepEqual(
    GOOGLE_WORKSPACE_MCP_SERVERS.map((s) => s.url),
    [
      'https://gmailmcp.googleapis.com/mcp/v1',
      'https://calendarmcp.googleapis.com/mcp/v1',
      'https://drivemcp.googleapis.com/mcp/v1',
    ],
  );
  for (const id of ['google-gmail', 'google-calendar', 'google-drive']) {
    assert.ok(MCP_CATALOG.some((c) => c.id === id && c.runner === 'remote'), `${id} in MCP_CATALOG`);
    assert.equal(isGoogleWorkspaceMcpServer(id), true);
  }

  // 2. Setup playbook includes MCP APIs, AI-powered agent checkbox, and both callback URIs
  const steps = setupSteps('https://sara.example/api/google/callback');
  assert.equal(steps.length, 6);
  assert.match(steps.find((s) => s.id === 'apis')!.how, /gmailmcp\.googleapis\.com/);
  assert.match(steps.find((s) => s.id === 'client')!.how, /Use this client for an AI-powered agent/);
  assert.match(steps.find((s) => s.id === 'client')!.how, /\/api\/mcp-oauth\/callback/);

  // 3. Retention clamping: cannot exceed 30 days
  assert.equal(cleanGoogleWorkspaceSettings({ retentionDays: 90 }).retentionDays, 30);
  assert.equal(cleanGoogleWorkspaceSettings({ retentionDays: 14 }).retentionDays, 14);
  assert.equal(cleanGoogleWorkspaceSettings(undefined, false).mode, 'mcp');
  assert.equal(cleanGoogleWorkspaceSettings(undefined, true).mode, 'legacy');

  // 4. Provisioning preserves existing non-Google MCP servers
  app.settings.update({
    mcpServers: [{ name: 'my-local', enabled: true, transport: 'stdio', command: 'node', args: ['x.js'] }],
  });
  const prov = provisionGoogleWorkspaceMcp(app, { services: ['gmail', 'calendar', 'drive'], agentClientConfirmed: true });
  assert.equal(prov.provisioned.length, 3);
  const names = (app.settings.get().mcpServers ?? []).map((m) => m.name);
  assert.ok(names.includes('my-local'), 'existing MCP server preserved');
  assert.ok(names.includes('google-gmail') && names.includes('google-calendar') && names.includes('google-drive'));

  // 5. HTTP endpoints: GET /api/google, PUT /api/google/workspace, POST /api/google/workspace/purge
  const g1 = await api('GET', '/api/google');
  assert.equal(g1.status, 200);
  const wc = g1.json.workspaceCompliance as { mode: string; retentionDays: number; agentClientConfirmed: boolean; noModelTraining: boolean; servers: { id: string; configured: boolean }[] };
  assert.equal(wc.mode, 'mcp');
  assert.equal(wc.retentionDays, 30);
  assert.equal(wc.agentClientConfirmed, true);
  assert.equal(wc.noModelTraining, true);
  assert.equal(wc.servers.filter((s) => s.configured).length, 3);
  assert.match(String(g1.json.mcpRedirect), /\/api\/mcp-oauth\/callback$/);

  const g2 = await api('PUT', '/api/google/workspace', { mode: 'legacy', retentionDays: 365 });
  assert.equal(g2.status, 200);
  const wc2 = g2.json.workspaceCompliance as { mode: string; retentionDays: number };
  assert.equal(wc2.mode, 'legacy');
  assert.equal(wc2.retentionDays, 30, 'hard capped at 30 days');

  // 6. 30-day retention sweep & full purge on disconnect
  const db = app.store.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_items (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS inbox_cursors (account TEXT PRIMARY KEY, cursor TEXT);
    CREATE TABLE IF NOT EXISTS gmail_undo (id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, origin TEXT, content TEXT NOT NULL, happened_on TEXT NOT NULL, evidence TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  `);
  const oldIso = new Date(NOW.getTime() - 45 * 86_400_000).toISOString();
  const freshIso = new Date(NOW.getTime() - 5 * 86_400_000).toISOString();
  db.prepare('INSERT INTO inbox_items (account, created_at) VALUES (?, ?)').run('google', oldIso);
  db.prepare('INSERT INTO inbox_items (account, created_at) VALUES (?, ?)').run('google', freshIso);
  db.prepare('INSERT INTO inbox_items (account, created_at) VALUES (?, ?)').run('outlook:1', oldIso);
  db.prepare('INSERT INTO inbox_cursors (account, cursor) VALUES (?, ?)').run('google', 'c1');
  db.prepare('INSERT INTO inbox_cursors (account, cursor) VALUES (?, ?)').run('outlook:1', 'c2');
  db.prepare('INSERT INTO gmail_undo (id, created_at) VALUES (?, ?)').run('g_old', oldIso);
  db.prepare('INSERT INTO gmail_undo (id, created_at) VALUES (?, ?)').run('g_fresh', freshIso);
  db.prepare("INSERT INTO memories (kind, origin, content, happened_on, evidence, created_at, updated_at) VALUES ('fact', 'derived', 'Old Gmail note', '2026-10-01', '[google-workspace] gmail_read', ?, ?)").run(oldIso, oldIso);
  db.prepare("INSERT INTO memories (kind, origin, content, happened_on, evidence, created_at, updated_at) VALUES ('fact', 'derived', 'Fresh Gmail note', '2026-12-18', '[google-workspace] gmail_read', ?, ?)").run(freshIso, freshIso);
  db.prepare("INSERT INTO memories (kind, origin, content, happened_on, evidence, created_at, updated_at) VALUES ('fact', 'owner', 'User chat fact', '2026-10-01', 'I love coffee', ?, ?)").run(oldIso, oldIso);

  // Expired sweep removes ONLY Google records older than 30 days
  const exp = purgeGoogleTechnicalInfo(db, { mode: 'expired', retentionDays: 30, now: NOW });
  assert.equal(exp.inboxItems, 1);
  assert.equal(exp.gmailUndo, 1);
  assert.equal(exp.memories, 1);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM inbox_items WHERE account = ?').get('outlook:1') as { n: number }).n, 1, 'Outlook untouched');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM inbox_items WHERE account = ?').get('google') as { n: number }).n, 1, 'fresh Google item kept within 30d');

  // Disconnect (`DELETE /api/google`) purges ALL remaining derived Google records while keeping Outlook & owner memories intact
  const disc = await api('DELETE', '/api/google');
  assert.equal(disc.status, 200);
  const purged = disc.json.purged as { total: number };
  assert.ok(purged.total >= 4);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM inbox_items WHERE account = ?').get('google') as { n: number }).n, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM inbox_cursors WHERE account = ?').get('google') as { n: number }).n, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM gmail_undo').get() as { n: number }).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM memories WHERE evidence LIKE '%[google-workspace]%'").get() as { n: number }).n, 0);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM inbox_items WHERE account = ?').get('outlook:1') as { n: number }).n, 1, 'Outlook still untouched');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM memories WHERE content = 'User chat fact'").get() as { n: number }).n, 1, 'Owner memory still untouched');
  assert.ok(googleWorkspaceComplianceStatus(app, NOW).lastPurgedAt);
});

test('8.1.0 Polish: hourly DataRights 30-day sweep, Doctor checks, Guided Setup card, selfMode & SW v87', async (t) => {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: NOW });
  t.after(() => {
    app.store.close();
    cleanup();
  });

  // 1. DataRights.runRetention sweeps expired Google Technical Information even when general retention is off (0)
  const db = app.store.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_items (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, origin TEXT, content TEXT NOT NULL, happened_on TEXT NOT NULL, evidence TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  `);
  const oldIso = new Date(NOW.getTime() - 45 * 86_400_000).toISOString();
  const freshIso = new Date(NOW.getTime() - 5 * 86_400_000).toISOString();
  db.prepare('INSERT INTO inbox_items (account, created_at) VALUES (?, ?)').run('google', oldIso);
  db.prepare('INSERT INTO inbox_items (account, created_at) VALUES (?, ?)').run('google', freshIso);
  db.prepare("INSERT INTO memories (kind, origin, content, happened_on, evidence, created_at, updated_at) VALUES ('fact', 'derived', 'Expired Drive fact', '2026-10-01', '[google-workspace] drive', ?, ?)").run(oldIso, oldIso);
  const rights = new DataRights(dir, undefined, () => NOW);
  const swept = rights.runRetention([{ person: 'owner', name: 'Owner', dir, apps: () => [app] }]);
  assert.equal(swept.inbox, 1);
  assert.equal(swept.memories, 1);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM inbox_items WHERE account = ?').get('google') as { n: number }).n, 1);

  // 2. Doctor surfaces Gemini CLI and Google Workspace compliance (legacy warn -> mcp unconfirmed warn -> mcp ready ok)
  app.vault.set(GOOGLE_TOKEN_VAULT, JSON.stringify({ access_token: 'x', refresh_token: 'y', expires_at: NOW.getTime() + 3600_000 }));
  const fakeSubs = { installed: (k: string) => k === 'gemini' } as unknown as Subscriptions;
  const dLegacy = await runDoctor({ dataDir: dir, settings: app.settings, vault: app.vault, subscriptions: fakeSubs, now: NOW });
  assert.ok(dLegacy.some((c) => c.name === 'Gemini CLI (optional)' && c.status === 'ok'));
  assert.ok(dLegacy.some((c) => c.name === 'Google Workspace' && c.status === 'warn' && /Feb 1, 2027/.test(c.detail)));

  provisionGoogleWorkspaceMcp(app, { services: ['gmail'], selfMode: true, agentClientConfirmed: false });
  const gmailMcp = (app.settings.get().mcpServers ?? []).find((m) => m.name === 'google-gmail');
  assert.equal(gmailMcp?.url, 'https://gmailmcp.googleapis.com/mcp/v1self');
  const dUnconfirmed = await runDoctor({ dataDir: dir, settings: app.settings, vault: app.vault, subscriptions: fakeSubs, now: NOW });
  assert.ok(dUnconfirmed.some((c) => c.name === 'Google Workspace' && c.status === 'warn' && /AI-powered agent/.test(c.detail)));

  app.settings.update({ googleWorkspace: { ...app.settings.get().googleWorkspace, agentClientConfirmed: true } });
  const dOk = await runDoctor({ dataDir: dir, settings: app.settings, vault: app.vault, subscriptions: fakeSubs, now: NOW });
  assert.ok(dOk.some((c) => c.name === 'Google Workspace' && c.status === 'ok' && /30-day retention cap/.test(c.detail)));

  // 2b. Safety check-up mirrors Google Workspace compliance (green when compliant, amber when unconfirmed)
  const scOk = await runSafetyCheck({ app, dataDir: dir, platform: 'linux', env: {}, now: () => NOW }, 'page', { log: false });
  assert.equal(scOk.checks.find((c) => c.id === 'google-workspace')?.status, 'green');
  app.settings.update({ googleWorkspace: { ...app.settings.get().googleWorkspace, agentClientConfirmed: false } });
  const scWarn = await runSafetyCheck({ app, dataDir: dir, platform: 'linux', env: {}, now: () => NOW }, 'page', { log: false });
  assert.equal(scWarn.checks.find((c) => c.id === 'google-workspace')?.status, 'amber');

  // 3. Guided Setup Hub includes google-workspace and SW bumped to v87+
  const sw = readFileSync(join(ROOT, 'web', 'sw.js'), 'utf8');
  assert.match(sw, /caches\.open\('sara-shell-v(?:8[7-9]|9\d|\d{3,})'\)/);
  assert.match(sw, /k !== 'sara-shell-v(?:8[7-9]|9\d|\d{3,})'/);
  const guided = readFileSync(join(ROOT, 'web', 'guided-setups.js'), 'utf8');
  assert.match(guided, /id:\s*'google-workspace'/);
});
