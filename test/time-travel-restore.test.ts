import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Worktrees, gitRunner } from '../src/worktrees.ts';
import { runTurn } from '../src/chat.ts';
import { OwnerAuth } from '../src/auth.ts';
import { createSaraServer } from '../src/server.ts';
import { captureFileEdit, createTimeTravelTool, listActionTimeline, previewActionSnapshot, recordActionSnapshot, rollbackActionSnapshot } from '../src/time-travel.ts';
import { editFileTool, writeFileTool } from '../src/tools/builtin.ts';
import { workspaceDir } from '../src/tools/workspace.ts';
import { call, makeApp, ROOT, tempDir, text } from './helpers.ts';

function setup(t: TestContext) {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date() });
  t.after(() => { app.store.close(); cleanup(); });
  const a = workspaceDir(dir, 'alpha');
  const b = workspaceDir(dir, 'beta');
  const file = join(a, 'app.txt');
  const ctx = { workspaceDir: a, signal: new AbortController().signal, sandbox: app.sandbox, beginFileEdit: captureFileEdit(app, a, 42) };
  const write = async (content = 'new', path = 'app.txt') => writeFileTool.run({ path, content }, ctx);
  return { dir, app, a, b, file, ctx, write };
}

test('writes and multi-edits preserve changes made during snapshot capture, including new files', async t => {
  const { app, a, ctx, file } = setup(t);
  const second = join(a, 'second.txt');
  for (const kind of ['create', 'overwrite', 'edit', 'multi']) {
    if (kind !== 'create') writeFileSync(file, 'old');
    writeFileSync(second, 'old');
    const edit = { path: 'app.txt', old_string: 'old', new_string: 'new' };
    const tool = kind === 'create' || kind === 'overwrite' ? writeFileTool : editFileTool;
    const args = kind === 'multi' ? { edits: [edit, { ...edit, path: 'second.txt' }] } : { ...edit, content: 'new' };
    const target = kind === 'multi' ? second : file;
    await assert.rejects(tool.run(args, {
      ...ctx, beginFileEdit: async (path, content) => {
        const finish = await ctx.beginFileEdit(path, content);
        if (join(a, path) === target) writeFileSync(target, 'own');
        return finish;
      },
    }), /changed/i);
    assert.equal(readFileSync(target, 'utf8'), 'own');
    if (kind === 'multi') assert.equal(readFileSync(file, 'utf8'), 'old');
  }
  assert.equal(listActionTimeline(app).length, 0);
});

test('file undo previews the reverse diff and refuses cross-project, stale and renamed targets', async (t) => {
  const { app, b, file, write } = setup(t);
  writeFileSync(file, 'old');
  writeFileSync(join(b, 'app.txt'), 'new');
  await write();
  const [s] = listActionTimeline(app);
  assert.equal(s.binding?.workspace, 'alpha');
  assert.equal(s.binding?.runId, 42);
  await assert.rejects(rollbackActionSnapshot(app, s.id, { workspace: 'beta' }), /workspace/i);
  const p = await previewActionSnapshot(app, s.id, { workspace: 'alpha' });
  assert.match(p.diff, /-new\n\+old/);
  assert.equal(readFileSync(file, 'utf8'), 'new');
  writeFileSync(file, 'mine');
  await assert.rejects(rollbackActionSnapshot(app, s.id, { workspace: 'alpha', confirmation: p.confirmation }), /changed/i);
  const conflict = await previewActionSnapshot(app, s.id, { workspace: 'alpha' });
  assert.match(conflict.conflictDiff!, /mine/);
  assert.equal(conflict.confirmation, undefined);
  assert.equal(readFileSync(file, 'utf8'), 'mine');
  renameSync(file, join(b, 'moved.txt'));
  await assert.rejects(rollbackActionSnapshot(app, s.id, { workspace: 'alpha', confirmation: p.confirmation }), /changed/i);
  assert.equal(existsSync(file), false);
  assert.equal(readFileSync(join(b, 'app.txt'), 'utf8'), 'new');
  assert.equal(listActionTimeline(app)[0].status, 'applied');
});

test('a create, edit, undo and redo require fresh confirmation and survive a failed ledger update', async (t) => {
  const { app, ctx, file, write } = setup(t);
  await write();
  await editFileTool.run({ path: 'app.txt', old_string: 'new', new_string: 'edited' }, ctx);
  const [edit, create] = listActionTimeline(app);
  const opts = { workspace: 'alpha' };
  const undo = async (id: number) => rollbackActionSnapshot(app, id, { ...opts, confirmation: (await previewActionSnapshot(app, id, opts)).confirmation });
  await assert.rejects(rollbackActionSnapshot(app, edit.id, opts), /preview/i);
  app.store.db.exec("CREATE TRIGGER fail_restore BEFORE UPDATE ON action_timeline BEGIN SELECT RAISE(FAIL,'interrupted'); END");
  await assert.rejects(undo(edit.id));
  assert.equal(readFileSync(file, 'utf8'), 'edited');
  assert.equal(listActionTimeline(app).length, 2);
  app.store.db.exec('DROP TRIGGER fail_restore');
  await undo(edit.id);
  assert.equal(readFileSync(file, 'utf8'), 'new');
  await undo(create.id);
  assert.equal(existsSync(file), false);
  await undo(listActionTimeline(app)[0].id);
  assert.equal(readFileSync(file, 'utf8'), 'new');
  await rollbackActionSnapshot(app, create.id, opts);
  assert.equal(readFileSync(file, 'utf8'), 'new');
});

test('multi-edit snapshots keep the right content per file, and cancelled operations write nothing', async (t) => {
  const { app, a, ctx, file } = setup(t);
  writeFileSync(file, 'one');
  writeFileSync(join(a, 'next.txt'), 'two');
  const edits = [{ path: 'app.txt', old_string: 'one', new_string: '1' }, { path: 'next.txt', old_string: 'two', new_string: '2' }];
  const controller = new AbortController();
  await assert.rejects(editFileTool.run({ edits }, {
    ...ctx, signal: controller.signal, beginFileEdit: async (path, content) => {
      controller.abort();
      return ctx.beginFileEdit(path, content);
    },
  }), /cancelled/i);
  assert.equal(readFileSync(file, 'utf8'), 'one');
  assert.equal(listActionTimeline(app).length, 0);
  await editFileTool.run({ edits }, ctx);
  const rows = listActionTimeline(app);
  assert.equal(rows.length, 2);
  assert.equal(rows.find((s) => s.target === 'next.txt')?.beforeState?.content, 'two');
  assert.equal(rows.find((s) => s.target === 'app.txt')?.afterState?.content, '1');
});

test('manual and legacy claims lack trusted provenance, protected paths and links cannot be restored', async (t) => {
  const { app, a, b, file, write } = setup(t);
  await write('test', '.env');
  assert.equal(listActionTimeline(app).length, 0);
  await write();
  const [real] = listActionTimeline(app);
  const forged = recordActionSnapshot(app, { ...real, beforeState: { content: 'forged' } });
  const opts = { workspace: 'alpha' };
  assert.equal((await previewActionSnapshot(app, forged.id, opts)).confirmation, undefined);
  await assert.rejects(rollbackActionSnapshot(app, forged.id, opts), /preview.only/i);
  const p = await previewActionSnapshot(app, real.id, opts);
  const rollback = () => rollbackActionSnapshot(app, real.id, { ...opts, confirmation: p.confirmation });
  linkSync(file, join(b, 'linked'));
  await assert.rejects(rollback());
  assert.equal(readFileSync(file, 'utf8'), 'new');
  mkdirSync(join(a, 'src'));
  await write('new', 'src/data.txt');
  const nested = listActionTimeline(app)[0];
  const preview = await previewActionSnapshot(app, nested.id, opts);
  renameSync(join(a, 'src'), join(a, 'original'));
  writeFileSync(join(b, 'data.txt'), 'new');
  symlinkSync(b, join(a, 'src'), 'junction');
  await assert.rejects(rollbackActionSnapshot(app, nested.id, { ...opts, confirmation: preview.confirmation }));
  assert.equal(readFileSync(join(b, 'data.txt'), 'utf8'), 'new');
});

test('a real coding turn captures its edit in the active worktree only, and rejects a closed worktree', async (t) => {
  const { app, a, file } = setup(t);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Alex', '-c', 'user.email=alex@example.invalid', ...args], { cwd: a, stdio: 'ignore' });
  git('init', '-b', 'main');
  writeFileSync(file, 'old');
  git('add', 'app.txt');
  git('commit', '-m', 'one');
  app.worktrees = new Worktrees(app.store.db, app.now, gitRunner({}));
  app.tools.add(writeFileTool);
  app.settings.update({
    providers: [{ id: 'p', label: 'P', kind: 'openai-compatible', baseUrl: 'https://api.example.com/v1' }],
    defaultProviderId: 'p', defaultModel: 'm', toolPermissions: { write_file: 'auto' },
    disclosureAcceptedAt: app.now().toISOString(),
  });
  const conv = app.store.createConversation({ mode: 'coding', title: 'Theme work', workspace: 'alpha' });
  const tree = await app.worktrees.start({ conversationId: conv.id, workspace: 'alpha', wsDir: a, task: 'Try edits' });
  const path = join(app.worktrees.dirOf(tree, a), 'app.txt');
  app.script.push([call('w1', 'write_file', { path: 'app.txt', content: 'new' })], [...text('Done.')]);
  for await (const e of runTurn(app, conv.id, 'Update app.txt', undefined)) {
    if (e.type === 'error') assert.fail(e.message);
  }
  const [s] = listActionTimeline(app);
  assert.equal(s?.binding?.worktreeId, tree.id);
  const opts = { workspace: 'alpha', conversationId: conv.id };
  await assert.rejects(previewActionSnapshot(app, s.id, { workspace: 'alpha', conversationId: 'wrong' }), /worktree/i);
  const p = await previewActionSnapshot(app, s.id, opts);
  await rollbackActionSnapshot(app, s.id, { ...opts, confirmation: p.confirmation });
  assert.equal(readFileSync(path, 'utf8'), 'old');
  assert.equal(readFileSync(file, 'utf8'), 'old');
  const [redo] = listActionTimeline(app);
  await app.worktrees.discard(tree, a, { confirm: true });
  await assert.rejects(previewActionSnapshot(app, redo.id, opts), /worktree/i);
});

test('changing the Git revision blocks undo even when the file matches', async (t) => {
  const { app, a, file, write } = setup(t);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Alex', '-c', 'user.email=alex@example.invalid', ...args], { cwd: a, stdio: 'ignore' });
  git('init');
  git('commit', '--allow-empty', '-m', 'one');
  await write();
  const [s] = listActionTimeline(app);
  const p = await previewActionSnapshot(app, s.id, { workspace: 'alpha' });
  git('commit', '--allow-empty', '-m', 'two');
  await assert.rejects(rollbackActionSnapshot(app, s.id, { workspace: 'alpha', confirmation: p.confirmation }), /revision/i);
  assert.equal(readFileSync(file, 'utf8'), 'new');
});

test('owner API requires explicit workspace and preview, refuses unauthenticated clients and restricted tools', async (t) => {
  const { dir, app, ctx, file, write } = setup(t);
  await write();
  const [s] = listActionTimeline(app);
  const auth = new OwnerAuth(dir, () => app.now());
  const server = createSaraServer({ app, auth, webDir: join(ROOT, 'web') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/time-travel/' + s.id;
  const post = (path: string, body: unknown, owner = true) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(owner ? { authorization: 'Bearer ' + auth.newToken } : {}) }, body: JSON.stringify(body) });
  const opts = { workspace: 'alpha' };
  assert.equal((await post('/preview', opts, false)).status, 401);
  assert.equal((await post('/rollback', {})).ok, false);
  assert.equal((await post('/rollback', opts)).ok, false);
  const p = await (await post('/preview', opts)).json();
  assert.ok(p.confirmation);
  assert.equal((await post('/rollback', { workspace: 'beta', confirmation: p.confirmation })).ok, false);
  const tool = createTimeTravelTool(() => ({ ...app, demo: true }));
  assert.equal(tool.asksFirst?.({ action: 'rollback' }), true);
  await assert.rejects(tool.run({ action: 'rollback', snapshotId: s.id, confirmation: p.confirmation }, ctx));
  const ownerTool = createTimeTravelTool(() => app);
  app.tools.add(writeFileTool);
  app.settings.update({ toolPermissions: { write_file: 'never' } });
  await assert.rejects(ownerTool.run({ action: 'rollback', snapshotId: s.id, confirmation: p.confirmation }, ctx), /disabled/i);
  assert.equal(existsSync(file), true);
  assert.equal((await post('/rollback', { ...opts, confirmation: p.confirmation })).status, 200);
  assert.equal(existsSync(file), false);
});
