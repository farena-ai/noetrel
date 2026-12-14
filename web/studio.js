// T212 D (docs/IMAGE_STUDIO.md): the Image studio, one window with five tabs (src/routes/imaging.ts).
//   Make        words, engine, style, character, size, count, a project's brand; the jobs working now (I1)
//   History     every picture the studio made, side by side, More like this, Edit (the picture editor of
//               web/media-studio.js: paint over, extend, upscale, remove the background) (I1)
//   Workflows   his ComfyUI workflows (add, import a share file, copy from ComfyUI, check, share) and
//               style presets (I2)
//   Characters  reference pictures, a reference sheet, IP-Adapter or a LoRA per character, her own (I3)
//   Train       a style (LoRA) from his own pictures, after the two consent boxes (I4)
// Drawing and training run on the GPU host only: without one the shared "Connect a GPU" card shows and
// the rest of the window keeps working. Brand kits and app assets (I5, I6) are on the Ship tab
// (web/studio-ship.js). Loaded the first time the window opens (web/app.js).
import { t } from './naming.js';
import { renderGpuConnect } from './gpu-connect.js';
import { uploadDoc } from './library.js';
import { createBasaltEditor } from './basalt-editor.js';

const $ = (s) => document.querySelector(s);
// T212 H (docs/VISUAL.md): Charts, Print and 3D are drawn by web/visual-studio.js.
const TABS = ['make', 'history', 'workflows', 'characters', 'train', 'charts', 'print', '3d'];
let ctx = null;
let tab = 'make';
/** GET /api/studio: status, jobs, prefs, styles, characters, workflows, projects. */
let data = null;
let submitting = false;
let recentLoad = 0;
let workspaceEpoch = 0;
let recent = [];
let selected = null;
let comparing = false;
let basalt;
const hist = { items: [], total: 0, offset: 0, picked: [] };
const polls = new Map();
/** "More like this": the picture the next one starts from. */
let parent = null;
/** Characters: the picked reference pictures (Library ids). */
let refs = [];
/** Train: the picked own pictures. */
const trainPick = new Set();

export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
}
export function btn(label, cls, onClick, aria) {
  const b = el('button', cls, label);
  b.type = 'button';
  if (aria) b.setAttribute('aria-label', aria);
  b.addEventListener('click', async (e) => {
    const me = e.currentTarget;
    me.disabled = true;
    try {
      await onClick(e);
    } catch (err) {
      say(err.message, true);
    } finally {
      me.disabled = false;
    }
  });
  return b;
}
function say(text, bad = false) {
  const s = $('#is-status');
  if (!s) return;
  s.textContent = text ?? '';
  s.classList.toggle('error', Boolean(bad));
}
const call = (path, opts) => ctx.api(path, opts);
export const picUrl = (id) => `/api/library/${id}/file`;
const day = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
function thumb(id, alt) {
  const img = el('img', 'is-thumb');
  img.src = picUrl(id);
  img.alt = alt || t('Picture');
  img.loading = 'lazy';
  return img;
}
/**
 * A grid of pictures to pick from (toggle buttons). pics: [{id, name}]; picked: a Set or array of ids
 * (changed in place); max: how many may be picked.
 */
export function picker(box, pics, picked, { max = 99, onChange = () => {} } = {}) {
  box.replaceChildren();
  const has = (id) => (picked instanceof Set ? picked.has(id) : picked.includes(id));
  const toggle = (id) => {
    if (picked instanceof Set) picked.has(id) ? picked.delete(id) : picked.add(id);
    else if (picked.includes(id)) picked.splice(picked.indexOf(id), 1);
    else picked.push(id);
  };
  const size = () => (picked instanceof Set ? picked.size : picked.length);
  if (!pics.length) box.append(el('p', 'muted small', t('No pictures yet.')));
  for (const p of pics) {
    const b = el('button', 'is-pickone');
    b.type = 'button';
    b.setAttribute('aria-pressed', String(has(p.id)));
    b.title = p.name ?? '';
    b.append(thumb(p.id, p.name));
    b.addEventListener('click', () => {
      if (!has(p.id) && size() >= max) return say(t('Pick at most {n}.', { n: max }), true);
      toggle(p.id);
      b.setAttribute('aria-pressed', String(has(p.id)));
      onChange();
    });
    box.append(b);
  }
}
/** The Library's pictures (id, name), newest first. */
export async function libraryPictures(api = call) {
  const r = await api('/library').catch(() => ({ docs: [] }));
  return (r.docs ?? []).filter((d) => d.kind === 'image' && d.status !== 'failed').slice(0, 300).map((d) => ({ id: d.id, name: d.title || d.name }));
}

export function initStudio(c) {
  ctx = c;
  basalt = createBasaltEditor({ t, el, btn, call, say, picUrl, libraryPictures, refresh: engineChanged,
    characters: () => data?.characters ?? [] });
  for (const b of document.querySelectorAll('[data-is-tab]')) b.addEventListener('click', () => void showTab(b.dataset.isTab));
  const narrow = matchMedia('(max-width: 760px)');
  narrow.addEventListener('change', syncTabs);
  $('#is-tools').addEventListener('change', (event) => void showTab(event.target.value || 'make'));
  $('#is-tabs')?.addEventListener('keydown', (e) => {
    const keys = narrow.matches ? ['ArrowRight', 'ArrowLeft'] : ['ArrowDown', 'ArrowUp'];
    if (![...keys, 'Home', 'End'].includes(e.key)) return;
    const tabs = narrow.matches ? TABS.slice(0, 2) : TABS;
    const i = Math.max(0, tabs.indexOf(tab));
    const next = e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs.at(-1) : tabs[(i + (e.key === keys[0] ? 1 : tabs.length - 1)) % tabs.length];
    e.preventDefault();
    void showTab(next);
    document.querySelector(`[data-is-tab="${next}"]`)?.focus();
  });
  $('#is-go')?.addEventListener('click', () => void guard(make));
  $('#is-library')?.addEventListener('click', () => void guard(() => ctx.openLibrary()));
  $('#is-result-library')?.addEventListener('click', () => {
    if (selected) void guard(() => ctx.openLibrary(selected.libraryId));
  });
  $('#is-preview-compare')?.addEventListener('click', () => {
    comparing = !comparing;
    drawPreview();
  });
  $('#is-gpu-toggle')?.addEventListener('click', () => {
    if ($('#is-gpu').hidden) void guard(openGpu);
    else closeGpu();
  });
  $('#is-engine')?.addEventListener('change', () => {
    basalt.switchEngine();
    engineChanged();
  });
  $('#is-checkpoint')?.addEventListener('change', () => void call('/studio/prefs', { method: 'PUT', body: { checkpoint: $('#is-checkpoint').value } }).catch(() => {}));
  $('#is-size')?.addEventListener('change', () => {
    if (!basalt.active()) void call('/studio/prefs', { method: 'PUT', body: { size: $('#is-size').value } }).catch(() => {});
  });
  let timer = 0;
  $('#is-h-q')?.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => void loadHistory(), 300);
  });
  $('#is-h-more')?.addEventListener('click', () => void loadHistory(true));
  $('#is-w-add')?.addEventListener('click', () => void guard(addWorkflow));
  $('#is-w-file')?.addEventListener('change', () => void guard(importFile));
  $('#is-w-comfy')?.addEventListener('change', () => void guard(copyFromComfy));
  $('#is-s-add')?.addEventListener('click', () => void guard(addStyle));
  $('#is-c-her')?.addEventListener('click', () => void guard(addHer));
  $('#is-c-add')?.addEventListener('click', () => void guard(addCharacter));
  $('#is-c-upload')?.addEventListener('change', () => void guard(uploadRefs));
  $('#is-t-go')?.addEventListener('click', () => void guard(prepareTraining));
  $('#images')?.addEventListener('workspaceclose', () => {
    workspaceEpoch++;
    basalt.close();
    for (const x of polls.values()) clearTimeout(x);
    polls.clear();
    recentLoad++;
  });
}
async function guard(f) {
  try {
    await f();
  } catch (err) {
    say(err.message, true);
  }
}

export async function openStudio(which) {
  const page = $('#images');
  const entering = page.hidden;
  ctx.openPage();
  await showTab(TABS.includes(which) ? which : 'make', true);
  if (!entering) return;
  await load();
  if (!page.hidden) {
    await showTab(tab, true);
    void loadRecent();
  }
}

async function load(fresh = false) {
  const epoch = workspaceEpoch;
  say(t('Loading…'));
  try {
    const [result, native] = await Promise.all([
      call(`/studio${fresh ? '?fresh=1' : ''}`), call('/studio/basalt').catch(() => null),
    ]);
    if (epoch !== workspaceEpoch) return;
    data = result;
    fillChoices();
    basalt.configure(native);
  } catch (err) {
    if (epoch !== workspaceEpoch) return;
    data = null;
    engineChanged();
    say(err.status === 403 ? t('Only the owner of this server can use the Image studio.') : err.message, true);
    return;
  }
  say('');
  engineChanged();
  if (!data.status.gpu) closeGpu();
  drawJobs();
  for (const j of data.jobs) if (j.status === 'running') follow(j.id);
}

function closeGpu() {
  $('#is-gpu-toggle').setAttribute('aria-expanded', 'false');
  $('#is-gpu').hidden = true;
}

/** Open setup on demand, keeping the primary controls in view while the host is offline. */
async function openGpu() {
  const box = $('#is-gpu');
  $('#is-gpu-toggle').setAttribute('aria-expanded', 'true');
  const result = await renderGpuConnect(box, 'image', { showReady: true, onReady: () => void load(true) });
  if (result.ok && data?.status.gpu) {
    await load(true);
    $('#is-go').focus();
    return;
  }
  if (!box.hidden && $('#is-gpu-toggle').getAttribute('aria-expanded') === 'true') {
    box.querySelector('input, button')?.focus();
  } else closeGpu();
}

function options(sel, list, keep) {
  const first = sel.options[0];
  const was = keep ?? sel.value;
  sel.replaceChildren(first);
  for (const [value, label] of list) {
    const o = el('option', '', label);
    o.value = String(value);
    sel.append(o);
  }
  if ([...sel.options].some((o) => o.value === String(was))) sel.value = String(was);
}
function fillChoices() {
  const st = data.status;
  options($('#is-style'), data.styles.map((s) => [s.id, s.name]));
  options($('#is-character'), data.characters.map((c) => [c.id, c.name]));
  options($('#is-project'), data.projects.map((p) => [p.id, p.name]));
  options($('#is-workflow'), data.workflows.filter((w) => w.kind === 'image').map((w) => [w.id, w.name]));
  options($('#is-t-workflow'), data.workflows.filter((w) => w.kind === 'train').map((w) => [w.id, w.name]));
  options($('#is-checkpoint'), st.checkpoints.map((c) => [c, c]), data.prefs.checkpoint ?? '');
  if (data.prefs.size) $('#is-size').value = data.prefs.size;
  for (const [id, list] of [['#is-loras', st.loras], ['#is-ckpts', st.checkpoints]]) {
    $(id).replaceChildren(...list.map((v) => Object.assign(el('option'), { value: v })));
  }
  const openai = $('#is-engine').querySelector('[value="openai"]');
  openai.disabled = !st.openai;
  if (!st.openai && $('#is-engine').value === 'openai') $('#is-engine').value = 'comfyui';
  engineChanged();
}
/** OpenAI takes the words only: the ComfyUI choices go grey. */
function engineChanged() {
  const words = $('#is-engine').value === 'openai';
  const native = basalt?.active();
  for (const id of ['#is-style', '#is-character', '#is-workflow', '#is-checkpoint', '#is-seed']) $(id).disabled = words;
  const unavailable = Boolean(data?.status.gpu);
  $('#is-cloud-note').hidden = !words;
  $('#is-gpu-toggle').hidden = !data || native;
  if (native) closeGpu();
  $('#is-gpu-toggle').textContent = unavailable ? t('GPU offline') : t('GPU host');
  $('#is-gpu-toggle').classList.toggle('is-offline', unavailable);
  $('#is-go').textContent = native && basalt.editing() ? t('Apply changes') :
    unavailable && !words && !native ? t('Connect GPU host') : t('Generate image');
  $('#is-go').disabled = !data || submitting || (native && !basalt.ready());
}

function syncTabs() {
  const tools = !['make', 'history'].includes(tab);
  const narrow = matchMedia('(max-width: 760px)').matches;
  $('#is-tabs').setAttribute('aria-orientation', narrow ? 'horizontal' : 'vertical');
  $('#is-tools').value = tools ? tab : '';
  for (const b of document.querySelectorAll('[data-is-tab]')) {
    const on = b.dataset.isTab === tab;
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = (narrow && tools ? b.dataset.isTab === 'make' : on) ? 0 : -1;
  }
}

async function showTab(which, fromLocation = false) {
  if (!fromLocation) ctx.navigate(which);
  tab = which;
  syncTabs();
  for (const id of TABS) $(`#is-${id}`).hidden = id !== which;
  if (!data) return;
  say('');
  if (which === 'history') return loadHistory();
  if (which === 'workflows') return drawWorkflows();
  if (which === 'characters') return drawCharacters();
  if (which === 'train') return loadTraining();
  if (which === 'charts' || which === 'print' || which === '3d') return import('./visual-studio.js').then((m) => m.showVisualTab(which, call)).catch((err) => say(err.message, true));
}

// ------------------------------------------------------------------ Make

async function make() {
  if (!data || submitting) return;
  const engine = $('#is-engine').value;
  if (engine === 'comfyui' && data.status.gpu) return openGpu();
  const prompt = $('#is-prompt').value.trim();
  if (!prompt) return say(t('Write what the picture shows first.'), true);
  const body = { prompt, engine, size: $('#is-size').value, count: Number($('#is-count').value) || 1 };
  if (basalt.active()) {
    Object.assign(body, basalt.request());
    if (body.size === 'custom') delete body.size;
  }
  if (engine === 'comfyui') {
    for (const [k, id] of [['styleId', '#is-style'], ['characterId', '#is-character'], ['workflowId', '#is-workflow']]) if ($(id).value) body[k] = Number($(id).value);
    if ($('#is-seed').value !== '') body.seed = Number($('#is-seed').value);
  }
  if ($('#is-project').value) body.projectId = Number($('#is-project').value);
  if (parent) body.parent = parent;
  submitting = true;
  const epoch = workspaceEpoch;
  engineChanged();
  try {
    const response = await call('/studio/make', { method: 'POST', body });
    if (epoch !== workspaceEpoch) return;
    const r = await started(response);
    if (r) setParent(null);
  } finally {
    submitting = false;
    engineChanged();
  }
}
/** A job started (follow it) or the GPU host is missing (the card). */
async function started(r) {
  if (r.gpu) {
    data.status.gpu = r.gpu;
    engineChanged();
    await openGpu();
    say(t('No GPU host is ready, so nothing was drawn. Connect one above, or pick OpenAI on the New picture tab.'), true);
    return null;
  }
  const j = r.job;
  data.jobs = [j, ...data.jobs.filter((x) => x.id !== j.id)];
  drawJobs();
  follow(j.id);
  say(j.kind === 'train' ? t('Training started on your GPU host.') : t('Started. It shows below when it is ready.'));
  return j;
}
function follow(id) {
  if (polls.has(id)) return;
  const epoch = workspaceEpoch;
  let misses = 0;
  const tick = async () => {
    polls.delete(id);
    if ($('#images').hidden) return;
    const r = await call(`/studio/jobs/${id}`).catch(() => null);
    if (epoch !== workspaceEpoch || !data || $('#images').hidden) return;
    if (!r?.job) {
      if (++misses <= 3) polls.set(id, setTimeout(tick, 5000));
      else {
        data.jobs = data.jobs.filter(j=>j.id!==id);
        drawJobs();
        say(t('Picture unavailable.'), true);
        void loadRecent();
      }
      return;
    }
    misses = 0;
    data.jobs = data.jobs.map((x) => (x.id === id ? r.job : x));
    drawJobs();
    if (r.job.status !== 'running' && data.jobs[0]?.id === id && $('#is-status')?.textContent === t('Started. It shows below when it is ready.')) {
      say(r.job.status === 'done' ? t('Done.') : r.job.error || '', r.job.status === 'failed');
    }
    if (r.job.status === 'running') polls.set(id, setTimeout(tick, 1500));
    else if (r.job.kind === 'sheet') void reloadLists();
    else if (r.job.kind === 'train') void loadTraining();
    else if (r.job.status === 'done') void loadRecent(r.job.libraryIds?.[0]);
  };
  polls.set(id, setTimeout(tick, 1500));
}
async function reloadLists() {
  const r = await call('/studio').catch(() => null);
  if (!r) return;
  data = { ...r, jobs: data.jobs };
  fillChoices();
  if (tab === 'characters') drawCharacters();
}
const PHASE = () => ({ queued: t('waiting for the GPU'), sending: t('sending'), working: t('drawing'), saving: t('saving') });
const STATUS = () => ({ done: t('done'), failed: t('failed'), cancelled: t('cancelled') });
const KIND = () => ({ make: t('Picture'), sheet: t('Reference sheet'), train: t('Training') });
function drawJobs() {
  const box = $('#is-jobs');
  box.replaceChildren();
  if (!data.jobs.length) box.append(el('li', 'muted small', t('Nothing yet. What you make shows here, and in History.')));
  for (const j of data.jobs.slice(0, 12)) {
    const li = el('li', `is-job is-${j.status}`);
    const state = j.status === 'running' ? PHASE()[j.phase] : STATUS()[j.status];
    const label = j.engine === 'openai' ? 'OpenAI' : j.engine === 'provider' ? j.providerId : 'ComfyUI';
    li.append(el('p', 'small', `${KIND()[j.kind]} · ${label || t('Image model')} · ${state}`));
    if (j.status === 'cancelled' && j.engine === 'provider')
      li.append(el('p', 'muted small', t('The image engine may still finish the current render.')));
    if (j.prompt) li.append(el('p', 'muted small is-words', j.prompt.slice(0, 200)));
    if (j.error) li.append(el('p', 'small error', j.error));
    const pics = el('div', 'is-row-pics');
    for (const id of j.libraryIds ?? []) pics.append(card(id, j.prompt));
    if (pics.childElementCount) li.append(pics);
    if (j.status === 'running') {
      li.append(btn(t('Cancel'), 'ghost small', async () => {
        const r = await call(`/studio/jobs/${j.id}/cancel`, { method: 'POST', body: {} });
        data.jobs = data.jobs.map((x) => (x.id === j.id ? r.job : x));
        drawJobs();
      }));
    }
    box.append(li);
  }
}

async function loadRecent(prefer) {
  const request = ++recentLoad;
  const result = await call('/studio/history').catch(() => null);
  if (request !== recentLoad || !result) return;
  recent = result.items.slice(0, 3);
  selected = recent.find((picture) => picture.libraryId === (prefer ?? selected?.libraryId)) ?? recent[0] ?? null;
  drawPreview();
}

function drawPreview() {
  const result = $('#is-result');
  const picture = $('#is-preview-picture');
  const alternate = selected?.native?.sourceId ? { libraryId: selected.native.sourceId, prompt: t('Original image') } :
    recent.find((item) => item.libraryId === selected?.parent)
    ?? recent.find((item) => item.libraryId !== selected?.libraryId);
  const compare = $('#is-preview-compare');
  compare.hidden = !alternate;
  compare.setAttribute('aria-pressed', String(Boolean(alternate && comparing)));
  result.hidden = !selected;
  $('#is-example-label').hidden = Boolean(selected);
  $('#is-native-actions')?.remove();
  if (selected && (basalt.enabled() || selected.native)) {
    const actions = el('div', 'be-tools');
    actions.id = 'is-native-actions';
    addPictureActions(actions, selected);
    result.after(actions);
  }
  if (selected) {
    picture.src = picUrl(selected.libraryId);
    picture.alt = selected.prompt.slice(0, 200);
    $('#is-result-text').textContent = selected.prompt;
  } else {
    picture.src = '/studio-example.webp';
    picture.alt = t('A ring-shaped observatory in a rocky landscape at violet dusk');
  }
  const before = $('#is-preview-before');
  before.hidden = !alternate || !comparing;
  if (!before.hidden) {
    before.src = picUrl(alternate.libraryId);
    before.alt = alternate.prompt.slice(0, 200);
  }
  const strip = $('#is-recent');
  strip.hidden = !recent.length;
  strip.replaceChildren(...recent.map((item) => {
    const tile = el('button', 'is-pickone');
    tile.type = 'button';
    tile.setAttribute('aria-pressed', String(item === selected));
    tile.append(thumb(item.libraryId, item.prompt.slice(0, 200)));
    tile.addEventListener('click', () => {
      selected = item;
      drawPreview();
      strip.querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
    });
    return tile;
  }));
}
/** One picture with More like this and Edit. */
function card(id, prompt) {
  const box = el('figure', 'is-card');
  const a = el('a');
  a.href = picUrl(id);
  a.target = '_blank';
  a.rel = 'noopener';
  a.append(thumb(id, prompt?.slice(0, 120)));
  box.append(a);
  const acts = el('figcaption', 'cr-acts');
  acts.append(btn(t('More like this'), 'ghost small', () => moreLike(id, prompt)));
  acts.append(btn(t('Edit'), 'ghost small', () => editPicture(id)));
  box.append(acts);
  return box;
}
function setParent(id) {
  parent = id;
  const p = $('#is-parent');
  p.hidden = !id;
  p.replaceChildren();
  if (!id) return;
  p.append(el('span', '', t('Starting from picture #{id}; History shows them side by side.', { id })), ' ', btn(t('Start fresh'), 'linkish small', () => setParent(null)));
}
async function moreLike(id, prompt) {
  if (prompt) $('#is-prompt').value = prompt;
  setParent(id);
  await showTab('make');
  $('#is-prompt').focus();
}
async function editPicture(id) {
  if (basalt.active()) return openBasaltEditor(id);
  const m = await import('./media-studio.js');
  await m.openPictureEditor(id);
}

/** Chat calls this after opening Studio. Keep the same provider and chat scope. */
export async function openBasaltEditor(libraryId, providerId, conversationId) {
  if (!data) throw Error(t('Open Image studio first.'));
  if (tab !== 'make') await showTab('make');
  await basalt.open(libraryId, providerId, conversationId);
}

async function replay(item, vary) {
  if (submitting) return;
  const epoch = workspaceEpoch;
  submitting = true;
  engineChanged();
  try {
    const response = await call('/studio/basalt/again', { method: 'POST', body: { libraryId: item.libraryId, vary } });
    if (epoch !== workspaceEpoch) return;
    if (tab !== 'make') await showTab('make');
    await started(response);
  } finally {
    submitting = false;
    engineChanged();
  }
}

function addPictureActions(container, item, history = false) {
  const { libraryId, providerId, conversationId } = item;
  const link = el('a', 'small', t('Download'));
  link.href = picUrl(libraryId);
  link.download = '';
  container.append(link);
  if (item.native && navigator.clipboard?.write && window.ClipboardItem) {
    container.append(btn(t('Copy image'), 'ghost small', async () => {
      const image = fetch(link.href).then(r => {
        if (!r.ok) throw Error(t('Picture unavailable.'));
        return r.blob();
      });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': image })]);
      say(t('Copied.'));
    }));
  }
  if (basalt.enabled()) {
    if (!history || !basalt.active()) container.append(btn(t('Edit with Basalt'), 'ghost small',
      () => openBasaltEditor(libraryId, providerId, conversationId)));
    container.append(btn(t('Use as reference'), 'ghost small', async () => {
      if (tab !== 'make') await showTab('make');
      await basalt.open(libraryId, providerId, conversationId, true);
    }));
  }
  if (item.native) {
    container.append(btn(t('Run again'), 'ghost small', () => replay(item, false)),
      btn(t('Variation'), 'ghost small', () => replay(item, true)),
      btn(t('Reuse settings'), 'ghost small', async () => {
        if (tab !== 'make') await showTab('make');
        await basalt.open(null, providerId, conversationId, false, item);
      }));
  }
}

// ------------------------------------------------------------------ History

async function loadHistory(more = false) {
  if (!more) Object.assign(hist, { items: [], offset: 0 });
  const q = $('#is-h-q').value.trim();
  const r = await call(`/studio/history?offset=${hist.offset}${q ? `&q=${encodeURIComponent(q)}` : ''}`).catch((err) => (say(err.message, true), null));
  if (!r) return;
  hist.items = more ? [...hist.items, ...r.items] : r.items;
  hist.total = r.total;
  hist.offset = hist.items.length;
  $('#is-h-count').textContent = hist.total ? (hist.total === 1 ? t('1 picture') : t('{n} pictures', { n: hist.total })) : '';
  const box = $('#is-h-list');
  box.replaceChildren();
  if (!hist.items.length) box.append(el('p', 'muted small', q ? t('Nothing matches those words.') : t('Nothing made in the studio yet.')));
  for (const it of hist.items) box.append(historyCard(it));
  $('#is-h-more').hidden = hist.items.length >= hist.total;
  drawCompare();
}
function historyCard(it) {
  const c = card(it.libraryId, it.prompt);
  c.classList.add('is-hist');
  const facts = [it.native ? 'Basalt' : it.engine, it.model, it.width && it.height ? `${it.width} × ${it.height}` : '',
    it.seed ? t('seed {seed}', { seed: it.seed }) : '', day(it.createdAt)].filter(Boolean).join(' · ');
  c.insertBefore(el('p', 'small is-words', it.prompt.slice(0, 200)), c.lastChild);
  c.insertBefore(el('p', 'muted small', facts), c.lastChild);
  const acts = c.lastChild;
  if (basalt.enabled() || it.native) addPictureActions(acts, it, true);
  const pick = el('label', 'small is-tick');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = hist.picked.includes(it.libraryId);
  box.addEventListener('change', () => {
    hist.picked = box.checked ? [...hist.picked.filter((x) => x !== it.libraryId), it.libraryId].slice(-2) : hist.picked.filter((x) => x !== it.libraryId);
    for (const other of document.querySelectorAll('#is-h-list .is-tick input')) other.checked = hist.picked.includes(Number(other.dataset.id));
    drawCompare();
  });
  box.dataset.id = String(it.libraryId);
  pick.append(box, ` ${t('Side by side')}`);
  acts.prepend(pick);
  if (it.parent) {
    acts.append(btn(t('Next to the one it came from'), 'ghost small', () => {
      hist.picked = [it.parent, it.libraryId];
      drawCompare();
      $('#is-compare').scrollIntoView({ block: 'nearest' });
    }));
  }
  return c;
}
function drawCompare() {
  const box = $('#is-compare');
  box.replaceChildren();
  box.hidden = hist.picked.length < 2;
  if (box.hidden) return;
  for (const id of hist.picked) {
    const it = hist.items.find((x) => x.libraryId === id);
    const f = el('figure', 'is-side');
    f.append(thumb(id, it?.prompt?.slice(0, 120)));
    f.append(el('figcaption', 'small', it ? `#${id} · ${[it.model, it.seed ? t('seed {seed}', { seed: it.seed }) : '', day(it.createdAt)].filter(Boolean).join(' · ')}` : `#${id}`));
    box.append(f);
  }
  box.append(btn(t('Close'), 'ghost small is-side-close', () => {
    hist.picked = [];
    for (const other of document.querySelectorAll('#is-h-list .is-tick input')) other.checked = false;
    drawCompare();
  }));
}

// ------------------------------------------------------------------ Workflows and styles

const WKIND = () => ({ image: t('Pictures'), video: t('Clips'), train: t('Training'), other: t('Other') });
const WSOURCE = () => ({ own: t('yours'), comfyui: t('from ComfyUI'), shared: t('shared with you') });
async function drawWorkflows() {
  const box = $('#is-w-list');
  box.replaceChildren();
  if (!data.workflows.length) box.append(el('p', 'muted small', t('No workflows yet. Paste one below, choose a file or copy one from ComfyUI.')));
  for (const w of data.workflows) box.append(workflowRow(w));
  drawStyles();
  // Workflows saved inside ComfyUI (through its tool server, when connected).
  const r = await call('/studio/workflows/comfyui').catch(() => ({ names: [] }));
  options($('#is-w-comfy'), (r.names ?? []).map((n) => [n, n]), '');
  $('#is-w-comfy').disabled = !r.names?.length;
}
function workflowRow(w) {
  const row = el('div', 'is-item');
  const head = el('p', 'small');
  head.append(el('strong', '', w.name), ` · ${WKIND()[w.kind] ?? w.kind} · ${WSOURCE()[w.source] ?? ''} · ${w.nodes === 1 ? t('1 node') : t('{n} nodes', { n: w.nodes })}`);
  row.append(head);
  if (w.notes) row.append(el('p', 'muted small', w.notes));
  const ck = w.lastCheck;
  if (ck) {
    const line = ck.ok ? t('Checked {when}: everything is there.', { when: day(ck.at) }) : t('Checked {when}: something is missing.', { when: day(ck.at) });
    row.append(el('p', `small ${ck.ok ? 'is-ok' : 'error'}`, line));
    const miss = [...ck.missingNodes.map((n) => `${t('node')} ${n}`), ...ck.missingModels.map((m) => `${t('model')} ${m}`), ...ck.problems];
    if (miss.length) {
      const ul = el('ul', 'small is-miss');
      for (const m of miss.slice(0, 12)) ul.append(el('li', '', m));
      row.append(ul);
    }
  }
  const acts = el('div', 'cr-acts');
  acts.append(btn(t('Check'), 'ghost small', async () => {
    const r = await call(`/studio/workflows/${w.id}/check`, { method: 'POST', body: {} });
    if (r.gpu) {
      data.status.gpu = r.gpu;
      engineChanged();
      await openGpu();
      return say(t('No GPU host is ready to check against. Connect one above.'), true);
    }
    w.lastCheck = { at: new Date().toISOString(), ...r.check };
    row.replaceWith(workflowRow(w));
    say(r.check.ok ? t('Everything this workflow needs is on your GPU host.') : t('Something is missing on your GPU host; see the list.'), !r.check.ok);
  }));
  const share = el('a', 'ghost small button', t('Share'));
  share.href = `/api/studio/workflows/${w.id}/share`;
  share.setAttribute('download', '');
  acts.append(share);
  if (w.kind === 'image') acts.append(btn(t('Use it'), 'ghost small', async () => {
    $('#is-workflow').value = String(w.id);
    await showTab('make');
  }));
  acts.append(btn(t('Remove'), 'ghost small', async () => {
    if (!confirm(t('Remove the workflow {name} from the library?', { name: w.name }))) return;
    await call(`/studio/workflows/${w.id}`, { method: 'DELETE' });
    data.workflows = data.workflows.filter((x) => x.id !== w.id);
    fillChoices();
    await drawWorkflows();
  }));
  row.append(acts);
  return row;
}
async function savedWorkflow(r) {
  data.workflows = [r.workflow, ...data.workflows.filter((x) => x.id !== r.workflow.id)];
  if (r.styles?.length) data.styles = [...r.styles, ...data.styles.filter((s) => !r.styles.some((x) => x.id === s.id))];
  fillChoices();
  await drawWorkflows();
  const removed = r.removed?.length ? ` ${t('Keys and passwords taken out: {list}.', { list: r.removed.join(', ') })}` : '';
  say(`${t('Added {name} to the library.', { name: r.workflow.name })}${removed}`);
}
async function addWorkflow() {
  const name = $('#is-w-name').value.trim();
  const text = $('#is-w-json').value.trim();
  if (!text) return say(t('Paste the workflow first (Export (API) in ComfyUI).'), true);
  let wf;
  try {
    wf = JSON.parse(text);
  } catch {
    return say(t('That is not a workflow file (it is not JSON).'), true);
  }
  const r = wf?.format ? await call('/studio/workflows/import', { method: 'POST', body: { file: wf, ...(name ? { name } : {}) } }) : await call('/studio/workflows', { method: 'POST', body: { name: name || t('My workflow'), workflow: wf, ...($('#is-w-kind').value ? { kind: $('#is-w-kind').value } : {}) } });
  $('#is-w-json').value = '';
  $('#is-w-name').value = '';
  await savedWorkflow(r);
}
async function importFile() {
  const f = $('#is-w-file').files?.[0];
  $('#is-w-file').value = '';
  if (!f) return;
  if (f.size > 1024 * 1024) return say(t('That file is too big for a workflow.'), true);
  let file;
  try {
    file = JSON.parse(await f.text());
  } catch {
    return say(t('That is not a workflow file (it is not JSON).'), true);
  }
  await savedWorkflow(await call('/studio/workflows/import', { method: 'POST', body: { file, name: $('#is-w-name').value.trim() || f.name.replace(/(\.comfy)?\.json$/i, '') } }));
}
async function copyFromComfy() {
  const name = $('#is-w-comfy').value;
  if (!name) return;
  $('#is-w-comfy').value = '';
  await savedWorkflow(await call('/studio/workflows/comfyui', { method: 'POST', body: { name } }));
}
function drawStyles() {
  const box = $('#is-s-list');
  box.replaceChildren();
  if (!data.styles.length) box.append(el('p', 'muted small', t('No styles yet.')));
  for (const s of data.styles) {
    const row = el('div', 'is-item');
    const head = el('p', 'small');
    head.append(el('strong', '', s.name));
    const bits = [s.words, s.lora ? `LoRA ${s.lora} (${s.loraStrength})` : '', s.checkpoint].filter(Boolean).join(' · ');
    if (bits) head.append(` · ${bits}`);
    row.append(head);
    const acts = el('div', 'cr-acts');
    acts.append(btn(t('Use it'), 'ghost small', async () => {
      $('#is-style').value = String(s.id);
      await showTab('make');
    }));
    acts.append(btn(t('Remove'), 'ghost small', async () => {
      if (!confirm(t('Remove the style {name}?', { name: s.name }))) return;
      await call(`/studio/styles/${s.id}`, { method: 'DELETE' });
      data.styles = data.styles.filter((x) => x.id !== s.id);
      fillChoices();
      drawStyles();
    }));
    row.append(acts);
    box.append(row);
  }
}
async function addStyle() {
  const name = $('#is-s-name').value.trim();
  if (!name) return say(t('Give the style a name.'), true);
  const r = await call('/studio/styles', { method: 'POST', body: { name, words: $('#is-s-words').value, negative: $('#is-s-neg').value, lora: $('#is-s-lora').value, loraStrength: Number($('#is-s-strength').value), checkpoint: $('#is-s-ckpt').value } });
  data.styles = [r.style, ...data.styles.filter((x) => x.id !== r.style.id)];
  for (const id of ['#is-s-name', '#is-s-words', '#is-s-neg', '#is-s-lora', '#is-s-ckpt']) $(id).value = '';
  fillChoices();
  drawStyles();
  say(t('Saved the style {name}.', { name: r.style.name }));
}

// ------------------------------------------------------------------ Characters

const METHOD = () => ({ reference: t('reference pictures'), lora: t('a LoRA'), words: t('words only') });
let libPics = null;
async function drawCharacters() {
  const box = $('#is-c-list');
  box.replaceChildren();
  if (!data.characters.length) box.append(el('p', 'muted small', t('No characters yet.')));
  for (const c of data.characters) {
    const row = el('div', 'is-item');
    const head = el('p', 'small');
    head.append(el('strong', '', c.name), ` · ${t('kept the same with {how}', { how: METHOD()[c.method] })}`);
    row.append(head);
    if (c.description) row.append(el('p', 'muted small', [c.description, c.outfit].filter(Boolean).join(' · ')));
    const pics = el('div', 'is-row-pics');
    for (const id of [...(c.sheetId ? [c.sheetId] : []), ...c.refs.filter((x) => x !== c.sheetId)].slice(0, 7)) pics.append(thumb(id, c.name));
    if (pics.childElementCount) row.append(pics);
    const acts = el('div', 'cr-acts');
    acts.append(btn(t('Make a picture'), 'ghost small', async () => {
      $('#is-character').value = String(c.id);
      await showTab('make');
      $('#is-prompt').focus();
    }));
    acts.append(btn(t('Make a reference sheet'), 'ghost small', async () => started(await call(`/studio/characters/${c.id}/sheet`, { method: 'POST', body: {} }))));
    acts.append(btn(t('Remove'), 'ghost small', async () => {
      if (!confirm(t('Remove the character {name}? Their pictures stay in the Library.', { name: c.name }))) return;
      await call(`/studio/characters/${c.id}`, { method: 'DELETE' });
      data.characters = data.characters.filter((x) => x.id !== c.id);
      fillChoices();
      await drawCharacters();
    }));
    row.append(acts);
    box.append(row);
  }
  libPics ??= await libraryPictures();
  picker($('#is-c-refs'), libPics, refs, { max: 6 });
}
async function addHer() {
  const r = await call('/studio/characters/companion', { method: 'POST', body: {} });
  data.characters = [r.character, ...data.characters.filter((x) => x.id !== r.character.id)];
  fillChoices();
  await drawCharacters();
  say(t('{name} is a character now.', { name: r.character.name }));
}
async function addCharacter() {
  const name = $('#is-c-name').value.trim();
  if (!name) return say(t('Give the character a name.'), true);
  const r = await call('/studio/characters', { method: 'POST', body: { name, description: $('#is-c-desc').value, outfit: $('#is-c-outfit').value, method: $('#is-c-method').value, lora: $('#is-c-lora').value, weight: Number($('#is-c-weight').value), refs } });
  data.characters = [r.character, ...data.characters.filter((x) => x.id !== r.character.id)];
  for (const id of ['#is-c-name', '#is-c-desc', '#is-c-outfit', '#is-c-lora']) $(id).value = '';
  refs = [];
  fillChoices();
  await drawCharacters();
  say(t('Saved {name}.', { name: r.character.name }));
}
async function uploadRefs() {
  const files = [...($('#is-c-upload').files ?? [])].slice(0, 6);
  $('#is-c-upload').value = '';
  for (const f of files) {
    say(t('Adding {name}…', { name: f.name }));
    const d = await uploadDoc(f, { keep: true, learn: false });
    if (d?.id && refs.length < 6) refs.push(d.id);
  }
  libPics = null;
  await drawCharacters();
  say('');
}

// ------------------------------------------------------------------ Train a style

const TSTATUS = () => ({ ready: t('ready to start'), queued: t('waiting for the GPU'), running: t('training'), done: t('done'), failed: t('failed'), cancelled: t('cancelled'), 'missing-nodes': t('missing nodes on the GPU host') });
let train = null;
async function loadTraining() {
  train = await call('/studio/train').catch((err) => (say(err.message, true), null));
  if (!train) return;
  const gpuBox = $('#is-t-gpu');
  if (data.status.gpu) await renderGpuConnect(gpuBox, 'train', { onReady: () => void load(true).then(loadTraining) });
  else {
    // A GPU host without ComfyUI's training nodes: his own training workflow from the library still works.
    gpuBox.replaceChildren(el('p', 'small', t('ComfyUI on your GPU host has no training nodes (TrainLoraNode, SaveLoRANode). Update ComfyUI, or add your own training workflow on the Workflows tab.')));
    gpuBox.hidden = data.status.training;
  }
  const list = $('#is-t-list');
  list.replaceChildren();
  for (const tr of train.trainings) {
    const row = el('div', 'is-item');
    const head = el('p', 'small');
    head.append(el('strong', '', tr.name), ` · ${t('trigger word {word}', { word: tr.trigger })} · ${tr.pictures.length === 1 ? t('1 picture') : t('{n} pictures', { n: tr.pictures.length })} · ${TSTATUS()[tr.status] ?? tr.status}`);
    row.append(head);
    if (tr.loraFile) row.append(el('p', 'muted small', tr.loraPlace === 'loras' ? t('LoRA {file}, in the GPU host’s loras: ready to use.', { file: tr.loraFile }) : `LoRA: ${tr.loraFile}`));
    // A finished LoRA still in ComfyUI's output folder: where it is and where it goes (a note, not an error).
    if (tr.error) row.append(el('p', tr.status === 'done' || tr.status === 'missing-nodes' ? 'small' : 'small error', tr.error));
    const acts = el('div', 'cr-acts');
    if (tr.status === 'done' && tr.loraPlace === 'output') acts.append(btn(t('Check again'), 'small', async () => {
      const r = await call(`/studio/train/${tr.id}/check-lora`, { method: 'POST', body: {} }).catch((err) => (say(err.message, true), null));
      if (r?.training) say(r.training.loraPlace === 'loras' ? t('Found it: the style uses it now.') : t('Not in the GPU host’s loras yet.'), r.training.loraPlace !== 'loras');
      await loadTraining();
    }));
    if (tr.status === 'ready' || tr.status === 'failed' || tr.status === 'cancelled' || tr.status === 'missing-nodes') acts.append(btn(t('Start training'), 'small', async () => {
      const r = await call(`/studio/train/${tr.id}/start`, { method: 'POST', body: {} });
      if (await started(r)) await loadTraining();
    }));
    if (tr.status === 'queued' || tr.status === 'running') acts.append(btn(t('Cancel'), 'ghost small', async () => {
      await call(`/studio/train/${tr.id}/cancel`, { method: 'POST', body: {} });
      await loadTraining();
    }));
    else acts.append(btn(t('Remove'), 'ghost small', async () => {
      if (!confirm(t('Remove the training {name}? A style made from it stays.', { name: tr.name }))) return;
      await call(`/studio/train/${tr.id}`, { method: 'DELETE' });
      await loadTraining();
    }));
    row.append(acts);
    list.append(row);
  }
  for (const id of [...trainPick]) if (!train.own.some((p) => p.id === id)) trainPick.delete(id);
  const count = () => {
    $('#is-t-count').textContent = t('{n} picked (pick {min} to {max}).', { n: trainPick.size, min: train.limits.minPictures, max: train.limits.maxPictures });
  };
  picker($('#is-t-pics'), train.own, trainPick, { max: train.limits.maxPictures, onChange: count });
  count();
}
async function prepareTraining() {
  if (!$('#is-t-own').checked || !$('#is-t-others').checked) return say(t('Tick both consent boxes first.'), true);
  const name = $('#is-t-name').value.trim();
  if (!name) return say(t('Give the style a name.'), true);
  const body = { name, trigger: $('#is-t-trigger').value.trim(), pictures: [...trainPick], consent: { own: true, others: true }, steps: Number($('#is-t-steps').value), rank: Number($('#is-t-rank').value), ...($('#is-t-workflow').value ? { workflowId: Number($('#is-t-workflow').value) } : {}) };
  const r = await call('/studio/train', { method: 'POST', body });
  trainPick.clear();
  $('#is-t-own').checked = false;
  $('#is-t-others').checked = false;
  $('#is-t-name').value = '';
  $('#is-t-trigger').value = '';
  await loadTraining();
  say(t('{name} is ready. Press Start training when your GPU host is free.', { name: r.training.name }));
}
