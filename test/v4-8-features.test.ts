import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveConversationsSafely, DELETE_REFUSAL_NOTICE } from '../src/safe-archive.ts';
import { DEFAULT_SPACES, resolveSpace } from '../src/spaces.ts';
import { listCanvasDocs, saveCanvasDoc } from '../src/canvas-store.ts';
import { cleanAutoUpdateConfig, DEFAULT_AUTO_UPDATE, shouldTriggerAutoUpdate } from '../src/auto-update.ts';
import { GroupRooms } from '../src/group.ts';

describe('Noetrel 4.8.0 — Live Canvas, Right Panel Rewrite, Spaces, Group Model Pickers, Auto-Update & Safe Archive', () => {
  it('archives project chats to their project archive and standalone chats to general archive, while refusing permanent delete', () => {
    const convs = new Map<string, { id: string; title: string; projectId: number | null; archivedAt: string | null }>([
      ['c-proj', { id: 'c-proj', title: 'Auth refactor', projectId: 12, archivedAt: null }],
      ['c-gen', { id: 'c-gen', title: 'Weekend ideas', projectId: null, archivedAt: null }],
    ]);
    const store = {
      getConversation: (id: string) => convs.get(id) as never,
      updateConversation: (id: string, patch: { archived?: boolean }) => {
        const c = convs.get(id);
        if (c && patch.archived) c.archivedAt = '2026-12-08T00:00:00Z';
        return c as never;
      },
    };
    const rProj = archiveConversationsSafely(store, ['c-proj']);
    assert.equal(rProj.ok, true);
    assert.equal(rProj.scope, 'project');
    assert.equal(convs.get('c-proj')!.projectId, 12);
    assert.ok(convs.get('c-proj')!.archivedAt);

    const rGen = archiveConversationsSafely(store, ['c-gen']);
    assert.equal(rGen.scope, 'general');
    assert.ok(DELETE_REFUSAL_NOTICE.toLowerCase().includes('data protection'));
  });

  it('resolves Noetrel Spaces cleanly and defaults to Deep Code', () => {
    assert.equal(DEFAULT_SPACES.length, 4);
    assert.equal(resolveSpace('personal').tone, 'companion');
    assert.equal(resolveSpace('homelab').id, 'homelab');
    assert.equal(resolveSpace('unknown-space').id, 'deep-code');
  });

  it('persists and lists Interactive Live Canvas documents in SQLite', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const saved = saveCanvasDoc(db, { id: 'cv-1', conversationId: 'conv-1', title: 'Dashboard', kind: 'html', content: '<h1>Hi</h1>' });
      assert.equal(saved.title, 'Dashboard');
      const docs = listCanvasDocs(db, 'conv-1');
      assert.equal(docs.length, 1);
      assert.equal(docs[0]!.content, '<h1>Hi</h1>');
    } finally {
      db.close();
    }
  });

  it('keeps opt-in auto-update OFF by default and only triggers when enabled and idle', () => {
    assert.equal(DEFAULT_AUTO_UPDATE.enabled, false);
    assert.equal(shouldTriggerAutoUpdate({ config: DEFAULT_AUTO_UPDATE, updateAvailable: true, activeTurns: 0, activeJobs: 0, activeCalls: 0 }).trigger, false);
    const enabled = cleanAutoUpdateConfig({ enabled: true, backupBeforeUpdate: false });
    assert.equal(shouldTriggerAutoUpdate({ config: enabled, updateAvailable: true, activeTurns: 1, activeJobs: 0, activeCalls: 0 }).reason, 'busy');
    const go = shouldTriggerAutoUpdate({ config: enabled, updateAvailable: true, activeTurns: 0, activeJobs: 0, activeCalls: 0 });
    assert.equal(go.trigger, true);
    assert.equal(go.action, 'update-nobackup');
  });

  it('persists per-companion memberModels overrides on GroupRooms', () => {
    const dir = mkdtempSync(join(tmpdir(), 'noetrel-48-group-'));
    try {
      const rooms = new GroupRooms(dir);
      const created = rooms.create({ title: 'Devs', members: ['sara', 'mia', 'nova'], turnStyle: 'fits', banter: 1, private: false }, new Date());
      const updated = rooms.update(created.id, {
        memberModels: {
          sara: { providerId: 'anthropic', model: 'claude-sonnet-4' },
          mia: { providerId: 'openai', model: 'gpt-5' },
        },
      });
      assert.equal(updated?.memberModels?.sara?.model, 'claude-sonnet-4');
      assert.equal(updated?.memberModels?.mia?.model, 'gpt-5');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wires Live Command Inspector and Opt-In Auto-Update checkbox in web/index.html', () => {
    const html = readFileSync('web/index.html', 'utf8');
    assert.ok(html.includes('id="n48-inspector"'));
    assert.ok(html.includes('id="up-auto-install"'));
  });
});
