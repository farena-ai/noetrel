import { t } from './naming.js';

function node(tag, text, cls) {
  const e = document.createElement(tag);
  if (text) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}
function action(label, run) {
  const b = node('button', label, 'ghost small');
  b.type = 'button';
  b.addEventListener('click', run);
  return b;
}
const post = (api, route, body) => api('/studio/basalt/' + route, { method: 'POST', body });
function select(items, value) {
  const el = node('select');
  for (const [key, name] of items) el.add(new Option(name, key));
  if (value && items.some(([id]) => id === value)) el.value = value;
  return el;
}
function field(parent, name, el, tip) {
  const label = node('label', '', 'bas-field');
  const text = node('span', name);
  el.title = tip;
  const hint = node('small', tip, 'muted');
  text.append(hint);
  label.append(text, el);
  parent.append(label);
  return el;
}
const check = (value) => Object.assign(node('input'), { type: 'checkbox', checked: !!value });
export async function basaltSettings(api, openProviders) {
  const page = document.querySelector('[data-page="models-gpu"].settings-page');
  if (!page) return;
  let card = page.querySelector('#basalt-settings');
  if (!card) {
    card = node('section', '', 'pl-card');
    card.id = 'basalt-settings';
    card.dataset.noauto = '';
    card.dataset.nodirty = '';
    page.prepend(card);
  }
  const title = node('h3', t('Basalt images'));
  const note = node(
    'p',
    t('Use your own Basalt server. Add it as a local OpenAI-compatible provider first. On a hosted installation, localhost means the server itself.'),
    'small muted',
  );
  const more = action(t('Providers and plans'), openProviders);
  const status = node('p', '', 'small');
  status.setAttribute('role', 'status');
  const form = node('div');
  card.replaceChildren(title, note, more, form, status);
  try {
    const { connections, preferred } = await api('/studio/basalt');
    if (!form.isConnected || !connections.length) return;
    const picker = field(
      form,
      t('Connection'),
      select(
        connections.map((c) => [c.id, c.label]),
        preferred,
      ),
      t('Use the saved address and encrypted key.'),
    );
    picker.id = 'basalt-connection';
    const fields = node('div');
    const buttons = node('div', '', 'bas-actions');
    const test = action(t('Test connection'), () => run('test'));
    const enable = action(t('Enable and save'), () => run('grant'));
    enable.classList.add('button');
    const disable = action(t('Disable'), () => run('disable'));
    buttons.append(test, enable, disable);
    form.append(fields, buttons);
    let options;
    function reset() {
      fields.replaceChildren();
      const c = connections.find((o) => o.id === picker.value);
      status.textContent = c.enabled ? t('Enabled') : t('Test this connection to choose image models.');
      enable.hidden = true;
      disable.hidden = !c.enabled;
    }
    picker.onchange = reset;
    reset();
    async function run(mode) {
      const c = connections.find((o) => o.id === picker.value);
      for (const e of [picker, test, enable, disable]) e.disabled = true;
      status.textContent = t('Checking connection…');
      try {
        const values = mode === 'test' ? {} : mode === 'disable' ? { enabled: false } : { enabled: true, ...options() };
        const data = await post(api, mode === 'test' ? 'test' : 'grant', { providerId: c.id, ...values });
        if (mode !== 'test') {
          if (mode === 'grant' && values.automatic) await api('/studio/prefs', { method: 'PUT', body: { defaultEngine: 'provider:' + c.id } });
          Object.assign(c, values);
          reset();
          status.textContent = mode === 'disable' ? t('Disabled') : t('Image engine settings saved.');
          window.dispatchEvent(new Event('basalt-change'));
          return;
        }
        const models = data.models;
        fields.replaceChildren();
        const choose = (label, key, list) =>
          field(fields, label, select([['', t('Automatic')], ...list.map((m) => [m.id, m.id])], c[key]), t('Only compatible models are listed.'));
        const gen = choose(t('Generate'), 'generation', models);
        const edit = choose(
          t('Edit'),
          'edit',
          models.filter((m) => m.edit),
        );
        const ref = choose(
          t('Reference photos'),
          'reference',
          models.filter((m) => m.references),
        );
        const size = field(
          fields,
          t('Size'),
          select(
            [
              ['square', t('Square')],
              ['portrait', t('Portrait')],
              ['landscape', t('Landscape')],
              ['wide', t('Wide')],
            ],
            c.size,
          ),
          t('Default size for new pictures.'),
        );
        const photos = field(fields, t('Allow photo processing'), check(c.photos), t('Only use photographs you have permission to edit.'));
        const local = field(
          fields,
          t('This server only'),
          check(c.loopbackOnly),
          t('Block connections to other computers, including your private network.'),
        );
        const auto = field(
          fields,
          t('Use for image requests in chat'),
          check(c.automatic),
          t('Make this the default. No automatic fallback to another provider.'),
        );
        const priority = field(
          fields,
          t('Priority'),
          Object.assign(node('input'), { type: 'number', min: 0, max: 100, value: c.priority ?? 50 }),
          t('Higher values take precedence in automatic selection.'),
        );
        options = () => ({
          photos: photos.checked,
          automatic: auto.checked,
          loopbackOnly: local.checked,
          priority: Number(priority.value),
          generation: gen.value,
          edit: edit.value,
          reference: ref.value,
          size: size.value,
        });
        status.textContent = [
          t('Connected'),
          data.device,
          models.map((m) => m.id).join(', '),
          t('2× Lanczos resizing'),
          models.some((m) => m.edit) ? t('Mask and expand') : '',
          ...models.flatMap((m) => m.loras),
        ]
          .filter(Boolean)
          .join(' · ');
        enable.hidden = false;
      } catch (error) {
        status.textContent = error.message;
      } finally {
        for (const e of [picker, test, enable, disable]) e.disabled = false;
      }
    }
  } catch (error) {
    status.textContent = error.message;
  }
}

const choices = new Map();
const watching = new Map();
function selected(cid, values) {
  const chip = document.querySelector('#basalt-choice');
  chip?.remove();
  choices.delete(cid);
  if (!values) return;
  choices.set(cid, values);
  const clear = action(
    (values.variationId ? t('Variation') : values.sourceId ? t('Edit') : t('Reference photos')) +
      ' #' +
      (values.variationId ?? values.sourceId ?? values.referenceIds[0]) +
      ' ×',
    () => selected(cid),
  );
  clear.id = 'basalt-choice';
  document.querySelector('#chat-head')?.append(clear);
  document.querySelector('#input')?.focus();
}
export function imageControls(b, m, cid, edit) {
  if (!Array.isArray(m.meta?.nativePictures)) return;
  for (const id of m.meta.nativePictures) {
    if (!Number.isSafeInteger(id)) continue;
    const box = node('figure', '', 'bas-picture');
    const src = '/api/library/' + id + '/file';
    const img = node('img');
    img.src = src;
    img.alt = m.content;
    img.loading = 'lazy';
    img.addEventListener(
      'load',
      () => {
        const stage = document.querySelector('#messages');
        if (!stage || !box.isConnected || stage.querySelector('.bas-picture:last-of-type') === null) return;
        const rect = box.getBoundingClientRect();
        const bounds = stage.getBoundingClientRect();
        if (
          rect.top >= bounds.top &&
          rect.top < bounds.bottom &&
          rect.bottom > bounds.bottom &&
          !box.closest('[hidden]') &&
          [...stage.querySelectorAll('.bas-picture')].at(-1) === box
        ) {
          stage.scrollTop = stage.scrollHeight;
        }
      },
      { once: true },
    );
    const full = node('a');
    full.href = src;
    full.target = '_blank';
    full.rel = 'noopener';
    full.append(img);
    const actions = node('figcaption', '', 'bas-actions');
    const download = node('a', t('Download'), 'small');
    download.href = src;
    download.download = 'picture-' + id + '.png';
    actions.append(
      action(t('Edit'), () => selected(cid, { sourceId: id })),
      action(t('Reference photos'), () => selected(cid, { referenceIds: [id] })),
      action(t('Image studio'), () => edit(id, cid)),
      download,
    );
    if (m.role === 'assistant') {
      actions.append(
        action(t('Variation'), () => {
          const input = document.querySelector('#input');
          if (input.value.trim()) return selected(cid, { sourceId: id });
          selected(cid, { variationId: id });
          input.value = t('Variation');
          input.form.requestSubmit();
        }),
      );
      if (Number.isSafeInteger(m.meta.nativeParent)) {
        const compare = action(t('Compare'), () => {
          const before = compare.getAttribute('aria-pressed') !== 'true';
          img.src = before ? '/api/library/' + m.meta.nativeParent + '/file' : src;
          compare.setAttribute('aria-pressed', String(before));
          compare.textContent = before ? t('Show result') : t('Compare');
        });
        actions.append(compare);
      }
    }
    box.append(full, actions);
    b.append(box);
  }
}
export function restoreLocal(cid) {
  const chip = document.querySelector('#basalt-choice');
  if (chip) chip.remove();
  if (choices.has(cid)) selected(cid, choices.get(cid));
  const bar = watching.get(cid);
  document.querySelector('#basalt-progress')?.remove();
  if (bar && !bar.hidden) document.querySelector('#chat-head')?.after(bar);
}
export async function localImageTurn({ api, state, text, refresh, notice, clear }) {
  const cid = state.currentId;

  const native = choices.get(cid);
  const explicit = /^\/image(?:\s|$)/i.test(text);
  if (!cid || state.conv?.mode !== 'chat' || state.conv.partner || state.conv.offRecord || state.docs.length) {
    if (!explicit && !native) return false;
    notice(t('Choose an image provider in Settings.'));
    return true;
  }
  const photos = state.photos.slice();
  const unchanged = () =>
    cid === state.currentId &&
    native === choices.get(cid) &&
    !state.docs.length &&
    state.photos.length === photos.length &&
    photos.every((photo, i) => photo === state.photos[i]);
  if (
    !native &&
    !explicit &&
    !photos.length &&
    !/\b(create|generate|design|restyle|widen|merge|combine|use|go back|poster|scene|illustration|painting|images?|pictures?|photo(?:graph)?s?|portrait|render|logo|draw|paint|illustrate|wider|replace|give|remove|change|add|put|edit|versions?|variation|keep|instead|background|same|another|swap|expand|extend|him|her|make it|turn)\b/i.test(
      text,
    )
  )
    return false;
  if (watching.has(cid)) {
    notice(t('An image is already in progress.'));
    return true;
  }
  const bar = node('div', '', 'bas-progress');
  bar.id = 'basalt-progress';
  const message = node('span', t('Preparing image…'));
  message.setAttribute('role', 'status');
  bar.append(message);
  watching.set(cid, bar);
  try {
    const config = await api('/studio/basalt');
    if (!unchanged()) return true;
    if (!config.preferred && !native && !explicit) return false;
    const pid = config.preferred || config.connections.find((c) => c.enabled)?.id;
    if (!pid) throw new Error(t('Choose an image provider in Settings.'));
    const response = await post(api, 'chat', {
      conversationId: cid,
      providerId: pid,
      prompt: text.replace(/^\/image\s+/i, ''),
      photos,
      requestId: crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-'),
      automatic: !native && !explicit,
      ...(native?.variationId ? { variationId: native.variationId } : { native }),
    });
    if (response.skip) return explicit || !!native || !unchanged();
    if (unchanged()) {
      clear();
      selected(cid);
      await refresh(cid);
    }
    return await watchImage(api, state, cid, response.job, bar, message, refresh);
  } catch (error) {
    if (cid === state.currentId) {
      const input = document.querySelector('#input');
      if (!input.value && unchanged() && !native?.variationId) input.value = text;
      notice(error.message);
    }
    return true;
  } finally {
    bar.remove();
    watching.delete(cid);
  }
}
async function watchImage(api, state, cid, job, bar, message, refresh) {
  bar.append(
    action(t('Stop waiting'), async () => {
      await api('/studio/jobs/' + job.id + '/cancel', { method: 'POST', body: {} }).catch(() => {});
    }),
    action(t('Dismiss'), () => {
      bar.hidden = true;
    }),
  );
  if (cid === state.currentId) restoreLocal(cid);
  let last = job;
  const start = Date.now();
  while (last.status === 'running' && Date.now() - start < 960000) {
    message.textContent = last.phase === 'saving' ? t('Saving image…') : t('Making image…');
    await new Promise((r) => setTimeout(r, 1200));
    last = (await api('/studio/jobs/' + job.id)).job;
  }
  await new Promise((r) => setTimeout(r, 300));
  if (cid === state.currentId) await refresh(cid);
  return true;
}
export async function resumeImage(api, state, conv, refresh) {
  const cid = conv.id;
  const id = conv.messages?.findLast((m) => m.role === 'user' && m.meta?.nativeJob)?.meta.nativeJob;
  if (!id || watching.has(cid) || conv.messages.some((m) => m.meta?.nativeFinished === id)) return;
  const bar = node('div', '', 'bas-progress');
  bar.id = 'basalt-progress';
  const message = node('span', t('Preparing image…'));
  bar.append(message);
  watching.set(cid, bar);
  try {
    const { job } = await api('/studio/jobs/' + encodeURIComponent(id));
    if (job) await watchImage(api, state, cid, job, bar, message, refresh);
  } catch {
    /* A restart drops live handles. Never repeat a generation automatically. */
  } finally {
    bar.remove();
    watching.delete(cid);
  }
}
