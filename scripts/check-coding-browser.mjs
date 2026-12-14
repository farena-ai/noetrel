// Manual, synthetic and loopback-only. Uses the same installed browser as check-browser.mjs.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { startBrowserFixture } from '../test/fixtures/q4-browser.ts';
const { chromium } = await import(process.env.SARA_PLAYWRIGHT_MODULE ? pathToFileURL(process.env.SARA_PLAYWRIGHT_MODULE).href : 'playwright');
const fixture = await startBrowserFixture();
let browser;
try {
  browser = await chromium.launch();
  const { origin, conversationId } = fixture;
  const errors = [];
  const samples = [];
  fixture.prepareCoding();
  const denied = await browser.newPage();
  const accessed = [];
  denied.on('request', r => { if (denied.url().includes('/coding.html') && r.url().includes('/api/workspaces')) accessed.push('workspace'); });
  assert.equal((await denied.context().request.get(origin + '/api/workspaces/fixture/git?conversationId=' + conversationId)).status(), 401);
  await denied.goto(origin + '/coding.html');
  await denied.waitForURL(origin + '/');
  await denied.locator('#login').waitFor({state:'visible'});
  assert.deepEqual(accessed, []);
  await denied.close();
  for (const width of [1440, 390]) {
    for (const entry of ['/', '/coding.html']) {
      const context = await browser.newContext({ viewport: { width, height: 850 }, colorScheme: width === 390 ? 'dark' : 'light', reducedMotion: 'reduce', serviceWorkers: 'allow' });
      const api = context.request;
      assert.ok((await api.post(origin + '/api/login', { data: { token: fixture.token } })).ok());
      assert.ok((await api.post(origin + '/api/disclosure/accept', { data: {} })).ok());
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      page.on('pageerror', e => errors.push(e.message));
      await page.addInitScript(() => performance.setResourceTimingBufferSize(4096));
      let git = 0;
      page.on('request', req => { if (new URL(req.url()).pathname.endsWith('/git')) git++; });
      await page.goto(origin + entry + '#c=' + conversationId);
      const full = entry === '/';
      await page.locator(full ? '#coding-link' : '#task-title').waitFor({ state: 'attached' });
      if (full) await page.locator('#coding-link[href$="' + conversationId + '"]').waitFor({state:'attached'});
      else await page.locator('#task-title').filter({hasText:'Synthetic browser recovery'}).waitFor();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const sample = await page.evaluate(() => {
        const scripts = performance.getEntriesByType('resource').filter(e => e.name.endsWith('.js'));
        return { scripts: scripts.length, bytes: scripts.reduce((n, e) => n + e.encodedBodySize, 0), decoded: scripts.reduce((n, e) => n + e.decodedBodySize, 0), paint: Math.round(performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0) };
      });
      samples.push({ width, entry, ...sample });
      console.log(samples.at(-1));
      if (full && width === 1440) {
        await page.locator('#su-skip').click();
        await page.locator('#settings[open]').waitFor();
        await page.keyboard.press('Escape');
      }
      assert.equal(await page.locator('html').getAttribute('data-theme'), width === 390 ? 'dark' : 'light');
      if (full && width === 390) {
        const places = await page.locator('#bottom-bar .bb-btn').evaluateAll(buttons => buttons.map(button => {
          const { y, height, width } = button.getBoundingClientRect();
          return { y, height, width };
        }));
        assert.equal(places.length, 5);
        assert.ok(places.every(p => p.y === places[0].y && p.height >= 44 && p.width >= 44), 'All five phone targets share one row');
      }
      assert.ok(git > 0, 'Initial scoped Git request observed');
      if (!full) await page.locator('#branch').filter({hasText:'feature'}).waitFor();
      if (full && width === 1440) assert.ok(await page.locator('#coding-link').isVisible());
      if (!full) await page.screenshot({path:'outputs/coding-' + width + '.png',fullPage:true});
      const count = git;
      await page.evaluate(() => { for (let i = 0; i < 20; i++) document.body.click(); });
      await page.waitForTimeout(700); // Covers the original 400 ms click timer.
      assert.equal(git, count);
      if (!full) {
        assert.ok(sample.bytes > 0 && sample.bytes < samples.at(-2).bytes / 2);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.locator('#scope summary').click();
        await page.locator('#scope small').filter({hasText:'shell'}).waitFor();
        await page.locator('#scope summary').click();
        await page.locator('#browse summary').click();
        await page.locator('#search').fill('example.ts');
        await page.locator('#files').getByText('src/example.ts').click();
        await page.locator('dialog pre').filter({hasText:'updated'}).waitFor();
        await page.keyboard.press('Escape');
        await page.locator('#browse summary').click();
        await page.locator('#draft').fill('Unsent draft');
        await page.locator('#changes').focus();
        await page.keyboard.press('ArrowRight');
        assert.equal(await page.locator('#checks').getAttribute('aria-pressed'), 'true');
        await page.locator('#preview').click();
        await page.locator('#changes').click();
        assert.equal(await page.locator('#draft').inputValue(), 'Unsent draft');
        assert.ok(page.url().endsWith(conversationId));
        await page.locator('#draft').fill('');
        await page.locator('#branch').filter({hasText:'feature'}).waitFor();
        await page.route('**/api/conversations/' + conversationId + '?*', route => route.fulfill({json:{
          id:conversationId, title:'Synthetic browser recovery', workspace:'fixture', mode:'coding',
          messages:[{id:22,role:'tool',meta:{name:'shell',args:{command:'npm test'},status:'ok'},content:'[exit code 1, 0.1s (no sandbox)]\nsrc/example.ts:2:3 assertion failed'}],
          activity:{status:'waiting',approvals:[{name:'shell',summary:'Test request',args:{command:'npm test'}}]},
        }}));
        await page.route('**/api/mission-control', route => route.fulfill({json:{runs:[{id:conversationId,workspace:'fixture',status:'running'}]}}));
        await page.route('**/api/mission-control/steer', route => route.fulfill({json:{run:{status:'paused'}}}));
        await page.locator('#reload').click();
        await page.locator('#approval').getByText(/Test request/).waitFor();
        await page.locator('#pause').click();
        await page.locator('#pause').filter({hasText:'Resume'}).waitFor();
        await page.locator('#commands summary.del').filter({hasText:'Exit code 1'}).waitFor();
        await page.getByRole('button',{name:'src/example.ts:2'}).click();
        assert.equal(await page.locator('dialog mark').innerText(),'updated');
        await page.keyboard.press('Escape');
        await page.getByRole('button',{name:'Rerun'}).click();
        assert.match(await page.locator('#draft').inputValue(),/npm test/);
        await page.locator('#draft').fill('');
        await page.locator('#changes').click();
        await page.getByText('Review diff', {exact:true}).click();
        await page.locator('#patch .add').filter({hasText:'+updated'}).waitFor();
        await page.unroute('**/api/conversations/' + conversationId + '?*');
        await page.route('**/api/time-travel', route => route.fulfill({ json:{ timeline:[{id:1, status:'applied', label:'example', workspace:'fixture', kind:'file_edit'}] } }));
        await page.route('**/api/time-travel/1/preview', route => route.fulfill({ json:{ detail:'Example', diff:'-new\n+old', confirmation:'test' } }));
        await page.route('**/api/time-travel/1/rollback', route => route.fulfill({ status:409, json:{ error:'Conflict' } }));
        await page.locator('#history').click();
        await page.locator('#n50-workbench.open [data-tab="os6"][data-active="true"]').waitFor({ state: 'attached' });
        await page.locator('#settings[open]').waitFor(); // No model installed in this fixture.
        await page.keyboard.press('Escape');
        await page.locator('#settings[open]').waitFor({ state:'hidden' });
        const row = page.locator('#n50-workbench .n50-si-item').filter({hasText:'#1 example'});
        await row.getByRole('button', {name:'Preview'}).click();
        await row.getByText('+old', {exact:false}).waitFor();
        await row.getByRole('button', {name:'Confirm'}).click();
        await row.getByRole('alert').filter({hasText:'Conflict'}).waitFor();
      }
      await context.close();
    }
  }
  assert.equal(fixture.providerRequests(), 0);
  fixture.enableCodingReply();
  const taskPage = await browser.newPage();
  taskPage.on('pageerror', e => errors.push(e.message));
  assert.ok((await taskPage.context().request.post(origin + '/api/login', { data:{token:fixture.token} })).ok());
  await taskPage.goto(origin + '/coding.html#c=' + conversationId);
  await taskPage.locator('#draft').fill('Please describe this task.');
  await taskPage.keyboard.press('Control+Enter');
  await taskPage.locator('#log').getByText('Synthetic coding response.', {exact:false}).waitFor();
  assert.ok(fixture.providerRequests() >= 1);
  fixture.interruptCodingReply();
  const writes = [];
  const api = taskPage.context().request;
  const checkpoints = async () => (await (await api.get(origin + '/api/checkpoints')).json()).checkpoints;
  const [old] = await checkpoints();
  const continuation = taskPage.waitForRequest(req => req.url().endsWith('/continue') && req.method() === 'POST');
  taskPage.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/next-ask') || path.endsWith('/seen')) return;
    if (request.method() !== 'GET' && (path.startsWith('/api/checkpoints/') || path.startsWith('/api/conversations/' + conversationId + '/'))) writes.push(path);
  });
  taskPage.setDefaultTimeout(9000);
  await taskPage.reload();
  const resume = taskPage.locator('#resume');
  await resume.filter({hasText:'Resume'}).waitFor();
  assert.equal(await resume.getAttribute('href'), '/#c=' + conversationId);
  await resume.click();
  const banner = taskPage.locator('#coder-cp-banner');
  await banner.filter({hasText:'Interrupted at step 1'}).waitFor();
  if (await taskPage.locator('#su-skip').isVisible()) await taskPage.locator('#su-skip').click();
  await taskPage.locator('#input').fill('Keep this draft.');
  await banner.getByRole('button', {name:'Dismiss'}).click();
  assert.ok(await banner.isHidden());
  assert.deepEqual(await checkpoints(), [old]);
  assert.deepEqual(writes, []);
  await taskPage.locator('#checkpoint-show').click();
  await banner.waitFor();
  // Another tab replaced the checkpoint. Neither stale action may consume its replacement.
  fixture.interruptCodingReply(2);
  const [checkpoint] = await checkpoints();
  assert.equal((await api.post(origin + '/api/conversations/' + conversationId + '/continue', {data:{checkpointAt:old.updatedAt}})).status(), 409);
  const dismissal = taskPage.waitForResponse(r => r.request().method() === 'DELETE' && r.url().includes('/api/checkpoints/'));
  await banner.getByRole('button', {name:'Discard'}).click();
  const stale = await dismissal;
  assert.equal(new URL(stale.url()).searchParams.get('checkpointAt'), old.updatedAt);
  assert.equal(stale.status(), 409);
  await banner.filter({hasText:'Interrupted at step 2'}).waitFor();
  writes.length = 0;
  await banner.getByRole('button', {name:'Resume'}).click();
  await taskPage.locator('#messages').getByText('Synthetic resumed response.', {exact:false}).first().waitFor();
  await banner.waitFor({state:'hidden'});
  assert.equal(await taskPage.locator('#input').inputValue(), 'Keep this draft.');
  assert.deepEqual((await continuation).postDataJSON(), { checkpointAt: checkpoint.updatedAt });
  assert.deepEqual(writes, ['/api/conversations/' + conversationId + '/continue']);
  assert.deepEqual(await checkpoints(), []);
  await taskPage.close();
  assert.deepEqual(errors, []);
  assert.deepEqual(fixture.unexpectedOutbound, []);
} finally {
  await browser?.close();
  await fixture.close();
}
