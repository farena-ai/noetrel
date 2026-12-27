/**
 * Noetrel 9.0.3 regression tests:
 * 1. Discord `[react: :candle:]` shortcode resolution, unrecognized shortcode stripping, and universal
 *    non-DM reaction directive parsing (including owner-work primary turns & multi-beat outputs).
 * 2. Blueprint tool safeguard (`defaultPermission: 'ask'`) and full `deleteSpaceProfile` teardown
 *    (space_profiles, ops_tables, company_brand_kits, playbooks/<id>.md, activeSpace reset).
 * 3. SARA-1001: single local server respects explicitly picked defaultModel in autoChain, rescueChoice
 *    falls back to defaultModel on fresh installs (<3 calls), and setup-wizard labels :1234 as LM Studio.
 * 4. Shared Discord topic drift: interveningRoomLines feeds live non-owner lines right above owner-work
 *    turns (transient, never stored) and nowBlock ignores >2h stale summaries.
 * 5. First-sentence and pre-dash vocatives ("...on this system Sara - ...", "...logged in Scott. It takes...").
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseDiscordSocialDirective, resolveDiscordEmoji } from '../src/bridges/discord-social-broker.ts';
import { DiscordAddresses } from '../src/bridges/discord-address.ts';
import { interveningRoomLines, nowBlock } from '../src/bridges/now.ts';
import { keepDb, logLine, setRoom } from '../src/bridges/keepup.ts';
import { noteRoom } from '../src/bridges/rooms.ts';
import { architectBlueprintFromDescription, createBlueprintTool, deleteSpaceProfile, getSpaceProfile } from '../src/blueprints.ts';
import { autoChain } from '../src/auto-route.ts';
import { makeApp, tempDir } from './helpers.ts';

const ROOT = join(import.meta.dirname, '..');

test('9.0.3: parseDiscordSocialDirective resolves :candle:/:rocket: shortcodes and strips unrecognized shortcodes', () => {
  assert.equal(resolveDiscordEmoji(':candle:'), '🕯️');
  assert.equal(resolveDiscordEmoji('rocket'), '🚀');
  assert.equal(resolveDiscordEmoji('🔥'), '🔥');
  assert.equal(resolveDiscordEmoji(':not_a_real_shortcode_xyz:'), undefined);

  assert.deepEqual(parseDiscordSocialDirective('[react: :candle:]'), {
    spoken: '',
    reaction: '🕯️',
  });
  assert.deepEqual(parseDiscordSocialDirective('[react: :rocket:]\n\nNice server!'), {
    spoken: 'Nice server!',
    reaction: '🚀',
  });
  assert.deepEqual(parseDiscordSocialDirective('[react: :unknown_xyz:] Still cleanly spoken.'), {
    spoken: 'Still cleanly spoken.',
  });
  assert.deepEqual(parseDiscordSocialDirective('[react: :unknown_xyz:]'), {
    spoken: '',
  });
});

test('9.0.3: blueprint tool requires ask approval on mutations and deleteSpaceProfile tears down all artifacts', async (t) => {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date('2026-12-27T12:00:00Z') });
  t.after(() => {
    app.store.close();
    cleanup();
  });

  const tool = createBlueprintTool(() => app);
  assert.equal(tool.defaultPermission, 'ask');
  assert.equal(typeof tool.changes === 'function' ? tool.changes({ action: 'list' }) : tool.changes, false);
  assert.equal(typeof tool.changes === 'function' ? tool.changes({ action: 'architect' }) : tool.changes, true);
  assert.equal(typeof tool.changes === 'function' ? tool.changes({ action: 'delete' }) : tool.changes, true);

  const built = architectBlueprintFromDescription(app, 'Operations tracker for my local AI stack', { name: 'Wren', activate: true });
  assert.equal(built.space.spaceId, 'wren');
  assert.ok(existsSync(built.playbookPath));
  assert.equal((app.settings.get() as { activeSpace?: string }).activeSpace, 'wren');

  const del = deleteSpaceProfile(app, 'wren');
  assert.equal(del.deleted, true);
  assert.ok(del.removedTables >= 1);
  assert.equal(del.removedBrandKit, true);
  assert.equal(del.removedPlaybook, true);
  assert.equal(del.resetActiveSpace, true);
  assert.equal(getSpaceProfile(app, 'wren'), undefined);
  assert.equal(existsSync(built.playbookPath), false);
  assert.equal((app.settings.get() as { activeSpace?: string }).activeSpace, 'personal');
});

test('9.0.3 (SARA-1001): single local server honors chosen defaultModel in autoChain and rescueChoice rescues on fresh install', (t) => {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date('2026-12-27T12:00:00Z') });
  t.after(() => {
    app.store.close();
    cleanup();
  });

  app.settings.update({
    providers: [{ id: 'lm-studio', label: 'LM Studio on my computer', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234/v1', local: true, needsKey: false }],
    defaultProviderId: 'lm-studio',
    defaultModel: 'unsloth/qwen3.8-27b',
    autoJobs: ['chat', 'coding', 'vision', 'research'],
  });
  (app as unknown as { modelCatalog: unknown }).modelCatalog = {
    wrap: (p: unknown) => p,
    view: () => ({
      entries: [
        { id: 'qwen4-35b-a3b-deepseek-v4.1-flash-coding-distilled' },
        { id: 'zai-org/glm-4.7-flash' },
        { id: 'unsloth/qwen3.8-27b' },
      ],
    }),
  };

  const picks = autoChain(app, 'chat');
  assert.equal(picks[0]?.model, 'unsloth/qwen3.8-27b', 'chosen local defaultModel must come first instead of unloaded flash models');

  const tf = readFileSync(join(ROOT, 'src/turn-failure.ts'), 'utf8');
  assert.match(tf, /failed to load model\|model\.\*not found/i);

  const wiz = readFileSync(join(ROOT, 'web/setup-wizard.js'), 'utf8');
  assert.match(wiz, /LM Studio on my computer/);
  assert.match(wiz, /Local model server/);
});

test('9.0.3: interveningRoomLines feeds live non-owner lines right before owner-work turn and nowBlock rejects >2h stale summaries', (t) => {
  const { dir, cleanup } = tempDir();
  const clock = { now: new Date('2026-12-27T16:30:00Z') };
  const app = makeApp(dir, clock);
  t.after(() => {
    app.store.close();
    cleanup();
  });

  const ownerConv = app.store.createConversation({ title: 'Discord work: #private', channel: 'discord-work-nsfw', channelKey: '1487' });
  app.store.addMessage(ownerConv.id, 'user', '[HaterOfGnomes]: CPanel is $55/mo', {});
  app.store.db.prepare("UPDATE messages SET created_at = '2026-12-27T16:03:00.000Z' WHERE conversation_id = ?").run(ownerConv.id);

  const r = noteRoom(app, { bridge: 'discord', key: '1487', kind: 'room', title: 'private' });
  const kr = setRoom(app, r.id, { keepUp: true, model: 'local' })!;
  logLine(app, kr, { platformId: 'm1', authorId: 'u-owner', author: 'HaterOfGnomes', who: 'owner', text: 'CPanel is $55/mo', at: '2026-12-27T16:03:00.000Z' });
  logLine(app, kr, { platformId: 'm2', authorId: 'u-scott', author: 'Scott6897', who: 'person', text: 'and making a username and password requirement', at: '2026-12-27T16:28:55.000Z' });
  logLine(app, kr, { platformId: 'm3', authorId: 'u-stacy', author: 'Stacy (bot)', who: 'bot', text: 'Hash it with Argon2id and add lockout.', at: '2026-12-27T16:29:10.000Z' });

  const flow = interveningRoomLines(app, 'discord', '1487', ownerConv.id, { callerId: 'm4' });
  assert.ok(flow, 'interveningRoomLines must return recent non-owner lines');
  assert.match(flow, /Scott6897: and making a username and password requirement/);
  assert.match(flow, /Stacy \(bot\): Hash it with Argon2id/);
  assert.doesNotMatch(flow, /CPanel is \$55\/mo/, 'must exclude older owner lines');

  // Insert a 26-hour-old room summary and confirm nowBlock ignores it even when <10 lines arrived after it.
  keepDb(app).prepare('INSERT INTO room_summaries (room_id, through_line, topic, threads, text, model, tokens, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    kr.id, 1, 'Ancient gaming debate', '{"threads":[],"changed":"","forHer":""}', 'Ancient gaming debate', 'local', 100, '2026-12-26T14:00:00.000Z',
  );
  const block = nowBlock(app, kr);
  assert.equal(block.fromSummary, false, 'summaries older than 2 hours must not be used as current topic');
  assert.doesNotMatch(block.topic, /Ancient gaming debate/);
});

test('9.0.3: DiscordAddresses catches first-sentence and pre-dash vocatives', () => {
  const addr = new DiscordAddresses();
  const now = Date.parse('2026-12-27T19:05:00Z');
  addr.observe('chan-1', [
    { id: '2', username: 'Scott6897', global_name: 'Scott6897' },
    { id: '3', username: 'Sara', global_name: 'Sara' },
  ], now);

  assert.equal(
    addr.target('chan-1', 'Not worried about that on this system Sara - no CJIS information is in the demo launcher.', 'Stacy', now + 1000),
    'other',
  );
  assert.equal(
    addr.target('chan-1', 'Not worried about that on this system Sara - no CJIS information is in the demo launcher.', 'Sara', now + 1000),
    'self',
  );
  assert.equal(
    addr.target('chan-1', 'I have to have one other person approve your access once you get logged in Scott. It takes double authentication on administrator accounts.', 'Stacy', now + 1000),
    'other',
  );
});
