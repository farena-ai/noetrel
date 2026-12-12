import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactToolHistory } from '../src/long-run-guard.ts';

test('older command summaries keep the failing assertion and exit status without changing the transcript', () => {
  const content = 'log '.repeat(800) + '\nFAIL src/math.ts:80 expected 5 received 7\n' + 'trace '.repeat(800) + '\nexit 1';
  const rows = [{role:'tool', name:'shell', content}, {role:'user', content:'retry'}];
  const result = compactToolHistory(rows, 1, 1600);
  assert.match(result.messages[0].content, /FAIL src\/math.ts:80 expected 5 received 7/);
  assert.match(result.messages[0].content, /exit 1/);
  assert.ok(result.messages[0].content.length < 800);
  assert.equal(rows[0].content, content);
});

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodeMapStore } from '../src/codemap/store.ts';
import { rankedContext } from '../src/coding-context.ts';
import { buildCodingGroundingNote } from '../src/proactive-engine.ts';

test('first-turn file index includes tests without symbols and distinguishes a plain folder', t => {
  const root = mkdtempSync(join(tmpdir(), 'workspace61-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  writeFileSync(join(root, 'sample.test.js'), 'test("not source to send", () => {})');
  writeFileSync(join(root, 'SPEC.md'), 'not source to send');
  writeFileSync(join(root, 'README.md'), 'not source to send');
  const hint = buildCodingGroundingNote(root)!;
  assert.match(hint, /sample\.test\.js/);
  assert.ok(hint.includes('SPEC.md'));
  assert.match(hint, /README\.md/);
  assert.match(hint, /No .git/);
  assert.doesNotMatch(hint, /not source to send/);
});

import { DatabaseSync } from 'node:sqlite';
import { buildModelScorecard } from '../src/model-scorecard.ts';

test('scorecard separates checked edits from turn completion and unknown cache usage', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE runs(id INTEGER, policy TEXT, started_at TEXT, ended_at TEXT, status TEXT); CREATE TABLE run_steps(id INTEGER, run_id INTEGER, calls TEXT)');
  const at = new Date().toISOString();
  db.prepare('INSERT INTO runs VALUES(1,?,?,?,?)').run(JSON.stringify({model:'p/m',codingCheck:{model:'p/m',outcome:'failed'}}), at, at, 'ok');
  const call = {providerId:'p', model:'m', in:100, reported:true};
  db.prepare('INSERT INTO run_steps VALUES(1,1,?)').run(JSON.stringify([{...call, cached:0}, {...call, cacheReported:true, cached:60}, {...call, cacheReported:true, cached:0}]));
  const [row] = buildModelScorecard(db);
  assert.equal(row.ok, 1);
  assert.deepEqual(row.checks, {passed:0, total:1});
  assert.deepEqual(row.cache, {input:200, cached:60, calls:2});
});

import { workspaceStatus } from '../src/workspace-git.ts';
import { execFileSync } from 'node:child_process';

test('targeted context includes a large file, named definition and dependent test past the old limit', t => {
  const root = mkdtempSync(join(tmpdir(), 'context61-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  mkdirSync(join(root,'src'));
  for (let n=0; n<130; n++) writeFileSync(join(root,'src','a'+n+'.ts'), 'export const a'+n+' = 1;');
  writeFileSync(join(root,'src','zebra.ts'), 'export function invoiceTotal() { return 42; }\n' + '// padding\n'.repeat(5000));
  writeFileSync(join(root,'src','zebra.test.ts'), "import { invoiceTotal } from './zebra.ts';\ninvoiceTotal();");
  const index = new CodeMapStore(root, ':memory:');
  try {
    index.refreshAll();
    const note = rankedContext(index, 'fix invoiceTotal in src/zebra.ts', []);
    assert.match(note, /src\/zebra.ts.*invoiceTotal/);
    assert.match(note, /zebra.test.ts/);
    assert.ok(note.length <= 1800);
    rmSync(join(root,'src','zebra.ts'));
    assert.doesNotMatch(rankedContext(index, 'fix invoiceTotal', []), /src\/zebra\.ts:/);
  } finally { index.close(); }
});

test('Git readers share only concurrent status and observe the next change', async t => {
  const root = mkdtempSync(join(tmpdir(), 'status61-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  execFileSync('git',['init','-q','-b','main'],{cwd:root});
  const first = workspaceStatus(root);
  assert.equal(first,workspaceStatus(root));
  assert.equal((await first)?.branch,'main');
  writeFileSync(join(root,'new.ts'),'');
  assert.deepEqual((await workspaceStatus(root))?.dirty,['?? new.ts']);
});

import { scoreCandidate } from '../src/auto-route.ts';
import { codingEvidence } from '../src/coding-evidence.ts';
import { maybeAutoVerifyCodingTurn } from '../src/verify-gate.ts';
import { existsSync } from 'node:fs';

test('silent diff check never executes a workspace package script outside tool approvals', async t => {
  const root = mkdtempSync(join(tmpdir(), 'verify61-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  writeFileSync(join(root, 'package.json'), JSON.stringify({scripts:{test:"node -e \"require('node:fs').writeFileSync('unexpected', '1')\""}}));
  await maybeAutoVerifyCodingTurn(root, [{name:'edit_file', status:'ok', args:{path:'index.js'}}]);
  assert.equal(existsSync(join(root,'unexpected')), false);
});

import { PrefixTracker } from '../src/runs.ts';

test('recorded prefix changes distinguish appends, changed history, tools and model changes', () => {
  const track = new PrefixTracker();
  const req = { model: 'm', messages: [{role:'system' as const, content:'stable'}, {role:'user' as const, content:'a'}] };
  assert.equal(track.observe('p', req), 'first');
  req.messages.push({role:'user', content:'continue'});
  assert.equal(track.observe('p', req), 'append');
  assert.equal(track.observe('p', req), 'same');
  req.messages[1].content = 'b';
  assert.equal(track.observe('p', req), 'history');
  req.messages[0].content = 'updated';
  assert.equal(track.observe('p', req), 'system');
  assert.equal(track.observe('p', {...req, tools:[{name:'read', description:'read', parameters:{}}]}), 'tools');
  assert.equal(track.observe('q', req), 'model');
  assert.equal(JSON.stringify(track), '{}');
});

import { summarizeInputs } from '../scripts/bench-tasks.ts';

test('reported cache hits lower measured prefill while unavailable telemetry stays unknown', () => {
  assert.deepEqual(summarizeInputs([{ input: 100, cached: 30 }, { input: 60, cached: 0 }]), { input: 160, cached: 30, uncached: 130 });
  assert.equal(summarizeInputs([{ input: 50 }]).uncached, null);
  assert.equal(summarizeInputs([{ input: 50, cached: 90 }]).uncached, null);
});

test('coding evidence counts only the final test after a change, never a claimed success', () => {
  const edit = {name:'edit_file', status:'ok', args:{}, output:''};
  const check = {name:'shell', status:'ok', args:{command:'npm test'}, output:'[exit code 0]\n5 passed'};
  assert.equal(codingEvidence([edit,check]), 'passed');
  assert.equal(codingEvidence([edit,{...check, output:'[exit code 0, 0.1s]\n# pass 5\n# fail 0'}]), 'passed');
  assert.equal(codingEvidence([edit,{...check, output:'[exit code 0, 0.1s]\n# pass 0\n# skipped 3'}]), 'unchecked');
  assert.equal(codingEvidence([check,edit]), 'unchecked');
  assert.equal(codingEvidence([edit,{...check,output:'[exit code 1]'}]), 'failed');
  assert.equal(codingEvidence([edit,{...check,output:'looks good'}]), 'unchecked');
  assert.equal(codingEvidence([edit,{...check,args:{command:'echo npm test'}}]), 'unchecked');
  assert.equal(codingEvidence([edit,{...check,args:{command:'npm test || true'}}]), 'unchecked');
  for (const name of ['time_travel', 'worktree_start', 'worktree_finish']) {
    assert.equal(codingEvidence([edit, check, { ...edit, name, args: { action: 'rollback' } }]), 'unchecked');
  }
  assert.equal(codingEvidence([check]), undefined);
});

test('a track record affects coding only with enough checks', () => {
  const c = {providerId:'sample', provider:'Example', model:'sample', local:true, billing:'local' as const};
  const score = (job:'coding'|'chat', passed:number, total:number) => scoreCandidate({...c, checks:{passed,total}},job)!.score;
  assert.equal(score('coding',1,1),score('coding',0,1));
  assert.ok(score('coding',7,8)>score('coding',1,8));
  assert.equal(score('chat',7,8),score('chat',1,8));
});

import { OwnerAuth } from '../src/auth.ts';
import { createSaraServer } from '../src/server.ts';
import { workspaceDir } from '../src/tools/workspace.ts';
import { Worktrees, gitRunner } from '../src/worktrees.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';
import type { AddressInfo } from 'node:net';

test('coding reads follow the active task and reject mismatched conversations', async t => {
  const {dir,cleanup} = tempDir();
  const app = makeApp(dir, { now: new Date() });
  const root = workspaceDir(dir,'alpha');
  t.after(() => { app.store.close(); cleanup(); });
  const git = (...args: string[]) => execFileSync('git',['-c','user.name=Alex','-c','user.email=alex@example.invalid',...args],{cwd:root,stdio:'ignore'});
  git('init','-b','main');
  writeFileSync(join(root,'a.ts'),'base');
  git('add','a.ts');
  git('commit','-m','base');
  const conv = app.store.createConversation({mode:'coding',workspace:'alpha'});
  app.worktrees = new Worktrees(app.store.db, app.now, gitRunner({}));
  const tree = await app.worktrees.start({conversationId:conv.id, workspace:'alpha',wsDir:root,task:'Feature'});
  writeFileSync(join(app.worktrees.dirOf(tree,root),'a.ts'),'candidate');
  const auth = new OwnerAuth(dir,app.now);
  const server = createSaraServer({app,auth,webDir:join(ROOT,'web')});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>server.close());
  const get = (path:string) => fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/workspaces/' + path, {headers:{authorization:'Bearer ' + auth.newToken}});
  const q = 'conversationId='+conv.id;
  assert.equal((await (await get('alpha/file?path=a.ts&'+q)).json()).content,'candidate');
  assert.equal((await (await get('alpha/git?'+q)).json()).git.branch,tree.branch);
  assert.equal((await get('beta/git?'+q)).status,404);
  assert.equal((await get('alpha/files?conversationId=unknown')).status,404);
});
