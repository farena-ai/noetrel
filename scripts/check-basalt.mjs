import { startBrowserFixture } from '../test/fixtures/q4-browser.ts';
import { vaultKeyFor } from '../src/chat.ts';
import { pathToFileURL } from 'node:url';
import { mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { encodePngRgba } from '../src/app-icon.ts';
const { chromium, webkit } = await import(process.env.SARA_PLAYWRIGHT_MODULE ? pathToFileURL(process.env.SARA_PLAYWRIGHT_MODULE).href : 'playwright');
mkdirSync('outputs', { recursive: true });
const fx = await startBrowserFixture(),
  { origin } = fx;
const mobile = process.argv.includes('mobile');
const snap = async (name) => page.screenshot({ path: 'outputs/basalt-' + (mobile ? 'phone-' : 'desk-') + name + '.png' });
fx.completeSetup();
fx.enableLibrary();
const { app, chat } = fx.imageFixture();
const id = 'example',
  baseUrl = 'http://127.0.0.1:1234/v1',
  record = [];
app.vault.set(vaultKeyFor(id), 'test-only');
app.settings.update({
  providers: [{ id, kind: 'openai-compatible', local: true, baseUrl, label: 'Basalt', needsKey: true, defaultModel: 'fixture' }],
  defaultProviderId: id,
  defaultModel: 'fixture',
});
const fake = global.fetch;
let simulateDenied = true;
global.fetch = async (u, init) => {
  const url = String(u);
  if (!url.startsWith(baseUrl + '/')) return fake(u, init);
  if (!['/models', '/images/status', '/images/edits', '/images/generations'].includes(url.slice(baseUrl.length))) throw Error('other route');
  if (simulateDenied) return new Response('test-only', { status: 401 });
  if (init.method === 'POST') {
    const body = JSON.parse(init.body);
    record.push({ model: body.model, source: !!body.image, mask: !!body.mask, references: body.references?.length, size: body.size });
    console.log('record', record.at(-1));
    {
      const [w, h] = body.size.split('x').map(Number);
      const px = new Uint8Array(w * h * 4).fill(255);
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          let off = (y * w + x) * 4;
          px[off] = 55 + (155 * y) / h;
          px[off + 1] = 50 + (110 * x) / w;
          px[off + 2] = 150 + 80 * (1 - y / h);
        }
      return Response.json({
        data: [{ b64_json: encodePngRgba({ w, h, px }).toString('base64') }],
        model: body.model,
        seed: 1,
        native_size: body.size,
        backend: 'CPU',
      });
    }
  }
  if (url.endsWith('/models')) return Response.json({ data: [{ id: 'paint', capabilities: { image_generation: true, image_edit: true } }] });
  return Response.json({ default: 'paint', device: 'CPU', models: { paint: { family: 'flux', loras: [], sampler: 'euler', steps: 4, cfg: 1 } } });
};
let browser, page;
try {
  browser = await (mobile ? webkit : chromium).launch(mobile ? {} : { args: ['--disable-gpu'] });
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 960 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  const api = context.request;
  const unauthorized = await api.get(origin + '/api/studio/basalt');
  assert.ok([401, 403].includes(unauthorized.status()));
  assert.ok((await api.post(origin + '/api/login', { data: { token: fx.token } })).ok());
  await api.post(origin + '/api/disclosure/accept', { data: {} });
  page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(origin + '/#c=' + chat.id);
  await page.waitForSelector('#input');
  await page.waitForTimeout(1000);
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('sara:open-settings', { detail: 'models-gpu' })));
  const card = page.locator('#basalt-settings');
  await card.waitFor();
  await card.getByText('Test connection', { exact: true }).click();
  await card.getByText(/Basalt authentication failed/).waitFor();
  assert.ok(!(await card.innerText()).includes('test-only'));
  simulateDenied = false;
  await card.getByText('Test connection', { exact: true }).click();
  await card.getByText('Enable and save', { exact: true }).waitFor();
  for (const i of [0, 2]) await card.locator('input[type=checkbox]').nth(i).check();
  await card.getByText('Enable and save', { exact: true }).scrollIntoViewIfNeeded();
  await snap('settings');
  await card.getByText('Enable and save', { exact: true }).click();
  await card.getByText('Image engine settings saved.', { exact: true }).waitFor();
  await page.evaluate(() => document.querySelector('#settings').close());
  await page.waitForTimeout(300);
  if (mobile) {
    await page.goto(origin + '/#c=' + chat.id);
    await page.waitForTimeout(2400);
  }
  const ask = async (text, n) => {
    await page.locator('#input').fill(text);
    await page.waitForTimeout(400);
    await page.locator('#send')[mobile ? 'tap' : 'click']();
    await page
      .locator('.bas-picture img')
      .nth(n - 1)
      .waitFor({ timeout: 30000 });
    await page.locator('#basalt-progress').waitFor({ state: 'detached' });
    await page.waitForTimeout(420);
  };
  await ask('Create an image of a red lighthouse by the sea.', 1);
  await snap('chat');
  {
    await ask('Change the background to snowy mountains.', 2);
    await ask('Give him a blue jacket instead.', 3);
    await ask('Go back to the first version and make it wider.', 4);
  }
  function testPhoto(file) {
    const px = new Uint8Array(512 * 512 * 4).fill(255);
    for (let i = 0; i < px.length; i += 4) {
      px[i] = file === 'subject' ? 44 : 184;
      px[i + 1] = (i / 4) % 256;
      px[i + 2] = 132;
    }
    return { name: file + '.png', mimeType: 'image/png', buffer: encodePngRgba({ w: 512, h: 512, px }) };
  }
  await page.locator('#attach-photo-file').setInputFiles([testPhoto('subject'), testPhoto('face')]);
  await page.locator('#attachments img').nth(1).waitFor();
  await ask('Replace the person in the original photograph with the person from the reference portrait.', 7);
  assert.equal(record.at(-1).references, 1);
  assert.ok(record.at(-1).source);
  await page.locator('#basalt-progress').waitFor({ state: 'detached' });
  const variation = page.getByRole('button', { name: 'Variation', exact: true }).last();
  await variation.evaluate((button) => button.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await page.waitForTimeout(500);
  await variation[mobile ? 'tap' : 'click']();
  await page.locator('.bas-picture img').nth(7).waitFor({ timeout: 30000 });
  assert.equal(record.at(-1).references, 1);
  await page.goto(origin + '/#view=images');
  await page.waitForTimeout(2000);
  await snap('editor');
  assert.equal(record.length, 6);
  const turns = app.store.messages(chat.id).filter((m) => m.role === 'assistant');
  assert.equal(turns[3].meta.nativeParent, turns[0].meta.nativePictures[0]);
  const click = async (name) => page.getByRole('button', { name, exact: true }).last().click();
  for (const [name, file] of [
    ['Add original', 'subject'],
    ['Add reference', 'face'],
  ]) {
    await click(name);
    const input = page.locator('dialog[open] input[type=file]').last();
    await input.setInputFiles(testPhoto(file));
    await input.waitFor({ state: 'hidden' });
  }
  await click('Paint selection');
  const canvas = page.locator('dialog[open] canvas').last();
  await canvas.waitFor();
  await page.waitForTimeout(300);
  const { x, y, width: w, height: h } = await canvas.boundingBox();
  if (mobile) await page.touchscreen.tap(x + w * 0.5, y + h * 0.35);
  else {
    await page.mouse.move(x + w * 0.45, y + h * 0.35);
    await page.mouse.down();
    await page.mouse.move(x + w * 0.55, y + h * 0.4, { steps: 10 });
    await page.mouse.up();
  }
  await snap('mask');
  await click('Use selection');
  await canvas.waitFor({ state: 'hidden' });
  await page.locator('#is-prompt').fill('Replace the person in the selection with the reference person.');
  await page.locator('#is-go').click();
  await page.waitForTimeout(2400);
  assert.ok(record.at(-1).mask && record.at(-1).source && record.at(-1).references === 1);
  await snap('result');
  assert.equal(record.length, 7);
  await page.locator('#is-preview-compare').click();
  await page.locator('#is-preview-before').waitFor();
  assert.notEqual(await page.locator('#is-preview-before').getAttribute('src'), await page.locator('#is-preview-picture').getAttribute('src'));
  await snap('comparison');
  const file = page.locator('#is-native-actions a[download]').first();
  if (!mobile) {
    const event = page.waitForEvent('download');
    await file.click();
    const download = await event;
    assert.equal(await download.failure(), null);
    await download.delete();
  }
  await page.locator('#is-tab-history').click();
  const again = page.locator('#is-history').getByRole('button', { name: 'Run again', exact: true }).first();
  await again.waitFor();
  await snap('history');
  await again.click();
  for (let n = 0; n < 60 && record.length < 8; n++) await page.waitForTimeout(100);
  assert.equal(record.length, 8);
  assert.deepEqual(record[6], record[7]);
  assert.deepEqual(errors, []);
} catch (error) {
  if (page) await snap('failure');
  throw error;
} finally {
  try {
    await page?.context().close();
  } finally {
    try {
      await fx.close();
    } finally {
      await browser?.close();
    }
  }
}
console.log('Basalt browser checks passed and isolated profile closed');
