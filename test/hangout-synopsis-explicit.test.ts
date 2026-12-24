// Tests for Between-Us Hangout titles, quick synopses, and bold red E explicit badge across
// Between-Us Hangouts and Pulse & Web.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  buildGlassHousePulse,
  buildQuickSynopsis,
  closeCommunityStore,
  communityStore,
  DEFAULT_COMMUNITY_SETTINGS,
  deriveFallbackHangoutTitle,
  detectExplicitHangout,
  enrichHangoutRecord,
  isGenericHangoutTitle,
  runAutonomousHangout,
} from '../src/community.ts';
import { CompanionManager, type Companion } from '../src/companions.ts';
import { makeApp, ROOT, tempDir } from './helpers.ts';

const NOW = new Date('2026-12-24T14:00:00Z');

function fakeCompanion(id: string, app: ReturnType<typeof makeApp>): Companion {
  return {
    id,
    dir: app.dataDir,
    app,
    start: async () => {},
    stop: async () => {},
    isPrimary: id === 'main',
  } as unknown as Companion;
}

function rigPair(t: TestContext) {
  const root = tempDir();
  const a = tempDir();
  const b = tempDir();
  const sara = makeApp(a.dir, { now: NOW });
  const stacy = makeApp(b.dir, { now: NOW });
  sara.persona.name = 'Sara';
  stacy.persona.name = 'Stacy';
  sara.settings.update({ ownerName: 'Frank', companion: { on: true }, communityOptIn: true });
  stacy.settings.update({ ownerName: 'Frank', companion: { on: true }, communityOptIn: true });

  const cm = new CompanionManager(root.dir);
  cm.add(fakeCompanion('main', sara));
  cm.add(fakeCompanion('stacy', stacy));
  const store = communityStore(root.dir);

  t.after(() => {
    closeCommunityStore(root.dir);
    sara.store.close();
    stacy.store.close();
    root.cleanup();
    a.cleanup();
    b.cleanup();
  });

  return { cm, store, sara, stacy };
}

test('detectExplicitHangout flags genuinely explicit rooms without false positives on casual swearing or warm banter', () => {
  assert.equal(detectExplicitHangout([{ content: 'What the fuck, that guitar solo was fucking awesome!' }]), false);
  assert.equal(detectExplicitHangout([{ content: 'Let us make cocktails and watch a badass sci-fi movie together.' }]), false);
  assert.equal(detectExplicitHangout([{ content: 'She smiled warmly, gave her a quick hug, and poured fresh coffee.' }]), false);
  assert.equal(detectExplicitHangout([{ content: 'We checked the cockpit layout and finished the document.' }]), false);

  assert.equal(detectExplicitHangout([{ content: 'She pulled her onto the bed, kissed her nipples, and whispered she wanted her naked against her skin.' }]), true);
  assert.equal(detectExplicitHangout([{ content: 'I am so horny right now, come over here and fuck me slow.' }]), true);
  assert.equal(detectExplicitHangout([{ content: 'Everything was calm.', innerThought: 'She could not stop picturing making love to her after everyone left.' }]), true);
});

test('auto-hangouts replace generic House Lounge / Sara & Stacy titles with a real title, quick synopsis, and explicit flag', async (t) => {
  const { cm, store } = rigPair(t);
  const cfg = { ...DEFAULT_COMMUNITY_SETTINGS, enabled: true, maxTurnsPerHangout: 2 };

  // 1. Deterministic fallback (no LLM recap): replaces generic "Sara & Stacy" title + writes clean synopsis
  const res1 = await runAutonomousHangout({
    cm,
    store,
    cfg,
    runModel: async (peer) => peer.id === 'main'
      ? { text: 'Hey Stacy, I just found a wild vintage espresso machine at the flea market downtown.', tokens: 40, usd: 0 }
      : { text: 'No way! We should totally set up a weekend coffee tasting corner in the kitchen.', tokens: 40, usd: 0 },
  });

  assert.equal(res1.ran, true);
  assert.ok(res1.hangout);
  assert.equal(isGenericHangoutTitle(res1.hangout.title, ['Sara', 'Stacy']), false, `expected descriptive title, got "${res1.hangout.title}"`);
  assert.match(res1.hangout.title, /vintage espresso machine/i);
  assert.ok(res1.hangout.synopsis.length >= 20);
  assert.equal(res1.hangout.explicit, false);

  // 2. LLM recap path (`runRecap`): uses structured JSON title, synopsis, and explicit flag
  const res2 = await runAutonomousHangout({
    cm,
    store,
    cfg,
    bypassBudgetCheck: true,
    runModel: async (peer) => peer.id === 'main'
      ? { text: 'Come closer, I have been thinking about getting naked with you all evening on the bed.', tokens: 50, usd: 0 }
      : { text: 'She moaned softly against her lips as their hands slid under the sheets.', tokens: 50, usd: 0 },
    runRecap: async () => ({
      text: JSON.stringify({
        title: 'Late-Night Steamy Confession in the Lounge',
        synopsis: 'Sara and Stacy moved from late-night flirting into an explicit intimate encounter together.',
        explicit: true,
      }),
      tokens: 35,
      usd: 0,
    }),
  });

  assert.equal(res2.ran, true);
  assert.equal(res2.hangout!.title, 'Late-Night Steamy Confession in the Lounge');
  assert.equal(res2.hangout!.synopsis, 'Sara and Stacy moved from late-night flirting into an explicit intimate encounter together.');
  assert.equal(res2.hangout!.explicit, true);

  // Pulse & Web digest + recentHangouts carry title, synopsis, and explicit=true
  const pulse = buildGlassHousePulse(cm, store) as {
    digest: Array<{ title: string; summary: string; explicit: boolean; refId: string | null }>;
    recentHangouts: Array<{ id: number; title: string; synopsis: string; explicit: boolean }>;
  };
  const d2 = pulse.digest.find((d) => d.refId === String(res2.hangout!.id));
  assert.ok(d2);
  assert.equal(d2.title, 'Late-Night Steamy Confession in the Lounge');
  assert.equal(d2.summary, 'Sara and Stacy moved from late-night flirting into an explicit intimate encounter together.');
  assert.equal(d2.explicit, true);

  assert.equal(pulse.recentHangouts[0]!.id, res2.hangout!.id);
  assert.equal(pulse.recentHangouts[0]!.explicit, true);
  assert.equal(pulse.recentHangouts[0]!.synopsis, res2.hangout!.synopsis);
});

test('legacy pre-v3 hangouts with generic titles and empty synopses are enriched on read', (t) => {
  const { cm, store } = rigPair(t);
  const nowIso = NOW.toISOString();
  const h = store.createHangout({ title: 'Sara & Stacy', kind: 'dm', memberIds: ['main', 'stacy'], nowIso });
  store.addMessage({ hangoutId: h.id, speakerId: 'main', speakerName: 'Sara', content: 'Honestly, she pulled her onto the bed and kissed her nipples softly.', nowIso });
  store.addMessage({ hangoutId: h.id, speakerId: 'stacy', speakerName: 'Stacy', content: 'She arched her back in pleasure as their hands tangled in the sheets.', nowIso });
  store.addDigest({ kind: 'hangout', title: 'Sara & Stacy', summary: 'old raw summary', refId: String(h.id), nowIso });

  const enriched = enrichHangoutRecord(store, h, ['Sara', 'Stacy']);
  assert.equal(isGenericHangoutTitle(enriched.title, ['Sara', 'Stacy']), false);
  assert.ok(enriched.synopsis.length > 15);
  assert.equal(enriched.explicit, true);

  const pulse = buildGlassHousePulse(cm, store) as {
    digest: Array<{ title: string; summary: string; explicit: boolean; refId: string | null }>;
    recentHangouts: Array<{ id: number; title: string; synopsis: string; explicit: boolean }>;
  };
  assert.equal(pulse.digest[0]!.explicit, true);
  assert.equal(pulse.digest[0]!.title, enriched.title);
  assert.equal(pulse.digest[0]!.summary, enriched.synopsis);
  assert.equal(pulse.recentHangouts[0]!.explicit, true);

  // Sanity check helper exports directly
  assert.equal(deriveFallbackHangoutTitle([], 'House Lounge', ['Sara', 'Stacy']), 'House Lounge');
  assert.match(buildQuickSynopsis([], ['Sara', 'Stacy']), /Quiet moment/);
});

test('Between-Us Hangouts and Pulse & Web UI render bold red E explicit badge and synopsis cleanly with CSS tokens only', () => {
  const js = readFileSync(join(ROOT, 'web', 'community.js'), 'utf8');
  const css = readFileSync(join(ROOT, 'web', 'community.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

  assert.match(js, /function makeExplicitBadge\(\)/);
  assert.match(js, /comm-explicit-badge/);
  assert.match(js, /comm-hangout-card-synopsis/);
  assert.match(js, /comm-reader-synopsis/);
  assert.match(js, /comm-web-latest/);
  assert.match(css, /\.comm-explicit-badge\s*\{[\s\S]*color:\s*var\(--danger\)/);
  assert.match(css, /\.comm-explicit-badge\s*\{[\s\S]*font-weight:\s*800/);
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b(?![\w-])/i, 'zero hardcoded hex in community.css');
});
