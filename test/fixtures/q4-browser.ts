import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { OwnerAuth } from '../../src/auth.ts';
import { SandboxGate, sandboxGateSettings } from '../../src/sandbox-run.ts';
import { FindingStore } from '../../src/security/findings.ts';
import { MediaStudio } from '../../src/media-studio.ts';
import { OsvClient } from '../../src/security/advisories.ts';
import { SecurityPass } from '../../src/security/pass.ts';
import { ThreatPass } from '../../src/security/threats.ts';
import { RedTeam } from '../../src/redteam.ts';
import { DiscordBridge } from '../../src/bridges/discord.ts';
import { TelegramBridge } from '../../src/bridges/telegram.ts';
import { createSaraServer } from '../../src/server.ts';
import { deliveryFor } from '../../src/delivery.ts';
import { LibraryStore } from '../../src/library/store.ts';
import { LookBuilder } from '../../src/look.ts';
import { TeamManager } from '../../src/team.ts';
import { createCodingTools } from '../../src/tools/coding.ts';
import { JobManager } from '../../src/jobs.ts';
import { saveTurnCheckpoint } from '../../src/turn-checkpoints.ts';
import { JobRecoveryStore } from '../../src/job-recovery.ts';
import { makeApp, ROOT, tempDir } from '../helpers.ts';

/** An isolated actual application; never accepts a data path or a remote origin. */
export async function startBrowserFixture() {
  const temp = tempDir();
  const clock = { now: new Date() };
  let app: ReturnType<typeof makeApp>;
  try { app = makeApp(temp.dir, clock); }
  catch (error) { temp.cleanup(); throw error; }
  let server: ReturnType<typeof createSaraServer> | undefined;
  let closed = false;
  const unexpectedOutbound: string[] = [];
  const realFetch = globalThis.fetch;
  let codingReply = false;
  async function close() {
    if (closed) return;
    closed = true;
    const outcomes = await Promise.allSettled([
      Promise.resolve().then(async () => {
        if (!server) return;
        server.closeAllConnections();
        if (server.listening) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
      }),
      Promise.resolve().then(() => app.store.close()),
      Promise.resolve().then(() => { globalThis.fetch = realFetch; }),
    ]);
    // Temp cleanup follows store closure even when another teardown step failed.
    try { temp.cleanup(); } catch (error) { outcomes.push({ status: 'rejected', reason: error }); }
    const errors = outcomes.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Browser fixture cleanup failed');
  }
  try {
  // Fresh setup and the release panel make discovery checks. Answer those known probes without sockets.
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (['127.0.0.1', 'host.docker.internal'].includes(url.hostname) && url.port === '11434') {
      if (url.pathname === '/api/tags') return Response.json({ models: [] });
      if (url.pathname === '/api/version') return new Response(null, { status: 503 });
    }
    if (url.origin === 'http://127.0.0.1:8188' && url.pathname === '/system_stats') return new Response(null, { status: 503 });
    if (url.href === 'https://github.com/farena-ai/sara/releases/latest/download/update-notice.json' || url.href === 'https://api.github.com/repos/farena-ai/sara/releases/latest') {
      return new Response(null, { status: 404 });
    }
    if (codingReply && url.href === 'http://127.0.0.1:11434/api/show') return Response.json({ capabilities: [] });
    unexpectedOutbound.push(`blocked-unexpected-fetch (${url.hostname})`);
    throw new Error('Browser fixture permits no outbound provider or service requests');
  };
  app.settings.update({ usePath: 'coding', persona: { innerLife: false, typing: 'instant' }, proactive: { enabled: false }, providers: [] });
  const conv = app.store.createConversation({ mode: 'coding', workspace: 'fixture', title: 'Synthetic browser recovery' });
  app.look = new LookBuilder({ dataDir: temp.dir, key: async () => undefined });
  app.team = new TeamManager(app, app.store.db);
  app.jobs = new JobManager(app, app.store.db);
  for (const tool of createCodingTools(app)) app.tools.add(tool);
  const now = clock.now.toISOString();
  const jobId = Number(app.store.db.prepare("INSERT INTO jobs(conversation_id,workspace,label,kind,status,started_at,tail) VALUES(?,?,?,'command','interrupted',?,?)").run(conv.id, 'fixture', 'Synthetic interrupted command', now, 'Synthetic checkpoint').lastInsertRowid);
  new JobRecoveryStore(app, app.store.db).save(jobId, { conversationId: conv.id, workspace: 'fixture', label: 'Fixture command', command: 'echo fixture', timeoutMs: 120000, recoveryIntent: { kind: 'command', command: 'echo Synthetic reviewed draft' } });
  const deliveries = deliveryFor(app);
  const unknown = deliveries.enqueue({ bridge: 'telegram', operation: 'sendMessage', destination: 'synthetic', logicalKey: 'q4-browser-unknown', review: { text: 'Synthetic delivery review' } }).id;
  deliveries.attempt(unknown);
  // Construction after an interrupted attempt marks uncertainty without sending.
  deliveries.recoverInterrupted();
  const ack = deliveries.enqueue({ bridge: 'discord', operation: 'sendMessage', destination: 'synthetic', logicalKey: 'q4-browser-archive' }).id;
  deliveries.attempt(ack); deliveries.acknowledge(ack, ['9001']);
  app.store.db.prepare('UPDATE deliveries SET updated_at=? WHERE id=?').run('2025-01-01T00:00:00.000Z', ack);
  const auth = new OwnerAuth(temp.dir);
  const token = auth.newToken!;
  server = createSaraServer({ app, auth, webDir: join(ROOT, 'web') });
  await new Promise<void>((resolve, reject) => {
    const failed = (error: Error) => reject(error);
    server!.once('error', failed);
    server!.listen(0, '127.0.0.1', () => {
      server!.off('error', failed);
      resolve();
    });
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin, token, conversationId: conv.id, unknown, archiveId: ack, unexpectedOutbound,
    providerRequests: () => app.requests.length,
    prepareCoding() {
      const cwd = join(temp.dir, 'workspaces', 'fixture');
      mkdirSync(join(cwd, 'src'), { recursive: true });
      const git = (...args: string[]) => execFileSync('git', args, { cwd, windowsHide: true });
      git('init', '--quiet', '-b', 'feature');
      const file = join(cwd, 'src', 'example.ts');
      writeFileSync(file, 'one\noriginal\n');
      git('-c', 'core.autocrlf=false', 'add', '--', 'src/example.ts');
      writeFileSync(file, 'one\nupdated\n');
    },
    interruptCodingReply(step = 1) {
      const userMessageId = app.store.messages(conv.id).filter(m => m.role === 'user').at(-1)?.id;
      saveTurnCheckpoint(app.store.db, {
        conversationId: conv.id, step, maxSteps: 10, receiptsCount: 1, lastTool: 'read_file',
        summary: JSON.stringify({ userMessageId, workspace: 'fixture', worktreeId: null }),
      });
      app.script.push([{type:'text',text:'Synthetic resumed response.'}]);
    },
    enableMediaSettings() {
      app.media = new MediaStudio(app, app.store.db);
      app.media.setPrefs({ checkpoint: 'offline.safetensors', videoWorkflow: 'offline.json', seconds: 3 });
    },
    enableProjectSettings() {
      app.sandboxGate = new SandboxGate(join(temp.dir, 'sandbox-runs'), app.sandbox,
        () => sandboxGateSettings(app.settings.get()), () => ({ driver: 'copy', isolated: false, label: 'Fixture' }));
      app.findings = new FindingStore(app.store.db, app.now);
      app.security = new SecurityPass(app, app.findings, new OsvClient(app.store.db, { baseUrl: origin }));
      app.threats = new ThreatPass(app, app.findings);
      app.redteam = new RedTeam(app, app.findings, app.store.db);
    },
    attachOfflineBridges() {
      app.bridges = {
        telegram: new TelegramBridge(app, { apiBase: origin }),
        discord: new DiscordBridge(app, { api: origin, gateway: origin.replace('http:', 'ws:') }),
      };
    },
    imageFixture() {
      const chat=app.store.createConversation({mode:'chat',title:'Image lab'});
      return {app,chat};
    },
    enableLibrary() {
      app.library = new LibraryStore(app.store.db, temp.dir, () => clock.now);
    },
    completeSetup() {
      app.settings.update({ setupDone: true, usePath: 'both' });
    },
    enableStudio() {
      app.settings.update({
        persona: { innerLife: true, typing: 'instant' },
        providers: [{ id: 'studio', label: 'Synthetic', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', defaultModel: 'fixture' }],
        defaultProviderId: 'studio', defaultModel: 'fixture',
      });
      app.script.push([{ type: 'text', text: 'Old sample.' }], [{ type: 'text', text: 'New sample.' }]);
    },
    enableCodingReply() {
      codingReply = true;
      app.settings.update({
        providers: [{ id: 'synthetic', label: 'Synthetic', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', local: true, defaultModel: 'fake-small' }],
        defaultProviderId: 'synthetic', defaultModel: 'fake-small',
      });
      app.script.push([{type:'text',text:'Synthetic coding response.'}]);
    },
    close,
  };
  } catch (error) {
    try { await close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Browser fixture startup and cleanup failed'); }
    throw error;
  }
}
