import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyNaturalLanguageSetting } from '../src/nl-settings.ts';
import { analyzeChatsForOrganization, applyChatOrganization } from '../src/chat-organizer.ts';
import { buildProactiveTurnPlan, isTaskFocused, validateVisualArtifact } from '../src/proactive-engine.ts';
import { checkPlan, contradictionNote, readsAsRule } from '../src/contradict.ts';
import { intentTurn } from '../src/intent/turn.ts';
import { buildSystemPrompt } from '../src/persona.ts';
import { createImagingTools } from '../src/tools/imaging.ts';
import { makeApp, mockDefaultComfyOffline, tempDir } from './helpers.ts';

test('Noetrel 5.0 — Natural-language settings helper applies safe toggles and rejects unknown prompts', () => {
  let state: Record<string, any> = {
    activeSpace: 'code',
    autoUpdate: { enabled: false },
    updateBackup: true,
    nextAsk: { mode: 'off' },
    discord: { alwaysRespond: false, servers: { g1: { alwaysRespond: false } } },
  };
  const fakeApp: any = {
    settings: {
      get: () => state,
      update: (patch: Record<string, any>) => {
        state = { ...state, ...patch };
      },
    },
    workspaces: {
      list: () => [{ name: 'demo' }],
    },
  };

  const r1 = applyNaturalLanguageSetting(fakeApp, 'Switch to Personal space and turn on auto-update');
  assert.equal(r1.ok, true);
  assert.equal(r1.space, 'personal');
  assert.equal(r1.autoUpdate, true);
  assert.equal(state.activeSpace, 'personal');
  assert.equal(state.autoUpdate.enabled, true);

  const r2 = applyNaturalLanguageSetting(fakeApp, 'Enable Discord Always Respond and turn off pre-update backup');
  assert.equal(r2.ok, true);
  assert.equal(r2.discordAlwaysRespond, true);
  assert.equal(r2.updateBackup, false);
  assert.equal(state.discord.alwaysRespond, true);
  assert.equal(state.discord.servers.g1.alwaysRespond, true);
  assert.equal(state.updateBackup, false);

  const r3 = applyNaturalLanguageSetting(fakeApp, 'Make me a sandwich');
  assert.equal(r3.ok, false);
  assert.equal(r3.applied.length, 0);
});

test('Noetrel 5.0 — Clean search bar (no Ctrl K badges) and 5.0 UI wiring in web/index.html', () => {
  const html = readFileSync(join(process.cwd(), 'web', 'index.html'), 'utf8');
  assert.ok(html.includes('href="/noetrel-50.css"'), 'web/index.html must load /noetrel-50.css');
  assert.ok(!html.includes('<kbd>Ctrl K</kbd>'), 'web/index.html must not embed Ctrl K badges inside search controls');
  const js = readFileSync(join(process.cwd(), 'web', 'noetrel-50.js'), 'utf8');
  assert.ok(js.includes('export function initNoetrel50'));
  assert.ok(js.includes('n50-rail'));
  assert.ok(js.includes('n50-workbench'));
  assert.ok(js.includes('/api/settings/nl-apply'));

  // Regression guard: every relative ES module import in web/noetrel-*.js must resolve to a real file on disk
  for (const mod of ['noetrel-48.js', 'noetrel-49.js', 'noetrel-50.js', 'app.js']) {
    const src = readFileSync(join(process.cwd(), 'web', mod), 'utf8');
    for (const m of src.matchAll(/from\s+['"](\.\/[^'"]+)['"]/g)) {
      const target = join(process.cwd(), 'web', m[1]);
      assert.ok(existsSync(target), `${mod} imports missing module ${m[1]}`);
    }
  }
});

test('Noetrel 5.0.5 — Organize Chats clusters topics into suggested projects, matches existing projects, and safely archives old one-offs', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  const convs: any[] = [
    { id: 'c1', title: 'Homelab Plex transcoding fix', channel: 'web', projectId: null, archivedAt: null, private: false, partner: null, updatedAt: '2026-12-09T12:00:00Z', createdAt: '2026-12-09T12:00:00Z' },
    { id: 'c2', title: 'Kubernetes cluster ingress', channel: 'web', projectId: null, archivedAt: null, private: false, partner: null, updatedAt: '2026-12-09T10:00:00Z', createdAt: '2026-12-09T10:00:00Z' },
    { id: 'c3', title: 'Kubernetes storage volumes', channel: 'web', projectId: null, archivedAt: null, private: false, partner: null, updatedAt: '2026-12-08T10:00:00Z', createdAt: '2026-12-08T10:00:00Z' },
    { id: 'c4', title: 'Random pancake recipe', channel: 'web', projectId: null, archivedAt: null, private: false, partner: null, updatedAt: '2026-11-01T10:00:00Z', createdAt: '2026-11-01T10:00:00Z' },
  ];
  const createdProjects: Array<{ id: number; name: string }> = [{ id: 10, name: 'Homelab', status: 'active', builtin: null } as any];
  const fakeApp: any = {
    now: () => now,
    store: {
      listConversations: () => convs,
      getConversation: (id: string) => convs.find((c) => c.id === id),
      messagesPage: () => ({ messages: [] }),
      updateConversation: (id: string, patch: any) => {
        const c = convs.find((x) => x.id === id);
        if (!c) return undefined;
        if (patch.projectId !== undefined) c.projectId = patch.projectId;
        if (patch.archived) c.archivedAt = now.toISOString();
        return c;
      },
    },
    planner: {
      projects: () => createdProjects,
      projectId: (name: string) => {
        const hit = createdProjects.find((p) => p.name.toLowerCase() === name.toLowerCase());
        if (hit) return hit.id;
        const next = { id: createdProjects.length + 11, name };
        createdProjects.push(next);
        return next.id;
      },
    },
  };

  const plan = analyzeChatsForOrganization(fakeApp, { staleDays: 14 });
  assert.equal(plan.moveToExisting.length, 1);
  assert.equal(plan.moveToExisting[0].projectName, 'Homelab');
  assert.equal(plan.moveToExisting[0].chats[0].id, 'c1');
  assert.equal(plan.suggestedProjects.length, 1);
  assert.equal(plan.suggestedProjects[0].name, 'Kubernetes');
  assert.equal(plan.suggestedProjects[0].chats.length, 2);
  assert.equal(plan.staleOneOffs.length, 1);
  assert.equal(plan.staleOneOffs[0].id, 'c4');

  const applied = applyChatOrganization(fakeApp, {
    createProjects: [{ name: 'Kubernetes', chatIds: ['c2', 'c3'] }],
    moveChats: [{ projectId: 10, chatIds: ['c1'] }],
    archiveIds: ['c4'],
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.createdProjects.length, 1);
  assert.equal(applied.movedChats, 3);
  assert.equal(applied.archivedChats, 1);
  assert.equal(convs.find((c) => c.id === 'c1')?.projectId, 10);
  assert.ok(convs.find((c) => c.id === 'c4')?.archivedAt);
});

test('Noetrel 5.0.6 — Invisible Intelligence pre-warms tools, grounds host info, and validates visual HTML/SVG artifacts', () => {
  const postcard = buildProactiveTurnPlan('design a vintage travel postcard from the computer it lives on with a stamp');
  assert.ok(postcard.intents.includes('visual_design'));
  assert.ok(postcard.intents.includes('system_inspect'));
  assert.equal(postcard.effort, 'creative');
  assert.ok(postcard.prewarmTools.includes('image_make'));
  assert.ok(postcard.prewarmTools.includes('system_info'));
  assert.ok(postcard.notes.some((n) => n.includes('Ambient host info')));
  assert.ok(postcard.notes.some((n) => n.includes('Never output a plain text PDF')));

  const badSvg = validateVisualArtifact('<svg viewBox="0 0 800 500"><rect width="800" height="500"/><text>TODO: add art</text>', '.svg');
  assert.equal(badSvg.ok, false);
  assert.ok(badSvg.issues.length >= 2);

  const goodHtml = validateVisualArtifact('<!doctype html><html><body><svg viewBox="0 0 100 100"><rect width="100" height="100"/></svg></body></html>', '.html');
  assert.equal(goodHtml.ok, true);
});

test('Noetrel 5.0.7 — Anti-drift: unrelated medical/HR facts never hijack image_make or brief tools via fuzzy contradictions', (t) => {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date('2026-12-11T07:00:00Z') });
  t.after(() => {
    app.store.close();
    cleanup();
  });
  const mem = app.memory!;
  mem.add({ kind: 'fact', content: "Alex's January 24, 2026 chest X-ray for chest pain showed no acute abnormality.", evidence: 'No acute abnormality.', conversationId: null, sourceMessageId: null, happenedOn: '2026-11-11' });
  mem.add({ kind: 'fact', content: 'A short leave request (not exceeding one month) must be answered in writing within 5 days; longer requests within 10 days.', evidence: null, conversationId: null, sourceMessageId: null, happenedOn: '2026-11-04' });

  // Descriptive clinical negation is NOT a behavioral rule.
  assert.equal(readsAsRule("Alex's January 24, 2026 chest X-ray for chest pain showed no acute abnormality."), false);

  // Neither image_make nor project_brief_item should ever trigger fuzzy flags from unrelated facts.
  const imgFlags = checkPlan(mem, {
    tool: 'image_make',
    args: { prompt: 'A vintage sepia-toned 4x6 travel postcard showing a brass server dated 2026' },
    callId: 'c1',
    summary: 'Make a picture: A vintage sepia-toned 4x6 travel postcard showing a brass server dated 2026',
    conversationId: 'conv-1',
  });
  assert.deepEqual(imgFlags, []);

  const briefFlags = checkPlan(mem, {
    tool: 'project_brief_item',
    args: { list: 'assumptions', action: 'add', text: 'Assume Alex wants HTML unless they request a PDF answer.' },
    callId: 'c2',
    summary: 'brief assumptions: add',
    conversationId: 'conv-1',
  });
  assert.deepEqual(briefFlags, []);

  // Even if a fuzzy contradiction ever fires on a real decision, its prompt note instructs ignoring unrelated topics.
  const fuzzyNote = contradictionNote(
    {
      source: 'contradiction',
      memoryId: 99,
      kind: 'decision',
      note: 'Always run migrations cleanly.',
      quote: null,
      decidedOn: '2026-11-01',
      rule: 'fuzzy',
      target: ['migrations'],
      words: ['migrations'],
      clear: false,
      matched: 'migrations',
      tool: 'shell',
      callId: 'c3',
      summary: '$ migrate',
      why: ['words "migrations"'],
      sure: 'low',
      bracket: '[why: words "migrations"; sure: low]',
      policyId: 'p1',
      act: 'flag',
      severity: 'low',
      title: 'May go against a note',
      advice: 'She mentions it; nothing was stopped.',
      status: 'flagged',
      at: '2026-12-11T07:00:00Z',
    },
    'Alex',
  );
  assert.match(fuzzyNote, /ignore it completely and stay focused on Alex's request/i);
});

test('Noetrel 5.0.7 — Proactive continuity, empty-brief restate bypass, persona anti-drift, and image_make OpenAI fallback', async (t) => {
  mockDefaultComfyOffline(t);
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date('2026-12-11T07:00:00Z') });
  t.after(() => {
    app.store.close();
    cleanup();
  });

  // 1. Short follow-up inherits visual_design + system_inspect from previous user turn, and "high res image" triggers visual_design directly.
  const followUp = buildProactiveTurnPlan('Yes, go ahead.', {
    recentUserText: 'design a vintage travel postcard from the computer it lives on',
  });
  assert.ok(followUp.intents.includes('visual_design'));
  assert.ok(followUp.intents.includes('system_inspect'));
  assert.equal(isTaskFocused(followUp), true);

  const hiRes = buildProactiveTurnPlan('Can you create a high res image');
  assert.ok(hiRes.intents.includes('visual_design'));
  assert.ok(hiRes.prewarmTools.includes('image_make'));

  const casual = buildProactiveTurnPlan('Hey, how was your morning?');
  assert.equal(isTaskFocused(casual), false);

  // 2. Empty-brief project folder ("Chat Only") must NOT hold back tools behind a restate wall.
  const pid = app.planner!.projectId('Chat Only')!;
  const conv = app.store.createConversation({ title: 'Postcard', projectId: pid });
  const turn = intentTurn(
    app,
    conv,
    {},
    'design a vintage travel postcard from the computer or server it lives on, with a postage stamp, a postmark for the machine, and a 2-line wish you were here note from inside it',
  )!;
  assert.equal(turn.restate, false);

  // 3. Persona system prompt includes the strict relevance & anti-drift instruction.
  const sys = buildSystemPrompt(app.persona, { now: new Date('2026-12-11T07:00:00Z'), ownerName: 'Alex', memories: '- [2026-11-01] Some old note' });
  assert.match(sys, /Stay 100% locked onto what Alex actually asked right now/);

  // 4. image_make with engine: "openai" and no OpenAI key falls back cleanly without throwing "No OpenAI key".
  const tools = createImagingTools(() => app as never);
  const imgTool = tools.find((x) => x.spec.name === 'image_make')!;
  const out = await imgTool.run(
    { prompt: 'A vintage sepia travel postcard from a Linux server', engine: 'openai' },
    { signal: new AbortController().signal, workspaceDir: '' } as never,
  );
  assert.match(out, /HTML\+SVG visual via make_document/i);
});
