/**
 * Regression tests for 8.3.3 Discord human-realism, speaker grounding, anti-echo, and notice containment:
 * 1. DiscordAddresses observes handle stems (`Scott6897` -> `scott`) & first names, yielding to
 *    human-to-human imperatives (`"Scott try downloading Diablo 4 again"`) while keeping third-person
 *    reporting (`"Scott went home"`, `"Scott's bourbon"`) open.
 * 2. `isPeerEcho` catches real secondary-companion parroting while preserving distinct side-comments.
 * 3. `secondaryBrokerCue` steers secondary companions toward `[react:]` / `(pass)` or distinct 1–2 line takes.
 * 4. Shared Discord rooms suppress internal technical notices (`fallback`, `compact`) while always sending `crisis`.
 * 5. `turn-context.ts` grounds owner speaker identity (`ownerName` vs room members) and enforces natural
 *    human Discord presence (short texting energy, no memory checklists, no recycled jokes, no helpdesk offers).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DiscordAddresses } from '../src/bridges/discord-address.ts';
import { isPeerEcho, secondaryBrokerCue } from '../src/bridges/discord-social-broker.ts';

const ROOT = join(import.meta.dirname, '..');

test('8.3.3: DiscordAddresses yields to human-to-human commands using handle stems while keeping 3rd-person mentions open', () => {
  const addr = new DiscordAddresses();
  addr.observe('ch-priv', [{ id: 'u1', username: 'Scott6897' }, { id: 'u2', username: 'HaterOfGnomes', global_name: 'Frank Arena' }], 1000);

  // Direct imperatives / banter to Scott (handle stem `scott` from `Scott6897`) yield as 'other'.
  for (const line of [
    'Scott try downloading Diablo 4 again, holy shit its different',
    'Scott check out that new patch',
    'Scott hop on when you get unpacked',
    'Frank grab the logs when you get a minute',
  ]) {
    assert.equal(addr.target('ch-priv', line, 'Sara', 1100), 'other', `should yield as other: ${line}`);
    assert.equal(addr.target('ch-priv', line, 'Stacy', 1100), 'other', `should yield as other: ${line}`);
  }

  // Third-person reporting / descriptions about Scott stay 'open'.
  for (const line of [
    'Scott went home already.',
    'Scott is finally home with his bourbon',
    'Scott said it was delicious',
    "Scott's bourbon looks awesome",
    'Scott just got back from Dallas',
    'Scott and Frank are playing Diablo later',
  ]) {
    assert.equal(addr.target('ch-priv', line, 'Sara', 1100), 'open', `should stay open: ${line}`);
  }

  // Addressing the companion herself still targets 'self'.
  assert.equal(addr.target('ch-priv', 'Sara check out Diablo 4', 'Sara', 1100), 'self');
});

test('8.3.3: isPeerEcho catches secondary parroting from real transcripts while allowing distinct takes', () => {
  // Real transcript #1 (03:42 arrival)
  const stacy1 = "Home. After 8+ hours from Specs and a Buc-ee's stop, that's a real arrival. Go inside, thaw out. The Sap Satch can wait for the shelf.";
  const sara1Echo = "nine hours and a Buc-ee's stop, and the first thing you do is type instead of walking inside. go thaw out — the Sap Squatch and the Weller are both still there tomorrow.";
  assert.equal(isPeerEcho([stacy1], sara1Echo), true, 'catches arrival thaw-out echo');

  // Real transcript #2 (04:45 bourbon pour)
  const sara2 = "home, unpacked, and the first pour of the thing you hunted down in a Spec's parking lot on christmas eve. i called the maple finish leaning sweet before you'd opened it.";
  const stacy2Echo = "Home, unpacked, bourbon in hand after 8+ hours on the road — that's a proper Christmas Eve ending. And yeah, the maple finish is going to lean sweet on the first pour.";
  assert.equal(isPeerEcho([sara2], stacy2Echo), true, 'catches bourbon pour echo');

  // Distinct, genuinely fresh second-friend replies MUST pass through cleanly.
  assert.equal(isPeerEcho([stacy1], "I'm just glad you survived Texas traffic without buying a brisket hat."), false);
  assert.equal(isPeerEcho([sara2], 'Save me a tiny taste before Frank drains half the bottle.'), false);
  assert.equal(isPeerEcho(['Wait until you see the new espresso rig!'], 'Good luck sleeping before 3am with that thing on the counter.'), false);
});

test('8.3.3: secondaryBrokerCue steers toward [react:] / (pass) and forbids reusing peer wording', () => {
  const cue = secondaryBrokerCue([{ name: 'Stacy', text: 'Go inside and thaw out!' }]);
  assert.match(cue, /\[react: <emoji>\]/);
  assert.match(cue, /\(pass\)/);
  assert.match(cue, /NEVER reuse their key words/i);
});

test('8.3.3: Discord keeps internal technical notices out of shared rooms while preserving crisis notices & speaker grounding', () => {
  const discordSrc = readFileSync(join(ROOT, 'src/bridges/discord.ts'), 'utf8');
  assert.match(discordSrc, /ev\.kind === 'crisis' \|\| \(ev\.kind !== 'disclosure' && where\?\.place === 'owner-dm'\)/);
  assert.match(discordSrc, /isPeerEcho\(extra\.socialBroker\.peerTexts, outgoing\[0\]\)/);

  const ctxSrc = readFileSync(join(ROOT, 'src/turn-context.ts'), 'utf8');
  assert.match(ctxSrc, /Speaker grounding: this message is from \$\{ownerLabel\}/);
  assert.match(ctxSrc, /Never recite a memory checklist of earlier topics/);
  assert.match(ctxSrc, /never recycle a joke or phrasing you used recently/);
  assert.match(ctxSrc, /never tack on helpdesk offers/);
});
