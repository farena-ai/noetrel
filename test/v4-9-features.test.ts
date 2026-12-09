import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearMissionRuns, consumeSteerNotes, isMissionPaused, pauseMissionRun, steerMissionRun, subscribeMissionEvents, upsertMissionRun } from '../src/mission-control.ts';
import { runPostEditDiagnostics } from '../src/post-edit-diag.ts';
import { listWorkspaceTree, readWorkspacePreview } from '../src/stream-terminal.ts';
import { buildSideBySideDiff } from '../src/git-hunks.ts';
import { forkConversationFrom } from '../src/fork-chat.ts';
import { createManualBackup, listServerBackups, pruneOldBackups } from '../src/backup-manager.ts';
import { globalInstantSearch } from '../src/global-search.ts';

describe('Noetrel 4.9.0 — Live SSE Mission Control, Diagnostics, Streaming Explorer, Split Diff, Fork, Backups & Global Search', () => {
  it('streams Mission Control events, pauses, and drains mid-turn steering notes', () => {
    clearMissionRuns();
    const events: string[] = [];
    const unsub = subscribeMissionEvents((ev) => events.push(ev.kind));
    try {
      upsertMissionRun({ id: 'r1', title: 'Fix API', role: 'coder', status: 'running', step: 1 });
      pauseMissionRun('r1');
      assert.equal(isMissionPaused('r1'), true);
      steerMissionRun('r1', 'Keep changes minimal');
      assert.equal(isMissionPaused('r1'), false);
      assert.deepEqual(consumeSteerNotes('r1'), ['Keep changes minimal']);
      assert.deepEqual(consumeSteerNotes('r1'), []);
      assert.ok(events.includes('upsert'));
      assert.ok(events.includes('pause'));
      assert.ok(events.includes('steer'));
    } finally {
      unsub();
      clearMissionRuns();
    }
  });

  it('runs fast post-edit diagnostics on broken JSON and JS files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'noetrel-49-diag-'));
    try {
      const badJson = join(dir, 'broken.json');
      writeFileSync(badJson, '{ "a": }', 'utf8');
      const r1 = await runPostEditDiagnostics(dir, badJson);
      assert.equal(r1?.ok, false);
      assert.ok((r1?.lines.length ?? 0) > 0);

      const goodJs = join(dir, 'ok.js');
      writeFileSync(goodJs, 'export const x = 42;\n', 'utf8');
      const r2 = await runPostEditDiagnostics(dir, goodJs);
      assert.equal(r2?.ok, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists workspace file tree safely and previews text files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'noetrel-49-tree-'));
    try {
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'src', 'index.ts'), 'export const hi = 1;\n', 'utf8');
      const tree = listWorkspaceTree(dir);
      assert.ok(tree.some((e) => e.path === 'src/index.ts' && e.kind === 'file'));
      const prev = readWorkspacePreview(dir, 'src/index.ts');
      assert.match(prev?.content ?? '', /hi = 1/);
      assert.equal(readWorkspacePreview(dir, '../escape.txt'), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses unified diff into side-by-side split rows', () => {
    const raw = [
      'diff --git a/src/a.ts b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
    ].join('\n');
    const files = buildSideBySideDiff(raw);
    assert.equal(files.length, 1);
    assert.equal(files[0]!.additions, 1);
    assert.equal(files[0]!.deletions, 1);
    assert.ok(files[0]!.rows.some((r) => r.leftKind === 'del' && r.rightKind === 'add'));
  });

  it('forks a conversation cleanly up to a given message id', () => {
    const convs = new Map<string, any>([
      ['c1', { id: 'c1', title: 'Auth refactor', mode: 'coding', workspace: 'main', providerId: null, model: null, private: false, projectId: null }],
    ]);
    const msgs = new Map<string, any[]>([
      ['c1', [
        { id: 1, role: 'user', content: 'hi' },
        { id: 2, role: 'assistant', content: 'hello' },
        { id: 3, role: 'user', content: 'later' },
      ]],
    ]);
    const res = forkConversationFrom(
      {
        getConversation: (id: string) => convs.get(id),
        messages: (id: string) => msgs.get(id) ?? [],
        createConversation: (input: any) => {
          const c = { id: 'c2', ...input };
          convs.set('c2', c);
          msgs.set('c2', []);
          return c;
        },
        addMessage: (id: string, role: any, content: string, meta?: any) => {
          const arr = msgs.get(id)!;
          const m = { id: arr.length + 1, role, content, meta };
          arr.push(m);
          return m;
        },
      } as never,
      tmpdir(),
      'c1',
      2,
    );
    assert.equal(res.ok, true);
    assert.equal(res.copiedMessages, 2);
    assert.equal(res.title, 'Fork: Auth refactor');
  });

  it('lists, creates, and prunes backups cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'noetrel-49-bak-'));
    try {
      writeFileSync(join(dir, 'sara.db'), 'sqlite-stub', 'utf8');
      const c1 = createManualBackup(dir);
      assert.equal(c1.ok, true);
      writeFileSync(join(dir, 'backups', 'old-1.db'), '1', 'utf8');
      writeFileSync(join(dir, 'backups', 'old-2.db'), '2', 'utf8');
      assert.equal(listServerBackups(dir).backups.length, 3);
      const pruned = pruneOldBackups(dir, 1);
      assert.equal(pruned.removed, 2);
      assert.equal(listServerBackups(dir).backups.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('searches chats, archived chats, memories, rules, and files globally', () => {
    const dir = mkdtempSync(join(tmpdir(), 'noetrel-49-search-'));
    try {
      mkdirSync(join(dir, 'workspaces', 'demo'), { recursive: true });
      writeFileSync(join(dir, 'workspaces', 'demo', 'NOETREL.md'), '- Always use strict TypeScript\n', 'utf8');
      writeFileSync(join(dir, 'workspaces', 'demo', 'billing.ts'), 'export const x = 1;\n', 'utf8');
      const hits = globalInstantSearch(
        {
          dataDir: dir,
          store: {
            listConversations: () => [
              { id: 'c1', title: 'Billing bug', mode: 'coding', workspace: 'demo', archivedAt: null },
              { id: 'c2', title: 'Old billing notes', mode: 'chat', workspace: 'demo', archivedAt: '2026-01-01' },
            ],
          },
          memory: {
            list: () => [{ id: 1, kind: 'fact', content: 'Billing runs on Stripe' }],
          },
        } as never,
        'billing',
        'demo',
      );
      const kinds = new Set(hits.map((h) => h.kind));
      assert.ok(kinds.has('chat'));
      assert.ok(kinds.has('archived'));
      assert.ok(kinds.has('memory'));
      assert.ok(kinds.has('file'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
