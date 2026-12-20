// 7.14.0: Per-companion Conversation flow & realism Settings panel (Settings → Sara → Relationship).
// Manages settings.realism (isolated per companion), ongoing story arcs, and shared callbacks/lore.
import { t } from './naming.js';

let cachedRealism = {
  rhythmGovernor: true,
  narrativeMemory: true,
  sharedLore: true,
  implicitAtmosphere: true,
  asyncAtmosphere: false,
  crossChannelMind: true,
  livingDay: true,
  voiceFlow: true,
  multiBeat: false,
  coalesceMs: 0,
};

let wired = false;
let ctx = null;

const $ = (s) => document.querySelector(s);

export function getRealismCache() {
  return cachedRealism;
}

export async function refreshRealismCache(api) {
  try {
    const d = await api('/realism');
    if (d?.realism) cachedRealism = { ...cachedRealism, ...d.realism };
  } catch {
    /* ignore in demo/offline */
  }
  return cachedRealism;
}

function setStatus(msg) {
  const el = $('#rl-status');
  if (el) el.textContent = msg || '';
}

function readControls() {
  return {
    rhythmGovernor: Boolean($('#rl-rhythm')?.checked),
    narrativeMemory: Boolean($('#rl-narrative')?.checked),
    sharedLore: Boolean($('#rl-lore')?.checked),
    implicitAtmosphere: Boolean($('#rl-atmo')?.checked),
    asyncAtmosphere: Boolean($('#rl-atmo-async')?.checked),
    crossChannelMind: Boolean($('#rl-mind')?.checked),
    livingDay: Boolean($('#rl-day')?.checked),
    voiceFlow: Boolean($('#rl-voice')?.checked),
    multiBeat: Boolean($('#rl-multibeat')?.checked),
    coalesceMs: Number($('#rl-coalesce')?.value ?? 0) || 0,
  };
}

function paintControls(r) {
  const setCheck = (id, v) => {
    const el = $(id);
    if (el) el.checked = Boolean(v);
  };
  setCheck('#rl-rhythm', r.rhythmGovernor);
  setCheck('#rl-narrative', r.narrativeMemory);
  setCheck('#rl-lore', r.sharedLore);
  setCheck('#rl-atmo', r.implicitAtmosphere);
  setCheck('#rl-atmo-async', r.asyncAtmosphere);
  setCheck('#rl-mind', r.crossChannelMind);
  setCheck('#rl-day', r.livingDay);
  setCheck('#rl-voice', r.voiceFlow);
  setCheck('#rl-multibeat', r.multiBeat);
  const sel = $('#rl-coalesce');
  if (sel) sel.value = String(r.coalesceMs ?? 0);
}

function renderArcs(open) {
  const list = $('#rl-arcs-list');
  if (!list) return;
  list.replaceChildren();
  if (!open?.length) {
    const li = document.createElement('li');
    li.className = 'muted small';
    li.textContent = t('No active story arcs tracked for this companion yet.');
    list.append(li);
    return;
  }
  for (const arc of open) {
    const li = document.createElement('li');
    li.className = 'rl-item';
    const meta = document.createElement('div');
    meta.className = 'rl-item-text';
    const title = document.createElement('strong');
    title.textContent = arc.title;
    const sum = document.createElement('span');
    sum.className = 'muted small';
    sum.textContent = ` · ${arc.summary}`;
    meta.append(title, sum);
    const acts = document.createElement('div');
    acts.className = 'rl-item-actions';
    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'ghost small';
    doneBtn.textContent = t('Mark resolved');
    doneBtn.addEventListener('click', async () => {
      if (!ctx) return;
      try {
        await ctx.api(`/realism/arcs/${arc.id}/resolve`, { method: 'POST' });
        await loadLists();
      } catch (err) {
        setStatus(err?.message ?? String(err));
      }
    });
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'ghost small';
    delBtn.textContent = t('Remove');
    delBtn.addEventListener('click', async () => {
      if (!ctx) return;
      try {
        await ctx.api(`/realism/arcs/${arc.id}`, { method: 'DELETE' });
        await loadLists();
      } catch (err) {
        setStatus(err?.message ?? String(err));
      }
    });
    acts.append(doneBtn, delBtn);
    li.append(meta, acts);
    list.append(li);
  }
}

function renderLore(items) {
  const list = $('#rl-lore-list');
  if (!list) return;
  list.replaceChildren();
  if (!items?.length) {
    const li = document.createElement('li');
    li.className = 'muted small';
    li.textContent = t('No shared callbacks or inside jokes saved for this companion yet.');
    list.append(li);
    return;
  }
  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'rl-item';
    const meta = document.createElement('div');
    meta.className = 'rl-item-text';
    const tag = document.createElement('strong');
    tag.textContent = `[${item.kind}] `;
    const body = document.createElement('span');
    body.textContent = item.content;
    meta.append(tag, body);
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'ghost small';
    delBtn.textContent = t('Remove');
    delBtn.addEventListener('click', async () => {
      if (!ctx) return;
      try {
        await ctx.api(`/realism/lore/${item.id}`, { method: 'DELETE' });
        await loadLists();
      } catch (err) {
        setStatus(err?.message ?? String(err));
      }
    });
    li.append(meta, delBtn);
    list.append(li);
  }
}

async function loadLists() {
  if (!ctx) return;
  const [arcs, lore] = await Promise.all([
    ctx.api('/realism/arcs').catch(() => ({ open: [] })),
    ctx.api('/realism/lore').catch(() => ({ items: [] })),
  ]);
  renderArcs(arcs?.open ?? []);
  renderLore(lore?.items ?? []);
}

async function saveControls() {
  if (!ctx) return;
  setStatus(t('Saving…'));
  try {
    const next = readControls();
    const d = await ctx.api('/realism', { method: 'PUT', body: { realism: next } });
    if (d?.realism) cachedRealism = { ...cachedRealism, ...d.realism };
    setStatus(t('Saved.'));
  } catch (err) {
    setStatus(err?.message ?? String(err));
  }
}

function wireOnce() {
  if (wired) return;
  wired = true;
  const ids = ['#rl-rhythm', '#rl-narrative', '#rl-lore', '#rl-atmo', '#rl-atmo-async', '#rl-mind', '#rl-day', '#rl-voice', '#rl-multibeat', '#rl-coalesce'];
  for (const id of ids) {
    $(id)?.addEventListener('change', () => void saveControls());
  }
  $('#rl-lore-add')?.addEventListener('click', async () => {
    if (!ctx) return;
    const input = $('#rl-lore-text');
    const kind = $('#rl-lore-kind')?.value || 'callback';
    const content = input?.value?.trim() || '';
    if (!content) return setStatus(t('Write a short note for this shared callback first.'));
    try {
      await ctx.api('/realism/lore', { method: 'POST', body: { kind, content } });
      if (input) input.value = '';
      setStatus(t('Saved.'));
      await loadLists();
    } catch (err) {
      setStatus(err?.message ?? String(err));
    }
  });
}

export async function loadRealismSettings(deps) {
  if (deps) ctx = deps;
  if (!ctx || !$('#rl-box')) return;
  wireOnce();
  setStatus('');
  try {
    const d = await ctx.api('/realism');
    if (d?.realism) {
      cachedRealism = { ...cachedRealism, ...d.realism };
      paintControls(cachedRealism);
    }
    await loadLists();
  } catch (err) {
    setStatus(err?.message ?? String(err));
  }
}
