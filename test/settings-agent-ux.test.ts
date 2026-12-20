// Settings Panel UX & Agent Isolation UI tests:
// - Persistent Agent Switcher, universal Scope Badges, 2-zone rail, Scope Filter pills,
// - her-companions visible in Simple view, her-workflows registered cleanly with tips/howto/i18n.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ROOT } from './helpers.ts';

const web = (f: string) => readFileSync(join(ROOT, 'web', f), 'utf8');
const html = web('index.html');
const navSrc = web('settings-nav.js');
const css = web('settings3.css');

const own = await import(pathToFileURL(join(ROOT, 'web', 'own-choices.js')).href);
const home = await import(pathToFileURL(join(ROOT, 'web', 'settings-home.js')).href);

test('pageScope accurately classifies agent-owned, inheriting, and server-wide Settings pages', () => {
  for (const id of ['her-character', 'her-voice', 'her-workflows', 'co-discord', 'co-telegram', 'you-knows', 'you-briefing', 'ab-skills']) {
    assert.equal(own.pageScope(id), 'agent', `${id} is agent-owned`);
  }
  for (const id of ['models-default', 'models-routes', 'ab-tools', 'ab-precise', 'pj-safety', 'dh-usage', 'ab-projects']) {
    assert.equal(own.pageScope(id), 'inherit', `${id} inherits with per-agent override`);
  }
  for (const id of ['her-companions', 'her-hey', 'models-providers', 'dh-backups', 'dh-updates', 'household', 'dh-safety']) {
    assert.equal(own.pageScope(id), 'server', `${id} is server-wide`);
  }
  assert.equal(own.hasOwnOverride('pj-safety', ['sandboxGate']), true);
  assert.equal(own.hasOwnOverride('pj-safety', ['thinking']), false);
  assert.equal(own.hasOwnOverride('models-default', ['historyBudgetMode']), true);
});

test('Settings shell has persistent Agent Switcher, Scope Filter pills, Scope Bar, 2-zone rail, and her-workflows page', () => {
  assert.ok(html.includes('id="settings-agent-bar"'));
  assert.ok(html.includes('id="settings-agent-select"'));
  assert.ok(html.includes('id="settings-scope-filter"'));
  assert.ok(html.includes('id="settings-scope-bar"'));
  assert.ok(html.includes('data-page="her-workflows"'));
  assert.ok(html.includes('id="wf-cadence-mode"'));
  assert.ok(html.includes('id="wf-cadence-sec"'));
  assert.ok(html.includes('id="wf-jobs"'));

  // her-companions is promoted into Simple view; her-workflows stays in Expert view (still searchable).
  assert.equal(home.isExpertSetting('her-companions'), false);
  assert.equal(home.isExpertSetting('her-workflows'), true);

  // 2-zone visual rail headers and scope filter helpers exist in settings-nav.js and settings3.css.
  assert.match(navSrc, /Companion & everyday/);
  assert.match(navSrc, /Server & system/);
  assert.match(navSrc, /export function matchesScopeFilter/);
  assert.match(css, /\.s3-agent-bar\b/);
  assert.match(css, /\.s3-scope-bar\b/);
  assert.match(css, /\.s3-scope-filter\b/);
  assert.match(css, /\.s3-nav-zone\b/);
});

test('her-workflows has tips, howto entries, search keywords, and 5-language translations', () => {
  const tips = JSON.parse(web('tips.json')) as { pages: Record<string, [string, string]> };
  const howto = JSON.parse(web('howto.json')) as Record<string, { id: string; show?: string }[]>;
  assert.ok(tips.pages['her-workflows']?.[0]);
  assert.ok(tips.pages['her-workflows'][0].length <= 260);
  assert.ok(howto['her-workflows']?.length >= 2);
  for (const q of howto['her-workflows']) {
    if (q.show) assert.ok(html.includes(`id="${q.show.slice(1)}"`), `howto target ${q.show} exists`);
  }
  for (const lang of ['es', 'fr', 'de', 'pt-BR', 'it']) {
    const d = JSON.parse(web(`i18n/${lang}.json`)) as Record<string, string>;
    for (const k of ['Workflows and timing', 'Only {name}', 'All agents (Server-wide)', 'Strict isolation active', 'Companion & everyday', 'Server & system']) {
      assert.ok(d[k] && d[k] !== k, `${lang}: ${k}`);
    }
  }
});
