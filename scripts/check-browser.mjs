#!/usr/bin/env node
// Manual regression suite: actual browser + actual app + fresh synthetic data only.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { startBrowserFixture } from '../test/fixtures/q4-browser.ts';

const args = process.argv.slice(2);
let output = resolve('outputs/q4/browser');
for (let i = 0; i < args.length; i++) {
  if (args[i] !== '--output' || !args[i + 1]) throw new Error('Usage: node scripts/check-browser.mjs [--output path]');
  output = resolve(args[++i]);
}
await mkdir(output, { recursive: true });
const report = { suite: 'Q1-Q4 synthetic actual-browser regression', passed: false, journeys: [], layouts: [], unexpectedNetwork: [], pageErrors: [], limits: 'Synthetic loopback fixture; no real model, bot delivery, owner data, screen reader or physical-device acceptance.' };
let fixture, browser, page;
try {
  let modulePath = process.env.SARA_PLAYWRIGHT_MODULE;
  if (!modulePath) {
    try { modulePath = createRequire(import.meta.url).resolve('playwright'); }
    catch { throw new Error('Existing Playwright module required. Set SARA_PLAYWRIGHT_MODULE to an installed playwright/index.mjs absolute path; no dependency is installed by this script.'); }
  }
  const { chromium } = await import(isAbsolute(modulePath) ? pathToFileURL(modulePath).href : modulePath);
  fixture = await startBrowserFixture();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'allow', reducedMotion: 'reduce' });
  const login = await context.request.post(`${fixture.origin}/api/login`, { data: { token: fixture.token } });
  assert.equal(login.status(), 200, 'synthetic owner login');
  await context.route('**/*', async (route) => {
    const request = route.request();
    if (new URL(request.url()).origin !== fixture.origin) { report.unexpectedNetwork.push('blocked-nonfixture-origin'); await route.abort(); }
    else await route.continue();
  });
  page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => report.pageErrors.push(error.stack ?? error.message));
  const writes = [];
  page.on('request', request => { if (request.method() === 'POST') writes.push(new URL(request.url()).pathname); });
  await page.goto(fixture.origin);
  await page.locator('#disclosure-accept').click();
  await page.locator('#su-skip').click();
  await page.locator('#setup').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#setup').evaluate(el => el.open), false, 'setup closes after skipped save');
  await page.locator('#settings[open]').waitFor();
  await page.keyboard.press('Escape');
  // Q1: skipped setup is recoverable and compact sidebar remains keyboard-operable.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#bb-more').click();
  await page.locator('#close-sidebar').focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('body').evaluate(el => el.classList.contains('sidebar-open')), false, 'keyboard close collapses sidebar');
  report.journeys.push('Q1 skipped setup and keyboard sidebar');
  async function openSettings(name, id) {
    if (!(await page.locator('#settings').evaluate(el => el.open))) await page.keyboard.press('Control+,');
    await page.locator('#settings[open]').waitFor();
    if (await page.locator('#settings').evaluate(el => el.classList.contains('page-open'))) await page.locator('#settings-back').click();
    await page.locator('#settings-search').fill(name);
    await page.locator(`#settings-results a[data-result="${id}"]`).click();
  }
  await openSettings('personality', 'her-character');
  await page.locator('[data-hc-tab="personality"]').click();
  await page.locator('#st-dials-warmth').waitFor({state:'attached'});
  const changes = await page.locator('#st-dials input[data-dial], #st-work-dials input[data-dial], #bd-dials input[data-dial]').evaluateAll(inputs =>
    Object.fromEntries(inputs.map((input,i) => {
      input.value = i%2 ? '2' : '9';
      input.dispatchEvent(new Event('input', {bubbles:true}));
      return [input.dataset.dial,Number(input.value)];
    })));
  assert.equal(Object.keys(changes).length,25);
  await page.waitForFunction(async changes => {
    const {persona} = await (await fetch('/api/persona')).json();
    return Object.entries(changes).every(([key,value])=>persona.traits?.[key]===value);
  },changes,{polling:300});
  report.journeys.push('All 25 character, work and relationship dials persist through the settings API');
  await openSettings('operations', 'dh-operations');
  await page.locator('#operations-content').getByText('Measurement window', { exact: true }).waitFor();
  assert.match(await page.locator('#operations-content').innerText(), /HTTP response measurements/);
  await page.locator('#settings-back').click();
  assert.equal(await page.locator('#settings').evaluate(el => el.classList.contains('page-open')), false);
  report.journeys.push('Q2 focused Settings search and Back');
  await page.locator('#settings-search').fill('recovery');
  await page.locator('#settings-results a[data-result="dh-recovery"]').click();
  await page.locator('#recovery-content').getByRole('button', { name: 'Review restart', exact: true }).click();
  const dialog = page.locator('.recovery-dialog[open]');
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  const beforeRequests = fixture.providerRequests();
  await page.keyboard.press('Escape');
  await page.goto(`${fixture.origin}/#c=${encodeURIComponent(fixture.conversationId)}`);
  await page.locator('#bb-chat').click();
  for (const scope of ['here', 'off', 'across']) {
    await page.locator('#open-memory').evaluate(button => button.click());
    await page.locator('#memory[open]').waitFor();
    const picker = page.locator('#mem-episodes');
    await picker.selectOption(scope);
    await page.waitForFunction(async value => (await (await fetch('/api/memory/settings')).json()).episodes === value, scope, { polling: 300 });
    await page.keyboard.press('Escape');
    await page.locator('#memory[open]').waitFor({ state: 'detached' });
  }
  report.journeys.push('Event recall saves each scope through the mobile memory panel');
  // Intercept clipboard writes in the fixture instead of touching the operator's clipboard.
  const row = page.locator(`#conversations a.conv[data-id="${fixture.conversationId}"]`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: async value => { window.fixtureCopy = value; } },
  }));
  const copy = page.getByRole('button', { name: 'Copy chat ID', exact: true });
  await row.click({ button: 'right' });
  await copy.click();
  assert.equal(await page.evaluate(() => window.fixtureCopy), fixture.conversationId);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#bb-more').click();
  await row.locator('.conv-more').click();
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }));
  let manualId;
  page.once('dialog', async d => { manualId = d.defaultValue(); await d.dismiss(); });
  await copy.click();
  assert.equal(manualId, fixture.conversationId);
  await page.evaluate(() => { delete navigator.clipboard; delete window.fixtureCopy; });
  await page.locator('#close-sidebar').click();
  await page.locator('#input').fill('Chat: ' + fixture.conversationId);
  await page.locator('#chat-reference-preview').getByText('Chat unavailable for reference').waitFor();
  await page.locator('#chat-reference-preview button').click();
  assert.equal(await page.locator('#input').inputValue(), 'Chat: ' + fixture.conversationId);
  await page.locator('#input').fill('');
  await page.locator('#input').fill(fixture.conversationId + ' - review this chat');
  await page.locator('#chat-reference-preview').getByText('Chat unavailable for reference').waitFor();
  await page.locator('#input').fill('');
  report.journeys.push('Copy chat ID, mobile clipboard fallback and dismissible reference preview');
  // Set a draft through the real editor; review must keep it verbatim.
  await page.locator('#input').fill('Synthetic unsent draft');
  await openSettings('recovery', 'dh-recovery');
  await page.locator('#recovery-content').getByRole('button', { name: 'Review restart', exact: true }).click();
  assert.equal(await dialog.getByRole('button', { name: 'Use in chat', exact: true }).isDisabled(), true);
  await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
  assert.equal(await page.locator('#input').inputValue(), 'Synthetic unsent draft');
  const sample = await context.newPage();
  const {pageAgentCall} = await import('../src/browser.ts');
  await sample.setContent('<button style="width:500px">Wide</button><button style="position:absolute;left:10px;top:90px">Action</button><div style="position:absolute;left:0;top:80px;width:200px;height:80px"></div>');
  await sample.setViewportSize({width:390,height:844});
  const narrow = await sample.evaluate(pageAgentCall('layout',{}));
  assert.ok(narrow[0]>0 && narrow[1]>0 && narrow[2]>0);
  await sample.setViewportSize({width:1280,height:800});
  assert.equal((await sample.evaluate(pageAgentCall('layout',{})))[0],0);
  const { responsiveChecks } = await import('../src/tools/browser.ts');
  const results = await responsiveChecks({
    viewport: { ...sample.viewportSize(), mobile: false },
    setViewport: ({width, height}) => sample.setViewportSize({width, height}),
    check: checks => sample.evaluate(pageAgentCall('check', checks)),
    layoutReport: async () => JSON.stringify(await sample.evaluate(pageAgentCall('layout', {}))),
  }, [{type: 'no_horizontal_scroll'}]);
  assert.match(results, /window 390px.*\nFAIL no_horizontal_scroll/);
  for (const width of [768, 1280]) assert.ok(results.includes('window ' + width + 'px):\nPASS no_horizontal_scroll'));
  assert.deepEqual(sample.viewportSize(), {width: 1280, height: 800});
  await sample.close();
  report.journeys.push('Phone overflow, covered controls and desktop layout evidence');
  assert.equal(fixture.providerRequests(), beforeRequests);
  report.journeys.push('Q3 review preserves draft and never sends');
  const recovery = page.locator('#recovery-content');
  assert.equal(await recovery.locator('#archive-before').inputValue(), '');
  await recovery.getByRole('button', { name: 'Preview archive', exact: true }).click();
  await recovery.getByText('Enter a valid UTC cutoff in the past before previewing.', { exact: true }).waitFor();
  const cutoff = '2026-01-01T00:00:00.000Z';
  await recovery.locator('#archive-before').fill(cutoff);
  const archiveWrites = () => writes.filter(path => path === '/api/deliveries/archive').length;
  const writesBefore = archiveWrites();
  await recovery.getByRole('button', { name: 'Preview archive', exact: true }).click();
  await dialog.getByRole('button', { name: 'Confirm archive batch', exact: true }).waitFor();
  assert.equal(archiveWrites(), writesBefore, 'preview never archives');
  await dialog.getByRole('button', { name: 'Confirm archive batch', exact: true }).click();
  await recovery.getByText('Archived: 1. Remaining eligible: 0.', { exact: true }).waitFor();
  assert.equal(archiveWrites(), writesBefore + 1);
  assert.equal(await recovery.locator('#archive-before').inputValue(), cutoff);
  await recovery.getByRole('button', { name: 'Archived', exact: true }).click();
  await recovery.getByText('Platform acknowledged — not proof of reading', { exact: false }).waitFor();
  assert.equal(await recovery.getByRole('button', { name: 'Review message', exact: true }).count(), 0);
  await recovery.getByRole('button', { name: 'Unresolved', exact: true }).click();
  await recovery.getByText('Outcome unknown — check before trying again', { exact: false }).waitFor();
  // Error response exercises actual operations handler recovery, not synthetic DOM assertions.
  await page.route('**/api/operations', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"synthetic unavailable"}' }));
  await openSettings('operations', 'dh-operations');
  await page.getByText('Operations unavailable. Refresh and try again.', { exact: true }).waitFor();
  await page.unroute('**/api/operations');
  await page.getByRole('button', { name: 'Refresh operations', exact: true }).click();
  await page.getByText('Measurement window', { exact: true }).waitFor();
  report.journeys.push('Q4 operations error/refresh and explicit archive/unknown preservation');
  for (const theme of ['dark', 'light']) for (const width of [390, 720, 1440]) {
    await page.evaluate(theme => { localStorage.setItem('sara.theme', theme); document.documentElement.dataset.theme = theme; }, theme);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    assert.equal(overflow, false, `${theme}/${width} document must fit`);
    await page.screenshot({ path: join(output, `operations-${theme}-${width}.png`), fullPage: true });
    report.layouts.push({ theme, width, overflow });
  }
  await page.keyboard.press('Escape');
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    await page.evaluate(() => { location.hash = '#view=images'; });
    const studio = page.locator('#images');
    const start = studio.getByRole('button', { name: 'Connect GPU host', exact: true });
    await start.waitFor();
    assert.equal(await studio.evaluate(el => el.localName), 'main');
    assert.equal(await studio.evaluate(el => el.scrollWidth <= el.clientWidth), true, `Image Studio must fit ${width}px`);
    assert.equal(await page.locator('#main').evaluate(el => getComputedStyle(el).visibility), 'hidden');
    await start.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(output, `image-studio-${width}.png`) });
    const help = studio.locator('label:has(#is-prompt) .tip');
    await help.click();
    const card = page.locator('#active-tip-card');
    await card.waitFor();
    assert.equal(await help.getAttribute('aria-describedby'), 'active-tip-card');
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'hidden' });
    await studio.locator('#is-prompt').fill('Synthetic observatory draft');
    await studio.getByRole('tab', { name: 'History', exact: true }).click();
    assert.equal(new URL(page.url()).hash, '#view=images:history');
    await page.goBack();
    assert.equal(await studio.locator('#is-prompt').inputValue(), 'Synthetic observatory draft');
    await start.click();
    await studio.getByRole('button', { name: 'Save and test', exact: true }).waitFor();
    await studio.locator('#is-back').click();
    await studio.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#main').evaluate(el => el.inert), false);
  }
  report.journeys.push('Image Studio deep link, history, draft, help and GPU setup');
  await page.route('**/api/av/items', route => route.fulfill({ json: { items: [{ id: 8021, name: 'Observatory recording', fileName: 'Observatory recording.mp4', kind: 'video' }] } }));
  await page.route('**/api/av/jobs', route => route.fulfill({ json: { jobs: [{ id: 1, kind: 'clip', label: 'Observatory recording', status: 'done', made: [8021] }] } }));
  await page.route('**/api/av/file/8021', route => route.fulfill({ path: fileURLToPath(new URL('../test/fixtures/alive/idle-256.mp4', import.meta.url)), contentType: 'video/mp4' }));
  for (const width of [1440, 720, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => { location.hash = '#view=av'; });
    const media = page.locator('#av');
    await media.getByRole('heading', { name: 'Audio and video', exact: true }).waitFor();
    assert.equal(await media.evaluate(el => el.localName), 'main', 'media creation is a workspace');
    assert.equal(await media.evaluate(el => el.scrollWidth <= el.clientWidth), true, `Audio and Video must fit ${width}px`);
    const action = media.getByRole('button', { name: 'Connect GPU host', exact: true });
    await action.waitFor();
    const preview = media.getByLabel('Observatory recording', { exact: true });
    await preview.waitFor();
    await page.waitForFunction(() => document.querySelector('#av-media-preview video')?.readyState >= 1);
    assert.equal(await media.locator('#av-media-preview a[download]').getAttribute('href'), '/api/av/file/8021');
    assert.equal(await media.locator('#av-media-preview a[download]').getAttribute('download'), 'Observatory recording.mp4');
    assert.equal(await media.locator('#av-clip-setup').isVisible(), false);
    await media.locator('#av-clip-prompt').fill('Slow pan across a mountaintop observatory at dusk');
    await media.getByRole('tab', { name: 'Music', exact: true }).click();
    assert.equal(new URL(page.url()).hash, '#view=av:music');
    await page.goBack();
    assert.equal(await media.locator('#av-clip-prompt').inputValue(), 'Slow pan across a mountaintop observatory at dusk');
    await page.screenshot({ path: join(output, `audio-video-${width}.png`) });
    await action.click();
    await media.getByRole('button', { name: 'Save and test', exact: true }).waitFor();
    await media.getByRole('button', { name: 'Back', exact: true }).click();
    await media.waitFor({ state: 'hidden' });
  }
  await page.unroute('**/api/av/items');
  await page.unroute('**/api/av/jobs');
  await page.unroute('**/api/av/file/8021');
  let clipStarted = false;
  await page.route('**/api/gpu/ready?kind=video', route => route.fulfill({ json: { ok: true, host: {} } }));
  await page.route('**/api/av/clip', route => {
    assert.equal(route.request().method(), 'POST');
    clipStarted = true;
    return route.fulfill({ json: { job: { id: 'synthetic-clip' } } });
  });
  await page.route('**/api/av/jobs', route => route.fulfill({ json: { jobs: clipStarted ? [{ id: 'synthetic-clip', kind: 'clip', label: 'Observatory flyover', status: 'running', progress: 0.3 }] : [] } }));
  await page.evaluate(() => { location.hash = '#view=av'; });
  await page.locator('#av-clip-prompt').fill('Observatory flyover');
  await page.locator('#av-clip-go').click();
  await page.locator('#av-jobs').getByText('Clip · Observatory flyover', { exact: true }).waitFor();
  await page.locator('#av-back').click();
  await page.unroute('**/api/gpu/ready?kind=video');
  await page.unroute('**/api/av/clip');
  await page.unroute('**/api/av/jobs');
  report.journeys.push('Audio and Video route history, draft and responsive workspace');
  report.journeys.push('A newly submitted video clip appears in Jobs');
  const image = { libraryId: 8001, prompt: 'Synthetic new observatory', engine: 'comfyui' };
  const previousImage = { libraryId: 8002, prompt: 'Synthetic earlier observatory', engine: 'comfyui' };
  let submitted = 0;
  await page.route('**/api/studio', async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, status: { ...data.status, gpu: undefined } } });
  });
  await page.route('**/api/studio/history', (route) => route.fulfill({
    json: { items: submitted ? [image, previousImage] : [previousImage], total: submitted ? 2 : 1 },
  }));
  await page.route('**/api/studio/make', (route) => {
    submitted++;
    assert.equal(route.request().postDataJSON().prompt, image.prompt);
    return route.fulfill({ json: { job: { id: 'synthetic-studio', kind: 'make', engine: 'comfyui', status: 'running', phase: 'queued', libraryIds: [] } } });
  });
  await page.route('**/api/studio/jobs/synthetic-studio', (route) => route.fulfill({
    json: { job: { id: 'synthetic-studio', kind: 'make', engine: 'comfyui', status: 'done', libraryIds: [image.libraryId], prompt: image.prompt } },
  }));
  await page.route(/\/api\/library\/800[12]\/file$/, async (route) => {
    const response = await route.fetch({ url: fixture.origin + '/studio-example.webp' });
    await route.fulfill({ response });
  });
  await page.evaluate(() => { location.hash = '#view=images'; });
  await page.locator('#is-prompt').fill(image.prompt);
  await page.getByRole('button', { name: 'Generate image', exact: true }).click();
  await page.locator('#is-result-text').filter({ hasText: image.prompt }).waitFor();
  assert.equal(submitted, 1);
  await page.getByRole('button', { name: 'Compare', exact: true }).click();
  await page.locator('#is-preview-before').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#is-preview-before').getAttribute('alt'), previousImage.prompt);
  await page.locator('#is-back').click();
  report.journeys.push('Image generation shows the completed result and compares it with a recent image');
  const projectRequest = await page.request.post(fixture.origin + '/api/projects', { data: { name: 'Synthetic workspace project' } });
  assert.ok(projectRequest.ok(), 'synthetic project created');
  const project = await projectRequest.json();
  const id = project.id ?? project.project?.id;
  await page.evaluate(projectId => { location.hash = '#project/' + projectId; }, id);
  const projectPage = page.locator('#project-page');
  await projectPage.waitFor();
  const initialTab = new URL(page.url()).hash;
  assert.match(initialTab, /\/overview$/);
  const projectSection = projectPage.getByRole('combobox', { name: 'Project page' });
  await projectSection.selectOption({ label: 'Plan' });
  assert.match(new URL(page.url()).hash, /\/plan$/);
  await page.goBack();
  await page.waitForFunction(() => document.querySelector('#pp-section')?.value === 'overview');
  assert.equal(new URL(page.url()).hash, initialTab);
  await page.screenshot({ path: join(output, 'projects-320.png') });
  await page.evaluate(() => { location.hash = '#view=desk:inbox'; });
  await page.locator('#desk').waitFor();
  await page.locator('#desk').getByRole('link', { name: 'Settings → Email and calendar', exact: true }).waitFor();
  assert.ok(await page.locator('#desk .workspace-content [data-howto="desk"]').count());
  await page.screenshot({ path: join(output, 'desk-320.png') });
  await page.evaluate(() => { location.hash = '#view=runs'; });
  await page.locator('#runs').waitFor();
  await page.locator('#runs').getByRole('tab', { name: 'Waiting for you', selected: true }).waitFor();
  assert.ok(await page.locator('#runs .workspace-content [data-howto="runs"]').count());
  await page.screenshot({ path: join(output, 'runs-320.png') });
  await page.locator('#logout').evaluate(button => button.click());
  await page.locator('#login').waitFor();
  assert.equal(await page.locator('.workspace-page:visible').count(), 0);
  await page.evaluate(() => { location.hash = '#view=desk:meetings'; });
  await page.locator('#login-token').fill(fixture.token);
  await page.locator('#login-token').press('Enter');
  await page.locator('#desk').getByRole('button', { name: 'Meetings', pressed: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '#view=desk:meetings');
  report.journeys.push('Projects restore tabs on Back, Desk and Runs open as workspaces, and sign-in restores a deep link');
  // Real pointer clicks catch both an invisible layout menu and Today covering the mobile rail.
  await page.goto(fixture.origin);
  await page.locator('#settings[open]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#settings').waitFor({ state: 'hidden' });
  for (const [width, height, profile] of [[1440, 900, 'builder'], [390, 844, 'personal'], [320, 568, 'creator']]) {
    await page.setViewportSize({ width, height });
    const drawer = page.locator('#main.show-sidebar');
    const openDrawer = async () => {
      if (width < 600 && !await drawer.count()) {
        await page.locator('#bb-more').click();
        await drawer.waitFor();
      }
    };
    await openDrawer();
    await page.locator('#profile-btn').click();
    const menu = page.locator('#profile-menu');
    await menu.waitFor();
    await menu.locator(`[data-profile="${profile}"]`).click();
    await menu.waitFor({ state: 'hidden' });
    await page.locator(`#profile-menu [data-profile="${profile}"][aria-checked="true"]`).waitFor({ state: 'attached' });
    await openDrawer();
    const places = page.locator('#side-more-menu');
    if (!await places.isVisible()) await page.locator('#side-more').click();
    await places.waitFor();
    const library = places.locator('.side-go').filter({ hasText: /^Library/ });
    assert.equal(await library.count(), 1);
    await library.click();
    await page.locator('#library[open]').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#library').waitFor({ state: 'hidden' });
  }
  report.journeys.push('Layout presets and All places library access on desktop and small phones');
  assert.equal(fixture.providerRequests(), 0, 'no automatic chat/model requests');
  assert.deepEqual(report.unexpectedNetwork, []);
  assert.deepEqual(fixture.unexpectedOutbound, []);
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  await page?.screenshot({ path: join(output, 'failure.png'), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  const cleanup = await Promise.allSettled([
    Promise.resolve().then(() => browser?.close()),
    Promise.resolve().then(() => fixture?.close()),
  ]);
  const failedCleanup = cleanup.filter(result => result.status === 'rejected');
  if (failedCleanup.length) {
    report.passed = false;
    report.cleanupErrors = failedCleanup.map(result => String(result.reason));
    process.exitCode = 1;
  }
  await writeFile(join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
}
console.log(JSON.stringify({ passed: report.passed, journeys: report.journeys, output }));
