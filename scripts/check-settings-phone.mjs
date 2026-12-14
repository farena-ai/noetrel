// Manual loopback check with the same installed browser as check-coding-browser.mjs.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { startBrowserFixture } from '../test/fixtures/q4-browser.ts';

const { chromium, webkit } = await import(process.env.SARA_PLAYWRIGHT_MODULE ? pathToFileURL(process.env.SARA_PLAYWRIGHT_MODULE).href : 'playwright');
const engine = process.argv.includes('--webkit') ? webkit : chromium;
const fixture = await startBrowserFixture();
fixture.enableStudio();
fixture.completeSetup();
fixture.enableLibrary();
fixture.attachOfflineBridges();
fixture.enableProjectSettings();
fixture.enableMediaSettings();
let browser;
try {
  browser = await engine.launch();
  const { origin, conversationId } = fixture;
  const context = await browser.newContext({ serviceWorkers: 'allow', isMobile: true, hasTouch: true, viewport: { width: 430, height: 932 } });
  const api = context.request;
  assert.ok((await api.post(origin + '/api/login', { data: { token: fixture.token } })).ok());
  assert.ok((await api.post(origin + '/api/disclosure/accept', { data: {} })).ok());
  const page = await context.newPage();
  page.setDefaultTimeout(18000);
  await page.addInitScript(() => {
    const add = EventTarget.prototype.addEventListener;
    const seen = window.observedEvents = new WeakMap();
    EventTarget.prototype.addEventListener = function (key, ...args) {
      if (this instanceof Element) {
        if (!seen.has(this)) seen.set(this, new Set());
        seen.get(this).add(key);
      }
      return add.call(this, key, ...args);
    };
  });
  const errors = [];
  page.on('pageerror', e => errors.push(e.stack ?? e.message));
  async function until(predicate) {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await page.evaluate(predicate)) return;
      await page.waitForTimeout(100);
    }
    throw new Error('Timed out waiting for ' + predicate);
  }
  const boot = async () => {
    // A hash navigation alone can preserve the existing controls and unsaved state.
    if (page.url() !== 'about:blank') await page.goto('about:blank');
    await page.goto(origin + '/#c=' + conversationId);
    await page.locator('#coding-link[href$="' + conversationId + '"]').waitFor({ state: 'attached' });
    await page.locator('#input').waitFor();
  };
  const open = async detail => {
    await page.evaluate(detail => document.dispatchEvent(new CustomEvent('sara:open-settings', { detail })), detail);
    await page.locator('#settings').waitFor();
    await until(() => !document.querySelector('#settings .st-loading'));
  };
  const box = id => page.locator('#' + id).boundingBox();
  await boot();
  await page.setViewportSize({width: 1440, height: 920});
  const workspace = page.locator('#coding-link');
  const grip = page.locator('#workspace-size');
  const initialWorkspace = await workspace.boundingBox();
  assert.ok(initialWorkspace.height <= 88 && initialWorkspace.height >= 40);
  await grip.press('ArrowDown');
  assert.ok((await workspace.boundingBox()).height > initialWorkspace.height);
  const handle = await grip.boundingBox();
  await page.mouse.move(handle.x + 50, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + 50, handle.y - 36, {steps: 8});
  await page.mouse.up();
  const resized = (await workspace.boundingBox()).height;
  assert.ok(resized < initialWorkspace.height);
  await boot();
  assert.equal((await workspace.boundingBox()).height, resized);
  await grip.press('Home');
  await page.locator('[data-nav="messages"]').click();
  await page.locator('#msgs[open]').waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await page.locator('#messages').evaluate(e => getComputedStyle(e).backgroundImage.includes('svg')));
  fixture.interruptCodingReply(3);
  await page.evaluate(() => { document.querySelector('#activity').hidden = false; });
  assert.ok((await box('activity')).y < (await box('messages')).y);
  await page.locator('#activity-hide').click();
  assert.equal(await page.locator('#activity').isVisible(), false);
  await page.locator('#activity-show').click();
  assert.equal(await page.locator('#activity').isVisible(), true);
  await page.evaluate(() => { document.querySelector('#activity').hidden = true; });
  const interrupted = page.locator('#coder-cp-banner');
  await interrupted.waitFor();
  assert.ok((await box('coder-cp-banner')).y < (await box('messages')).y);
  await interrupted.getByRole('button', {name:'Dismiss', exact:true}).click();
  assert.ok(await interrupted.isHidden());
  await page.locator('#checkpoint-show').click();
  assert.ok(await interrupted.isVisible());
  await interrupted.getByRole('button', {name:'Discard', exact:true}).click();
  await interrupted.waitFor({state:'hidden'});
  await open('models-providers');
  await page.locator('#add-provider summary').first().click();
  for (const key of ['p-label', 'p-kind', 'p-key', 'p-url']) {
    const offset = await page.locator('#' + key).evaluate(e => {
      const a = e.getBoundingClientRect(), b = e.parentElement.querySelector('.label-words').getBoundingClientRect();
      return Math.abs(a.top + a.height/2 - b.top - b.height/2);
    });
    assert.ok(offset <= 2, key + ' alignment: ' + offset);
  }
  await boot();
  console.log('Desktop conversation controls and provider alignment passed');
  for (const [width, height] of [[320, 568], [390, 844], [430, 932], [440, 956]]) {
    await page.setViewportSize({ width, height });
    await until(() => Math.abs(parseFloat(document.documentElement.style.getPropertyValue('--visible-h')) - innerHeight) < 2);
    if (width === 430 && process.argv.includes('--screenshots')) await page.screenshot({ path: 'outputs/phone-current.png' });
    const input = await box('input');
    assert.ok(input.width > width * .83, 'phone text area uses the row');
    assert.ok((await box('send')).y >= input.y + input.height - 1);
    assert.equal(await box('n50-rail'), null);
    await page.locator('#bottom-bar').waitFor();
    const bar = await box('bottom-bar');
    assert.ok(Math.abs(bar.y + bar.height - height) < 2, 'one navigation row at the visible bottom');
    assert.ok((await box('composer')).y > 0);
  }
  await page.locator('#input').fill('First line\nSecond line');
  await page.evaluate(() => {
    Object.defineProperties(visualViewport, { height: { configurable: true, value: 472 }, offsetTop: { configurable: true, value: 74 } });
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await until(() => document.documentElement.classList.contains('kb-up'));
  const shell = await box('main');
  assert.ok(Math.abs(shell.y - 74) < 2 && Math.abs(shell.height - 472) < 2, JSON.stringify(shell));
  const send = await box('send');
  assert.ok(send.y + send.height <= 546);
  await page.evaluate(() => {
    delete visualViewport.height;
    delete visualViewport.offsetTop;
    document.activeElement.blur();
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await page.locator('#bb-more').click();
  const tools = page.locator('#sidebar .phone-tools button');
  assert.equal(await tools.count(), 5);
  await tools.last().click();
  await page.locator('#n50-quick-overlay:modal').waitFor();
  await page.locator('#n50-quick-overlay select').selectOption('cozy');
  await page.locator('#n50-quick-overlay button').filter({ hasText: 'Open all settings' }).click();
  await page.locator('#settings:modal').waitFor();
  assert.equal(await page.locator('dialog:modal').count(), 1);
  await open('you-appearance');
  assert.ok(Math.abs((await box('settings')).height - 956) < 2, JSON.stringify(await box('settings')));
  assert.equal(await page.locator('#ap-chat-width').inputValue(), 'cozy');
  await page.locator('#ap-chat-width').selectOption('xwide');
  assert.equal(await page.locator('#n50-quick-overlay select').inputValue(), 'xwide');
  const accent = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent-solid').trim());
  const before = await accent();
  await page.locator('#ap-swatches [data-accent="emerald"]').click();
  const picked = await accent();
  assert.notEqual(picked, before);
  await page.locator('#ap-size + .ap-seg [data-value="19"]').click();
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--chat-size')), '19px');
  await page.locator('#settings-back').click();
  const search = page.locator('#settings-search');
  await search.fill('Sass');
  assert.equal(await page.locator('#settings-nav-list').isVisible(), false);
  await page.locator('#settings-hits [data-control="lc-sass"]').click();
  await page.locator('#lc-sass').waitFor();
  assert.ok(await page.locator('#lc-studio').evaluate(el => el.open));
  await page.locator('#settings-back').click();
  await search.fill('Warmth');
  await page.locator('#settings-hits [data-control="st-dials-warmth"]').click();
  await page.locator('#st-dials-warmth').waitFor();
  await boot();
  await open('you-appearance');
  assert.equal(await page.locator('#ap-chat-width').inputValue(), 'xwide');
  assert.equal(await page.locator('#ap-size').inputValue(), '19');
  assert.equal(await accent(), picked);
  assert.equal(await page.locator('#input').evaluate(c => getComputedStyle(c).fontSize), '19px');
  page.once('dialog', d => d.accept());
  await page.locator('#ap-reset').click();
  assert.equal(await page.locator('#ap-chat-width').inputValue(), 'wide');
  assert.equal(await page.locator('#n50-quick-overlay select').inputValue(), 'wide');
  assert.equal(await page.locator('#ap-size').inputValue(), '15');
  await open('home');
  assert.equal(await page.locator('.s3-ov-quick .s3-ov-link').count(), 3);
  const overview = page.locator('.s3-ov-quick');
  const briefing = overview.locator('input[type=checkbox]').first();
  const wasEnabled = await briefing.isChecked();
  const savedBriefing = page.waitForResponse(r => r.url().endsWith('/api/briefing') && r.request().method() === 'PUT');
  await briefing.click();
  assert.ok((await savedBriefing).ok());
  assert.equal((await (await api.get(origin + '/api/briefing')).json()).enabled, !wasEnabled);
  const accessibility = overview.locator('input[type=checkbox]').last();
  const oldAccessibility = await accessibility.isChecked();
  await accessibility.click();
  assert.equal(await page.locator('#ap-a11y').isChecked(), !oldAccessibility);
  await boot();
  await open('home');
  assert.equal(await accessibility.isChecked(), !oldAccessibility);
  assert.equal(await briefing.isChecked(), !wasEnabled);
  await accessibility.click();
  await page.waitForTimeout(800);
  await page.addInitScript(() => {
    if (window !== window.top || location.protocol !== 'http:' || sessionStorage.getItem('fixtureOffline') !== 'yes') return;
    const request = window.fetch.bind(window);
    window.fetch = (input, options) => {
      if (new URL(input instanceof Request ? input.url : input, location.href).pathname === '/api/briefing') {
        return Promise.resolve(Response.json({ error: 'Fixture unavailable' }, { status: 503 }));
      }
      return request(input, options);
    };
  });
  await page.evaluate(() => sessionStorage.setItem('fixtureOffline', 'yes'));
  await boot();
  await open('home');
  assert.ok(await page.locator('#br-status').textContent());
  assert.ok(await briefing.isDisabled());
  await open('you-briefing');
  for (const id of ['br-enabled', 'br-time', 'br-place', 'br-units', 'br-send']) assert.ok(await page.locator('#' + id).isDisabled(), id);
  await page.evaluate(() => sessionStorage.removeItem('fixtureOffline'));
  await boot();
  await open('home');
  assert.ok(await briefing.isEnabled());
  console.log('Overview switches restored and offline state recovered.');
  const writes = [];
  page.on('request', r => {
    if (r.method() === 'PUT') writes.push(new URL(r.url()).pathname);
  });
  await page.locator('.s3-ov-quick .s3-ov-link').last().click();
  await until(() => !document.querySelector('#compact-auto').disabled);
  const original = await page.locator('#compact-auto').isChecked();
  const response = page.waitForResponse(r => r.url().endsWith('/api/lean') && r.request().method() === 'PUT');
  await page.locator('#compact-auto').evaluate(input => {
    for (const d of document.querySelectorAll('details')) if (d.contains(input)) d.open = true;
  });
  await page.locator('#compact-auto').click();
  const changed = await response;
  assert.ok(changed.ok());
  assert.deepEqual(changed.request().postDataJSON(), { compact: { auto: !original } });
  assert.equal((await changed.json()).settings.compact.auto, !original);
  await page.waitForTimeout(750);
  // The newly loaded chat also records its resume position independently of Settings.
  assert.deepEqual(writes.filter(path => path !== '/api/continue-here'), ['/api/lean']);
  await open('ab-tools');
  await until(() => !document.querySelector('#lean-mode').disabled);
  const cases = await page.evaluate(() => [...document.querySelectorAll('.lean-card[data-noauto] :is(select,input)')].map(c => ({
    id: c.id, value: c.type === 'checkbox' ? !c.checked : [...c.options].find(o => o.value !== c.value).value,
  })));
  assert.equal(cases.length, 12);
  for (const { id, value } of cases) {
    const result = page.waitForResponse(r => r.url().endsWith('/api/lean') && r.request().method() === 'PUT');
    await page.locator('#' + id).evaluate((input, value) => {
      if (typeof value === 'boolean') input.checked = value;
      else input.value = value;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
    const r = await result;
    assert.ok(r.ok(), id);
    const patch = r.request().postDataJSON();
    assert.deepEqual(Object.keys(patch), [id.startsWith('lean-') ? 'tools' : 'compact']);
  }
  await boot();
  await open('models-default');
  await until(() => !document.querySelector('#compact-auto').disabled);
  for (const { id, value } of cases) {
    const c = page.locator('#' + id);
    assert.equal(typeof value === 'boolean' ? await c.isChecked() : await c.inputValue(), value, id);
  }
  await open('you-appearance');
  await open('her-character');
  const selector = '#st-dials [data-dial], #bd-dials [data-dial], #st-work-dials [data-dial], #lc-expression input';
  const expected = await page.evaluate(selector => {
    const changes = [];
    for (const [i, c] of [...document.querySelectorAll(selector)].entries()) {
      c.value = String(i % 2 ? 7 : 3);
      c.dispatchEvent(new Event('input', { bubbles: true }));
      changes.push([c.id, c.dataset.dial, c.value]);
    }
    for (const c of document.querySelectorAll('#lc-locks input')) {
      c.checked = true;
      c.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return changes;
  }, selector);
  assert.equal(expected.length, 37);
  await until(() => document.querySelector('#settings-state')?.classList.contains('s3-just'));
  const persona = (await (await api.get(origin + '/api/persona')).json()).persona;
  assert.equal(persona.locks.length, 37);
  for (const [id, key, v] of expected) {
    assert.equal(key ? persona.traits[key] : persona.expression[id.slice(3)], Number(v), id);
  }
  await boot();
  await open('her-character');
  for (const [id, , v] of expected) assert.equal(await page.locator('#' + id).inputValue(), v, id);
  assert.equal(await page.locator('#lc-locks input:checked').count(), 37);
  for (const key of ['banter', 'celebrate', 'bugTease']) {
    assert.equal(await page.locator('#pj-work-dials-' + key).inputValue(), await page.locator('#st-work-dials-' + key).inputValue());
  }
  console.log('All 37 dials and locks persisted.');
  const appearance = {
    theme: 'dark', glass: 'off', decor: 'off', density: 'compact', portrait: 'large',
    sessions: '8', runs: 'open', typing: 'human', docopen: 'off', enter: 'off',
    motion: 'off', read: 'easy', linefocus: 'on', reduce: 'on', large: 'on',
  };
  await page.evaluate(values => {
    for (const [name, value] of Object.entries(values)) {
      const input = document.getElementById('ap-' + name);
      input.value = value;
      input.dispatchEvent(new Event('change'));
    }
  }, appearance);
  await boot();
  await open('you-appearance');
  for (const [name, value] of Object.entries(appearance)) assert.equal(await page.locator('#ap-' + name).inputValue(), value, name);
  for (const key of ['theme', 'density', 'portrait', 'motion', 'read', 'large', 'decor', 'glass']) {
    assert.equal(await page.locator('html').getAttribute('data-' + key), appearance[key], key);
  }
  console.log('Appearance and chat options restored.');
  await open('her-voice');
  assert.equal(await page.locator('#v-oalive-key').evaluate(c => c.tagName), 'BUTTON');
  assert.equal(await page.locator('#v-oa-key').count(), 1);
  await page.locator('#v-oalive-key').click();
  await page.locator('#v-oa-key').waitFor();
  assert.ok(await page.locator('#v-oa-key').evaluate(c => c === document.activeElement));
  assert.ok(await page.locator('#v-voice').evaluate(c => c.selectedIndex >= 0));
  const families = [
    ['ab-precise', 'pc-form', '/precise'],
    ['ab-when', 'wm-form', '/mentions'],
    ['co-pickup', 'pk-form', '/pickup/settings'],
    ['ab-persist', 'ps-form', '/persist'],
  ];
  const failures = [];
  const expectedFields = new Map();
  for (const [key, form, endpoint] of families) {
    await open(key);
    const host = page.locator('#' + form + '[data-loaded]');
    await host.waitFor({ state: 'attached' });
    if (key === 'ab-precise') {
      // The workspace picker filters the projects list. It is not a saved preference.
      await page.locator('#pc-ws option').nth(1).waitFor({ state: 'attached' });
      const ws = await page.locator('#pc-ws').evaluate(c => [...c.options].find(o => o.value !== c.value).value);
      const list = page.waitForResponse(r => r.url().endsWith('/api/workspaces/' + encodeURIComponent(ws) + '/checks'));
      await page.locator('#pc-ws').selectOption(ws);
      assert.ok((await list).ok());
    }
    const edits = await host.evaluate(el => {
      const result = {};
      for (const c of el.querySelectorAll('select[id],input[type=checkbox][id]')) {
        if (c.disabled || !c.id || c.id === 'pc-ws' || !/^(pc|pref|wm|pk|ps)-/.test(c.id)) continue;
        if (c.type === 'checkbox') c.checked = !c.checked;
        else {
          const alt = [...c.options].find(o => !o.disabled && o.value !== c.value);
          if (!alt) continue;
          c.value = alt.value;
        }
        result[c.id] = c.type === 'checkbox' ? c.checked : c.value;
        c.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return result;
    });
    const trigger = Object.keys(edits).find(k => typeof edits[k] === 'string');
    assert.ok(trigger, key);
    // Drive one genuine change to exercise this page's normal autosave.
    const control = page.locator('#' + trigger);
    console.log('Checking',key,trigger);
    const res = page.waitForResponse(r => r.url().endsWith('/api' + endpoint) && r.request().method() === 'PUT');
    await control.evaluate(c => {
      for (const d of document.querySelectorAll('details')) if (d.contains(c)) d.open = true;
      c.selectedIndex = c.selectedIndex === 0 ? 1 : 0;
    });
    await control.press(await control.evaluate(c => c.selectedIndex) ? 'Home' : 'ArrowDown');
    edits[trigger] = await control.inputValue();
    assert.ok((await res).ok(), key);
    expectedFields.set(key, edits);
  }
  await boot();
  for (const [key, form] of families) {
    await open(key);
    await page.locator('#' + form + '[data-loaded]').waitFor({ state: 'attached' });
    for (const [id, expected] of Object.entries(expectedFields.get(key))) {
      const field = page.locator('#' + id);
      const actual = typeof expected === 'boolean' ? await field.isChecked() : await field.inputValue();
      if (actual !== expected) failures.push(id);
    }
    console.log('Restored', key, Object.keys(expectedFields.get(key)).length);
  }
  // Distinct synthetic values expose crossed fields as well as missing writes.
  const details = await page.evaluate(() => Object.fromEntries(
    [...document.querySelectorAll('[data-page="you-details"] input[id^="md-"]')]
      .filter(c => c.type !== 'checkbox')
      .map((c, i) => [c.id, c.type === 'email' ? c.id + '@example.invalid' : c.id === 'md-birth' ? '1991-04-03' :
        /-(mobile|phone)$/.test(c.id) ? '202-555-01' + String(i).padStart(2, '0') :
        c.id.endsWith('-zip') ? String(10000 + i) : c.id.endsWith('-vin') ? 'TESTABCDEFGHJKLM' + c.id[4] :
        c.id.endsWith('-year') ? '2020' : 'Sample ' + c.id.slice(3)])));
  assert.equal(Object.keys(details).length, 59);
  const groups = [
    ['her-pictures', '/media/prefs', 'mx-s-seconds', '', {}],
    ['you-details', '/my-details', 'md-leave-tab', '', details],
    ['models-default', '/settings', 'thinking-level', 'model-auto-switch look-first next-ask next-ask-paid history-budget', {}],
    ['pj-safety', '/redteam', 'sbx-size', 'sbx-time sec-mode sec-reviewer sec-advisories sec-budget sec-tests thr-mode rt-ship rt-scripts rt-budget rt-minutes', {}],
    ['you-day', '/day/settings', 'dy-focus-min', 'dy-cap-sort dy-cap-share dy-focus-short dy-dnd-focus dy-dnd-cal dy-plan-est dy-wrap-apps', { 'dy-plan-from': '07:30', 'dy-plan-to': '18:15', 'dy-wrap-at': '17:41' }],
    ['co-telegram', '/bridges/telegram', 'tg-mirror', 'tg-name tg-everyone', {}],
    ['co-discord', '/bridges/discord', 'dc-mirror', 'dc-name dc-everyone dc-bot-cap dc-bot-turns', {}],
    ['you-about', '/settings', 'talk-language', 'ti-cap wb-max wb-cap', { 'owner-name': 'Casey', 'time-zone': 'America/Chicago' }],
    ['you-leave-by', '/leave-by', 'lb-mode', '', { 'lb-buffer': '25' }],
    ['you-briefing', '/briefing', 'br-units', '', { 'br-time': '08:47' }],
    ['you-business', '/business', 'biz-currency', 'biz-time-step biz-time-round', { 'biz-name': 'Example Studio', 'biz-due': '21', 'biz-tax': '4', 'biz-payment': 'By invoice' }],
    ['her-voice', '/voice', 'v-notes', 'v-expressive v-tone v-mood-strength v-mood v-look-cap v-oalive-voice talk-fillers talk-goodbye talk-keep talk-hearing', { 'v-speed': '1.1' }],
    ['ab-budgets', '/budgets', 'bud-on-limit', 'bud-coding-tokens bud-coding-steps bud-chat-steps bud-chat-tokens bud-quick', {}],
    ['ab-library', '/library/settings', 'lib-max-mb', 'lib-member-max-mb lib-speed', {}],
  ];
  const savedGroups = new Map();
  for (const [group, endpoint, trigger, other, values] of groups) {
    await open(group);
    await page.waitForTimeout(350);
    console.log('Saving', group);
    const input = page.locator('#' + trigger);
    if (group === 'her-pictures') {
      await until(() => document.querySelector('#mx-s-video').value === 'offline.json');
      assert.equal(await page.locator('#mx-s-ckpt').inputValue(), 'offline.safetensors');
    }
    const toggle = await input.evaluate(c => c.type === 'checkbox');
    if (!toggle) await input.locator('option').nth(1).waitFor({ state: 'attached' });
    await input.evaluate(c => {
      for (const d of document.querySelectorAll('details')) if (d.contains(c)) d.open = true;
    });
    const edited = await page.evaluate(({ other, values }) => {
      const edits = { ...values };
      for (const key of other.split(' ').filter(Boolean)) {
        const c = document.getElementById(key);
        if (c.type === 'checkbox') edits[key] = !c.checked;
        else if (c.type === 'range') edits[key] = c.value === c.max ? c.min : c.max;
        else {
          const alt = [...c.options].find(o => o.value !== c.value && !o.disabled);
          if (alt) edits[key] = alt.value;
        }
      }
      for (const [id, v] of Object.entries(edits)) {
        const c = document.getElementById(id);
        if (typeof v === 'boolean') c.checked = v;
        else c.value = v;
        // Only the trigger fires for pages which send the entire form on every change.
        if (!id.startsWith('dy-')) c.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return edits;
    }, { other, values });
    const response = page.waitForResponse(r => r.url().endsWith('/api' + endpoint) && r.request().method() === 'PUT');
    if (toggle) await input.click();
    else await input.press(await input.evaluate(c => c.selectedIndex === 0) ? 'ArrowDown' : 'Home');
    edited[trigger] = toggle ? await input.isChecked() : await input.inputValue();
    const saved = await response;
    if (!saved.ok()) assert.fail(group + ' ' + saved.status() + ' ' + (await saved.json()).field);
    if (group === 'her-pictures') {
      assert.deepEqual(saved.request().postDataJSON(), { seconds: Number(edited[trigger]) });
      edited['mx-s-ckpt'] = 'offline.safetensors';
      edited['mx-s-video'] = 'offline.json';
    }
    await page.waitForTimeout(500);
    savedGroups.set(group, edited);
  }
  await boot();
  for (const [group, edits] of savedGroups) {
    await open(group);
    await page.waitForTimeout(350);
    for (const [id, expected] of Object.entries(edits)) {
      const c = page.locator('#' + id);
      const actual = typeof expected === 'boolean' ? await c.isChecked() : await c.inputValue();
      if (actual !== expected) failures.push(id);
    }
    console.log('Rechecked', group, Object.keys(edits).length);
  }
  assert.deepEqual(failures, [], 'Controls that changed after a fresh load: ' + failures.join(', '));
  // Walk the owner menu through search, including pages outside the Simple subset.
  // Collect structural evidence only. Never submit account actions or record field values.
  await page.setViewportSize({ width: 390, height: 844 });
  const inventoryAtSize = async () => page.evaluate(async () => {
    const { controlRecords } = await import('/settings-find.js');
    const sections = [...document.querySelectorAll('#settings .settings-page:not([data-member-only])')]
      .filter(p => !['desktop-app', 'ab-recipes'].includes(p.dataset.page));
    const search = document.querySelector('#settings-search');
    const pages = [];
    for (const p of sections) {
      const key = p.dataset.page;
      search.value = p.dataset.title;
      search.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-result="' + key + '"]')?.click();
      // Lazy lists can arrive after the first paint. Wait for a quiet interval, bounded
      // so ongoing status updates on a page cannot stall the whole inventory.
      await new Promise(resolve => {
        let quiet;
        const done = () => {
          observer.disconnect();
          clearTimeout(quiet);
          clearTimeout(deadline);
          resolve();
        };
        const observer = new MutationObserver(() => {
          clearTimeout(quiet);
          quiet = setTimeout(done, 200);
        });
        observer.observe(p, { childList: true, subtree: true });
        const deadline = setTimeout(done, 2000);
        quiet = setTimeout(done, 300);
      });
      const area = document.querySelector('.settings-main');
      const hits = new Set(controlRecords([p], () => '').map(h => h.id));
      const controls = [...p.querySelectorAll('input:not([type=hidden]),select,textarea,button:not(.tip)')].map(c => ({
        id: c.id, type: c.type, visible: Boolean(c.offsetWidth),
        invalidChoice: c.type === 'select-one' && c.options.length > 0 && c.selectedIndex === -1, searchable: hits.has(c.id),
        disabled: c.disabled, ownEvents: ['input', 'change', 'click', 'keydown'].filter(k => c['on' + k] || window.observedEvents.get(c)?.has(k)),
      }));
      const misaligned = [];
      let rows = 0;
      if (innerWidth >= 1100) for (const label of p.querySelectorAll('label:has(> .label-words)')) {
        const inputs = label.querySelectorAll(':scope > :is(select,input,textarea)');
        if (inputs.length !== 1 || !inputs[0].matches('select, input:not([type=radio],[type=range],[type=checkbox],[type=file],[type=color],[type=hidden])')) continue;
        const a = label.querySelector('.label-words').getBoundingClientRect();
        const b = inputs[0].getBoundingClientRect();
        if (!a.width || !b.width || label.clientWidth < 420) continue;
        rows++;
        if (Math.abs(a.top + a.height/2 - b.top - b.height/2) > 3) misaligned.push(key + '/' + inputs[0].id);
      }
      pages.push({ key, open: !p.hidden, overflow: area.scrollWidth - area.clientWidth, controls, rows, misaligned });
    }
    const ids = [...document.querySelectorAll('#settings [id]')].map(c => c.id);
    return { pages, duplicates: ids.filter((id, i) => ids.indexOf(id) !== i) };
  });
  const inventory = await inventoryAtSize();
  await page.setViewportSize({ width: 1440, height: 900 });
  const desktop = await inventoryAtSize();
  console.log('Desktop settings', desktop.pages.length, 'pages,', desktop.pages.reduce((n,p) => n + p.rows,0), 'aligned rows inspected');
  assert.deepEqual(desktop.pages.flatMap(p => p.misaligned), []);
  assert.deepEqual(desktop.pages.filter(p => !p.open || p.overflow > 2).map(p => p.key), []);
  await page.setViewportSize({ width: 390, height: 844 });
  const fs = await import('node:fs');
  fs.mkdirSync('outputs', { recursive: true });
  const roundTrips = new Set([
    ...expected.map(([id]) => id), ...cases.map(c => c.id),
    ...Object.keys(appearance).map(key => 'ap-' + key), 'ap-size', 'ap-chat-width',
    ...[...expectedFields.values(), ...savedGroups.values()].flatMap(fields => Object.keys(fields)),
    ...await page.locator('#lc-locks input:checked').evaluateAll(nodes => nodes.map(n => n.id)),
  ]);
  await boot();
  await open('co-discord');
  const panel = page.locator('#intel-panel');
  await panel.locator('summary').first().click();
  const choices = { awareness:'context', participation:'selective', delay:'800', depth:'deep', recall:'strict' };
  for (const [key,value] of Object.entries(choices)) await page.selectOption('#intel-'+key, value);
  for (const key of ['social','ocr','routing']) await page.uncheck('#intel-'+key);
  await page.fill('#intel-channels','101, 202');
  const savedIntel = page.waitForResponse(r=>r.url().endsWith('/api/bridges/intelligence') && r.request().method()==='PUT' && r.request().postDataJSON().cacheMinutes===9);
  await page.fill('#intel-cacheMinutes','9');
  await page.locator('#intel-cacheMinutes').blur();
  assert.ok((await savedIntel).ok());
  await boot();
  await open('co-discord');
  await panel.locator('summary').first().click();
  for (const [key,value] of Object.entries({...choices, channels:'101, 202', cacheMinutes:'9'})) assert.equal(await page.inputValue('#intel-'+key),value);
  for (const key of ['social','ocr','routing']) assert.equal(await page.isChecked('#intel-'+key),false);
  console.log('Companion intelligence: ten controls persisted across reload');
  await boot();
  for (const key of [...Object.keys(choices),'channels','cacheMinutes','ocr','routing','social']) roundTrips.add('intel-'+key);
  for (const p of inventory.pages) for (const c of p.controls) {
    c.roundTrip = Boolean(c.id && roundTrips.has(c.id));
  }
  inventory.roundTripCount = roundTrips.size;
  console.log('Settings inventory', inventory.pages.length, inventory.pages.flatMap(p => p.controls).length);
  assert.deepEqual(inventory.duplicates, []);
  assert.deepEqual(inventory.pages.flatMap(p => p.controls.filter(c => c.invalidChoice).map(c => c.id)), []);
  assert.deepEqual(inventory.pages.filter(p => !p.open || p.overflow > 2).map(p => p.key), []);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('#n50-rail').waitFor();
  assert.equal(await page.locator('#sidebar .phone-tools').count(), 0);
  assert.deepEqual(errors, []);
  const name = engine === webkit ? 'settings-review-webkit' : 'settings-review';
  fs.writeFileSync('outputs/' + name + '.json', JSON.stringify(inventory, null, 2));
  console.log('Settings and phone checks passed.', roundTrips.size, 'controls checked after reload');
} finally {
  await browser?.close();
  await fixture.close();
}
