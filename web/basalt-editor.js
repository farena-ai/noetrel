// Native Basalt controls live inside Studio so jobs, projects and saved characters stay shared.
export function maskPoint(event, bounds, width, height) {
  return [((event.clientX - bounds.left) * width) / bounds.width, ((event.clientY - bounds.top) * height) / bounds.height];
}

export function referenceList(ids, character) {
  const id = character?.method === 'reference' && (character.refs[0] || character.sheetId);
  return id && !ids.includes(id) ? [...ids, id] : [...ids];
}

export function modelChoices(models, source, references) {
  return models.filter((m) => (!source || m.edit) && (!references || m.references));
}

export function validDimensions(w, h) {
  return Math.min(w, h) >= 256 && Math.max(w, h) <= 1536 && w % 64 === 0 && h % 64 === 0 && w * h <= 1572864 && Math.max(w, h) <= 2 * Math.min(w, h);
}

const $ = (selector) => document.querySelector(selector);
const input = (type, attrs) => Object.assign(document.createElement('input'), { type }, attrs);
const option = (label, value) => new Option(label, value);
const decode = async (url) => {
  const img = new Image();
  img.src = url;
  await img.decode();
  return img;
};

export function createBasaltEditor({ t, el, btn, call, say, picUrl, libraryPictures, refresh, characters }) {
  const post = (action, body) => call('/studio/basalt/' + action, { method: 'POST', body });
  const engine = $('#is-engine');
  const size = $('#is-size');
  const character = $('#is-character');
  const prompt = $('#is-prompt');
  const seed = $('#is-seed');
  const seedRow = seed.closest('label');
  const legacy = ['#is-style', '#is-workflow', '#is-checkpoint'].map((s) => $(s).closest('label'));
  const current = () => characters().find((c) => String(c.id) === character.value);
  let connections = [],
    grant,
    models = [],
    source,
    refs = [],
    mask,
    conversationId,
    generation = 0;
  let busy = false,
    dialog,
    failure = '',
    manual = '';
  const role = el('div', 'be-roles');
  const tools = el('div', 'be-tools');
  const note = el('p', 'small muted be-note');
  note.setAttribute('role', 'status');
  const photos = el('div', 'be-photos');
  photos.append(role, tools, note);
  $('.is-compose-pair').before(photos);
  const advanced = el('div', 'be-fields');
  $('.is-compose-fields').append(advanced);
  const custom = option(t('Custom'), 'custom');
  const customBox = el('div', 'be-pair');
  $('.is-compose-pair').after(customBox);
  const mode = el('select');
  mode.append(option(t('Whole image'), 'edit'), option(t('Selected area'), 'mask'), option(t('Expand canvas'), 'expand'));
  const model = el('select'),
    sampler = el('select'),
    upscale = el('select');
  upscale.append(option('1×', '1'), option('2×', '2'));
  const width = input('number', { min: 256, max: 1536, step: 64, value: 1024 });
  const height = width.cloneNode();
  const steps = input('number', { min: 1, max: 40 });
  const cfg = input('number', { min: 0, max: 20, step: 'any' });
  const strength = input('number', { min: 0.05, max: 1, step: 'any', placeholder: t('Automatic') });
  const negative = Object.assign(el('textarea'), { rows: 2, maxLength: 2000 });
  const loras = el('div', 'be-fields');
  const button = (label, action) => btn(label, 'ghost small', action);
  function field(name, control, help) {
    const row = el('label', 'is-row');
    const tip = el('button', 'tip', '?');
    tip.type = 'button';
    tip.dataset.tip = help;
    const title = el('span', '', name);
    control.setAttribute('aria-label', name);
    title.append(' ', tip);
    row.append(title, control);
    return row;
  }
  const dimensionsHelp = t('Use 256–1536 pixels in steps of 64, up to a 2:1 ratio and 1,572,864 pixels.');
  customBox.append(field(t('Width'), width, dimensionsHelp), field(t('Height'), height, dimensionsHelp));
  const modeRow = field(t('Change'), mode, t('Edit the whole picture, paint an area to change, or add space around the original.'));
  $('.is-compose-pair').append(modeRow);
  const strengthRow = field(t('Edit strength'), strength, t('Use 0.05 for small changes or up to 1 for a larger change.'));
  const pair = el('div', 'be-pair');
  pair.append(
    field(t('Steps'), steps, t('More sampling steps take longer. Use 1–40.')),
    field(t('Guidance (CFG)'), cfg, t('Higher values follow your prompt more closely. Use 0–20.')),
  );
  advanced.append(
    field(t('Image model'), model, t('Only models that support the selected photos are available.')),
    field(t('Avoid'), negative, t('Things to leave out of the image.')),
    field(t('Sampler'), sampler, t('How the model refines each step. Leave the default if unsure.')),
    pair,
    strengthRow,
    field(t('Output scale'), upscale, t('Double the final width and height after generation.')),
    loras,
  );

  function modal(title) {
    dialog?.close();
    const box = el('dialog', 'be-dialog');
    box.dataset.nox = '';
    box.dataset.nodirty = '';
    box.setAttribute('aria-label', title);
    const header = el('div', 'is-preview-top');
    header.append(
      el('h2', '', title),
      button(t('Close'), () => box.close()),
    );
    box.append(header);
    document.body.append(box);
    box.onclose = () => {
      box.remove();
      if (dialog === box) dialog = null;
    };
    dialog = box;
    return box;
  }

  // Keep strokes in source pixels. Zoom, scrolling and CSS layout never resample the submitted mask.
  async function paint() {
    const original = source,
      token = generation;
    const [photo, saved] = await Promise.all([decode(picUrl(source)), mask && decode(picUrl(mask))]);
    if (token !== generation || original !== source) return;
    const w = photo.naturalWidth,
      h = photo.naturalHeight;
    if (!w || !h || w * h > 16000000) throw Error(t('Choose a photo up to 16 megapixels.'));
    const box = modal(t('Select the area to change'));
    const scroll = el('div', 'be-scroll');
    const layer = el('div', 'be-layer');
    const canvas = Object.assign(el('canvas'), { width: w, height: h });
    photo.alt = t('Original image');
    layer.append(photo, canvas);
    scroll.append(layer);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const actions = [],
      redo = [];
    const bar = el('div', 'be-tools');
    const scale = input('range', { min: 100, max: 500, step: 25, value: 100 });
    const brush = input('range', { min: 1, max: Math.ceil(Math.max(w, h) / 3), value: Math.ceil(Math.max(w, h) / 24) });
    const preview = el('select');
    preview.append(option(t('Overlay'), 'overlay'), option(t('Original image'), 'original'), option(t('Editable area'), 'area'));
    preview.onchange = () => {
      layer.dataset.view = preview.value;
    };
    const fit = () => {
      const base = Math.min(scroll.clientWidth, (scroll.clientHeight * w) / h);
      layer.style.setProperty('--be-zoom', (base * Number(scale.value)) / 100 + 'px');
    };
    scale.oninput = fit;
    const resize = new ResizeObserver(fit);
    resize.observe(scroll);
    box.addEventListener('close', () => resize.disconnect());
    let tool = 'paint',
      pointer,
      stroke,
      pan;
    const tools = new Map();
    for (const [id, name] of [
      ['paint', t('Brush')],
      ['erase', t('Eraser')],
      ['pan', t('Pan')],
    ]) {
      const b = button(name, () => {
        tool = id;
        for (const [k, item] of tools) item.setAttribute('aria-pressed', String(k === tool));
        canvas.classList.toggle('be-pan', tool === 'pan');
      });
      b.setAttribute('aria-pressed', String(tool === id));
      tools.set(id, b);
      bar.append(b);
    }
    function segment(action, a, b) {
      context.globalCompositeOperation = action.tool === 'erase' ? 'destination-out' : 'source-over';
      context.lineCap = 'round';
      context.lineWidth = action.size;
      context.strokeStyle = 'white';
      context.beginPath();
      if (a === b) {
        context.fillStyle = 'white';
        context.arc(...a, action.size / 2, 0, Math.PI * 2);
        context.fill();
        return;
      }
      context.moveTo(...a);
      context.lineTo(...b);
      context.stroke();
    }
    function redraw() {
      context.clearRect(0, 0, w, h);
      if (saved) {
        context.globalCompositeOperation = 'source-over';
        context.drawImage(saved, 0, 0, w, h);
        const image = context.getImageData(0, 0, w, h);
        const pixels = image.data;
        for (let i = 0; i < pixels.length; i += 4) {
          pixels[i + 3] = pixels[i];
          pixels[i] = pixels[i + 1] = pixels[i + 2] = 255;
        }
        context.putImageData(image, 0, 0);
      }
      for (const action of actions) {
        if (action.tool === 'clear') context.clearRect(0, 0, w, h);
        else action.points.forEach((p, i, points) => segment(action, points[i - 1] || p, p));
      }
    }
    redraw();
    const undo = () => {
      if (actions.length) {
        redo.push(actions.pop());
        redraw();
      }
    };
    const restore = () => {
      if (redo.length) {
        actions.push(redo.pop());
        redraw();
      }
    };
    bar.append(
      button(t('Undo'), undo),
      button(t('Redo'), restore),
      button(t('Clear'), () => {
        actions.push({ tool: 'clear' });
        redo.length = 0;
        context.clearRect(0, 0, w, h);
      }),
    );
    box.onkeydown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) restore();
        else undo();
      }
    };
    const point = (e) => maskPoint(e, canvas.getBoundingClientRect(), w, h);
    canvas.onpointerdown = (e) => {
      if (pointer !== undefined || e.button !== 0) return;
      canvas.setPointerCapture(e.pointerId);
      pointer = e.pointerId;
      if (tool === 'pan') {
        pan = [e.clientX + scroll.scrollLeft, e.clientY + scroll.scrollTop];
        return;
      }
      preview.value = 'overlay';
      preview.onchange();
      stroke = { tool, size: Number(brush.value), points: [point(e)] };
      actions.push(stroke);
      redo.length = 0;
      segment(stroke, stroke.points[0], stroke.points[0]);
    };
    canvas.onpointermove = (e) => {
      if (pointer !== e.pointerId) return;
      if (pan) return scroll.scrollTo(pan[0] - e.clientX, pan[1] - e.clientY);
      const p = point(e);
      segment(stroke, stroke.points.at(-1), p);
      stroke.points.push(p);
    };
    canvas.onlostpointercapture = (e) => {
      if (e.pointerId === pointer) pointer = pan = stroke = undefined;
    };
    const controls = el('div', 'be-tools');
    controls.append(
      field(t('Brush size'), brush, t('Diameter in original image pixels.')),
      field(t('Zoom'), scale, t('Magnify the image, then use Pan to move around.')),
      field(t('Preview'), preview, t('White in the editable area shows what can change. Black stays protected.')),
    );
    const feedback = el('p', 'small muted', t('Paint over what should change. The selection is saved in your Library.'));
    feedback.setAttribute('role', 'status');
    const apply = btn(t('Use selection'), 'primary', async () => {
      try {
        const pixels = context.getImageData(0, 0, w, h).data;
        let opaque = false;
        for (let i = 3; i < pixels.length; i += 4)
          if (pixels[i]) {
            opaque = true;
            break;
          }
        if (!opaque) throw Error(t('Paint the area to change first.'));
        const out = Object.assign(el('canvas'), { width: w, height: h });
        const ink = out.getContext('2d');
        ink.fillStyle = 'black';
        ink.fillRect(0, 0, w, h);
        ink.drawImage(canvas, 0, 0);
        const data = out.toDataURL('image/png');
        if (data.length > 8000022) throw Error(t('This selection is too large. Try a smaller photo.'));
        feedback.textContent = t('Saving…');
        const result = await post('upload', { providerId: grant.id, data, mask: true });
        if (!box.open || token !== generation || source !== original) return;
        mask = result.libraryId;
        mode.value = 'mask';
        box.close();
        draw();
      } catch (err) {
        feedback.textContent = err.message;
      }
    });
    box.append(bar, scroll, controls, feedback, apply);
    box.showModal();
    fit();
  }

  function add(id, original, chat) {
    if (!grant?.photos) throw Error(t('Allow photos in Image Engines first.'));
    if (chat && conversationId && conversationId !== chat) throw Error(t('Choose photos from the same conversation.'));
    if (original) {
      source = id;
      mask = undefined;
      mode.value = 'edit';
    } else {
      if (refs.includes(id)) throw Error(t('That reference is already selected.'));
      if (referenceList([...refs, id], current()).length > 2) throw Error(t('Choose up to two references, including the character.'));
      refs.push(id);
    }
    if (chat) conversationId = chat;
    draw();
  }

  async function choose(original) {
    const box = modal(original ? t('Original image') : t('Reference image'));
    const feedback = el('p', 'small muted', t('Use photos you have permission to edit. Uploads are saved to your Library.'));
    feedback.setAttribute('role', 'status');
    const file = input('file', { accept: 'image/jpeg,image/webp,image/png' });
    const list = el('div', 'be-library');
    const pick = (id) => {
      try {
        add(id, original);
        box.close();
      } catch (err) {
        feedback.textContent = err.message;
      }
    };
    file.onchange = async () => {
      const photo = file.files[0];
      if (!photo) return;
      file.disabled = true;
      list.inert = true;
      try {
        if (photo.size > 6000000) throw Error(t('Choose a still PNG, JPEG or WebP up to 6 MB.'));
        feedback.textContent = t('Saving…');
        const data = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(photo);
        });
        if (!box.open) return;
        const result = await post('upload', { providerId: grant.id, data });
        if (box.open) pick(result.libraryId);
      } catch (err) {
        feedback.textContent = err.message;
      } finally {
        file.disabled = false;
        file.value = '';
        list.inert = false;
      }
    };
    box.append(feedback, field(t('Upload photo'), file, t('Choose a still PNG, JPEG or WebP up to 6 MB.')), el('h3', '', t('Library')), list);
    list.textContent = t('Loading…');
    box.showModal();
    const pictures = await libraryPictures();
    if (!box.open) return;
    list.replaceChildren();
    if (!pictures.length) list.textContent = t('No pictures yet.');
    for (const p of pictures) {
      const b = button('', () => pick(p.id));
      b.append(Object.assign(el('img'), { src: picUrl(p.id), alt: p.name || t('Picture'), loading: 'lazy' }));
      list.append(b);
    }
  }

  let displayed;
  function tuning(m, values = {}) {
    displayed = m;
    steps.value = values.steps ?? m.steps;
    cfg.value = values.cfg ?? m.cfg;
    sampler.replaceChildren(...['euler', 'euler_a', 'lcm', 'dpm++2m', 'heun'].map((v) => option(v, v)));
    sampler.value = values.sampler ?? m.sampler;
    strength.value = values.strength ?? '';
    loras.replaceChildren();
    if (!m.loras.length) return;
    const details = el('details');
    details.append(el('summary', '', t('LoRA styles')));
    for (const name of m.loras) {
      const weight = input('number', { min: -2, max: 2, step: 'any', placeholder: t('Off'), value: values.loras?.[name] ?? '' });
      weight.dataset.lora = name;
      details.append(field(name, weight, t('Weight from −2 to 2. Leave blank to skip. Choose up to three styles.')));
    }
    loras.append(details);
  }

  function draw() {
    if (!grant) return;
    const chosen = current();
    const ids = referenceList(refs, chosen);
    role.replaceChildren();
    tools.replaceChildren();
    role.hidden = !grant.photos && !failure;
    tools.hidden = !source;
    const slot = (title, id, remove, original = false) => {
      const card = el('div', 'be-slot');
      const action = button(title, () => choose(original));
      if (id) {
        card.append(Object.assign(el('img'), { src: picUrl(id), alt: title }));
        const clear = button(t('Remove'), remove);
        clear.setAttribute('aria-label', t('Remove {name}', { name: title }));
        card.append(el('span', 'small', title), clear);
      } else card.append(action);
      role.append(card);
    };
    if (grant.photos) {
      if (source)
        slot(t('Original image'), source, () => {
          source = mask = undefined;
          mode.value = 'edit';
          if (!refs.length) conversationId = undefined;
          draw();
        });
      else slot(t('Add original'), null, null, true);
      ids.forEach((id, i) =>
        slot(i < refs.length ? t('Reference {n}', { n: i + 1 }) : chosen.name, id, () => {
          if (i < refs.length) refs.splice(i, 1);
          else character.value = '';
          if (!refs.length && !source) conversationId = undefined;
          draw();
        }),
      );
      if (ids.length < 2) slot(t('Add reference'));
    }
    modeRow.hidden = !source;
    if (source && mode.value !== 'expand') {
      tools.append(button(mask ? t('Adjust selection') : t('Paint selection'), paint));
      if (mode.value === 'mask' && mask) tools.append(Object.assign(el('img'), { src: picUrl(mask), alt: t('Editable area') }));
    }
    customBox.hidden = size.value !== 'custom';
    const available = modelChoices(models, source, ids.length);
    const pref = ids.length ? grant.reference : source ? grant.edit : grant.generation;
    const m =
      available.find((x) => x.id === (manual || pref)) ??
      available.find((x) => ids.length && x.id === 'basalt-klein') ??
      available.find((x) => x.default) ??
      available[0];
    model.replaceChildren(...available.map((x) => option(x.id, x.id)));
    if (m) {
      model.value = m.id;
      if (displayed !== m) tuning(m);
    }
    strengthRow.hidden = !source || !m || m.family === 'flux';
    if (strengthRow.hidden) strength.value = '';
    advanced.hidden = !m;
    note.textContent =
      failure ||
      (busy
        ? t('Loading…')
        : !m
          ? t('No model supports these photos. Check Image Engines or change the selection.')
          : ids.length > 2
            ? t('Choose up to two references, including the character.')
            : source && mode.value === 'mask' && !mask
              ? t('Paint the area to change first.')
              : ids.length
                ? t('References guide appearance. An exact likeness is not guaranteed.')
                : grant.photos
                  ? t('Edit an original or use a reference to guide appearance.')
                  : t('Allow photos in Image Engines first.'));
    if (failure) role.append(button(t('Retry'), () => discover(grant)));
    refresh();
  }

  async function discover(connection, restore) {
    const token = ++generation;
    busy = true;
    failure = '';
    models = [];
    draw();
    try {
      const result = await post('test', { providerId: connection.id });
      if (token !== generation) return;
      models = result.models;
      if (restore) {
        const m = models.find((m) => m.id === restore.model);
        if (!m || Object.keys(restore.loras || {}).some((name) => !m.loras.includes(name))) {
          models = [];
          throw Error(t('The saved model or style is unavailable. Check Image Engines.'));
        }
        manual = m.id;
        tuning(m, restore);
      }
    } catch (err) {
      if (token === generation) failure = err.message;
    } finally {
      if (token === generation) {
        busy = false;
        draw();
      }
    }
  }

  function activate(next, restore) {
    generation++;
    dialog?.close();
    grant = next;
    manual = failure = '';
    models = [];
    busy = false;
    refs = [];
    source = mask = conversationId = undefined;
    mode.value = 'edit';
    negative.value = '';
    upscale.value = '1';
    custom.remove();
    if (next) {
      size.append(custom);
      size.value = next.size || 'square';
    }
    for (const row of legacy) row.hidden = !!next;
    seedRow.toggleAttribute('data-expert', !next);
    photos.hidden = advanced.hidden = !next;
    modeRow.hidden = customBox.hidden = true;
    prompt.maxLength = next ? 4000 : 2000;
    for (const opt of character.options) {
      const c = characters().find((c) => String(c.id) === opt.value);
      opt.disabled = !!next && (c?.method === 'lora' || (!next.photos && c?.method === 'reference'));
    }
    if (character.selectedOptions[0]?.disabled) character.value = '';
    if (!next) return;
    if (restore) {
      source = restore.sourceId;
      refs = [...(restore.referenceIds || [])];
      mask = restore.maskId;
      mode.value = mask ? 'mask' : restore.expand ? 'expand' : 'edit';
      negative.value = restore.negativePrompt || '';
      upscale.value = String(restore.upscale || 1);
      if (restore.dimensions) {
        [width.value, height.value] = restore.dimensions.split('x');
        size.value = 'custom';
      }
    }
    return discover(next, restore);
  }

  function request() {
    if (busy || !model.value || !grant) throw Error(note.textContent);
    if (referenceList(refs, current()).length > 2) throw Error(t('Choose up to two references, including the character.'));
    const native = { model: model.value, sourceId: source, referenceIds: refs, upscale: Number(upscale.value) };
    if (mode.value === 'mask') {
      if (!mask) throw Error(t('Paint the area to change first.'));
      native.maskId = mask;
    }
    if (mode.value === 'expand') native.expand = true;
    if (size.value === 'custom') {
      if (!validDimensions(+width.value, +height.value)) throw Error(dimensionsHelp);
      native.dimensions = width.value + 'x' + height.value;
    }
    if (negative.value.trim()) native.negativePrompt = negative.value.trim();
    native.sampler = sampler.value;
    for (const [key, control] of Object.entries({ steps, cfg, strength })) {
      if (control.value !== '') native[key] = Number(control.value);
    }
    const weights = [...loras.querySelectorAll('input')].filter((field) => field.value !== '');
    if (weights.length > 3) throw Error(t('Choose up to three LoRA styles.'));
    if (weights.length) native.loras = Object.fromEntries(weights.map((f) => [f.dataset.lora, Number(f.value)]));
    for (const control of [seed, $('#is-count'), ...advanced.querySelectorAll('input')]) {
      if (!control.checkValidity()) {
        $('.is-advanced').open = true;
        const details = control.closest('details');
        if (details) details.open = true;
        control.reportValidity();
        throw Error(control.validationMessage);
      }
    }
    return {
      engine: 'provider',
      providerId: grant.id,
      native,
      conversationId,
      characterId: Number(character.value) || undefined,
      seed: seed.value === '' ? undefined : Number(seed.value),
    };
  }

  character.addEventListener('change', draw);
  mode.onchange = draw;
  model.onchange = () => {
    manual = model.value;
    draw();
  };
  size.addEventListener('change', draw);
  let preferred;
  const lookup = () => connections.find((c) => engine.value === 'provider:' + c.id);
  activate();
  return {
    configure(result) {
      const was = engine.value;
      for (const opt of [...engine.options]) if (opt.value.startsWith('provider:')) opt.remove();
      connections = (result?.connections || []).filter((c) => c.enabled);
      preferred = result?.preferred;
      for (const c of connections) engine.append(option(c.label.toLowerCase() === 'basalt' ? c.label : 'Basalt · ' + c.label, 'provider:' + c.id));
      if (connections.some((c) => 'provider:' + c.id === was)) engine.value = was;
      else if (connections.some((c) => c.id === preferred)) engine.value = 'provider:' + preferred;
      if (lookup() || grant) void activate(lookup());
    },
    switchEngine() {
      void activate(lookup());
    },
    close() {
      activate();
    },
    active: () => !!grant,
    editing: () => !!source,
    ready: () => !!model.value && !busy,
    enabled: () => connections.length > 0,
    request,
    async open(id, providerId, chat, reference = false, item) {
      const target = providerId
        ? connections.find((c) => c.id === providerId)
        : grant || connections.find((c) => c.id === preferred) || connections[0];
      if (!target) throw Error(t('Enable Basalt in Image Engines first.'));
      if (!target.photos && (id || item?.native.sourceId || item?.native.referenceIds?.length))
        throw Error(t('Allow photos in Image Engines first.'));
      engine.value = 'provider:' + target.id;
      if (item) {
        prompt.value = item.prompt;
        character.value = $('#is-project').value = '';
        $('#is-count').value = '1';
        seed.value = item.seed ?? '';
        $('.is-advanced').open = true;
      }
      const loading = (target !== grant || item) && activate(target, item?.native);
      if (id) add(id, !reference, chat);
      if (item) conversationId = chat;
      prompt.focus();
      await loading;
    },
  };
}
