// Manual loopback check with the same installed browser as check-coding-browser.mjs.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { startBrowserFixture } from '../test/fixtures/q4-browser.ts';

const { chromium } = await import(process.env.SARA_PLAYWRIGHT_MODULE ? pathToFileURL(process.env.SARA_PLAYWRIGHT_MODULE).href : 'playwright');
const fixture = await startBrowserFixture();
fixture.enableStudio();
let browser;
try {
  browser = await chromium.launch();
  const { origin, conversationId } = fixture;
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const api = context.request;
  assert.ok((await api.post(origin + '/api/login', { data: { token: fixture.token } })).ok());
  assert.ok((await api.post(origin + '/api/disclosure/accept', { data: {} })).ok());
  const page = await context.newPage();
  page.setDefaultTimeout(18000);
  // Skip the synthetic account's welcome wizard. Persona reads and writes use the actual server.
  await page.route('**/api/setup', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), done: true, usePath: 'companion' } });
  });
  // Only the indicator is simulated. No permission is granted to the fixture.
  await page.route('**/api/computer/always', route => route.fulfill({ json: { on: route.request().method() !== 'DELETE', may: true } }));
  const saves = [];
  const held = Promise.withResolvers();
  const received = Promise.withResolvers();
  await page.route('**/api/persona', async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    saves.push(route.request().postDataJSON().traits.warmth);
    const response = await route.fetch();
    if (saves.length === 1) {
      received.resolve();
      await held.promise;
    }
    await route.fulfill({ response });
  });
  const warmth = page.locator('#st-dials input[data-dial="warmth"]');
  async function open() {
    await page.goto(origin + '/#c=' + conversationId);
    await page.locator('#coding-link[href$="' + conversationId + '"]').waitFor({ state: 'attached' });
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('sara:open-settings', { detail: 'her-character' })));
    await page.locator('[data-hc-tab="personality"]').click();
    await warmth.waitFor();
  }
  await open();
  const first = page.waitForRequest(r => r.url().endsWith('/api/persona') && r.method() === 'PUT');
  await warmth.press('Home');
  await first;
  await Promise.race([received.promise, page.waitForTimeout(5000).then(() => { throw Error('First save did not reach server'); })]);
  assert.match(await page.locator('#st-changed').textContent(), /Saving/);
  await warmth.press('End');
  held.resolve();
  await page.locator('#st-changed').filter({ hasText: 'Changed and saved' }).waitFor({ state: 'attached' });
  assert.deepEqual(saves, [0, 10]);
  assert.equal((await (await api.get(origin + '/api/persona')).json()).persona.traits.warmth, 10);
  await page.setViewportSize({ width: 390, height: 844 });
  await open();
  assert.equal(await warmth.inputValue(), '10');
  assert.match(await warmth.getAttribute('aria-valuetext'), /9–10/);
  assert.ok(await page.locator('#st-dials').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await page.locator('#lc-studio > summary').click();
  await page.locator('#lc-sass').waitFor();
  assert.equal(await page.locator('#lc-expression input').count(), 12);
  assert.equal(await page.locator('#lc-locks input').count(), 37);
  await page.locator('#lc-state meter').first().waitFor({ state: 'attached', timeout: 6000 });
  assert.ok(await page.locator('#lc-studio').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  const updated = page.waitForResponse(r => r.url().endsWith('/api/persona') && r.request().method() === 'PUT' && r.request().postDataJSON().expression?.sass === 10);
  await page.locator('#lc-sass').press('End');
  assert.ok((await updated).ok());
  await page.locator('#lc-question').fill('How was that?');
  await page.locator('#lc-compare').click();
  await page.locator('#lc-samples .sample-pair').waitFor({ timeout: 6000 });
  assert.match(await page.locator('#lc-samples').textContent(), /Old sample.*New sample/s);
  await open();
  await page.locator('#lc-studio > summary').click();
  assert.equal(await page.locator('#lc-sass').inputValue(), '10');
  await page.locator('#lc-state meter').first().waitFor({ state: 'attached', timeout: 6000 });
  assert.equal(await page.locator('#lc-state meter').count(), 8);
  assert.equal(await page.locator('#alw-banner').count(), 0);
  assert.equal(await page.locator('#alw-status-chip').evaluate(el => el.hidden || el.open), false);
  console.log('Personality saves, reload and phone layout passed.');
} finally {
  await browser?.close();
  await fixture.close();
}
