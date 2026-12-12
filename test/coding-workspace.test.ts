import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { listWorkspaceTree, readWorkspacePreview } from '../src/stream-terminal.ts';
import { staticModules } from '../src/static-version.ts';
import test from 'node:test';
// @ts-expect-error Browser modules are plain JavaScript.
import { watchWorkspace, diagnostic, shellOutcome } from '../web/coding-state.js';

test('late Git replies cannot repaint another project, including A to B to A', async () => {
  let workspace = 'alpha';
  const pending: Array<(value: string) => void> = [];
  const paints: string[] = [];
  const watcher = watchWorkspace(() => workspace, () => new Promise<string>(resolve => pending.push(resolve)), (ws: string, data?: string) => {
    if (data) paints.push(ws + data);
  });
  const a = watcher.refresh();
  const same = watcher.refresh();
  assert.equal(pending.length, 1);
  workspace = 'beta';
  const b = watcher.refresh();
  workspace = 'alpha';
  const latest = watcher.refresh();
  pending[2]!('fresh');
  pending[1]!('wrong');
  pending[0]!('stale');
  await Promise.all([a, b, latest, same]);
  assert.deepEqual(paints, ['alphafresh']);
});

test('links only workspace-relative diagnostic locations', () => {
  assert.deepEqual(diagnostic('FAIL at src/invoice.ts:42:9'), { path: 'src/invoice.ts', line: 42 });
  for (const path of ['../private.ts', '/etc/passwd', 'C:/outside.ts', 'app/../../private.js', 'https://host/app.js']) {
    assert.equal(diagnostic(path + ':12:4'), null);
  }
});

test('workspace previews reject private paths and external links and cap text reads', t => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-preview-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const root = join(dir, 'project');
  mkdirSync(root);
  mkdirSync(join(dir,'other'));
  writeFileSync(join(dir,'other','file.txt'), 'outside');
  writeFileSync(join(root,'.env.local'), 'synthetic');
  writeFileSync(join(root,'large.txt'), 'abc'.repeat(50000));
  symlinkSync(join(dir,'other'),join(root,'elsewhere'),'junction');
  assert.equal(readWorkspacePreview(root,'.env.local'), null);
  assert.equal(readWorkspacePreview(root,'elsewhere/file.txt'), null);
  assert.deepEqual(listWorkspaceTree(root).map(x => x.path), ['large.txt']);
  assert.deepEqual(readWorkspacePreview(root,'large.txt',5), { path:'large.txt', content:'abcab', truncated:true });
  assert.equal(readWorkspacePreview(root,'large.txt',1_000_000)?.content.length,65536);
});

test('the coding entry is independent of the full shell and optional integrations load on demand', () => {
  const root = join(process.cwd(), 'web');
  const code = staticModules(root, 'coding.js', 'coding-test');
  assert.ok(code.includes('coding-state.js'));
  assert.ok(!code.includes('app.js'));
  const full = staticModules(root, 'app.js', 'coding-test');
  for (const name of ['teams','whatsapp','imessage','slack','signal','matrix']) {
    assert.ok(!full.includes(name + '.js'), name);
  }
});

test('command receipts honor the execution header even when tool transport succeeded', () => {
  assert.deepEqual(shellOutcome('[exit code 1, 0.1s (no sandbox)]'), { code: '1', failed: true });
  assert.deepEqual(shellOutcome('[exit code 0]\n[exit code 1]'), { code: '0', failed: false });
  for (const line of ['[exit code none, 1.0s]', '[timed out after 30s, 30.0s]', '[timed out, 1.0s, ran in a sandbox copy (isolated)]']) {
    assert.equal(shellOutcome(line).failed, true);
  }
  assert.deepEqual(shellOutcome('unrecognized'), { code: null, failed: false });
});
