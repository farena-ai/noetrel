/**
 * Noetrel 9.0.2 regression tests:
 * 1. Trailing-vocative human addressing with casual suffixes ("...if you want to use some Scott LOL") -> 'other'.
 * 2. Casual "i dropped it" never triggers false-positive 'attach' missing-claim retry while real media drops still do.
 * 3. Pre-save speaker-marker stripping in chat.ts, owner-handle grounding & short-reaction cue in turn-context.ts,
 *    photo description enrichment in discord.ts, and local-model room summary token cap floor in keepup.ts.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DiscordAddresses } from '../src/bridges/discord-address.ts';
import { checkClaims } from '../src/receipts.ts';

const ROOT = join(import.meta.dirname, '..');

test('9.0.2: DiscordAddresses catches trailing human vocatives followed by LOL/haha/emojis', () => {
  const addr = new DiscordAddresses();
  const now = Date.parse('2026-12-26T20:00:00Z');
  addr.observe('chan-1', [{ id: '2', username: 'Scott6897', global_name: 'Scott6897' }], now);

  assert.equal(
    addr.target('chan-1', 'I have plenty of space if you want to use some Scott LOL', 'Sara', now + 1000),
    'other',
  );
  assert.equal(
    addr.target('chan-1', 'I have plenty of space if you want to use some Scott 😂', 'Stacy', now + 1000),
    'other',
  );
  assert.equal(
    addr.target('chan-1', 'Appreciate you, Scott haha', 'Sara', now + 1000),
    'other',
  );
  assert.equal(
    addr.target('chan-1', 'Can you check the server Sara LOL', 'Sara', now + 1000),
    'self',
  );
});

test('9.0.2: casual "i dropped it" never triggers false-positive missing-attachment claim while real photo drops still do', () => {
  const casual = checkClaims(
    "yeah, PRESERVED_AS_ORIGINAL was my miss, i dropped it and that's on me. without a stable record id you're just counting rows.",
    [],
    [],
    { attached: false },
  );
  assert.equal(
    casual.filter((c) => c.kind === 'attach').length,
    0,
    'casual "i dropped it" must not trigger a missing attachment retry',
  );

  const realPhoto = checkClaims('I dropped the screenshot for you.', [], [], { attached: false });
  assert.equal(realPhoto.filter((c) => c.kind === 'attach').length, 1);

  const realInto = checkClaims('I dropped it in here for you.', [], [], { attached: false });
  assert.equal(realInto.filter((c) => c.kind === 'attach').length, 1);
});

test('9.0.2: chat.ts strips speaker markers before saving, turn-context grounds owner handle, discord.ts enriches room_lines photos, and room summary slider allows up to 60/day', () => {
  assert.match(readFileSync(join(ROOT, 'src/chat.ts'), 'utf8'), /stripSpeakerMarkerEcho\(content\)/);
  const tc = readFileSync(join(ROOT, 'src/turn-context.ts'), 'utf8');
  assert.match(tc, /NEVER confuse \$\{ownerHandle \|\| ownerLabel\}/);
  assert.match(tc, /brief 1–3 word reaction/);
  assert.match(readFileSync(join(ROOT, 'src/bridges/discord.ts'), 'utf8'), /\[Photo: \$\{cleanDesc\}\]/);
  assert.match(readFileSync(join(ROOT, 'web/index.html'), 'utf8'), /id="rm-per-day"[^>]*max="60"/);
});
