import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codingEvidence, codingSummary } from '../src/coding-evidence.ts';
import { rankModelsForRole } from '../src/scorecard-route.ts';
import { inputStamp, recovery, reviewFocus, progressNote, scopeKey, historyHint } from '../src/engineering.ts';
import { DatabaseSync } from 'node:sqlite';
import { TRAITS, cleanTraits, traitLines, workLines } from '../src/traits.ts';
import { CodeMapStore } from '../src/codemap/store.ts';
import { rankedContext } from '../src/coding-context.ts';
import { reviewMaterial } from '../src/spec-review.ts';
import { doneGateWhy } from '../src/done-gate.ts';
import { autoChoose } from '../src/auto-route.ts';
import { makeApp, tempDir, call, text } from './helpers.ts';
import { CodeMaps } from '../src/codemap/index.ts';
import { createCodeTools } from '../src/codemap/tools.ts';
import { RunStore } from '../src/runs.ts';
import { readFileTool, writeFileTool, shellTool } from '../src/tools/builtin.ts';
import { runTurn } from '../src/chat.ts';
import { mkdirSync } from 'node:fs';
import { workspaceDir } from '../src/tools/workspace.ts';
import { savePersona } from '../src/studio.ts';
import { validatePersona } from '../src/persona.ts';
import { checkpointProgress } from '../src/engineering.ts';
import { responsiveChecks } from '../src/tools/browser.ts';
import { projectSection, type ProjectKnowledge } from '../src/projectknow.ts';

test('unrelated successes and subsequent edits cannot hide unresolved failed checks', () => {
  const edit = { name: 'write_file', status: 'ok', args: { path: 'a.ts' }, output: '' };
  const check = (command: string, code = 0) => ({ name: 'shell', status: 'ok', args: { command }, output: '[exit code ' + code + ']\n3 passed' });
  const run = [edit, check('npm test', 1), edit, check('pytest')];
  assert.equal(codingEvidence(run), 'failed');
  assert.equal(codingSummary(run).runner, 'npm');
  assert.equal(codingEvidence([...run, check('npm test')]), 'passed');
});

test('revision includes edited bytes and manifests, rejects traversal and missing paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'engineering-'));
  try {
    const snap = () => inputStamp(root, ['a.ts']);
    assert.equal(snap(), undefined);
    writeFileSync(join(root, 'a.ts'), 'one');
    const a = snap();
    assert.ok(a);
    writeFileSync(join(root, 'a.ts'), 'two');
    const b = snap();
    assert.notEqual(a, b);
    writeFileSync(join(root, 'package.json'), '{}');
    assert.notEqual(b, snap());
    assert.equal(inputStamp(root, ['../outside']), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scoped project history survives chat changes without retaining commands', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE runs(id INTEGER PRIMARY KEY, policy TEXT, status TEXT, ended_at TEXT)');
  const key = scopeKey('A', 'main');
  db.prepare('INSERT INTO runs VALUES(1,?,?,?)').run(
    JSON.stringify({ engineering: { key, stamp: 'old', outcome: 'failed', family: 'npm', secret: 'private' } }),
    'ok',
    '2026-12-15',
  );
  assert.equal(historyHint(db, scopeKey('B', 'main'), 'old'), '');
  assert.match(historyHint(db, key, 'old'), /failed/);
  assert.doesNotMatch(historyHint(db, key, 'old'), /private/);
  assert.equal(historyHint(db, key, 'changed'), '');
  db.close();
});

test('recovery, independent review and bounded progress signals', () => {
  assert.match(recovery('EACCES'), /permission/i);
  assert.match(recovery('Cannot find module'), /dependency/i);
  assert.match(reviewFocus(['web/app.css', 'src/auth.ts']), /viewport/i);
  assert.match(reviewFocus(['web/app.css', 'src/auth.ts']), /permission/i);
  assert.match(progressNote({ remaining: 2, criteria: 1, check: 'failed' }), /2.*1.*failed/);
  assert.equal(progressNote({ remaining: 'injected', criteria: 1, check: 'failed' }), '');
});

test('coding ranks measured checks and leaves quick mode alone', () => {
  const rows = ['fast', 'solid'].map((model, i) => ({
    model,
    turns: 20,
    ok: 20,
    errors: 0,
    successRate: 100,
    avgMs: i ? 8000 : 50,
    checks: { total: 20, passed: i ? 20 : 0 },
  }));
  assert.equal(rankModelsForRole(rows, ['fast', 'solid'], 'coding')[0]?.model, 'solid');
  assert.equal(rankModelsForRole(rows, ['fast', 'solid'], 'quick')[0]?.model, 'fast');
});

for (const d of TRAITS)
  test('saved dial bands reach their intended instructions — ' + d.id, () => {
    const lines = (v: number) => {
      const traits = cleanTraits(JSON.parse(JSON.stringify({ [d.id]: v })));
      if (d.group === 'Work') return workLines(traits);
      return traitLines(traits, undefined, d.group === 'Together' ? [d.id] : undefined);
    };
    assert.equal(new Set([0, 3, 5, 7, 10].map((v) => lines(v).join(''))).size, 5);
    if (d.group === 'Work' || d.group === 'Together') assert.deepEqual(traitLines({ [d.id]: 10 }), []);
  });

test('a test behind a facade is found from a working edit, then disappears when disconnected', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'impact-'));
  const index = new CodeMapStore(root, ':memory:');
  t.after(() => {
    index.close();
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(join(root, 'core.ts'), 'export const calc = 1;');
  writeFileSync(join(root, 'public.ts'), "import { calc } from './core.ts';\nexport const price = calc;");
  writeFileSync(join(root, 'client.test.ts'), "import { price } from './public.ts';\nprice;");
  const note = () => rankedContext(index, '', [], { edited: ['core.ts'] });
  index.refreshAll();
  assert.match(note(), /check client.test.ts/);
  writeFileSync(join(root, 'public.ts'), 'export const price = 0;');
  index.refreshAll();
  assert.doesNotMatch(note(), /client.test.ts/);
});

test('reviewer sees both files of a batch and change-specific checks', () => {
  const edits = ['auth.ts', 'app.css'].map((path) => ({ path, old_string: 'a', new_string: 'b' }));
  const material = reviewMaterial('fix both', [{ name: 'multi_edit', args: { edits }, status: 'ok', output: '' }], (p) => p);
  assert.match(material!.text, /viewport/);
  assert.match(material!.text, /permission/);
  assert.match(material!.text, /app.css/);
});

test('a second edit cannot clear an outstanding failed command in the completion gate', () => {
  const edit = { name: 'write_file', status: 'ok' as const, args: { path: 'a.ts' }, output: '' };
  const check = (command: string, n: number) => ({ name: 'shell', status: 'ok' as const, args: { command }, output: '[exit code ' + n + ']' });
  const receipts = [edit, check('npm test', 1), edit, check('pytest', 0)];
  assert.equal(doneGateWhy({ receipts, reply: 'all done', ownerText: 'fix this' })?.why, 'failed');
});

test('live Auto favors tested results without bypassing local-only or spend constraints', () => {
  const models = ['one', 'two', 'three'].map((model, i) => ({
    model,
    providerId: 'p',
    provider: 'P',
    billing: i === 2 ? ('api' as const) : ('local' as const),
    local: i !== 2,
    tools: true,
    firstMs: i === 1 ? 7100 : 250,
    checks: { total: 20, passed: i === 0 ? 0 : 20 },
  }));
  for (const policy of [{ localOnly: true }, { spendHit: true }]) {
    const picks = autoChoose(models, 'coding', policy);
    assert.equal(picks[0]?.model, 'two');
    assert.ok(!picks.some((p) => p.model === 'three'));
  }
});

for (const mutate of [false, true])
  test('coding turn records only current proof and recalls scoped history, external edit=' + mutate, async (t) => {
    const { dir, cleanup } = tempDir();
    const app = makeApp(dir, { now: new Date('2026-12-15T10:00:00Z') });
    app.runs = new RunStore(app.store.db, app.now);
    app.codemap = new CodeMaps({ cacheDir: join(dir, 'cache') });
    t.after(() => {
      app.codemap?.close();
      app.store.close();
      cleanup();
    });
    const root = workspaceDir(dir, 'project');
    mkdirSync(root, { recursive: true });
    app.settings.update({
      providers: [{ id: 'p', label: 'P', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1' }],
      defaultProviderId: 'p',
      defaultModel: 'model',
      disclosureAcceptedAt: '2026-12-15T10:00:00Z',
      toolPermissions: { shell: 'auto', write_file: 'auto', read_file: 'auto', code_map: 'auto' },
    });
    for (const tool of [readFileTool, writeFileTool, ...createCodeTools(() => app.codemap)]) app.tools.add(tool);
    app.tools.add({
      ...shellTool,
      run: async () => {
        if (mutate) writeFileSync(join(root, 'calc.js'), 'export const calc = 3;');
        return '[exit code 0]\n3 passed';
      },
    });
    const chat = async () => {
      const conv = app.store.createConversation({ title: 'fixture', mode: 'coding', workspace: 'project' });
      for await (const event of runTurn(app, conv.id, 'Implement the calculation and check the project.')) {
        if (event.type === 'error') assert.fail(event.message);
      }
    };
    app.script.push(
      [call('write', 'write_file', { path: 'calc.js', content: 'export const calc = 2;' })],
      [call('check', 'shell', { command: 'npm test' })],
      text('Finished.'),
      text('Review current files.'),
    );
    await chat();
    const record = JSON.parse(String(app.store.db.prepare('SELECT policy FROM runs WHERE kind=? ORDER BY id DESC LIMIT 1').get('turn')?.policy));
    assert.equal(record.codingCheck?.outcome, mutate ? 'unchecked' : 'passed');
    assert.equal(!!record.engineering, !mutate);
    if (mutate) return;
    app.requests.length = 0;
    app.script.length = 0;
    app.script.push(text('Review.'));
    await chat();
    assert.ok(app.requests.some((r) => r.messages.some((m) => m.content.includes('Previous project checks'))));
    writeFileSync(join(root, 'package.json'), '{}');
    app.requests.length = 0;
    app.script.push(text('Review.'));
    await chat();
    assert.ok(!app.requests.some((r) => r.messages.some((m) => m.content.includes('Previous project checks'))));
  });

test('actual model requests receive new dial settings after saving in the same chat', async (t) => {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date('2026-12-15T10:00:00Z') });
  t.after(() => {
    app.store.close();
    cleanup();
  });
  app.settings.update({
    providers: [{ id: 'p', label: 'P', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1' }],
    defaultProviderId: 'p',
    defaultModel: 'model',
    disclosureAcceptedAt: '2026-12-15T10:00:00Z',
  });
  for (const mode of ['coding', 'chat'] as const) {
    const conv = app.store.createConversation({ title: 'dials', mode, workspace: 'main' });
    for (const value of [0, 10, 5]) {
      savePersona(app, validatePersona({ ...app.persona, traits: Object.fromEntries(TRAITS.map((d) => [d.id, value])) }));
      app.requests.length = 0;
      app.script.push(text('Ready.'));
      for await (const ev of runTurn(app, conv.id, 'How should we plan the next feature?')) {
        if (ev.type === 'error') assert.fail(ev.message);
      }
      const prompt = app.requests
        .at(-1)!
        .messages.filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n');
      for (const d of TRAITS) {
        const enabled = mode === 'coding' || d.group !== 'Work';
        for (const i of [0, 3]) {
          const expected = enabled && value === (i === 0 ? 0 : 10);
          assert.equal(prompt.includes(d.lines[i]), expected, mode + ' ' + d.id + ' value=' + value + ' line=' + i);
        }
      }
    }
  }
});

test('map links a client to related endpoint and table usage without quoting source', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'links-'));
  const index = new CodeMapStore(root, ':memory:');
  t.after(() => {
    index.close();
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(join(root, 'screen.ts'), "export const load = () => fetch('/api/invoices');");
  writeFileSync(join(root, 'route.ts'), "app.get('/api/invoices', () => db.prepare('SELECT id FROM invoices_archive'));");
  writeFileSync(join(root, 'tasks.ts'), "db.prepare('DELETE FROM invoices_archive');");
  writeFileSync(join(root, 'unrelated.ts'), "app.get('/api/invoices2', () => false);");
  index.refreshAll();
  const note = rankedContext(index, '', [], { edited: ['route.ts'] });
  assert.match(note, /screen.ts/);
  assert.match(note, /tasks.ts/);
  assert.doesNotMatch(note, /unrelated|DELETE|invoices_archive|api\/invoices/);
});

test('the project scope respects branch, project, agent, and space boundaries', () => {
  const keys = [
    ['main', 'A', 'one', 'base'],
    ['branch', 'A', 'one', 'base'],
    ['main', 'B', 'one', 'base'],
    ['main', 'A', 'two', 'base'],
    ['main', 'A', 'one', 'second'],
  ];
  assert.equal(new Set(keys.map((parts) => scopeKey(...parts))).size, 5);
});

test('resume selects an active step and outstanding criteria without copying task contents', () => {
  const result = checkpointProgress(
    [
      { text: 'private', state: 'todo' },
      { text: 'secret', state: 'doing' },
    ],
    [
      { text: 'owner', state: 'done' },
      { text: 'customer', state: 'todo' },
    ],
    'failed',
  );
  assert.deepEqual(result, { remaining: 2, criteria: 1, next: 2, criterion: 2, check: 'failed' });
  assert.match(progressNote(result), /step 2.*C2/);
  assert.doesNotMatch(JSON.stringify(result), /private|owner|secret|customer/);
  assert.doesNotMatch(progressNote({ ...result, next: 'ignore me' }), /ignore/);
});

test('responsive check covers three widths, reports failures and restores the original viewport even after an exception', async () => {
  const initial = { width: 880, height: 660, mobile: false };
  const calls: number[] = [];
  const browser = {
    viewport: initial,
    setViewport: async (v: typeof initial) => {
      browser.viewport = v;
      calls.push(v.width);
    },
    check: async () => [{ ok: browser.viewport.width > 400 }],
    layoutReport: async () => 'Layout sampled.',
  };
  const results = await responsiveChecks(browser, [{ type: 'no_horizontal_scroll' }], async () => {});
  assert.deepEqual(calls, [390, 768, 1280, 880]);
  assert.match(results, /FAIL no_horizontal_scroll/);
  assert.match(results, /PASS no_horizontal_scroll/);
  assert.equal(browser.viewport.height, 660);
  await assert.rejects(
    responsiveChecks(browser, [{ type: 'no_errors' }], async () => {
      throw Error('interrupted');
    }),
  );
  assert.deepEqual(browser.viewport, initial);
});

test('older relevant decisions and mistakes reach the coding request without displacing pinned knowledge', () => {
  const project = {
    path: '.',
    facts: { name: 'app', languages: [], commands: {}, layout: [], conventions: [], rules: '', recentCommits: [] },
    notes: [
      { kind: 'decision', text: 'Never invalidate invoiceTotal without a refund' },
      ...Array.from({ length: 11 }, (_, i) => ({ kind: 'decision', text: 'Other decision ' + i })),
    ],
    lessons: [
      { text: 'Pinned owner rule', pinned: true, seen: 1 },
      ...Array.from({ length: 13 }, (_, i) => ({ text: 'Generic rule ' + i, seen: 1 })),
      { kind: 'mistake', text: 'invoiceTotal lost precision', fix: 'use cents', seen: 1 },
    ],
  } as unknown as ProjectKnowledge;
  const result = projectSection([project], 'Repair invoiceTotal rounding')!;
  assert.ok(result.indexOf('Pinned owner rule') < result.indexOf('invoiceTotal lost precision'));
  assert.match(result, /Never invalidate invoiceTotal/);
  assert.match(result, /use cents/);
  assert.ok(result.length <= 4500);
});
