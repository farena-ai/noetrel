import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');

test('9.1.1 Today applyLayout keeps already-ordered tiles attached without re-appending', () => {
  const src = readFileSync(join(ROOT, 'web', 'today.js'), 'utf8');
  assert.match(src, /const at = grid\.children\[idx\] \?\? null;\s*if \(tile\.parentNode !== grid \|\| at !== tile\) grid\.insertBefore\(tile, at\);/);
  assert.doesNotMatch(src, /grid\.lastElementChild !== tile\) grid\.append\(tile\)/);
  assert.match(src, /if \(live && \(live\.parentNode !== root \|\| root\.lastElementChild !== live\)\) root\.append\(live\);/);
});

test('9.1.1 periodic pollers diff state before replacing DOM nodes', () => {
  const v4 = readFileSync(join(ROOT, 'web', 'v4.js'), 'utf8');
  assert.match(v4, /stripSig/);
  assert.match(v4, /sparkSig/);
  assert.match(v4, /workersSig/);
  assert.match(v4, /todaySig/);
  assert.match(v4, /if \(document\.documentElement\.dataset\.busy !== nextBusy\)/);

  const n48 = readFileSync(join(ROOT, 'web', 'noetrel-48.js'), 'utf8');
  assert.match(n48, /lastInspectorSig/);
  assert.match(n48, /host\.offsetParent === null/);
  assert.match(n48, /host\.contains\(document\.activeElement\)/);

  const quota = readFileSync(join(ROOT, 'web', 'quota.js'), 'utf8');
  assert.match(quota, /renderSig/);

  const mem = readFileSync(join(ROOT, 'web', 'memory-map.js'), 'utf8');
  assert.match(mem, /let slotSig = ''/);

  const lp = readFileSync(join(ROOT, 'web', 'live-pilot.js'), 'utf8');
  assert.match(lp, /paintSig/);

  const css = readFileSync(join(ROOT, 'web', 'noetrel-50.css'), 'utf8');
  assert.match(css, /\.pilot-bar\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
});
