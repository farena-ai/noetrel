/**
 * Noetrel 9.0.1 regression tests — Discord multi-speaker grounding across mirrored owner turns:
 * Reproduces the real #private handoff where HaterOfGnomes (owner, mirrored via `fromOwner: true`)
 * describes his 7-monitor desk, Sara replies to him, and Scott6897 speaks next ("im broke").
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  discordSpeakerRule,
  partnerSpeakerGrounding,
  speakerHistory,
  stripSpeakerMarkerEcho,
} from '../src/discord-speaker.ts';
import type { StoredMessage } from '../src/store.ts';

const ROOT = join(import.meta.dirname, '..');

function mkMsg(
  id: number,
  role: 'user' | 'assistant',
  content: string,
  meta?: Record<string, unknown>,
): StoredMessage {
  return {
    id,
    conversationId: 'conv-private',
    role,
    content,
    meta: meta as StoredMessage['meta'],
    createdAt: '2026-12-26T16:48:00.000Z',
  };
}

test('9.0.1: mirrored owner turns get distinct account label, cross-speaker assistant replies name addressee, and incoming speaker switch is flagged', () => {
  const scottKey = '02e3a75246e188ad38b0a59ea76a9f33';
  const rows: StoredMessage[] = [
    mkMsg(1, 'user', '[HaterOfGnomes]: 7 monitors, 1 TV which is an 8th monitor, and windows, mac, and linux all on one desk.', { fromOwner: true }),
    mkMsg(2, 'assistant', "seven monitors plus a TV and three OSes is not a desk — you've got all three platforms live on it.", { fromOwner: true }),
    mkMsg(3, 'user', '[Scott6897]: about to see if that 2tb ssd you gave works, waiting on 4tb cause im broke', { discordSpeaker: scottKey }),
  ];

  const marked = speakerHistory(rows, rows[2]!);
  assert.equal(marked.length, 3);

  // 1. Owner line is NOT labeled "unverified speaker" — explicitly marked as room owner & NOT latest sender
  assert.doesNotMatch(marked[0]!.content, /unverified speaker/i);
  assert.match(marked[0]!.content, /other account 1, room owner — NOT latest sender/);

  // 2. Sara's earlier reply to HaterOfGnomes explicitly tags who she was replying to (NOT Scott6897)
  assert.match(marked[1]!.content, /\(your earlier reply to HaterOfGnomes, NOT to Scott6897\)/);

  // 3. Incoming Scott6897 turn explicitly flags the speaker switch from HaterOfGnomes
  assert.match(marked[2]!.content, /\(latest sender: Scott6897 — speaker switched from HaterOfGnomes;/);

  // 4. Partner speaker grounding explicitly names Scott6897 vs HaterOfGnomes
  const grounding = partnerSpeakerGrounding(rows, rows[2]!);
  assert.match(grounding, /replying ONLY to Scott6897 right now — NOT to HaterOfGnomes/);
  assert.match(grounding, /Never attribute HaterOfGnomes's desk, monitors, hardware/);

  // 5. Personal recall questions by Scott still exclude owner lines completely
  const recallQ = mkMsg(4, 'user', '[Scott6897]: what did I tell you about my build?', { discordSpeaker: scottKey });
  const recallHist = speakerHistory([...rows, recallQ], recallQ);
  assert.ok(!recallHist.some((m) => m.content.includes('7 monitors')), 'personal recall must exclude mirrored owner lines');
});

test('9.0.1: stripSpeakerMarkerEcho cleans leaked parenthetical markers and keepup SUMMARY_SYSTEM forbids "the user"', () => {
  assert.equal(
    stripSpeakerMarkerEcho('(your earlier reply to HaterOfGnomes, NOT to Scott6897) yeah storage prices are brutal right now'),
    'yeah storage prices are brutal right now',
  );
  assert.equal(
    stripSpeakerMarkerEcho('(latest sender: Scott6897 — speaker switched from HaterOfGnomes) good luck with the 2TB drive!'),
    'good luck with the 2TB drive!',
  );
  assert.equal(stripSpeakerMarkerEcho('normal reply (with parenthetical)'), 'normal reply (with parenthetical)');

  assert.match(discordSpeakerRule, /your earlier reply to X/);
  const keepup = readFileSync(join(ROOT, 'src/bridges/keepup.ts'), 'utf8');
  assert.match(keepup, /Never write "the user"/);
  const discordBridge = readFileSync(join(ROOT, 'src/bridges/discord.ts'), 'utf8');
  assert.match(discordBridge, /stripSpeakerMarkerEcho/);
});
