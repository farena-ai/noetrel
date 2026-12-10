import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyNaturalLanguageSetting } from '../src/nl-settings.ts';

test('Noetrel 5.0 — Natural-language settings helper applies safe toggles and rejects unknown prompts', () => {
  let state: Record<string, any> = {
    activeSpace: 'code',
    autoUpdate: { enabled: false },
    updateBackup: true,
    nextAsk: { mode: 'off' },
    discord: { alwaysRespond: false, servers: { g1: { alwaysRespond: false } } },
  };
  const fakeApp: any = {
    settings: {
      get: () => state,
      update: (patch: Record<string, any>) => {
        state = { ...state, ...patch };
      },
    },
    workspaces: {
      list: () => [{ name: 'demo' }],
    },
  };

  const r1 = applyNaturalLanguageSetting(fakeApp, 'Switch to Personal space and turn on auto-update');
  assert.equal(r1.ok, true);
  assert.equal(r1.space, 'personal');
  assert.equal(r1.autoUpdate, true);
  assert.equal(state.activeSpace, 'personal');
  assert.equal(state.autoUpdate.enabled, true);

  const r2 = applyNaturalLanguageSetting(fakeApp, 'Enable Discord Always Respond and turn off pre-update backup');
  assert.equal(r2.ok, true);
  assert.equal(r2.discordAlwaysRespond, true);
  assert.equal(r2.updateBackup, false);
  assert.equal(state.discord.alwaysRespond, true);
  assert.equal(state.discord.servers.g1.alwaysRespond, true);
  assert.equal(state.updateBackup, false);

  const r3 = applyNaturalLanguageSetting(fakeApp, 'Make me a sandwich');
  assert.equal(r3.ok, false);
  assert.equal(r3.applied.length, 0);
});

test('Noetrel 5.0 — Clean search bar (no Ctrl K badges) and 5.0 UI wiring in web/index.html', () => {
  const html = readFileSync(join(process.cwd(), 'web', 'index.html'), 'utf8');
  assert.ok(html.includes('href="/noetrel-50.css"'), 'web/index.html must load /noetrel-50.css');
  assert.ok(!html.includes('<kbd>Ctrl K</kbd>'), 'web/index.html must not embed Ctrl K badges inside search controls');
  const js = readFileSync(join(process.cwd(), 'web', 'noetrel-50.js'), 'utf8');
  assert.ok(js.includes('export function initNoetrel50'));
  assert.ok(js.includes('n50-rail'));
  assert.ok(js.includes('n50-workbench'));
  assert.ok(js.includes('/api/settings/nl-apply'));

  // Regression guard: every relative ES module import in web/noetrel-*.js must resolve to a real file on disk
  for (const mod of ['noetrel-48.js', 'noetrel-49.js', 'noetrel-50.js', 'app.js']) {
    const src = readFileSync(join(process.cwd(), 'web', mod), 'utf8');
    for (const m of src.matchAll(/from\s+['"](\.\/[^'"]+)['"]/g)) {
      const target = join(process.cwd(), 'web', m[1]);
      assert.ok(existsSync(target), `${mod} imports missing module ${m[1]}`);
    }
  }
});
