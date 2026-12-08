import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveConversationsSafely, createSafeArchiveTool, DELETE_REFUSAL_NOTICE } from '../src/safe-archive.ts';
import { alwaysRespondModelFor, forServer } from '../src/bridges/discord-servers.ts';
import { DEFAULT_DISCORD, type DiscordSettings } from '../src/bridges/discord.ts';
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

  it('wires Live Command Inspector, Opt-In Auto-Update, and Discord Always Respond card in web/index.html', () => {
    const html = readFileSync('web/index.html', 'utf8');
    assert.ok(html.includes('id="n48-inspector"'));
    assert.ok(html.includes('id="up-auto-install"'));
    assert.ok(html.includes('id="dc-ar-enabled"'));
    assert.ok(html.includes('id="dc-ar-model"'));
    assert.ok(html.includes('id="dc-ar-guilds"'));
    assert.ok(html.includes('id="dc-ar-channels"'));
  });

  it('4.8.2: enables people & bots in Discord Always Respond channels and resolves Always Respond model selector', () => {
    const cfg: DiscordSettings = {
      ...DEFAULT_DISCORD,
      allowServers: false,
      answerBots: false,
      alwaysRespondProviderId: 'anthropic',
      alwaysRespondModel: 'claude-sonnet-4',
      servers: [
        {
          id: '111111111111111111',
          alwaysRespond: true,
          alwaysRespondChannelIds: ['222222222222222222'],
          skipChannelIds: ['333333333333333333'],
        },
        {
          id: '444444444444444444',
          answer: 'off',
          alwaysRespond: true,
        },
      ],
    };
    const allowed = forServer(cfg, '111111111111111111', '222222222222222222');
    assert.equal(allowed.allowServers, true);
    assert.equal(allowed.answerBots, true);

    const otherChan = forServer(cfg, '111111111111111111', '999999999999999999');
    assert.equal(otherChan.allowServers, false);
    assert.equal(otherChan.answerBots, false);

    const skipped = forServer(cfg, '111111111111111111', '333333333333333333');
    assert.equal(skipped.allowServers, false);
    assert.equal(skipped.answerBots, false);

    const closed = forServer(cfg, '444444444444444444', '555555555555555555');
    assert.equal(closed.allowServers, false);
    assert.equal(closed.answerBots, false);

    assert.deepEqual(alwaysRespondModelFor(cfg, '111111111111111111'), {
      providerId: 'anthropic',
      model: 'claude-sonnet-4',
    });
  });

  it('4.8.2: exposes archive_conversations tool that archives safely and refuses permanent delete', async () => {
    const convs = new Map([
      ['c1', { id: 'c1', title: 'Old standup notes', projectId: 7, archivedAt: null as string | null }],
    ]);
    const tool = createSafeArchiveTool(() => ({
      store: {
        listConversations: () => [...convs.values()],
        getConversation: (id: string) => convs.get(id),
        updateConversation: (id: string, patch: { archived?: boolean }) => {
          const cur = convs.get(id);
          if (cur && patch.archived !== undefined) cur.archivedAt = patch.archived ? new Date().toISOString() : null;
        },
      },
    } as never));
    const refused = await tool.run({ intent: 'delete', ids: ['c1'] }, {} as never);
    assert.equal(refused, DELETE_REFUSAL_NOTICE);
    assert.equal(convs.get('c1')?.archivedAt, null);

    const archived = await tool.run({ query: 'standup' }, {} as never);
    assert.match(archived, /project archive/);
    assert.ok(convs.get('c1')?.archivedAt);
  });
});
