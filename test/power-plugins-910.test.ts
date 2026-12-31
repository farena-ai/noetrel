// Noetrel 9.1.0: end-to-end verification of all 10 new native Power Plugins + 52-server MCP Catalog.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { MCP_CATALOG } from '../src/mcp-catalog.ts';
import { PluginManager } from '../src/plugins/manager.ts';
import { makeApp, tempDir } from './helpers.ts';

const NEW_PLUGINS = [
  { id: 'workflow-macro-recorder', tool: 'workflow_macro_recorder__macro' },
  { id: 'media-library-organizer', tool: 'media_library_organizer__media' },
  { id: 'prompt-benchmark-studio', tool: 'prompt_benchmark_studio__bench' },
  { id: 'pdf-ocr-studio', tool: 'pdf_ocr_studio__docparse' },
  { id: 'finance-expense-ledger', tool: 'finance_expense_ledger__ledger' },
  { id: 'homelab-ops-desk', tool: 'homelab_ops_desk__homelab' },
  { id: 'privacy-pii-redactor', tool: 'privacy_pii_redactor__redact' },
  { id: 'seo-content-auditor', tool: 'seo_content_auditor__seo' },
  { id: 'knowledge-flashcard-forge', tool: 'knowledge_flashcard_forge__flashcards' },
  { id: 'git-changelog-storyteller', tool: 'git_changelog_storyteller__changelog' },
] as const;

async function rig(t: TestContext) {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date('2026-12-27T20:00:00Z') });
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

async function enable(pm: PluginManager, app: ReturnType<typeof makeApp>, id: string, toolName: string) {
  const review = pm.stageCandidate(id);
  assert.equal(review.manifest.id, id);
  assert.deepEqual(review.manifest.permissions.network, []);
  await pm.approve(review.id, { trust: true });
  assert.equal(pm.enabledFor(id, 'main'), false);
  await pm.setEnabled(id, 'main', true);
  const deadline = Date.now() + 8_000;
  let tool = app.tools.get(toolName);
  while (!tool && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40));
    tool = app.tools.get(toolName);
  }
  assert.ok(tool, `expected tool ${toolName} to register`);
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

test('9.1.0: MCP catalog expanded to 53 categorized, pinned/official servers', () => {
  assert.equal(MCP_CATALOG.length, 53);
  const cats = new Set(MCP_CATALOG.map((x) => x.category));
  for (const c of ['local', 'developer', 'data', 'research', 'productivity', 'design', 'cloud']) assert.ok(cats.has(c as never), c);
  for (const id of ['comfyui', 'obsidian', 'duckdb', 'mongodb', 'supabase', 'brave-search', 'wikipedia', 'arxiv', 'kubernetes', 'docker', 'home-assistant', 'atlassian']) {
    assert.ok(MCP_CATALOG.some((x) => x.id === id), `missing ${id}`);
  }
});

test('9.1.0: all 10 new Power Plugins are discoverable as ready local candidates', async (t) => {
  const { pm } = await rig(t);
  const list = pm.candidateList();
  assert.equal(list.length, 56);
  for (const p of NEW_PLUGINS) {
    const item = list.find((x) => x.id === p.id);
    assert.ok(item, `missing ${p.id}`);
    assert.equal(item.availability, 'local-candidate', `${p.id}: ${item.heldReason ?? ''}`);
    assert.deepEqual(item.needs, []);
  }
});

test('9.1.0: workflow-macro-recorder, media-library-organizer, prompt-benchmark-studio, pdf-ocr-studio & finance-expense-ledger execute end-to-end', async (t) => {
  const { pm, app } = await rig(t);

  await enable(pm, app, 'workflow-macro-recorder', 'workflow_macro_recorder__macro');
  const mSave = await execTool(app, 'workflow_macro_recorder__macro', { operation: 'save', id: 'export-pdf', title: 'Export PDF', mode: 'guide', steps: [{ op: 'click', target: '{{button}}' }] });
  assert.equal(mSave.data.status, 'saved');
  const mRender = await execTool(app, 'workflow_macro_recorder__macro', { operation: 'render', id: 'export-pdf', variables: { button: 'Export' } });
  assert.equal(mRender.data.status, 'ready');
  assert.equal(mRender.data.steps[0].target, 'Export');
  await pm.setEnabled('workflow-macro-recorder', 'main', false);

  await enable(pm, app, 'media-library-organizer', 'media_library_organizer__media');
  const med = await execTool(app, 'media_library_organizer__media', { operation: 'plan', files: [{ name: 'The.Matrix.1999.2160p.UHD.BluRay.x265.mkv', sizeMb: 12000 }, { name: 'The.Matrix.1999.1080p.WEB-DL.mkv', sizeMb: 3500 }, { name: 'Andor.S01E03.1080p.WEB-DL.mkv' }] });
  assert.equal(med.data.renames[0].to, 'The Matrix (1999).mkv');
  assert.equal(med.data.renames[2].to, 'Andor - S01E03.mkv');
  assert.equal(med.data.duplicateCount, 1);
  await pm.setEnabled('media-library-organizer', 'main', false);

  await enable(pm, app, 'prompt-benchmark-studio', 'prompt_benchmark_studio__bench');
  await execTool(app, 'prompt_benchmark_studio__bench', { operation: 'record', suite: 'coding', model: 'qwen4-local', latencyMs: 1000, tokens: 80, score: 92, costUsd: 0 });
  await execTool(app, 'prompt_benchmark_studio__bench', { operation: 'record', suite: 'coding', model: 'cloud-x', latencyMs: 2000, tokens: 60, score: 85, costUsd: 0.02 });
  const cmp = await execTool(app, 'prompt_benchmark_studio__bench', { operation: 'compare', suite: 'coding' });
  assert.equal(cmp.data.leaderboard[0].model, 'qwen4-local');
  assert.match(cmp.data.markdown, /\| qwen4-local \|/);
  await pm.setEnabled('prompt-benchmark-studio', 'main', false);

  await enable(pm, app, 'pdf-ocr-studio', 'pdf_ocr_studio__docparse');
  const doc = await execTool(app, 'pdf_ocr_studio__docparse', { text: 'INVOICE SUMMARY\nVendor: Acme Corp\nDate: 2026-12-27\nTotal: $149.50\n\nItem | Qty | Price\nWidget | 2 | $74.75' });
  assert.equal(doc.data.fields.Vendor, 'Acme Corp');
  assert.equal(doc.data.tablesCount, 1);
  assert.ok(doc.data.amounts.includes('$149.50'));
  await pm.setEnabled('pdf-ocr-studio', 'main', false);

  await enable(pm, app, 'finance-expense-ledger', 'finance_expense_ledger__ledger');
  await execTool(app, 'finance_expense_ledger__ledger', { operation: 'import', transactions: [{ date: '2026-12-01', merchant: 'GitHub', amount: 20, deductible: true }, { date: '2026-12-15', merchant: 'GitHub', amount: 20, deductible: true }, { date: '2026-12-20', merchant: 'Whole Foods', amount: 180 }] });
  await execTool(app, 'finance_expense_ledger__ledger', { operation: 'set_budget', category: 'groceries', limit: 150 });
  const sum = await execTool(app, 'finance_expense_ledger__ledger', { operation: 'summary' });
  assert.equal(sum.data.total, 220);
  assert.equal(sum.data.deductibleTotal, 40);
  assert.equal(sum.data.recurring.length, 1);
  assert.equal(sum.data.budgetAlerts[0].category, 'groceries');
  await pm.setEnabled('finance-expense-ledger', 'main', false);
});

test('9.1.0: homelab-ops-desk, privacy-pii-redactor, seo-content-auditor, knowledge-flashcard-forge & git-changelog-storyteller execute end-to-end', async (t) => {
  const { pm, app } = await rig(t);

  await enable(pm, app, 'homelab-ops-desk', 'homelab_ops_desk__homelab');
  const hl = await execTool(app, 'homelab_ops_desk__homelab', { kind: 'compose', content: 'services:\n  a:\n    image: nginx:latest\n    privileged: true\n    ports:\n      - "8080:80"\n  b:\n    image: app:1.0\n    ports:\n      - "8080:80"' });
  assert.ok(hl.data.findings.some((f: { rule: string }) => f.rule === 'port-conflict'));
  assert.ok(hl.data.findings.some((f: { rule: string }) => f.rule === 'privileged-container'));
  await pm.setEnabled('homelab-ops-desk', 'main', false);

  await enable(pm, app, 'privacy-pii-redactor', 'privacy_pii_redactor__redact');
  const red = await execTool(app, 'privacy_pii_redactor__redact', { text: 'Contact alice@example.com or 555-123-4567 from 10.0.0.15' });
  assert.equal(red.data.findingsTotal, 3);
  assert.match(red.data.redactedText, /\[REDACTED_EMAIL\]/);
  assert.match(red.data.redactedText, /\[REDACTED_PHONE\]/);
  assert.match(red.data.redactedText, /\[REDACTED_IP\]/);
  await pm.setEnabled('privacy-pii-redactor', 'main', false);

  await enable(pm, app, 'seo-content-auditor', 'seo_content_auditor__seo');
  const seo = await execTool(app, 'seo_content_auditor__seo', { content: '<html><head><title>Short</title></head><body><img src="a.png"></body></html>' });
  assert.ok(seo.data.issues.some((i: { rule: string }) => i.rule === 'missing-h1'));
  assert.equal(seo.data.missingAlt, 1);
  await pm.setEnabled('seo-content-auditor', 'main', false);

  await enable(pm, app, 'knowledge-flashcard-forge', 'knowledge_flashcard_forge__flashcards');
  await execTool(app, 'knowledge_flashcard_forge__flashcards', { operation: 'add', deck: 'linux', id: 'c1', front: 'What does bwrap do?', back: 'Unprivileged Linux user-namespace sandbox' });
  const rev = await execTool(app, 'knowledge_flashcard_forge__flashcards', { operation: 'review', id: 'c1', quality: 5 });
  assert.equal(rev.data.card.reps, 1);
  const exp = await execTool(app, 'knowledge_flashcard_forge__flashcards', { operation: 'export_tsv', deck: 'linux' });
  assert.match(exp.data.tsv, /bwrap/);
  await pm.setEnabled('knowledge-flashcard-forge', 'main', false);

  await enable(pm, app, 'git-changelog-storyteller', 'git_changelog_storyteller__changelog');
  const cl = await execTool(app, 'git_changelog_storyteller__changelog', { version: '9.1.0', commits: ['feat(pilot): add click-through overlays', 'fix(mcp): warm transitive npx cache', 'feat!: drop legacy v0 flag'] });
  assert.equal(cl.data.recommendedBump, 'major');
  assert.match(cl.data.markdown, /### Breaking Changes/);
  assert.match(cl.data.markdown, /### Added/);
  await pm.setEnabled('git-changelog-storyteller', 'main', false);
});
