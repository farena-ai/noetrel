import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { listMissionRuns, pauseMissionRun, steerMissionRun, subscribeMissionEvents } from '../src/mission-control.ts';
import { buildFinished, buildRun, startBuild } from '../src/build/card-loop.ts';
import { buildRig } from './t208c-rig.ts';
import { runTurn } from '../src/chat.ts';
import { workspaceDir } from '../src/tools/workspace.ts';
import { TurnMeter } from '../src/budget.ts';
import { createSwarmWorkersTool, runParallelSwarmWorkers } from '../src/swarm-workers.ts';
import { call, makeApp, tempDir, text } from './helpers.ts';

function fixture(t: TestContext, script = 'node --test') {
  const tmp = tempDir();
  const app = makeApp(tmp.dir, { now: new Date() });
  t.after(() => { app.store.close(); tmp.cleanup(); });
  app.settings.update({ providers: [{ id: 'p', label: 'P', kind: 'openai-compatible', baseUrl: 'http://unused.invalid' }], defaultProviderId: 'p', defaultModel: 'm', toolPermissions: { shell: 'auto' } });
  const ws = workspaceDir(tmp.dir, 'project');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: ws, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init');
  writeFileSync(join(ws, 'answer.cjs'), 'module.exports = 1;\n');
  writeFileSync(join(ws, 'answer.test.cjs'), "require('node:test')('answer', () => require('node:assert').equal(require('./answer.cjs'), 2));\n");
  writeFileSync(join(ws, 'package.json'), JSON.stringify({ scripts: { test: script } }));
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture');
  return { app, ws, git };
}
const fix = { role: 'implementer', goal: 'Correct the answer' } as const;
const tester = { role: 'tester', goal: 'Run project checks' } as const;
const read = () => call('r', 'read_file', { path: 'answer.cjs' });
const edit = () => call('e', 'edit_file', { path: 'answer.cjs', old_string: '= 1;', new_string: '= 2;' });

test('swarm rejects empty advice, fabricated citations, prose fixes, missing isolation and cancelled calls', async t => {
  const { app, ws, git } = fixture(t);
  app.script.push([], text('answer.cjs:1'), text('Fixed.'));
  for (const task of [{ role: 'advice', goal: 'Help' } as const, { role: 'researcher', goal: 'Find it' } as const, fix, { ...fix, isolatedWorktree: false }]) {
    const result = await runParallelSwarmWorkers(app, ws, [task]);
    assert.equal(result.succeeded, 0);
    assert.equal(result.verified, false);
  }
  const bad = await runParallelSwarmWorkers(app, join(ws, 'absent'), [fix]);
  assert.equal(bad.succeeded, 0);
  const stop = await runParallelSwarmWorkers(app, ws, [fix], AbortSignal.abort());
  assert.equal(stop.succeeded, 0);
  assert.equal(app.requests.length, 3);
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
});

test('swarm accepts only observed line citations and marks advice explicitly', async t => {
  const { app, ws } = fixture(t);
  for (const line of [1, 888]) {
    app.script.push([read()], text('See answer.cjs:' + line));
    const batch = await runParallelSwarmWorkers(app, ws, [{ role: 'researcher', goal: 'Locate answer' }]);
    assert.equal(batch.succeeded, line === 1 ? 1 : 0);
    assert.equal(batch.verified, false);
  }
  app.script.push(text('Inspect exports.'));
  const advice = await runParallelSwarmWorkers(app, ws, [{ role: 'advice', goal: 'Advise' }]);
  assert.equal(advice.workers[0].ok, true);
  assert.equal(advice.verified, false);
});

test('default worker edits a detached tree, tester and parent independently run the combined patch, user files stay untouched', async t => {
  const { app, ws, git } = fixture(t);
  app.script.push([read()], [edit()], text('Changed the answer.'));
  const result = await runParallelSwarmWorkers(app, ws, [fix, tester]);
  assert.equal(result.verified, true, JSON.stringify(result));
  assert.equal(result.base, git('rev-parse', 'HEAD'));
  assert.match(result.workers[0].patch!, /\+module.exports = 2/);
  assert.equal(result.workers[1].checks[0].exitCode, 0);
  assert.equal(result.checks[0].exitCode, 0);
  assert.equal(result.checks[0].command, 'npm test');
  assert.equal(result.checks[0].passed, 1);
  assert.equal(readFileSync(join(ws, 'answer.cjs'), 'utf8'), 'module.exports = 1;\n');
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
});

test('swarm treats failing, skipped, denied and conflicting checks as unverified', async t => {
  for (const script of ['node --test', 'node -e "console.log(\'1 skipped\')"']) {
    const { app, ws } = fixture(t, script);
    const result = await runParallelSwarmWorkers(app, ws, [tester]);
    assert.equal(result.verified, false);
    assert.equal(result.workers[0].ok, false);
    assert.equal(result.workers[0].checks[0].exitCode, script === 'node --test' ? 1 : 0);
    app.settings.update({ toolPermissions: { shell: 'never' } });
    assert.equal((await runParallelSwarmWorkers(app, ws, [tester])).succeeded, 0);
  }
  const { app, ws } = fixture(t);
  const checkouts = new Set<string>();
  const result = await runParallelSwarmWorkers(app, ws, [fix, fix, tester], undefined, {
    executor: async (_, ctx) => {
      checkouts.add(basename(ctx.cwd));
      writeFileSync(join(ctx.cwd, 'answer.cjs'), 'module.exports = ' + JSON.stringify(ctx.workerId));
      return 'patch';
    },
  });
  assert.equal(result.verified, false);
  assert.equal(checkouts.size, 2, JSON.stringify(result.workers.map(w => w.error)));
  assert.match(result.error!, /conflict/i, JSON.stringify(result.workers.map(w => w.error)));
});
test('real coding chat emits nested edit and test approvals and never mutates parent', async t => {
  for (const approve of [false, true]) {
    const { app, ws, git } = fixture(t);
    app.tools.add(createSwarmWorkersTool(() => app));
    app.settings.update({ ownerName: 'Alex', disclosureAcceptedAt: new Date().toISOString(), toolPermissions: { shell: 'ask', edit_file: 'ask' } });
    const conv = app.store.createConversation({ mode: 'coding', workspace: 'project' });
    app.script.push([call('d', 'delegate_workers', { tasks: [fix, tester] })], [read()], [edit()], text('Updated the candidate.'), text('Review the report.'));
    const approvals: string[] = [];
    const results: string[] = [];
    for await (const ev of runTurn(app, conv.id, 'Correct the answer in an isolated worker.')) {
      if (ev.type === 'approval') {
        approvals.push(ev.name);
        app.approvals.decide(ev.approvalId, approve);
      }
      if (ev.type === 'tool_result' && ev.name === 'delegate_workers') results.push(ev.output);
      if (ev.type === 'error') assert.fail(ev.message);
    }
    assert.deepEqual(approvals, approve ? ['edit_file', 'shell', 'shell'] : ['edit_file'], JSON.stringify(results));
    assert.match(results[0], approve ? /project checks passed/ : /UNVERIFIED/);
    assert.equal(readFileSync(join(ws, 'answer.cjs'), 'utf8'), 'module.exports = 1;\n');
    assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
  }
});

test('worker charges count towards the parent step cap and reserve its summary', () => {
  const meter = new TurnMeter({ budget: { steps: 3, tokens: 100 } });
  const end = meter.reserveWorker(60, 0);
  assert.throws(() => meter.reserveWorker(50, 0), /budget/i);
  end();
  const last = meter.reserveWorker(30, 0);
  last();
  assert.equal(meter.steps, 2);
  assert.throws(() => meter.reserveWorker(1, 0), /budget/i);
});

test('worker paused before the next step resumes with the operator note and does not repeat its read', async t => {
  const { app, ws } = fixture(t);
  let key = '';
  const off = subscribeMissionEvents(ev => {
    if (!key && ev.run?.status === 'running' && ev.run.role === 'architect') {
      key = ev.run.id;
      pauseMissionRun(key);
      setImmediate(() => steerMissionRun(key, 'Check the export.'));
    }
  });
  t.after(off);
  app.script.push([read()], text('answer.cjs:1 exports a number.'));
  const batch = await runParallelSwarmWorkers(app, ws, [{ role: 'researcher', goal: 'Find the export' }]);
  assert.equal(batch.succeeded, 1);
  assert.equal(app.requests.length, 2);
  assert.equal(app.requests[0].messages.at(-1)?.content, 'Check the export.');
});

test('a parent pause survives the next coding step and resumes with steering', async t => {
  const { app } = fixture(t);
  const conv = app.store.createConversation({ mode: 'coding', workspace: 'project' });
  app.script.push([read()], text('Done'));
  let resumed = false;
  for await (const ev of runTurn(app, conv.id, 'Inspect the answer.')) {
    if (ev.type === 'tool_result' && ev.name === 'read_file') {
      assert.equal(pauseMissionRun(conv.id)?.status, 'paused');
      setImmediate(() => { resumed = true; steerMissionRun(conv.id, 'Explain the export.'); });
    }
  }
  assert.ok(resumed);
  assert.match(JSON.stringify(app.requests[1].messages), /Explain the export/);
  assert.equal(listMissionRuns().find(r => r.id === conv.id)?.status, 'done');
});

test('a paused parent blocks new worker inference until resume', async t => {
  const { app } = fixture(t);
  app.tools.add(createSwarmWorkersTool(() => app));
  const conv = app.store.createConversation({ mode: 'coding', workspace: 'project' });
  app.script.push([call('d', 'delegate_workers', { tasks: [{ role: 'advice', goal: 'Help' }] })], text('Advice.'), text('Done.'));
  let requestsAtResume = 0;
  t.after(subscribeMissionEvents(ev => {
    if (ev.run?.role === 'helper' && ev.run.status === 'running') {
      pauseMissionRun(conv.id);
      setImmediate(() => { requestsAtResume = app.requests.length; pauseMissionRun(conv.id); });
    }
  }));
  for await (const _ of runTurn(app, conv.id, 'Ask for advice.')) void _;
  assert.equal(requestsAtResume, 1);
  assert.equal(app.requests.length, 3);
});

test('pausing a parent during worker approval holds the approved edit until resume', async t => {
  const { app } = fixture(t);
  app.tools.add(createSwarmWorkersTool(() => app));
  app.settings.update({ toolPermissions: { edit_file: 'ask', shell: 'never' } });
  const conv = app.store.createConversation({ mode: 'coding', workspace: 'project' });
  app.script.push([call('d', 'delegate_workers', { tasks: [fix] })], [read()], [edit()], text('Edited.'), text('Done.'));
  const original = app.tools.get('edit_file')!;
  const run = original.run.bind(original);
  let resumed = false, edited = false;
  original.run = async (...args) => { edited = resumed; return run(...args); };
  t.after(() => { original.run = run; });
  for await (const ev of runTurn(app, conv.id, 'Correct the answer.')) {
    if (ev.type === 'approval' && ev.name === 'edit_file') {
      assert.equal(pauseMissionRun(conv.id)?.status, 'paused');
      app.approvals.decide(ev.approvalId, true);
      setImmediate(() => { resumed = true; pauseMissionRun(conv.id); });
    }
  }
  assert.ok(edited);
});

test('cancel during worker approval releases the card, skips the command and removes the worktree', async t => {
  const { app, git } = fixture(t);
  app.tools.add(createSwarmWorkersTool(() => app));
  app.settings.update({ ownerName: 'Alex', disclosureAcceptedAt: new Date().toISOString(), toolPermissions: { shell: 'ask' } });
  const conv = app.store.createConversation({ mode: 'coding', workspace: 'project' });
  app.script.push([call('d', 'delegate_workers', { tasks: [tester] })]);
  const cancel = new AbortController();
  let approval = '';
  for await (const ev of runTurn(app, conv.id, 'Test the candidate.', cancel.signal)) {
    if (ev.type === 'approval') { approval = ev.approvalId; cancel.abort(); }
    if (ev.type === 'tool_running' && ev.name === 'shell') assert.fail('Cancelled command ran.');
  }
  assert.ok(approval);
  assert.equal(app.approvals.decide(approval, true), false);
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
});

test('an independent reviewer reads the candidate and a cited rejection stops verification', async t => {
  const { app, ws } = fixture(t);
  app.script.push([read()], [edit()], text('Updated the candidate.'), [read()], text('answer.cjs:1 has no guard.\nVERDICT: FIX: add a guard'));
  const result = await runParallelSwarmWorkers(app, ws, [fix, { role: 'reviewer', goal: 'Review exports' }]);
  assert.match(app.requests.at(-1)!.messages.at(-1)!.content, /module.exports = 2/);
  assert.match(result.workers[1].error!, /no guard/);
  assert.equal(result.verified, false);
});

test('crew cannot send unchanged code or an absent verdict to review as a completed fix', async t => {
  const r = buildRig(t);
  const task = r.app.planner!.addTask({ title: 'Fix totals', project: 'Shop' });
  const run = await startBuild(r.app, r.shop, task.id, { mode: 'crew' });
  await buildFinished(run.id);
  assert.equal(buildRun(r.app, run.id)?.state, 'failed');
  assert.match(buildRun(r.app, run.id)?.notes ?? '', /no change/i);
});

test('a worker cannot replace the project test command with a passing message', async t => {
  const { app, ws } = fixture(t);
  app.script.push([call('p', 'read_file', { path: 'package.json' })], [call('w', 'write_file', {
    path: 'package.json', content: JSON.stringify({ scripts: { test: 'node -e "console.log(\'1 passed\')"' } }),
  })], text('Replaced tests.'));
  const result = await runParallelSwarmWorkers(app, ws, [fix, tester]);
  assert.equal(result.verified, false);
  assert.equal(result.workers[1].checks.length, 0);
  assert.match(result.workers[1].error!, /replaced project check/i);
});

test('a revoked permission at the approval card prevents the detached edit and checks', async t => {
  const { app, git } = fixture(t);
  app.tools.add(createSwarmWorkersTool(() => app));
  app.settings.update({ ownerName: 'Alex', disclosureAcceptedAt: new Date().toISOString(), toolPermissions: { edit_file: 'ask' } });
  const conv = app.store.createConversation({ mode: 'coding', workspace: 'project' });
  app.script.push([call('d', 'delegate_workers', { tasks: [fix] })], [read()], [edit()], text('Stopped.'));
  let denied = false;
  for await (const ev of runTurn(app, conv.id, 'Correct the answer.')) {
    if (ev.type === 'approval') {
      app.settings.update({ toolPermissions: { edit_file: 'never' } });
      app.approvals.decide(ev.approvalId, true);
    }
    if (ev.type === 'tool_result' && ev.name === 'edit_file') denied = ev.status === 'denied';
    if (ev.type === 'tool_call' && ev.name === 'shell') assert.fail('Blocked edit reached testing.');
  }
  assert.ok(denied);
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
});

test('parallel workers share Git metadata exclusively but can edit concurrently', { timeout: 30000 }, async t => {
  const { crewDeps } = await import('../src/devloop/crew.ts');
  const { withWorkerTree } = await import('../src/devloop/worker-tree.ts');
  const { ws, git } = fixture(t);
  const base = git('rev-parse', 'HEAD');
  const factory = crewDeps.git;
  t.after(() => { crewDeps.git = factory; });
  let editing = 0, mutations = 0, peak = 0;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  crewDeps.git = () => {
    const run = factory();
    return async (cwd, args) => {
      if (args[0] !== 'worktree') return run(cwd, args);
      peak = Math.max(peak, ++mutations);
      try {
        await new Promise(resolve => setTimeout(resolve, 100));
        return await run(cwd, args);
      } finally { mutations--; }
    };
  };
  const worker = () => withWorkerTree(ws, base, new AbortController().signal, async () => {
    if (++editing === 2) release();
    await ready;
  });
  await Promise.all([worker(), worker()]);
  assert.equal(peak, 1);
  assert.equal(git('worktree', 'list', '--porcelain').split('worktree ').length, 2);
});
