// Owner UX fixes (2026-12-15):
// 1. No unsolicited "For the brief?" popup cards after turns (agent decides via project_brief_item).
// 2. Status bars (#hf-banner, #cu-badge, #alw-status-chip, #persist-strip, mode bars, #pickup-banner)
//    sit at the top of #chat above #messages, with dismiss/restore controls for active bars.
// 3. Typing scroll: textarea fitHeight preserves/follows scrollTop past MAX_H, and followTracker /
//    pinBottom keep #messages pinned when the chat viewport shrinks as the composer grows.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { fitHeight, keepFitted, MAX_H } from '../web/composer-size.js';
import { ROOT } from './helpers.ts';

const read = (...p: string[]) => readFileSync(join(ROOT, ...p), 'utf8');
const smooth = () => import(pathToFileURL(join(ROOT, 'web', 'smooth.js')).href);

test('chat status bars sit at the top of #chat above #messages and support dismiss/restore', () => {
  const html = read('web', 'index.html');
  const msgIdx = html.indexOf('<div id="messages"');
  const headEnd = html.indexOf('</header>', html.indexOf('<header id="chat-head">'));
  assert.ok(headEnd > 0 && msgIdx > headEnd, 'chat header precedes #messages');
  for (const id of ['activity', 'jobs-strip', 'demo-bar', 'offrecord-bar', 'never-bar', 'hf-banner', 'alw-status-chip', 'cu-badge', 'together-bar', 'persist-strip', 'pickup-banner']) {
    const idx = html.indexOf(`id="${id}"`);
    assert.ok(idx > headEnd && idx < msgIdx, `${id} sits at the top of #chat above #messages`);
  }
  for (const id of ['hf-show', 'cu-badge-show', 'persist-show']) {
    const idx = html.indexOf(`id="${id}"`);
    assert.ok(idx > 0 && idx < headEnd, `${id} restore button lives in #chat-head`);
  }
  assert.ok(html.includes('id="hf-hide"'), 'hands-free banner has a dismiss button');
  assert.ok(html.includes('id="cu-badge-hide"'), 'browser badge has a dismiss button');
  const hfJs = read('web', 'handsfree.js');
  assert.match(hfJs, /#hf-hide/);
  assert.match(hfJs, /#hf-show/);
  assert.match(hfJs, /bar-muted/);
  assert.doesNotMatch(hfJs, /\.style\./, 'no inline style in handsfree.js');
  const css = read('web', 'noetrel-50.css');
  assert.match(css, /#chat :is\(#hf-banner, #cu-badge, #persist-strip\)\.bar-muted \{ display: none; \}/);
});

test('composer fitHeight preserves or advances scrollTop past MAX_H and reports height changes', () => {
  let heightChanges = 0;
  const listeners: Record<string, (() => void)[]> = {};
  const box = {
    value: 'x'.repeat(2000),
    style: { height: '42px' },
    scrollHeight: 360,
    clientHeight: MAX_H,
    clientWidth: 300,
    scrollTop: 0,
    selectionStart: 2000,
    selectionEnd: 2000,
    classes: new Set<string>(),
    classList: {
      toggle(c: string, on: boolean) {
        if (on) box.classes.add(c);
        else box.classes.delete(c);
      },
    },
    addEventListener(type: string, fn: () => void) {
      (listeners[type] ??= []).push(fn);
    },
  };
  const fit = keepFitted(box as never, { RO: undefined as never, onHeightChange: () => heightChanges++ });
  fit();
  assert.equal(box.style.height, `${MAX_H}px`);
  assert.equal(box.classes.has('scrolls'), true);
  assert.equal(box.scrollTop, 360, 'caret at end keeps the newest typed text in view');
  assert.equal(heightChanges, 1);
  // Editing earlier text preserves scroll position instead of resetting to 0.
  box.selectionStart = 10;
  box.selectionEnd = 10;
  box.scrollTop = 90;
  fitHeight(box as never);
  assert.equal(box.scrollTop, 90);
});

test('followTracker and pinBottom keep #messages pinned when viewport shrinks while typing', async () => {
  const { followTracker, pinBottom } = await smooth();
  const scrollListeners: (() => void)[] = [];
  let roCb: (() => void) | null = null;
  class FakeRO {
    constructor(cb: () => void) {
      roCb = cb;
    }
    observe() {}
  }
  const box = {
    scrollHeight: 2000,
    clientHeight: 600,
    scrollTop: 1400,
    addEventListener(type: string, fn: () => void) {
      if (type === 'scroll') scrollListeners.push(fn);
    },
  };
  const f = followTracker(box as never, FakeRO as never);
  assert.equal(f.at, true);
  // Composer grows by 120 px -> #messages shrinks from 600 to 480.
  box.clientHeight = 480;
  roCb!();
  assert.equal(box.scrollTop, 2000, 'chat scrolls down so the newest messages stay visible above the taller composer');
  assert.equal(f.at, true);
  // User intentionally scrolls up to read older messages.
  // A no-op scroll assignment may never dispatch its own scroll event.
  box.scrollTop = 400;
  for (const fn of scrollListeners) fn();
  assert.equal(f.at, false);
  // Further composer growth must NOT yank a user who scrolled up to read.
  box.clientHeight = 420;
  roCb!();
  assert.equal(box.scrollTop, 400);
  // Sending a new message re-pins the view and follow state.
  pinBottom(box as never);
  assert.equal(box.scrollTop, 2000);
  assert.equal(f.at, true);
});
