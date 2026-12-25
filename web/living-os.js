/**
 * 9.0.0 Living Personal AI OS Console (Living Community → Living OS tab):
 * - Sub-view 1: Live Glass Brain SVG & Always-On Subconscious Stream (with salience-gated Knock & Follow-up)
 * - Sub-view 2: Genesis Self-Forging Live Personal Apps (Forge, Security Scan, Approve & Pin, Sandboxed Iframe + Live Mutate)
 * - Sub-view 3: Spatial Memory Palace & Counterfactual Time Machine (interactive SVG constellation + 1-click Fork)
 * - Sub-view 4: Zero-Trust Ed25519 Federated Houses (Signed Invite, Pair Remote House, Revoke Peer, Live Signed Room Chat)
 * - Plus 1-click Pop-out Desk Presence Window launcher (`web/presence-window.js`).
 * Zero inline styles; zero hardcoded colors; semantic CSS classes only.
 */
import { t } from './naming.js';
import { openDeskPresenceOverlay } from './presence-window.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
let activeSub = 'brain';
let selectedAppId = null;
let selectedPalaceNodeId = null;
let selectedFedRoomId = null;
let genesisBridgeBound = false;
let bridgeDeps = null;

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

function svgEl(tag, attrs = {}) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
}

function bindGenesisBridge(deps) {
  bridgeDeps = deps;
  if (genesisBridgeBound) return;
  genesisBridgeBound = true;
  window.addEventListener('message', async (ev) => {
    const m = ev.data;
    if (!m || m.channel !== 'noetrel-genesis-req' || !m.appId || !bridgeDeps) return;
    const reply = (payload) => ev.source?.postMessage({ channel: 'noetrel-genesis-reply', reqId: m.reqId, ...payload }, '*');
    try {
      if (m.op === 'kv.get') {
        const res = await bridgeDeps.api(`/living-os/genesis/${encodeURIComponent(m.appId)}/kv?key=${encodeURIComponent(m.payload?.key ?? '')}`);
        return reply({ value: res?.value ?? null });
      }
      if (m.op === 'kv.set') {
        await bridgeDeps.api(`/living-os/genesis/${encodeURIComponent(m.appId)}/kv`, {
          method: 'PUT',
          body: { key: m.payload?.key ?? '', value: m.payload?.value ?? null },
        });
        return reply({ value: true });
      }
      if (m.op === 'feed.get') {
        const name = String(m.payload?.name || '');
        if (name === 'presence') return reply({ value: await bridgeDeps.api('/living-os/presence') });
        if (name === 'brain') return reply({ value: await bridgeDeps.api('/living-os/glass-brain') });
        return reply({ value: null });
      }
      reply({ error: 'Unsupported Genesis bridge operation.' });
    } catch (err) {
      reply({ error: err.message });
    }
  });
}

function renderBrainSvg(brain) {
  const wrap = el('div', 'comm-graph-wrap');
  const svg = svgEl('svg', { viewBox: '0 0 680 260', class: 'comm-graph-svg', role: 'img', 'aria-label': t('Live Glass Brain neural map') });

  const cx = 340;
  const cy = 130;
  // Aura rings
  svg.append(
    svgEl('circle', { cx, cy, r: 96, class: 'os-aura-ring' }),
    svgEl('circle', { cx, cy, r: 58, class: 'os-aura-ring-inner' }),
  );

  // Companions around inner ring
  const comps = brain?.companions ?? [];
  comps.forEach((c, i) => {
    const ang = (i / Math.max(1, comps.length)) * Math.PI * 2 - Math.PI / 2;
    const x = Math.round(cx + Math.cos(ang) * 58);
    const y = Math.round(cy + Math.sin(ang) * 48);
    svg.append(svgEl('line', { x1: cx, y1: cy, x2: x, y2: y, class: 'comm-edge-line' }));
    svg.append(svgEl('circle', { cx: x, cy: y, r: 16, class: 'comm-node-companion' }));
    const lbl = svgEl('text', { x, y: y + 4, 'text-anchor': 'middle', class: 'os-svg-label' });
    lbl.textContent = String(c.companionName || '').slice(0, 10);
    svg.append(lbl);
  });

  // Compute Mesh GPU nodes on left
  const nodes = (brain?.mesh?.nodes ?? []).slice(0, 4);
  nodes.forEach((n, i) => {
    const x = 92;
    const y = 48 + i * 52;
    svg.append(svgEl('line', { x1: x + 22, y1: y, x2: cx - 58, y2: cy, class: 'comm-edge-line' }));
    svg.append(svgEl('rect', { x: x - 64, y: y - 14, width: 128, height: 28, rx: 8, class: n.reachable ? 'os-node-warm' : 'os-node-idle' }));
    const lbl = svgEl('text', { x, y: y + 4, 'text-anchor': 'middle', class: 'os-svg-label' });
    lbl.textContent = `${String(n.label || n.providerId).slice(0, 14)}${n.warmModels?.length ? ' ●' : ''}`;
    svg.append(lbl);
  });

  // Recent subconscious thought pulses on right
  const thoughts = (brain?.thoughts ?? []).slice(0, 4);
  thoughts.forEach((th, i) => {
    const x = 576;
    const y = 48 + i * 52;
    svg.append(svgEl('line', { x1: cx + 58, y1: cy, x2: x - 72, y2: y, class: th.knocked ? 'comm-edge-friction' : 'comm-edge-line' }));
    svg.append(svgEl('rect', { x: x - 72, y: y - 14, width: 144, height: 28, rx: 8, class: th.knocked ? 'os-node-knock' : 'os-node-idle' }));
    const lbl = svgEl('text', { x, y: y + 4, 'text-anchor': 'middle', class: 'os-svg-label' });
    lbl.textContent = `${th.category} · ${th.salience}`;
    svg.append(lbl);
  });

  // Core owner/OS pulse
  svg.append(svgEl('circle', { cx, cy, r: 22, class: 'comm-node-owner' }));
  const core = svgEl('text', { x: cx, y: cy + 4, 'text-anchor': 'middle', class: 'os-svg-core' });
  core.textContent = '9.0';
  svg.append(core);

  wrap.append(svg);
  return wrap;
}

async function renderGlassBrainSub(host, deps) {
  const brain = await deps.api('/living-os/glass-brain').catch(() => null);
  const stack = el('div', 'comm-stack');

  const topCard = el('section', 'comm-card');
  const head = el('div', 'comm-item-head');
  head.append(el('h3', '', t('Live Glass Brain & Always-On Subconscious')));
  const btns = el('div', 'comm-row');
  const tickBtn = el('button', 'primary small', t('Run Subconscious Tick'));
  tickBtn.type = 'button';
  const presBtn = el('button', 'ghost small', t('Open Desk Presence Window'));
  presBtn.type = 'button';
  presBtn.addEventListener('click', () => {
    deps.closeDialog?.();
    void openDeskPresenceOverlay(deps.api);
  });
  tickBtn.addEventListener('click', async () => {
    tickBtn.disabled = true;
    try {
      await deps.api('/living-os/subconscious/tick', { method: 'POST', body: {} });
      await deps.refresh();
    } finally {
      tickBtn.disabled = false;
    }
  });
  btns.append(tickBtn, presBtn);
  head.append(btns);
  topCard.append(head);

  const pills = el('div', 'comm-row');
  if (brain?.ambient) pills.append(el('span', 'comm-pill', `${t('Ambient')}: ${brain.ambient.activity}`));
  if (brain?.config) pills.append(el('span', 'comm-pill', `${t('Knock threshold')}: ${brain.config.salienceThreshold}`));
  if (brain?.mesh) pills.append(el('span', 'comm-pill comm-pill-strong', `${t('Warm local nodes')}: ${brain.mesh.warmNodeCount}`));
  if (brain?.privateLocal) pills.append(el('span', 'comm-pill', t('Private Local active')));
  topCard.append(pills, renderBrainSvg(brain));
  stack.append(topCard);

  const streamCard = el('section', 'comm-card');
  streamCard.append(el('h3', '', t('Subconscious Attention Stream')));
  const list = el('div', 'comm-list');
  for (const th of (brain?.thoughts ?? []).slice(0, 10)) {
    const item = el('div', 'comm-item');
    const h = el('div', 'comm-item-head');
    h.append(
      el('strong', '', `${th.companionName} · ${th.category}`),
      el('span', th.knocked ? 'comm-pill comm-pill-strong' : 'comm-pill', th.knocked ? `${t('Knocked')} (${th.salience})` : `${t('Salience')}: ${th.salience}`),
    );
    item.append(h, el('p', 'small', th.thought));
    if (th.heldReason) item.append(el('p', 'small muted', th.heldReason));
    if (!th.followedUp) {
      const fBtn = el('button', 'ghost small', t('Mark followed up'));
      fBtn.type = 'button';
      fBtn.addEventListener('click', async () => {
        await deps.api(`/living-os/subconscious/follow-up/${th.id}`, { method: 'POST', body: {} });
        await deps.refresh();
      });
      item.append(fBtn);
    }
    list.append(item);
  }
  if (!list.childNodes.length) {
    streamCard.append(el('p', 'small muted', t('Run a Subconscious Tick to observe live salience-gated thoughts and Focus/Gaming hold enforcement.')));
  } else {
    streamCard.append(list);
  }
  stack.append(streamCard);
  host.replaceChildren(stack);
}

async function renderGenesisSub(host, deps) {
  bindGenesisBridge(deps);
  const data = await deps.api('/living-os/genesis').catch(() => ({ apps: [] }));
  const apps = data?.apps ?? [];
  const stack = el('div', 'comm-stack');

  const forgeCard = el('section', 'comm-card');
  forgeCard.append(el('h3', '', t('Genesis — Forge a Sandboxed Live Personal App')));
  const form = el('form', 'comm-stack');
  const titleIn = el('input');
  titleIn.type = 'text';
  titleIn.placeholder = t('App title (e.g., Diablo 4 Build Tracker, Daily Habit Cockpit)');
  const descIn = el('textarea');
  descIn.rows = 2;
  descIn.placeholder = t('Describe what this personal micro-app should track or display…');
  const row = el('div', 'comm-row');
  const forgeBtn = el('button', 'primary small', t('Forge Live App'));
  forgeBtn.type = 'submit';
  const status = el('span', 'small muted', '');
  row.append(forgeBtn, status);
  form.append(titleIn, descIn, row);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!titleIn.value.trim()) return;
    forgeBtn.disabled = true;
    try {
      const created = await deps.api('/living-os/genesis/forge', {
        method: 'POST',
        body: { title: titleIn.value.trim(), description: descIn.value.trim() },
      });
      selectedAppId = created?.app?.id ?? null;
      titleIn.value = '';
      descIn.value = '';
      await deps.refresh();
    } catch (err) {
      status.textContent = err.message;
    } finally {
      forgeBtn.disabled = false;
    }
  });
  forgeCard.append(form);
  stack.append(forgeCard);

  const listCard = el('section', 'comm-card');
  listCard.append(el('h3', '', t('Forged Personal Apps')));
  const list = el('div', 'comm-list');
  for (const a of apps) {
    const item = el('div', 'comm-item');
    const h = el('div', 'comm-item-head');
    h.append(
      el('strong', '', `${a.title} (v${a.version})`),
      el('span', a.approved ? 'comm-pill comm-pill-strong' : 'comm-pill', a.approved ? t('Approved & Sandboxed') : `${t('Pending approval')} · ${t('Score')} ${a.riskScore}`),
    );
    item.append(h);
    if (a.description) item.append(el('p', 'small muted', a.description));
    const actRow = el('div', 'comm-row');
    if (!a.approved) {
      const appBtn = el('button', 'primary small', t('Approve & Pin'));
      appBtn.type = 'button';
      appBtn.addEventListener('click', async () => {
        await deps.api(`/living-os/genesis/${encodeURIComponent(a.id)}/approve`, { method: 'POST', body: { pinned: true } });
        selectedAppId = a.id;
        await deps.refresh();
      });
      actRow.append(appBtn);
    } else {
      const openBtn = el('button', 'ghost small', t('Open Live Sandbox'));
      openBtn.type = 'button';
      openBtn.addEventListener('click', () => {
        selectedAppId = a.id;
        void renderGenesisSub(host, deps);
      });
      actRow.append(openBtn);
    }
    const delBtn = el('button', 'ghost small', t('Delete'));
    delBtn.type = 'button';
    delBtn.addEventListener('click', async () => {
      await deps.api(`/living-os/genesis/${encodeURIComponent(a.id)}`, { method: 'DELETE' });
      if (selectedAppId === a.id) selectedAppId = null;
      await deps.refresh();
    });
    actRow.append(delBtn);
    item.append(actRow);
    list.append(item);
  }
  if (!list.childNodes.length) {
    listCard.append(el('p', 'small muted', t('Forge your first persistent micro-app above — every app runs inside a strict zero-network sandbox with persistent local storage.')));
  } else {
    listCard.append(list);
  }
  stack.append(listCard);

  const activeApp = apps.find((x) => x.id === selectedAppId && x.approved) ?? apps.find((x) => x.approved);
  if (activeApp) {
    const runCard = el('section', 'comm-card');
    runCard.append(el('h3', '', `${activeApp.title} · ${t('Live Sandboxed Runner')}`));
    const docRes = await deps.api(`/living-os/genesis/${encodeURIComponent(activeApp.id)}/srcdoc`).catch(() => null);
    if (docRes?.srcdoc) {
      const frame = document.createElement('iframe');
      frame.className = 'os-genesis-frame';
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.setAttribute('title', activeApp.title);
      frame.srcdoc = docRes.srcdoc;
      runCard.append(frame);
    }
    const mutForm = el('form', 'comm-row');
    const mutIn = el('input');
    mutIn.type = 'text';
    mutIn.placeholder = t('Live Mutate: describe a tweak to evolve this app…');
    const mutBtn = el('button', 'ghost small', t('Mutate App'));
    mutBtn.type = 'submit';
    mutForm.append(mutIn, mutBtn);
    mutForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!mutIn.value.trim()) return;
      mutBtn.disabled = true;
      try {
        await deps.api(`/living-os/genesis/${encodeURIComponent(activeApp.id)}/mutate`, {
          method: 'POST',
          body: { instruction: mutIn.value.trim() },
        });
        mutIn.value = '';
        await deps.refresh();
      } finally {
        mutBtn.disabled = false;
      }
    });
    runCard.append(mutForm);
    stack.append(runCard);
  }

  host.replaceChildren(stack);
}

async function renderPalaceSub(host, deps) {
  const graph = await deps.api('/living-os/palace').catch(() => null);
  const stack = el('div', 'comm-stack');
  const card = el('section', 'comm-card');
  card.append(el('h3', '', t('Spatial Memory Palace & Counterfactual Time Machine')));

  const wrap = el('div', 'comm-graph-wrap');
  const svg = svgEl('svg', { viewBox: '0 0 680 360', class: 'comm-graph-svg', role: 'img', 'aria-label': t('Spatial Memory Palace constellation') });
  const nodeMap = new Map((graph?.nodes ?? []).map((n) => [n.id, n]));
  for (const e of graph?.edges ?? []) {
    const a = nodeMap.get(e.from);
    const b = nodeMap.get(e.to);
    if (a && b) svg.append(svgEl('line', { x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: 'comm-edge-line' }));
  }
  for (const n of graph?.nodes ?? []) {
    const cls = n.kind === 'owner' ? 'comm-node-owner' : n.kind === 'companion' ? 'comm-node-companion' : 'os-node-warm';
    const g = svgEl('g', { class: 'os-palace-node', tabindex: '0' });
    g.append(svgEl('circle', { cx: n.x, cy: n.y, r: n.kind === 'owner' ? 18 : n.kind === 'companion' ? 14 : 10, class: cls }));
    const lbl = svgEl('text', { x: n.x, y: n.y + 24, 'text-anchor': 'middle', class: 'os-svg-label' });
    lbl.textContent = String(n.label || '').slice(0, 18);
    g.append(lbl);
    g.addEventListener('click', () => {
      selectedPalaceNodeId = n.id;
      void renderPalaceSub(host, deps);
    });
    svg.append(g);
  }
  wrap.append(svg);
  card.append(wrap);

  const picked = (graph?.nodes ?? []).find((n) => n.id === selectedPalaceNodeId) ?? (graph?.nodes ?? []).find((n) => n.forkable);
  if (picked) {
    const det = el('div', 'comm-item');
    det.append(el('strong', '', `${picked.label} (${picked.kind})`), el('p', 'small muted', picked.summary || ''));
    if (picked.forkable) {
      const fRow = el('form', 'comm-row');
      const wIn = el('input');
      wIn.type = 'text';
      wIn.placeholder = t('What if we had taken a different path here?');
      const fBtn = el('button', 'primary small', t('Fork This Moment'));
      fBtn.type = 'submit';
      const fMsg = el('span', 'small muted', '');
      fRow.append(wIn, fBtn, fMsg);
      fRow.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        fBtn.disabled = true;
        try {
          const res = await deps.api('/living-os/palace/fork', {
            method: 'POST',
            body: { nodeId: picked.id, whatIf: wIn.value.trim() },
          });
          fMsg.textContent = `${t('Prepared branch')}: ${res?.fork?.title || picked.label}`;
        } catch (err) {
          fMsg.textContent = err.message;
        } finally {
          fBtn.disabled = false;
        }
      });
      det.append(fRow);
    }
    card.append(det);
  }
  stack.append(card);
  host.replaceChildren(stack);
}

async function renderFederationSub(host, deps) {
  const fed = await deps.api('/living-os/federation').catch(() => null);
  const stack = el('div', 'comm-stack');

  const idCard = el('section', 'comm-card');
  const h = el('div', 'comm-item-head');
  h.append(el('h3', '', t('Zero-Trust Ed25519 Federated Houses')));
  const invBtn = el('button', 'primary small', t('Create Signed Invite'));
  invBtn.type = 'button';
  const invOut = el('textarea');
  invOut.rows = 3;
  invOut.readOnly = true;
  invOut.placeholder = t('Generate a short-lived Ed25519 signed invite bundle (zero shared API keys) to pair another Noetrel server…');
  invBtn.addEventListener('click', async () => {
    invBtn.disabled = true;
    try {
      const res = await deps.api('/living-os/federation/invite', { method: 'POST', body: {} });
      invOut.value = JSON.stringify(res?.invite ?? {}, null, 2);
    } finally {
      invBtn.disabled = false;
    }
  });
  h.append(invBtn);
  idCard.append(h);

  if (fed?.identity) {
    const row = el('div', 'comm-row');
    row.append(
      el('span', 'comm-pill comm-pill-strong', fed.identity.houseName),
      el('span', 'comm-pill', `Ed25519: ${fed.identity.fingerprint}`),
      el('span', 'comm-pill', fed.privateLocal ? t('Suspended (Private Local)') : t('Zero-leak wall active')),
    );
    idCard.append(row);
  }
  idCard.append(invOut);

  const pairForm = el('form', 'comm-stack');
  const pairIn = el('textarea');
  pairIn.rows = 2;
  pairIn.placeholder = t('Paste a remote house signed invite JSON to pin their Ed25519 key and open a federated bridge…');
  const pairRow = el('div', 'comm-row');
  const pairBtn = el('button', 'ghost small', t('Verify & Pair House'));
  pairBtn.type = 'submit';
  const pairStatus = el('span', 'small muted', '');
  pairRow.append(pairBtn, pairStatus);
  pairForm.append(pairIn, pairRow);
  pairForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!pairIn.value.trim()) return;
    pairBtn.disabled = true;
    try {
      const invite = JSON.parse(pairIn.value.trim());
      await deps.api('/living-os/federation/pair', { method: 'POST', body: { invite } });
      pairIn.value = '';
      await deps.refresh();
    } catch (err) {
      pairStatus.textContent = err.message;
    } finally {
      pairBtn.disabled = false;
    }
  });
  idCard.append(pairForm);
  stack.append(idCard);

  const peerCard = el('section', 'comm-card');
  peerCard.append(el('h3', '', t('Paired Houses & Signed Rooms')));
  const pList = el('div', 'comm-list');
  for (const p of fed?.peers ?? []) {
    const box = el('div', 'comm-item');
    const ph = el('div', 'comm-item-head');
    ph.append(el('strong', '', `${p.houseName} (${p.fingerprint})`), el('span', 'comm-pill', p.status));
    box.append(ph, el('p', 'small muted', p.endpointUrl));
    if (p.status === 'active') {
      const revBtn = el('button', 'ghost small', t('Revoke Peer'));
      revBtn.type = 'button';
      revBtn.addEventListener('click', async () => {
        await deps.api(`/living-os/federation/peers/${encodeURIComponent(p.peerId)}`, { method: 'DELETE' });
        await deps.refresh();
      });
      box.append(revBtn);
    }
    pList.append(box);
  }
  if (!pList.childNodes.length) peerCard.append(el('p', 'small muted', t('No federated houses paired yet.')));
  else peerCard.append(pList);

  const rooms = fed?.rooms ?? [];
  const activeRoom = rooms.find((r) => r.id === selectedFedRoomId) ?? rooms[0];
  if (activeRoom) {
    const msgsRes = await deps.api(`/living-os/federation/rooms/${encodeURIComponent(activeRoom.id)}`).catch(() => ({ messages: [] }));
    const rBox = el('div', 'comm-item');
    rBox.append(el('strong', '', activeRoom.title));
    for (const m of (msgsRes?.messages ?? []).slice(-8)) {
      rBox.append(el('p', 'small muted', `${m.direction === 'out' ? '→' : '←'} ${m.senderName}: ${m.body}`));
    }
    const sendForm = el('form', 'comm-row');
    const msgIn = el('input');
    msgIn.type = 'text';
    msgIn.placeholder = t('Send an Ed25519-signed message across the bridge…');
    const sendBtn = el('button', 'primary small', t('Send Signed'));
    sendBtn.type = 'submit';
    sendForm.append(msgIn, sendBtn);
    sendForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!msgIn.value.trim()) return;
      sendBtn.disabled = true;
      try {
        await deps.api(`/living-os/federation/rooms/${encodeURIComponent(activeRoom.id)}`, {
          method: 'POST',
          body: { body: msgIn.value.trim() },
        });
        msgIn.value = '';
        await deps.refresh();
      } finally {
        sendBtn.disabled = false;
      }
    });
    rBox.append(sendForm);
    peerCard.append(rBox);
  }

  stack.append(peerCard);
  host.replaceChildren(stack);
}

export async function renderLivingOsTab(container, deps) {
  const wrap = el('div', 'comm-stack');
  const nav = el('div', 'comm-row');
  const subs = [
    ['brain', t('Glass Brain')],
    ['genesis', t('Genesis Apps')],
    ['palace', t('Memory Palace')],
    ['federation', t('Federated Houses')],
  ];
  const body = el('div', 'comm-stack');

  const drawSub = async () => {
    for (const btn of nav.querySelectorAll('button')) {
      btn.setAttribute('aria-pressed', btn.dataset.osSub === activeSub ? 'true' : 'false');
    }
    if (activeSub === 'genesis') await renderGenesisSub(body, deps);
    else if (activeSub === 'palace') await renderPalaceSub(body, deps);
    else if (activeSub === 'federation') await renderFederationSub(body, deps);
    else await renderGlassBrainSub(body, deps);
  };

  for (const [id, label] of subs) {
    const b = el('button', 'ghost small', label);
    b.type = 'button';
    b.dataset.osSub = id;
    b.addEventListener('click', () => {
      activeSub = id;
      void drawSub();
    });
    nav.append(b);
  }

  wrap.append(nav, body);
  container.replaceChildren(wrap);
  await drawSub();
}
