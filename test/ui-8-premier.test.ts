// Noetrel 8.0.0 Premier UI, Guided Setup, Mega-Page Sub-Tabs & Living Community Workspace tests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ROOT } from './helpers.ts';

const web = (f: string) => readFileSync(join(ROOT, 'web', f), 'utf8');
const html = web('index.html');
const n50Js = web('noetrel-50.js');
const n50Css = web('noetrel-50.css');
const commCss = web('community.css');
const s3Css = web('settings3.css');

const searchMod = await import(pathToFileURL(join(ROOT, 'web', 'settings-search.js')).href);
const tabsMod = await import(pathToFileURL(join(ROOT, 'web', 'settings-tabs.js')).href);
const guidesMod = await import(pathToFileURL(join(ROOT, 'web', 'guided-setups.js')).href);

test('8.0.0 Phase 1: Left dock disambiguates Quick Controls vs Settings, labels Spaces, and adds Setup & Guides ring', () => {
  assert.match(n50Js, /bQuick\.id = 'n50-quick-btn'/);
  assert.match(n50Js, /bSettings\.id = 'n50-settings-btn'/);
  assert.match(n50Js, /bGuides\.id = 'n50-guides-btn'/);
  assert.match(n50Js, /guidesBadge\.id = 'n50-guides-badge'/);
  assert.match(n50Js, /bSpace\.id = 'n50-space-btn'/);
  assert.match(n50Js, /spacePop\.id = 'n50-space-pop'/);
  assert.match(n50Css, /#n50-space-pop\b/);
  assert.match(n50Css, /\.n50-guides-badge\b/);
  assert.match(n50Css, /dialog\.gs-dialog\b/);
});

test('8.0.0 Phase 2: Settings re-classifies What Sara knows under Sara, adds group sub-dividers, Compare button, and Intent Action Cards', () => {
  assert.ok(html.includes('data-page="you-knows" data-group="Sara" data-title="What Sara knows"'));
  assert.ok(html.includes('id="settings-compare-btn"'));
  assert.ok(html.includes('id="settings-compare-pop"'));
  assert.ok(html.includes('id="settings-intents"'));
  assert.ok(html.includes('id="settings-guide-banner"'));

  const hits = [
    ['discord voice', 'intent-discord'],
    ['free local voice', 'intent-voice'],
    ['too expensive', 'intent-spend'],
    ['private local', 'intent-privacy'],
    ['stream deck', 'intent-remote'],
    ['add companion', 'intent-community'],
    ['boundaries', 'intent-boundaries'],
    ['ollama', 'intent-ai-brain'],
  ] as const;
  for (const [q, expectedId] of hits) {
    const res = searchMod.matchIntents(q) as { id: string }[];
    assert.ok(res.length >= 1, `matchIntents("${q}") returns at least 1 intent`);
    assert.equal(res[0]!.id, expectedId, `matchIntents("${q}") top hit`);
  }
  assert.deepEqual(searchMod.matchIntents('a'), []);
});

test('8.0.0 Phase 3: Mega-page sub-tabs classify headings cleanly and wire revealTabForElement into howto.js', () => {
  const megaIds = Object.keys(tabsMod.MEGA_PAGE_TABS);
  assert.deepEqual(megaIds.sort(), ['co-discord', 'co-phone', 'dh-devices', 'dh-policy', 'her-relationship', 'her-voice', 'you-details']);
  assert.equal(tabsMod.classifyCardTab('co-discord', 'Connection'), 'connect');
  assert.equal(tabsMod.classifyCardTab('co-discord', 'Voice channel'), 'voice');
  assert.equal(tabsMod.classifyCardTab('co-discord', 'Other bots'), 'advanced');
  assert.equal(tabsMod.classifyCardTab('her-relationship', 'Romantic and sexual exclusivity'), 'boundaries');
  assert.equal(tabsMod.classifyCardTab('her-relationship', 'Conversation flow and realism'), 'realism');
  assert.equal(tabsMod.classifyCardTab('dh-devices', 'If you lose your token'), 'recovery');
  assert.equal(tabsMod.classifyCardTab('you-details', 'Car and house upkeep', 'you-upkeep'), 'upkeep');
  assert.equal(tabsMod.classifyCardTab('co-phone', 'iPhone Shortcuts', 'co-shortcuts'), 'shortcuts');

  const howtoJs = web('howto.js');
  assert.match(howtoJs, /revealTabForElement\(hit\)/);
  assert.match(s3Css, /\.s3-subtabs\b/);
});

test('8.0.0 Phase 4: All 6 Guided Setup Steppers map to real Settings pages or Community tabs', () => {
  assert.equal(guidesMod.GUIDED_SETUPS.length, 6);
  const pageIds = new Set([...html.matchAll(/data-page="([\w-]+)"/g)].map((m) => m[1]));
  const commTabs = new Set(['pulse', 'hangouts', 'board', 'council', 'mind', 'podcast', 'lab', 'house', 'settings']);
  for (const g of guidesMod.GUIDED_SETUPS) {
    assert.ok(g.steps.length >= 3, `${g.id} has >= 3 steps`);
    for (const p of g.pages) assert.ok(pageIds.has(p), `${g.id} page ${p} exists`);
    for (const st of g.steps) {
      if (st.page) assert.ok(pageIds.has(st.page), `${g.id}.${st.id} page ${st.page} exists`);
      if (st.communityTab) assert.ok(commTabs.has(st.communityTab), `${g.id}.${st.id} community tab ${st.communityTab} exists`);
    }
  }
  assert.equal(guidesMod.guideForPage('co-discord')?.id, 'discord');
  assert.equal(guidesMod.guideForPage('her-voice')?.id, 'voice');
  assert.equal(guidesMod.guideForPage('models-providers')?.id, 'ai-brain');
});

test('8.0.0 Phase 5: Living Community upgraded to full-bleed workspace with 3-section left sub-rail and zero hex literals', () => {
  assert.match(html, /class="comm-workspace"/);
  assert.match(html, /class="comm-rail"/);
  assert.match(html, /id="comm-guide-open"/);
  assert.match(html, /Living House/);
  assert.match(html, /Studios &amp; Labs/);
  assert.match(html, /House Setup/);
  assert.match(commCss, /\.comm-workspace\b/);
  assert.match(commCss, /\.comm-rail\b/);
  assert.doesNotMatch(commCss.replace(/\/\*[\s\S]*?\*\//g, ''), /#[0-9a-f]{3,8}\b/i, 'community.css uses theme tokens only');
});
