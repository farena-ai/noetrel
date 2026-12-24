// Noetrel 8.3.0: end-to-end verification of all 7 flagship native Power Plugins.
// Each plugin is staged through the real PluginManager candidate gate, approved with explicit trust,
// verified installed Off by default, enabled on 'main', exercised over the real child-process JSON
// channel (including persistent local KV state and structured cards), and cleanly disabled.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { PluginManager } from '../src/plugins/manager.ts';
import { makeApp, tempDir } from './helpers.ts';

const POWER_PLUGINS = [
  { id: 'deep-research-workbench', tool: 'deep_research_workbench__research' },
  { id: 'trace-observability', tool: 'trace_observability__trace' },
  { id: 'diagram-studio', tool: 'diagram_studio__diagram' },
  { id: 'workspace-hygiene', tool: 'workspace_hygiene__hygiene' },
  { id: 'meeting-action-extractor', tool: 'meeting_action_extractor__actions' },
  { id: 'social-content-publisher', tool: 'social_content_publisher__compose' },
  { id: 'subscription-drift-radar', tool: 'subscription_drift_radar__radar' },
] as const;

async function rig(t: TestContext) {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date('2026-12-24T12:00:00Z') });
  app.companionId = 'main';
  const pm = new PluginManager({
    db: app.store.db,
    dataDir: dir,
    vault: app.vault,
    sandbox: app.sandbox,
    scrub: (s) => s,
    fence: 'node-only',
    now: app.now,
  });
  app.pluginManager = pm;
  pm.attach('main', app);
  t.after(async () => {
    await pm.stopAll();
    app.store.close();
    cleanup();
  });
  return { pm, app };
}

async function installAndEnable(pm: PluginManager, app: ReturnType<typeof makeApp>, id: string, toolName: string) {
  const review = pm.stageCandidate(id);
  assert.equal(review.manifest.id, id);
  assert.equal(review.manifest.version, '1.0.0');
  assert.deepEqual(review.manifest.permissions.network, []);
  await pm.approve(review.id, { trust: true });
  assert.equal(pm.enabledFor(id, 'main'), false, `${id} must install Off by default`);
  await pm.setEnabled(id, 'main', true);
  // Wait briefly for the real child process ready handshake to register the tool.
  const deadline = Date.now() + 8_000;
  let tool = app.tools.get(toolName);
  while (!tool && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40));
    tool = app.tools.get(toolName);
  }
  assert.ok(tool, `expected tool ${toolName} to register after enabling ${id}`);
  return tool;
}

async function execTool(app: ReturnType<typeof makeApp>, toolName: string, args: Record<string, unknown>) {
  const tool = app.tools.get(toolName);
  assert.ok(tool, `missing tool ${toolName}`);
  const cards: unknown[] = [];
  const res = await tool.run(args, {
    workspaceDir: app.dataDir,
    sandbox: app.sandbox,
    signal: AbortSignal.timeout(15_000),
    attachCard: (c) => cards.push(c),
  });
  const text = typeof res === 'string' ? res : String((res as { content?: string }).content ?? '');
  return { data: JSON.parse(text), cards };
}

test('8.3.0: all 7 Power Plugins are discoverable as ready local candidates with zero network/model requirements', async (t) => {
  const { pm } = await rig(t);
  const list = pm.candidateList();
  for (const p of POWER_PLUGINS) {
    const item = list.find((x) => x.id === p.id);
    assert.ok(item, `candidate ${p.id} missing from candidateList`);
    assert.equal(item.availability, 'local-candidate', `${p.id} should be local-candidate, got ${item.availability}: ${item.heldReason ?? ''}`);
    assert.deepEqual(item.needs, [], `${p.id} should require no extra system programs`);
  }
});

test('8.3.0: deep-research-workbench tracks sources, detects contradictions, scores confidence and exports Markdown briefs', async (t) => {
  const { pm, app } = await rig(t);
  const toolName = 'deep_research_workbench__research';
  await installAndEnable(pm, app, 'deep-research-workbench', toolName);

  const s1 = await execTool(app, toolName, { operation: 'add_source', id: 'rfc1', title: 'Primary Spec', tier: 'primary', url: 'https://example.com/spec', topic: 'MCP Auth' });
  assert.equal(s1.data.status, 'source-saved');
  const s2 = await execTool(app, toolName, { operation: 'add_source', id: 'rfc2', title: 'Second Primary', tier: 'primary' });
  assert.equal(s2.data.counts.sources, 2);
  await execTool(app, toolName, { operation: 'add_source', id: 'blog1', title: 'Dissenting Post', tier: 'secondary' });

  const cHigh = await execTool(app, toolName, { operation: 'add_claim', id: 'c1', statement: 'PKCE is required for public OAuth clients.', supportingIds: ['rfc1', 'rfc2'] });
  assert.equal(cHigh.data.confidence.level, 'high');
  const cContested = await execTool(app, toolName, { operation: 'add_claim', id: 'c2', statement: 'Implicit flow is recommended.', supportingIds: ['rfc1'], contradictingIds: ['blog1'] });
  assert.equal(cContested.data.confidence.level, 'contested');

  const audit = await execTool(app, toolName, { operation: 'check_contradictions' });
  assert.equal(audit.data.summary.high, 1);
  assert.equal(audit.data.summary.contested, 1);
  assert.equal(audit.cards.length, 1);

  const brief = await execTool(app, toolName, { operation: 'brief' });
  assert.equal(brief.data.status, 'brief-generated');
  assert.match(brief.data.markdown, /# Research Brief: MCP Auth/);
  assert.match(brief.data.markdown, /\[HIGH\].*\[rfc1\] \[rfc2\]/);
  assert.match(brief.data.markdown, /\[CONTESTED\].*contradicted by \[blog1\]/);

  await pm.setEnabled('deep-research-workbench', 'main', false);
  assert.equal(app.tools.get(toolName), undefined);
});

test('8.3.0: trace-observability records spans, computes p50/p95/cost, detects bottlenecks and exports OTLP JSON', async (t) => {
  const { pm, app } = await rig(t);
  const toolName = 'trace_observability__trace';
  await installAndEnable(pm, app, 'trace-observability', toolName);

  await execTool(app, toolName, { operation: 'record', traceId: 'tr1', name: 'plan', kind: 'llm', durationMs: 420, inputTokens: 800, outputTokens: 200, costUsd: 0.004, model: 'gemini-2.5-pro' });
  await execTool(app, toolName, { operation: 'record', traceId: 'tr1', name: 'search', kind: 'tool', durationMs: 2850, status: 'error', error: 'timeout' });
  await execTool(app, toolName, { operation: 'record', traceId: 'tr1', name: 'synthesize', kind: 'llm', durationMs: 900, inputTokens: 1200, outputTokens: 400, costUsd: 0.008 });

  const sum = await execTool(app, toolName, { operation: 'summary' });
  assert.equal(sum.data.spans, 3);
  assert.equal(sum.data.errors, 1);
  assert.equal(sum.data.p50Ms, 900);
  assert.equal(sum.data.p95Ms, 2850);
  assert.equal(sum.data.inputTokens, 2000);
  assert.equal(sum.data.costUsd, 0.012);

  const bn = await execTool(app, toolName, { operation: 'bottlenecks', thresholdMs: 2000 });
  assert.equal(bn.data.slowSpans.length, 1);
  assert.equal(bn.data.failingSpans.length, 1);

  const otlp = await execTool(app, toolName, { operation: 'export_otlp' });
  assert.equal(otlp.data.format, 'otlp-json');
  assert.equal(otlp.data.spanCount, 3);
  assert.equal(otlp.data.resourceSpans[0].scopeSpans[0].spans.length, 3);
});

test('8.3.0: diagram-studio validates Mermaid safety/syntax, versions diagrams and diffs revisions', async (t) => {
  const { pm, app } = await rig(t);
  const toolName = 'diagram_studio__diagram';
  await installAndEnable(pm, app, 'diagram-studio', toolName);

  const tpl = await execTool(app, toolName, { operation: 'template', kind: 'c4' });
  assert.match(tpl.data.source, /^flowchart LR/);

  const bad = await execTool(app, toolName, { operation: 'validate', source: 'flowchart TD\n  A[Click <script>alert(1)</script>] --> B[End]' });
  assert.equal(bad.data.valid, false);

  const v1 = await execTool(app, toolName, { operation: 'save', id: 'arch', title: 'Core', source: 'flowchart TD\n  A["Web"] --> B["API"]' });
  assert.equal(v1.data.version, 1);
  const v2 = await execTool(app, toolName, { operation: 'save', id: 'arch', title: 'Core', source: 'flowchart TD\n  A["Web"] --> B["API"]\n  B --> C[("SQLite")]' });
  assert.equal(v2.data.version, 2);

  const diff = await execTool(app, toolName, { operation: 'diff', id: 'arch' });
  assert.equal(diff.data.fromVersion, 1);
  assert.equal(diff.data.toVersion, 2);
  assert.equal(diff.data.added.length, 1);
  assert.match(diff.data.added[0], /SQLite/);
});

test('8.3.0: workspace-hygiene audits cache bloat and near-duplicate skills strictly in dry-run mode', async (t) => {
  const { pm, app } = await rig(t);
  const toolName = 'workspace_hygiene__hygiene';
  await installAndEnable(pm, app, 'workspace-hygiene', toolName);

  const files = await execTool(app, toolName, {
    operation: 'audit_files',
    staleDays: 30,
    entries: [
      { path: 'project/node_modules', bytes: 42_000_000, ageDays: 45 },
      { path: 'project/src/main.ts', bytes: 12_000, ageDays: 2 },
      { path: 'project/.cache/build', bytes: 8_000_000, ageDays: 10 },
    ],
  });
  assert.equal(files.data.dryRun, true);
  assert.equal(files.data.candidateCount, 2);
  assert.equal(files.data.reclaimableBytes, 50_000_000);

  const dupes = await execTool(app, toolName, {
    operation: 'audit_duplicates',
    threshold: 0.5,
    items: [
      { id: 'skill-a', text: 'Run test driven development write failing test verify red then green refactor' },
      { id: 'skill-b', text: 'Run test driven development write failing test verify red then green clean' },
      { id: 'skill-c', text: 'Audit SQL queries indexes migrations and PostgreSQL locks' },
    ],
  });
  assert.equal(dupes.data.dryRun, true);
  assert.equal(dupes.data.duplicatePairs.length, 1);
  assert.equal(dupes.data.duplicatePairs[0].a, 'skill-a');
  assert.equal(dupes.data.duplicatePairs[0].b, 'skill-b');
});

test('8.3.0: meeting-action-extractor parses decisions, actions, completion and HITL follow-up drafts', async (t) => {
  const { pm, app } = await rig(t);
  const toolName = 'meeting_action_extractor__actions';
  await installAndEnable(pm, app, 'meeting-action-extractor', toolName);

  const transcript = [
    'Alice: We decided to ship 8.3.0 with seven local-first plugins.',
    'Bob: Action: @bob will share the release checklist by Friday.',
    'Alice: Should we also enable the trace inspector on staging?',
  ].join('\n');

  const extracted = await execTool(app, toolName, { operation: 'extract', title: 'Release Sync', date: '2026-12-24', transcript });
  assert.equal(extracted.data.decisions.length, 1);
  assert.equal(extracted.data.actions.length, 1);
  assert.equal(extracted.data.actions[0].owner, 'bob');
  assert.equal(extracted.data.actions[0].due, 'Friday');
  assert.equal(extracted.data.questions.length, 1);

  const open1 = await execTool(app, toolName, { operation: 'open_actions' });
  assert.equal(open1.data.openCount, 1);

  await execTool(app, toolName, { operation: 'complete_action', meetingId: extracted.data.id, index: 0 });
  const open2 = await execTool(app, toolName, { operation: 'open_actions' });
  assert.equal(open2.data.openCount, 0);

  const draft = await execTool(app, toolName, { operation: 'followup_draft', meetingId: extracted.data.id });
  assert.equal(draft.data.status, 'draft-only-not-sent');
  assert.match(draft.data.draft, /Subject: Recap & Next Steps — Release Sync/);
});

test('8.3.0: social-content-publisher splits platform threads cleanly and never auto-publishes', async (t) => {
  const { pm, app } = await rig(t);
  const toolName = 'social_content_publisher__compose';
  await installAndEnable(pm, app, 'social-content-publisher', toolName);

  const longText = [
    'Noetrel 8.3.0 ships seven local-first Power Plugins designed from the ground up with strict sandboxing and explicit approvals. https://github.com/farena-ai/noetrel',
    'Every plugin runs in an isolated process with zero network access, zero silent file deletion and five full interface languages.',
    'Try Deep Research Workbench, Trace & Observability Inspector, Diagram Studio, Workspace Hygiene Doctor, Meeting Action Extractor, Social & Content Publisher and Subscription Drift Radar today!',
  ].join('\n\n');

  const draft = await execTool(app, toolName, { operation: 'draft_thread', title: '8.3.0 Launch', platform: 'x', text: longText });
  assert.equal(draft.data.status, 'draft-ready-approval-required');
  assert.equal(draft.data.campaign.published, false);
  assert.equal(draft.data.campaign.overLimit, 0);
  assert.ok(draft.data.campaign.posts.length >= 2);
  for (const post of draft.data.campaign.posts) assert.ok(post.length <= 280);

  const val = await execTool(app, toolName, { operation: 'validate', platform: 'x', posts: draft.data.campaign.posts });
  assert.equal(val.data.allOk, true);
});

test('8.3.0: subscription-drift-radar detects price hikes, category overlaps and potential annual savings', async (t) => {
  const { pm, app } = await rig(t);
  const toolName = 'subscription_drift_radar__radar';
  await installAndEnable(pm, app, 'subscription-drift-radar', toolName);

  await execTool(app, toolName, { operation: 'upsert', vendor: 'CloudNotes', category: 'notes', amount: 10, cadence: 'monthly', essential: true });
  const hike = await execTool(app, toolName, { operation: 'upsert', vendor: 'CloudNotes', category: 'notes', amount: 14, cadence: 'monthly', essential: true });
  assert.equal(hike.data.priceHike, 4);

  await execTool(app, toolName, { operation: 'upsert', vendor: 'ExtraNotes', category: 'notes', amount: 120, cadence: 'annual', essential: false });

  const audit = await execTool(app, toolName, { operation: 'audit' });
  assert.equal(audit.data.count, 2);
  assert.equal(audit.data.totalMonthly, 24);
  assert.equal(audit.data.totalAnnual, 288);
  assert.equal(audit.data.hikes.length, 1);
  assert.equal(audit.data.hikes[0].diff, 4);
  assert.equal(audit.data.overlaps.length, 1);
  assert.equal(audit.data.overlaps[0].category, 'notes');
  assert.equal(audit.data.potentialAnnualSavings, 120);
});
