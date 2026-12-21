/**
 * 7.15.0: Glass House Companion Community UI, 1-on-1 Persona ("Speak As Anyone"),
 * Room Director Console, Co-Dev Studio Bar, and Mind X-Ray Bubble renderer.
 * Zero inline styles; all controls use semantic CSS classes and accessible markup.
 */
import { t } from './naming.js';

const $ = (s) => document.querySelector(s);
const SVG_NS = 'http://www.w3.org/2000/svg';

let ctx = {
  api: null,
  el: null,
  conv: () => null,
  companions: () => [],
  currentCompanion: () => 'main',
  openConversation: async () => {},
  loadConversations: async () => {},
  runStream: async () => {},
  isMember: () => false,
  isDemo: () => false,
};

let activeTab = 'pulse';
let selectedMindCompanion = null;
let selectedHangoutId = null;
let showAllXray = false;

function formatShortTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  } catch {
    return String(iso).slice(0, 16);
  }
}

function makeEl(tag, cls, text) {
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

/** Attaches a sleek collapsible Mind X-Ray private thought disclosure inside a companion bubble. */
export function attachInnerThought(bubbleEl, thoughtText) {
  if (!bubbleEl || !thoughtText || !String(thoughtText).trim()) return;
  const existing = bubbleEl.querySelector(':scope > .mind-xray-bubble');
  if (existing) {
    existing.querySelector('p').textContent = String(thoughtText).trim();
    return;
  }
  const det = makeEl('details', 'mind-xray-bubble');
  det.append(makeEl('summary', '', t('Mind X-Ray (private inner thought)')), makeEl('p', '', String(thoughtText).trim()));
  const head = bubbleEl.querySelector(':scope > .msg-speaker');
  if (head) head.after(det);
  else bubbleEl.prepend(det);
}

/** Keeps the 1-on-1 Persona strip, Director Console Bar, and Work Studio Bar synced with the open conversation. */
export function syncChatOverlays(conv) {
  const soloStrip = $('#solo-persona-strip');
  const dirBar = $('#director-bar');
  const studioBar = $('#studio-bar');
  const personaOpen = $('#solo-persona-open');

  const isGroup = conv?.channel === 'group';
  const room = isGroup ? conv?.group : null;
  const solo = !isGroup ? conv?.soloGuest : null;
  const ownerOk = !ctx.isMember() && !ctx.isDemo() && !conv?.offRecord && !conv?.partner;

  if (personaOpen) personaOpen.hidden = !ownerOk || isGroup;

  if (soloStrip) {
    soloStrip.hidden = !solo;
    if (solo) {
      const badge = $('#solo-persona-badge');
      const modeText = solo.canon ? t('Canon') : t('Sandbox');
      if (badge) badge.textContent = t('Speaking as {name} · {mode}', { name: solo.guestName, mode: modeText });
      const ctxSpan = $('#solo-persona-context');
      if (ctxSpan) ctxSpan.textContent = solo.guestContext ? solo.guestContext : '';
      const promoteBtn = $('#solo-persona-promote');
      if (promoteBtn) promoteBtn.hidden = Boolean(solo.canon);
    }
  }

  if (dirBar) {
    const isDir = Boolean(ownerOk && room && room.roomKind === 'director');
    dirBar.hidden = !isDir;
    if (isDir) {
      const xrayToggle = $('#dir-xray');
      if (xrayToggle) xrayToggle.checked = Boolean(room.mindXray);
      renderDirectorWhispers(room.members ?? []);
    }
  }

  if (studioBar) {
    const isWork = Boolean(ownerOk && room && room.roomKind === 'work' && !room.ownerAbsent);
    studioBar.hidden = !isWork;
    const wsBadge = $('#studio-ws-badge');
    if (wsBadge && isWork) wsBadge.textContent = t('Work Studio · {ws}', { ws: room.workspace || 'main' });
  }
}

function renderDirectorWhispers(members) {
  const box = $('#dir-whispers');
  if (!box) return;
  const prev = {};
  for (const inp of box.querySelectorAll('input[data-cid]')) prev[inp.dataset.cid] = inp.value;
  box.replaceChildren(
    ...members.map((m) => {
      const wrap = makeEl('label', 'director-whisper-field');
      wrap.append(makeEl('span', 'muted', t('Whisper to {name} (private)', { name: m.name })));
      const inp = makeEl('input');
      inp.type = 'text';
      inp.maxLength = 400;
      inp.dataset.cid = m.id;
      inp.placeholder = t('Hidden context only {name} sees…', { name: m.name });
      inp.value = prev[m.id] ?? '';
      wrap.append(inp);
      return wrap;
    }),
  );
}

function collectDirectorWhispers() {
  const out = {};
  const box = $('#dir-whispers');
  if (!box) return out;
  for (const inp of box.querySelectorAll('input[data-cid]')) {
    const v = inp.value.trim();
    if (v) out[inp.dataset.cid] = v;
  }
  return out;
}

async function runDirectorAction(turns) {
  const conv = ctx.conv();
  const room = conv?.group;
  if (!conv || !room) return;
  const cueEl = $('#dir-cue');
  const cue = cueEl?.value.trim() || '';
  const whispers = collectDirectorWhispers();
  const mindXray = Boolean($('#dir-xray')?.checked);
  if (cueEl) cueEl.value = '';
  for (const inp of document.querySelectorAll('#dir-whispers input[data-cid]')) inp.value = '';
  await ctx.runStream(`/groups/${encodeURIComponent(room.id)}/director/step`, { cue, turns, whispers, mindXray }, null);
}

async function runStudioAction() {
  const conv = ctx.conv();
  const room = conv?.group;
  const inp = $('#studio-goal');
  const goal = inp?.value.trim() || '';
  if (!conv || !room || !goal) return;
  inp.value = '';
  await ctx.runStream(`/groups/${encodeURIComponent(room.id)}/studio/run`, { goal }, null);
}

/** Opens the 1-on-1 Persona ("Speak As Anyone") modal for starting or editing a non-owner solo chat. */
export async function openSoloPersonaDialog(conv = null) {
  const dlg = $('#solo-persona-dialog');
  if (!dlg) return;
  const active = conv?.soloGuest ?? null;
  $('#sp-name').value = active?.guestName ?? '';
  $('#sp-context').value = active?.guestContext ?? '';
  $('#sp-person-id').value = active?.personId ? String(active.personId) : '';
  $('#sp-canon').checked = Boolean(active?.canon);
  $('#sp-live-alerts').checked = Boolean(active?.liveAlerts);
  $('#sp-xray').checked = active ? Boolean(active.mindXray) : true;
  $('#sp-mode').value = active ? 'edit' : 'new';
  $('#sp-status').textContent = '';

  const chips = $('#sp-people-chips');
  if (chips) {
    chips.replaceChildren();
    try {
      const data = await ctx.api('/people');
      const list = (data.people ?? data ?? []).slice(0, 12);
      for (const p of list) {
        const b = makeEl('button', 'ghost small', p.name);
        b.type = 'button';
        b.addEventListener('click', () => {
          $('#sp-name').value = p.name;
          $('#sp-context').value = p.relation || p.notes || '';
          $('#sp-person-id').value = String(p.id);
        });
        chips.append(b);
      }
    } catch { /* People list optional */ }
  }
  dlg.showModal();
  $('#sp-name').focus();
}

async function submitSoloPersona(asNewBranch = false) {
  const guestName = $('#sp-name').value.trim();
  if (!guestName) return void ($('#sp-status').textContent = t('Enter a name to speak as first.'));
  const payload = {
    guestName,
    guestContext: $('#sp-context').value.trim(),
    personId: $('#sp-person-id').value ? Number($('#sp-person-id').value) : null,
    canon: $('#sp-canon').checked,
    liveAlerts: $('#sp-live-alerts').checked,
    mindXray: $('#sp-xray').checked,
  };
  try {
    const conv = ctx.conv();
    if (asNewBranch && conv && conv.channel !== 'group') {
      const created = await ctx.api(`/conversations/${encodeURIComponent(conv.id)}/branch-scenario`, {
        method: 'POST',
        body: { ...payload, copyMessages: 6 },
      });
      $('#solo-persona-dialog').close();
      await ctx.loadConversations();
      await ctx.openConversation(created.id);
      return;
    }
    if ($('#sp-mode').value === 'edit' && conv && conv.channel !== 'group') {
      await ctx.api(`/conversations/${encodeURIComponent(conv.id)}/persona`, { method: 'PUT', body: payload });
      $('#solo-persona-dialog').close();
      await ctx.loadConversations();
      await ctx.openConversation(conv.id);
      return;
    }
    const created = await ctx.api('/conversations', { method: 'POST', body: { soloGuest: payload } });
    $('#solo-persona-dialog').close();
    await ctx.loadConversations();
    await ctx.openConversation(created.id);
  } catch (err) {
    $('#sp-status').textContent = err.message;
  }
}

// ---------- Glass House Community Pulse Modal ----------

export async function openCommunity(tab = 'pulse') {
  const dlg = $('#community-dialog');
  if (!dlg || ctx.isMember() || ctx.isDemo()) return;
  activeTab = tab;
  if (!dlg.open) dlg.showModal();
  paintTabBar();
  await renderActiveTab();
}

function paintTabBar() {
  for (const btn of document.querySelectorAll('#community-dialog .comm-tab')) {
    btn.setAttribute('aria-selected', String(btn.dataset.commTab === activeTab));
  }
}

async function renderActiveTab() {
  const body = $('#comm-body');
  if (!body) return;
  body.replaceChildren(makeEl('p', 'muted small', t('Loading…')));
  try {
    if (activeTab === 'pulse') await renderPulseTab(body);
    else if (activeTab === 'hangouts') await renderHangoutsTab(body);
    else if (activeTab === 'board') await renderBoardProjectsTab(body);
    else if (activeTab === 'council') await renderCouncilTab(body);
    else if (activeTab === 'mind') await renderMindTab(body);
    else if (activeTab === 'settings') await renderSettingsTab(body);
  } catch (err) {
    body.replaceChildren(makeEl('p', 'error', err.message));
  }
}

function renderRelationshipSvg(nodes, edges) {
  const wrap = makeEl('div', 'comm-graph-wrap');
  const svg = svgEl('svg', { class: 'comm-graph-svg', viewBox: '0 0 640 290', role: 'img', 'aria-label': t('Companion relationship web') });
  const pos = new Map();
  const cx = 320;
  const cy = 145;
  const owner = nodes.find((n) => n.kind === 'owner');
  if (owner) pos.set(owner.id, { x: cx, y: cy });
  const others = nodes.filter((n) => n.kind !== 'owner');
  others.forEach((n, i) => {
    const angle = (Math.PI * 2 * i) / Math.max(1, others.length) - Math.PI / 2;
    const rx = n.kind === 'companion' ? 195 : 265;
    const ry = n.kind === 'companion' ? 98 : 122;
    pos.set(n.id, { x: Math.round(cx + Math.cos(angle) * rx), y: Math.round(cy + Math.sin(angle) * ry) });
  });

  for (const e of edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;
    const strokeW = Math.max(1.2, Math.min(5, 1 + e.warmth * 3.5));
    const line = svgEl('line', {
      x1: a.x,
      y1: a.y,
      x2: b.x,
      y2: b.y,
      'stroke-width': strokeW.toFixed(1),
      class: e.friction >= 0.25 ? 'comm-edge-friction' : 'comm-edge-line',
    });
    const tip = svgEl('title');
    tip.textContent = `${e.fromName} -> ${e.toName}: ${e.impression || `${e.interactions} exchanges`}`;
    line.append(tip);
    svg.append(line);
  }

  for (const n of nodes) {
    const p = pos.get(n.id);
    if (!p) continue;
    const r = n.kind === 'owner' ? 22 : n.kind === 'companion' ? 20 : 14;
    const cls = n.kind === 'owner' ? 'comm-node-owner' : n.kind === 'companion' ? 'comm-node-companion' : 'comm-node-person';
    svg.append(svgEl('circle', { cx: p.x, cy: p.y, r, class: cls }));
    const label = svgEl('text', { x: p.x, y: p.y + r + 15, class: 'comm-node-label' });
    label.textContent = n.name;
    svg.append(label);
  }
  wrap.append(svg);
  return wrap;
}

async function renderPulseTab(body) {
  const pulse = await ctx.api('/community/pulse');
  const topGrid = makeEl('div', 'comm-grid');

  // Card 1: Relationship Web
  const webCard = makeEl('section', 'comm-card');
  webCard.append(makeEl('h3', '', t('Relationship Web')));
  webCard.append(renderRelationshipSvg(pulse.nodes ?? [], pulse.edges ?? []));
  const compRow = makeEl('div', 'comm-row');
  for (const n of (pulse.nodes ?? []).filter((x) => x.kind === 'companion')) {
    const btn = makeEl('button', 'ghost small', `${n.name} · ${n.topDrive || 'Steady'}`);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      selectedMindCompanion = n.id;
      activeTab = 'mind';
      paintTabBar();
      void renderActiveTab();
    });
    compRow.append(btn);
  }
  webCard.append(compRow);

  // Card 2: Status & Daily Budget Meter
  const budgetCard = makeEl('section', 'comm-card');
  const enabled = Boolean(pulse.settings?.enabled);
  const bHead = makeEl('div', 'comm-item-head');
  bHead.append(
    makeEl('h3', '', t('Community Pulse & Guardrails')),
    makeEl('span', enabled ? 'comm-pill comm-pill-strong' : 'comm-pill', enabled ? t('Autonomous Life: ON') : t('Autonomous Life: OFF')),
  );
  budgetCard.append(bHead);

  const b = pulse.budget ?? { tokens: 0, tokenCap: 50000, usd: 0, usdCap: 0.5, hangouts: 0, hangoutCap: 3 };
  const addMeter = (label, val, max) => {
    const row = makeEl('div', 'comm-budget-row');
    row.append(makeEl('span', 'muted', label));
    const pr = makeEl('progress');
    pr.value = Math.min(max || 1, val || 0);
    pr.max = max || 1;
    row.append(pr);
    budgetCard.append(row);
  };
  addMeter(t('Daily tokens: {a} / {b}', { a: b.tokens.toLocaleString(), b: b.tokenCap.toLocaleString() }), b.tokens, b.tokenCap);
  addMeter(t('Daily spend: ${a} / ${b}', { a: Number(b.usd).toFixed(3), b: Number(b.usdCap).toFixed(2) }), b.usd, b.usdCap || 1);
  addMeter(t('Hangouts today: {a} / {b}', { a: b.hangouts, b: b.hangoutCap }), b.hangouts, b.hangoutCap);

  const modelName = pulse.settings?.model?.model || t('Background route fallback');
  budgetCard.append(makeEl('p', 'muted small', t('Dedicated life model: {m}', { m: modelName })));

  const actRow = makeEl('div', 'comm-row');
  const runNow = makeEl('button', 'small', t('Run Hangout Now'));
  runNow.type = 'button';
  runNow.addEventListener('click', async () => {
    runNow.disabled = true;
    runNow.textContent = t('Running hangout…');
    try {
      const created = await ctx.api('/community/hangouts/run', { method: 'POST', body: {} });
      if (created?.hangout?.id) selectedHangoutId = created.hangout.id;
      activeTab = 'hangouts';
      paintTabBar();
      await renderActiveTab();
    } catch (err) {
      budgetCard.append(makeEl('p', 'error small', err.message));
      runNow.disabled = false;
      runNow.textContent = t('Run Hangout Now');
    }
  });
  const cfgBtn = makeEl('button', 'ghost small', t('Configure Model & Caps'));
  cfgBtn.type = 'button';
  cfgBtn.addEventListener('click', () => {
    activeTab = 'settings';
    paintTabBar();
    void renderActiveTab();
  });
  actRow.append(runNow, cfgBtn);
  budgetCard.append(actRow);

  topGrid.append(webCard, budgetCard);

  // Card 3: While You Were Away Digest (clickable cards that jump straight to full context!)
  const digestCard = makeEl('section', 'comm-card');
  digestCard.append(makeEl('h3', '', t('While You Were Away')));
  const ul = makeEl('ul', 'comm-list');
  const items = pulse.digest ?? [];
  if (!items.length) {
    ul.append(makeEl('li', 'muted small', t('Nothing logged yet. Turn on Autonomous Life in Guardrails or run a hangout or Blinded Council to watch your community come alive.')));
  } else {
    for (const d of items) {
      const li = makeEl('li', 'comm-item');
      const hd = makeEl('div', 'comm-item-head');
      const meta = makeEl('div', 'comm-row');
      meta.append(makeEl('span', 'comm-pill', d.kind), makeEl('span', 'muted small', formatShortTime(d.createdAt)));
      hd.append(makeEl('strong', '', d.title), meta);
      li.append(hd, makeEl('p', 'small comm-digest-summary', d.summary));

      const jumpRow = makeEl('div', 'comm-row');
      if ((d.kind === 'hangout' || d.kind === 'arrival') && d.refId) {
        const openBtn = makeEl('button', 'ghost small', t('Open full transcript'));
        openBtn.type = 'button';
        openBtn.addEventListener('click', () => {
          selectedHangoutId = Number(d.refId);
          activeTab = 'hangouts';
          paintTabBar();
          void renderActiveTab();
        });
        jumpRow.append(openBtn);
      } else if (d.kind === 'board' || d.kind === 'project') {
        const openBtn = makeEl('button', 'ghost small', t('Open Noticeboard & Projects'));
        openBtn.type = 'button';
        openBtn.addEventListener('click', () => {
          activeTab = 'board';
          paintTabBar();
          void renderActiveTab();
        });
        jumpRow.append(openBtn);
      } else if (d.kind === 'council') {
        const openBtn = makeEl('button', 'ghost small', t('Open Blinded Council'));
        openBtn.type = 'button';
        openBtn.addEventListener('click', () => {
          activeTab = 'council';
          paintTabBar();
          void renderActiveTab();
        });
        jumpRow.append(openBtn);
      } else if (d.kind === 'sleep' && d.refId) {
        const openBtn = makeEl('button', 'ghost small', t('Open Inner Mind'));
        openBtn.type = 'button';
        openBtn.addEventListener('click', () => {
          selectedMindCompanion = d.refId;
          activeTab = 'mind';
          paintTabBar();
          void renderActiveTab();
        });
        jumpRow.append(openBtn);
      }
      if (jumpRow.childElementCount) li.append(jumpRow);
      ul.append(li);
    }
  }
  digestCard.append(ul);
  body.replaceChildren(topGrid, digestCard);
}

async function renderHangoutsTab(body) {
  const data = await ctx.api('/community/hangouts');
  const hangouts = data.hangouts ?? [];
  if (!selectedHangoutId || !hangouts.some((h) => h.id === selectedHangoutId)) {
    selectedHangoutId = hangouts[0]?.id ?? null;
  }

  const topCard = makeEl('section', 'comm-card');
  const bar = makeEl('div', 'comm-hangout-compose');
  const topicInp = makeEl('input');
  topicInp.type = 'text';
  topicInp.maxLength = 200;
  topicInp.placeholder = t('Optional topic or scenario (e.g. Talk about Jake, Weekend ideas, Studio music)…');
  const spoilLbl = makeEl('label', 'row small');
  const spoilCb = makeEl('input');
  spoilCb.type = 'checkbox';
  spoilLbl.append(spoilCb, document.createTextNode(` ${t("Don't spoil me")}`));
  const goBtn = makeEl('button', 'small', t('Start Hangout Now'));
  goBtn.type = 'button';
  const statusP = makeEl('p', 'muted small');
  goBtn.addEventListener('click', async () => {
    goBtn.disabled = true;
    statusP.textContent = t('Companions are talking…');
    try {
      const created = await ctx.api('/community/hangouts/run', {
        method: 'POST',
        body: { topic: topicInp.value.trim() || undefined, dontSpoil: spoilCb.checked },
      });
      if (created?.hangout?.id) selectedHangoutId = created.hangout.id;
      await renderActiveTab();
    } catch (err) {
      statusP.textContent = err.message;
      goBtn.disabled = false;
    }
  });
  bar.append(topicInp, spoilLbl, goBtn);
  topCard.append(makeEl('h3', '', t('Between-Us Hangouts')), bar, statusP);

  if (!hangouts.length) {
    topCard.append(makeEl('p', 'muted small', t('No autonomous hangouts yet. Start one above to see the full conversation, private Mind X-Ray thoughts, and saved takeaways here.')));
    body.replaceChildren(topCard);
    return;
  }

  const split = makeEl('div', 'comm-hangout-split');
  const listEl = makeEl('ul', 'comm-hangout-list');
  const reader = makeEl('section', 'comm-reader');

  const renderReader = async (hangoutId, revealSpoiler = false) => {
    reader.replaceChildren(makeEl('div', 'comm-reader-scroll', t('Loading full hangout transcript…')));
    let det;
    try {
      det = await ctx.api(`/community/hangouts/${hangoutId}${revealSpoiler ? '?reveal=1' : ''}`);
    } catch (err) {
      reader.replaceChildren(makeEl('div', 'comm-reader-scroll', err.message));
      return;
    }
    const h = det.hangout;
    const msgs = det.messages ?? [];
    const who = (h.members ?? []).map((m) => m.name).join(', ');

    const head = makeEl('div', 'comm-reader-head');
    const titleRow = makeEl('div', 'comm-item-head');
    titleRow.append(
      makeEl('h3', 'comm-reader-title', h.title),
      makeEl('span', 'comm-pill comm-pill-strong', t('{n} turns · {tok} tok · ${usd}', { n: h.messageCount ?? msgs.length, tok: (h.tokensUsed ?? 0).toLocaleString(), usd: Number(h.usdUsed ?? 0).toFixed(3) })),
    );
    const metaRow = makeEl('div', 'comm-row');
    metaRow.append(
      makeEl('span', 'comm-pill', who),
      makeEl('span', 'muted small', formatShortTime(h.createdAt)),
    );

    const actions = makeEl('div', 'comm-row');
    const xrayBtn = makeEl('button', 'ghost small', showAllXray ? t('Collapse Mind X-Ray') : t('Show all Mind X-Ray'));
    xrayBtn.type = 'button';
    const copyBtn = makeEl('button', 'ghost small', t('Copy transcript'));
    copyBtn.type = 'button';
    const contBtn = makeEl('button', 'small', t('Continue (+4 turns)'));
    contBtn.type = 'button';
    const readerStatus = makeEl('span', 'muted small');
    actions.append(xrayBtn, copyBtn, contBtn, readerStatus);
    head.append(titleRow, metaRow, actions);

    const scroll = makeEl('div', 'comm-reader-scroll');

    if (det.spoilerShielded) {
      const shield = makeEl('div', 'comm-callout');
      shield.append(makeEl('p', 'small', t('This hangout is spoiler-shielded so your companions can plan a surprise.')));
      const peekBtn = makeEl('button', 'ghost small', t('Reveal full transcript (spoilers)'));
      peekBtn.type = 'button';
      peekBtn.addEventListener('click', () => void renderReader(hangoutId, true));
      shield.append(peekBtn);
      scroll.append(shield);
      xrayBtn.disabled = true;
      copyBtn.disabled = true;
    } else {
      if (!msgs.length) {
        scroll.append(makeEl('p', 'muted small', t('No messages recorded in this hangout.')));
      }
      for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i];
        const card = makeEl('article', 'comm-turn-card');
        const tHead = makeEl('div', 'comm-turn-head');
        tHead.append(
          makeEl('strong', 'small', m.speakerName),
          makeEl('span', 'comm-turn-num', t('Turn {n} · {time}', { n: i + 1, time: formatShortTime(m.createdAt) })),
        );
        card.append(tHead);
        if (m.innerThought) {
          attachInnerThought(card, m.innerThought);
          const detEl = card.querySelector('.mind-xray-bubble');
          if (detEl && showAllXray) detEl.open = true;
        }
        card.append(makeEl('p', 'comm-turn-text', m.content));
        scroll.append(card);
      }

      // Full Outcomes & Evolution Context Footer
      const outcomes = makeEl('div', 'comm-outcomes');
      outcomes.append(
        makeEl('h4', '', t('Context & Outcomes Saved')),
        makeEl('p', 'muted small', t('Saved to episodic memory, Living Story Arcs, Inner Mind, and Relationship Graphs for: {who}.', { who })),
      );
      if ((det.boardItems ?? []).length) {
        for (const bi of det.boardItems) {
          const item = makeEl('div', 'comm-callout');
          item.append(makeEl('strong', 'small', t('Noticeboard ({kind}): {title}', { kind: bi.kind, title: bi.title })), makeEl('p', 'small', bi.body));
          outcomes.append(item);
        }
      }
      if ((det.projects ?? []).length) {
        for (const pr of det.projects) {
          const item = makeEl('div', 'comm-callout');
          item.append(makeEl('strong', 'small', t('Sandbox Project: {title}', { title: pr.title })), makeEl('p', 'small', pr.description));
          outcomes.append(item);
        }
      }
      scroll.append(outcomes);
    }

    xrayBtn.addEventListener('click', () => {
      showAllXray = !showAllXray;
      xrayBtn.textContent = showAllXray ? t('Collapse Mind X-Ray') : t('Show all Mind X-Ray');
      for (const dEl of scroll.querySelectorAll('.mind-xray-bubble')) dEl.open = showAllXray;
    });

    copyBtn.addEventListener('click', async () => {
      const lines = [
        `${h.title} (${who})`,
        '',
        ...msgs.map((m, idx) => [
          `#${idx + 1} ${m.speakerName}:`,
          ...(m.innerThought ? [`  [Mind X-Ray] ${m.innerThought}`] : []),
          `  ${m.content}`,
        ].join('\n')),
      ].join('\n');
      try {
        await navigator.clipboard.writeText(lines);
        readerStatus.textContent = t('Copied full transcript.');
      } catch {
        readerStatus.textContent = t('Could not copy automatically.');
      }
    });

    contBtn.addEventListener('click', async () => {
      contBtn.disabled = true;
      readerStatus.textContent = t('Continuing hangout…');
      try {
        await ctx.api(`/community/hangouts/${hangoutId}/continue`, { method: 'POST', body: { turns: 4 } });
        selectedHangoutId = hangoutId;
        await renderActiveTab();
      } catch (err) {
        readerStatus.textContent = err.message;
        contBtn.disabled = false;
      }
    });

    reader.replaceChildren(head, scroll);
  };

  const paintSelection = () => {
    for (const btn of listEl.querySelectorAll('.comm-hangout-card')) {
      btn.setAttribute('aria-current', Number(btn.dataset.hid) === selectedHangoutId ? 'true' : 'false');
    }
  };

  for (const h of hangouts) {
    const li = makeEl('li');
    const cardBtn = makeEl('button', 'comm-hangout-card');
    cardBtn.type = 'button';
    cardBtn.dataset.hid = String(h.id);
    cardBtn.setAttribute('aria-current', h.id === selectedHangoutId ? 'true' : 'false');
    const who = (h.members ?? []).map((m) => m.name).join(', ');
    cardBtn.append(
      makeEl('span', 'comm-hangout-card-title', h.title),
      makeEl('span', 'muted small', who),
      makeEl('span', 'muted small', t('{n} turns · {time}', { n: h.messageCount ?? 0, time: formatShortTime(h.createdAt) })),
    );
    cardBtn.addEventListener('click', () => {
      selectedHangoutId = h.id;
      paintSelection();
      void renderReader(h.id, false);
    });
    li.append(cardBtn);
    listEl.append(li);
  }

  split.append(listEl, reader);
  body.replaceChildren(topCard, split);
  if (selectedHangoutId) void renderReader(selectedHangoutId, false);
}

async function renderBoardProjectsTab(body) {
  const [boardData, projData] = await Promise.all([ctx.api('/community/board'), ctx.api('/community/projects')]);
  const grid = makeEl('div', 'comm-grid');

  // House Noticeboard
  const bCard = makeEl('section', 'comm-card');
  bCard.append(makeEl('h3', '', t('House Noticeboard')));
  const bForm = makeEl('div', 'comm-row');
  const titleInp = makeEl('input');
  titleInp.placeholder = t('Note or poll title');
  const bodyInp = makeEl('input');
  bodyInp.placeholder = t('Details for the companions…');
  const kindSel = makeEl('select');
  for (const k of ['note', 'poll', 'plan', 'decision']) kindSel.append(Object.assign(document.createElement('option'), { value: k, textContent: k }));
  const postBtn = makeEl('button', 'small', t('Post'));
  postBtn.type = 'button';
  postBtn.addEventListener('click', async () => {
    if (!titleInp.value.trim() || !bodyInp.value.trim()) return;
    await ctx.api('/community/board', { method: 'POST', body: { title: titleInp.value.trim(), body: bodyInp.value.trim(), kind: kindSel.value } });
    await renderActiveTab();
  });
  bForm.append(kindSel, titleInp, bodyInp, postBtn);
  bCard.append(bForm);

  const bList = makeEl('ul', 'comm-list');
  for (const it of boardData.items ?? []) {
    const li = makeEl('li', 'comm-item');
    const hd = makeEl('div', 'comm-item-head');
    hd.append(makeEl('strong', '', `${it.title}`), makeEl('span', 'comm-pill', `${it.kind} · ${it.authorName}`));
    li.append(hd, makeEl('p', 'small', it.body));
    const votes = Object.entries(it.votes ?? {});
    if (votes.length) li.append(makeEl('p', 'muted small', votes.map(([k, v]) => `${k}: ${v}`).join(' · ')));
    const acts = makeEl('div', 'comm-row');
    const up = makeEl('button', 'ghost small', t('Vote Yes'));
    up.type = 'button';
    up.addEventListener('click', async () => {
      await ctx.api(`/community/board/${it.id}/vote`, { method: 'POST', body: { vote: 'Yes' } });
      await renderActiveTab();
    });
    const del = makeEl('button', 'ghost small', t('Remove'));
    del.type = 'button';
    del.addEventListener('click', async () => {
      await ctx.api(`/community/board/${it.id}`, { method: 'DELETE' });
      await renderActiveTab();
    });
    acts.append(up, del);
    li.append(acts);
    bList.append(li);
  }
  bCard.append(bList);

  // Sandbox Side Projects
  const pCard = makeEl('section', 'comm-card');
  pCard.append(makeEl('h3', '', t('Autonomous Sandbox Projects')), makeEl('p', 'muted small', t('Isolated inside community-projects/ — never touches your real code workspaces.')));
  const pList = makeEl('ul', 'comm-list');
  const projects = projData.projects ?? [];
  if (!projects.length) pList.append(makeEl('li', 'muted small', t('No sandbox side projects yet. Enable Sandbox Side Projects in Guardrails to let companions create prototypes or stories on their own.')));
  for (const pr of projects) {
    const li = makeEl('li', 'comm-item');
    const hd = makeEl('div', 'comm-item-head');
    hd.append(makeEl('strong', '', pr.title), makeEl('span', 'comm-pill', (pr.authors ?? []).join(', ')));
    li.append(hd, makeEl('p', 'small', pr.description));
    const openBtn = makeEl('button', 'ghost small', t('Inspect files'));
    openBtn.type = 'button';
    const filesBox = makeEl('div', 'comm-council-box');
    filesBox.hidden = true;
    openBtn.addEventListener('click', async () => {
      if (!filesBox.hidden) return void (filesBox.hidden = true);
      const fd = await ctx.api(`/community/projects/${encodeURIComponent(pr.slug)}/files`);
      filesBox.replaceChildren(
        ...(fd.files ?? []).map((f) => {
          const wrap = makeEl('div');
          wrap.append(makeEl('strong', 'small', `${f.name} (${f.bytes} B)`), makeEl('pre', 'comm-file-pre', f.preview));
          return wrap;
        }),
      );
      filesBox.hidden = false;
    });
    li.append(openBtn, filesBox);
    pList.append(li);
  }
  pCard.append(pList);

  grid.append(bCard, pCard);
  body.replaceChildren(grid);
}

async function renderCouncilTab(body) {
  const hist = await ctx.api('/community/councils');
  const launch = makeEl('section', 'comm-card');
  launch.append(makeEl('h3', '', t('The Blinded Council (Anti-Groupthink)')), makeEl('p', 'muted small', t('Stage 1 gathers every companion’s independent stance blind, Stage 2 debates blind spots, and Stage 3 delivers Consensus + Minority Dissent.')));
  const qInp = makeEl('textarea');
  qInp.rows = 2;
  qInp.placeholder = t('Pose a tough architecture, business, or creative decision for your companions…');
  const row = makeEl('div', 'comm-row');
  const roundsSel = makeEl('select');
  roundsSel.append(
    Object.assign(document.createElement('option'), { value: '1', textContent: t('1 debate round') }),
    Object.assign(document.createElement('option'), { value: '2', textContent: t('2 debate rounds') }),
  );
  const goBtn = makeEl('button', 'small', t('Convene Blinded Council'));
  goBtn.type = 'button';
  const liveBox = makeEl('div', 'comm-council-box');
  row.append(roundsSel, goBtn);
  launch.append(qInp, row, liveBox);

  goBtn.addEventListener('click', async () => {
    const question = qInp.value.trim();
    if (!question) return;
    goBtn.disabled = true;
    liveBox.replaceChildren(makeEl('p', 'muted small', t('Convening Council…')));
    try {
      const resp = await fetch('/api/community/council', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question, rounds: Number(roundsSel.value) || 1 }),
      });
      if (!resp.ok) throw new Error((await resp.json().catch(() => ({}))).error || `HTTP ${resp.status}`);
      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (const frame of buf.split('\n\n').slice(0, -1)) {
          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
          if (!dataLine) continue;
          const ev = JSON.parse(dataLine.slice(6));
          if (ev.type === 'council_stage') liveBox.append(makeEl('strong', 'small', ev.label));
          else if (ev.type === 'council_position') {
            const p = ev.position;
            const c = makeEl('div', 'comm-item');
            c.append(makeEl('strong', 'small', `${p.name} (${p.confidence}) — Blinded`), makeEl('p', 'small', p.stance), makeEl('p', 'muted small', `${t('Risk')}: ${p.topRisk}`));
            liveBox.append(c);
          } else if (ev.type === 'council_debate') {
            const d = ev.entry;
            const c = makeEl('div', 'comm-item');
            c.append(makeEl('strong', 'small', `${d.name}${d.shifted ? ` · ${t('Shifted stance')}` : ''}`), makeEl('p', 'small', d.response));
            liveBox.append(c);
          } else if (ev.type === 'council_verdict') {
            liveBox.append(renderVerdictCard(ev.result));
          }
        }
        buf = buf.slice(buf.lastIndexOf('\n\n') + 2);
      }
      qInp.value = '';
    } catch (err) {
      liveBox.append(makeEl('p', 'error small', err.message));
    } finally {
      goBtn.disabled = false;
    }
  });

  const archive = makeEl('section', 'comm-card');
  archive.append(makeEl('h3', '', t('Past Council Verdicts')));
  const ul = makeEl('ul', 'comm-list');
  for (const rec of hist.councils ?? []) {
    const li = makeEl('li', 'comm-item');
    li.append(makeEl('strong', '', rec.question), renderVerdictCard(rec.result));
    ul.append(li);
  }
  if (!(hist.councils ?? []).length) ul.append(makeEl('li', 'muted small', t('No councils run yet.')));
  archive.append(ul);
  body.replaceChildren(launch, archive);
}

function renderVerdictCard(res) {
  const box = makeEl('div', 'comm-council-box');
  box.append(makeEl('p', 'small', `${t('Consensus')}: ${res.consensus || ''}`));
  for (const d of res.dissent ?? []) {
    box.append(makeEl('p', 'small comm-dissent', `${t('Minority Dissent')}: ${d}`));
  }
  for (const sh of res.shifts ?? []) {
    box.append(makeEl('p', 'muted small', `${sh.name} ${t('shifted from')} "${sh.from}" -> "${sh.to}"`));
  }
  return box;
}

async function renderMindTab(body) {
  const comps = ctx.companions();
  if (!selectedMindCompanion || !comps.some((c) => c.id === selectedMindCompanion)) {
    selectedMindCompanion = comps[0]?.id ?? 'main';
  }
  const data = await ctx.api(`/community/mind/${encodeURIComponent(selectedMindCompanion)}`);

  const pickBar = makeEl('div', 'comm-row');
  for (const c of comps) {
    const b = makeEl('button', c.id === selectedMindCompanion ? 'small' : 'ghost small', c.name);
    b.type = 'button';
    b.addEventListener('click', () => {
      selectedMindCompanion = c.id;
      void renderActiveTab();
    });
    pickBar.append(b);
  }
  const sleepBtn = makeEl('button', 'ghost small', t('Run Sleep Consolidation'));
  sleepBtn.type = 'button';
  sleepBtn.addEventListener('click', async () => {
    sleepBtn.disabled = true;
    await ctx.api(`/community/mind/${encodeURIComponent(selectedMindCompanion)}/sleep`, { method: 'POST', body: {} });
    await renderActiveTab();
  });
  const snapBtn = makeEl('button', 'ghost small', t('Save Evolution Snapshot'));
  snapBtn.type = 'button';
  snapBtn.addEventListener('click', async () => {
    await ctx.api(`/community/mind/${encodeURIComponent(selectedMindCompanion)}/snapshots`, { method: 'POST', body: {} });
    await renderActiveTab();
  });
  pickBar.append(sleepBtn, snapBtn);

  const grid = makeEl('div', 'comm-grid');

  // Drives & Thoughts
  const mindCard = makeEl('section', 'comm-card');
  mindCard.append(makeEl('h3', '', t('{name}’s Drives & Quiet Mind', { name: data.companion.name })));
  for (const [k, label] of [['curiosity', 'Curiosity'], ['connection', 'Connection'], ['creative', 'Creative urge'], ['pride', 'Accomplishment'], ['autonomy', 'Autonomy']]) {
    const row = makeEl('div', 'comm-drive-row');
    row.append(makeEl('span', 'muted small', t(label)));
    const pr = makeEl('progress');
    pr.max = 100;
    pr.value = Math.round((data.drives?.[k] ?? 0.5) * 100);
    row.append(pr);
    mindCard.append(row);
  }
  mindCard.append(makeEl('h4', '', t('Recent Inner Thoughts & Mind X-Ray')));
  const thUl = makeEl('ul', 'comm-list');
  for (const th of (data.thoughts ?? []).slice(0, 8)) {
    const li = makeEl('li', 'comm-item');
    li.append(makeEl('span', 'comm-pill', th.kind), makeEl('p', 'small', th.text));
    thUl.append(li);
  }
  if (!(data.thoughts ?? []).length) thUl.append(makeEl('li', 'muted small', t('No recorded inner thoughts yet.')));
  mindCard.append(thUl);

  // Stances & Secrets & Snapshots
  const rightCard = makeEl('section', 'comm-card');
  rightCard.append(makeEl('h3', '', t('Evolving Stances & Opinions')));
  const stForm = makeEl('div', 'comm-row');
  const stTopic = makeEl('input');
  stTopic.placeholder = t('Topic');
  const stText = makeEl('input');
  stText.placeholder = t('Her honest stance…');
  const stAdd = makeEl('button', 'small', t('Add'));
  stAdd.type = 'button';
  stAdd.addEventListener('click', async () => {
    if (!stTopic.value.trim() || !stText.value.trim()) return;
    await ctx.api(`/community/mind/${encodeURIComponent(selectedMindCompanion)}/stances`, { method: 'POST', body: { topic: stTopic.value.trim(), stance: stText.value.trim() } });
    await renderActiveTab();
  });
  stForm.append(stTopic, stText, stAdd);
  rightCard.append(stForm);

  const stUl = makeEl('ul', 'comm-list');
  for (const st of data.stances ?? []) {
    const li = makeEl('li', 'comm-item');
    const hd = makeEl('div', 'comm-item-head');
    hd.append(makeEl('strong', 'small', st.topic), makeEl('span', 'comm-pill', `${st.history.length} rev`));
    li.append(hd, makeEl('p', 'small', st.stance));
    stUl.append(li);
  }
  rightCard.append(stUl);

  rightCard.append(makeEl('h4', '', t('Active Confidences / Secrets')));
  const secUl = makeEl('ul', 'comm-list');
  for (const sec of data.secrets ?? []) {
    const li = makeEl('li', 'comm-item');
    li.append(makeEl('strong', 'small', sec.topic), makeEl('p', 'muted small', `${t('Keep from')}: ${(sec.keepFrom ?? []).join(', ')}${sec.revealedAt ? ` · ${t('Revealed')}` : ''}`));
    secUl.append(li);
  }
  if (!(data.secrets ?? []).length) secUl.append(makeEl('li', 'muted small', t('No active secrets.')));
  rightCard.append(secUl);

  rightCard.append(makeEl('h4', '', t('Personality Evolution Snapshots')));
  const snUl = makeEl('ul', 'comm-list');
  for (const sn of data.snapshots ?? []) {
    const li = makeEl('li', 'comm-item');
    const hd = makeEl('div', 'comm-item-head');
    const rest = makeEl('button', 'ghost small', t('Restore traits'));
    rest.type = 'button';
    rest.addEventListener('click', async () => {
      await ctx.api(`/community/mind/${encodeURIComponent(selectedMindCompanion)}/snapshots/${sn.id}/restore`, { method: 'POST', body: {} });
      await renderActiveTab();
    });
    hd.append(makeEl('strong', 'small', sn.label), rest);
    li.append(hd);
    snUl.append(li);
  }
  if (!(data.snapshots ?? []).length) snUl.append(makeEl('li', 'muted small', t('No snapshots saved yet.')));
  rightCard.append(snUl);

  grid.append(mindCard, rightCard);
  body.replaceChildren(pickBar, grid);
}

const CUSTOM_MODEL_SENTINEL = '__custom__';

async function renderSettingsTab(body) {
  const data = await ctx.api('/community/settings');
  const s = data.settings;
  const providers = data.providers ?? [];
  const stack = makeEl('div', 'comm-settings-stack');

  const checkRow = (label, checked, tip) => {
    const lbl = makeEl('label', 'row');
    const cb = makeEl('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(checked);
    const tipBtn = makeEl('button', 'tip', '?');
    tipBtn.type = 'button';
    tipBtn.dataset.tip = tip;
    lbl.append(cb, document.createTextNode(` ${label} `), tipBtn);
    return { lbl, cb };
  };

  // ---- Card 1: Master Switch & Dedicated Model Picker ----
  const modelCard = makeEl('section', 'comm-card');
  const mHead = makeEl('div', 'comm-item-head');
  const enabledPill = makeEl('span', s.enabled ? 'comm-pill comm-pill-strong' : 'comm-pill', s.enabled ? t('Autonomous Life: ON') : t('Autonomous Life: OFF'));
  mHead.append(makeEl('h3', '', t('Autonomous Living Community & Dedicated Model')), enabledPill);
  modelCard.append(
    mHead,
    makeEl('p', 'muted small', t('Off by default. Point autonomous companion life at a local Ollama, Basalt, or low-cost model and cap daily tokens and dollars so it never surprises your bill.')),
  );

  const en = checkRow(t('Enable autonomous companion-to-companion life'), s.enabled, t('Lets opted-in companions have short periodic hangouts, post to the House Noticeboard, and evolve relationships while you are away.'));
  en.cb.addEventListener('change', () => {
    enabledPill.className = en.cb.checked ? 'comm-pill comm-pill-strong' : 'comm-pill';
    enabledPill.textContent = en.cb.checked ? t('Autonomous Life: ON') : t('Autonomous Life: OFF');
  });

  const modelGrid = makeEl('div', 'comm-model-grid');

  // Provider select
  const pWrap = makeEl('label', 'comm-field');
  pWrap.append(makeEl('span', 'small', t('Dedicated Community Life provider')));
  const provSel = makeEl('select');
  provSel.append(Object.assign(document.createElement('option'), { value: '', textContent: t('Follow background model route') }));
  for (const p of providers) {
    provSel.append(Object.assign(document.createElement('option'), { value: p.id, textContent: `${p.label}${p.local ? ' (local)' : ''}` }));
  }
  provSel.value = s.model?.providerId ?? '';
  pWrap.append(provSel);

  // Live Model select + Refresh + optional custom model ID input
  const mWrap = makeEl('div', 'comm-field');
  mWrap.append(makeEl('span', 'small', t('Dedicated Community Life model')));
  const pickRow = makeEl('div', 'comm-model-pick-row');
  const modelSel = makeEl('select');
  modelSel.setAttribute('aria-label', t('Dedicated Community Life model'));
  const refreshBtn = makeEl('button', 'ghost small', t('Refresh'));
  refreshBtn.type = 'button';
  refreshBtn.title = t('Fetch the live list of available models from this provider');
  pickRow.append(modelSel, refreshBtn);

  const customInp = makeEl('input');
  customInp.type = 'text';
  customInp.placeholder = t('Enter custom model ID (e.g. qwen4, llama3.2)…');
  customInp.hidden = true;
  customInp.setAttribute('aria-label', t('Custom model ID'));
  const modelHint = makeEl('p', 'muted small');
  mWrap.append(pickRow, customInp, modelHint);

  const selectedModelValue = () => {
    if (!provSel.value) return '';
    if (modelSel.value === CUSTOM_MODEL_SENTINEL) return customInp.value.trim();
    return modelSel.value.trim();
  };

  const syncCustomInputVisibility = () => {
    const isCustom = Boolean(provSel.value) && modelSel.value === CUSTOM_MODEL_SENTINEL;
    customInp.hidden = !isCustom;
  };

  const populateModels = (models, desiredModel, note) => {
    modelSel.replaceChildren();
    if (!provSel.value) {
      modelSel.disabled = true;
      refreshBtn.disabled = true;
      modelSel.append(Object.assign(document.createElement('option'), { value: '', textContent: t('Uses background route automatically') }));
      customInp.hidden = true;
      const fb = data.resolvedFallback;
      modelHint.textContent = fb
        ? t('Background route currently uses {p} · {m}.', { p: fb.providerLabel, m: fb.model })
        : t('Uses your default Background model route from Settings → Models.');
      return;
    }
    modelSel.disabled = false;
    refreshBtn.disabled = false;
    const unique = [...new Set((models ?? []).map((x) => String(x).trim()).filter(Boolean))];
    for (const id of unique) {
      modelSel.append(Object.assign(document.createElement('option'), { value: id, textContent: id }));
    }
    modelSel.append(Object.assign(document.createElement('option'), { value: CUSTOM_MODEL_SENTINEL, textContent: t('Custom model ID…') }));

    const p = providers.find((x) => x.id === provSel.value);
    const target = (desiredModel || '').trim();
    if (target && unique.includes(target)) {
      modelSel.value = target;
      customInp.value = '';
    } else if (target) {
      modelSel.value = CUSTOM_MODEL_SENTINEL;
      customInp.value = target;
    } else if (p?.defaultModel && unique.includes(p.defaultModel)) {
      modelSel.value = p.defaultModel;
      customInp.value = '';
    } else if (unique.length) {
      modelSel.value = unique[0];
      customInp.value = '';
    } else {
      modelSel.value = CUSTOM_MODEL_SENTINEL;
      customInp.value = p?.defaultModel ?? '';
    }
    syncCustomInputVisibility();
    modelHint.textContent = note || (unique.length
      ? t('{n} models available from {p}.', { n: unique.length, p: p?.label || provSel.value })
      : t('Could not list models automatically — type a custom model ID or click Refresh.'));
  };

  let loadSeq = 0;
  const loadProviderModels = async (fresh, desiredModel) => {
    const pid = provSel.value;
    const seq = ++loadSeq;
    if (!pid) {
      populateModels([], '', '');
      return;
    }
    const p = providers.find((x) => x.id === pid);
    if (!fresh && Array.isArray(p?.cachedModels) && p.cachedModels.length) {
      populateModels(p.cachedModels, desiredModel, '');
    } else {
      modelSel.disabled = true;
      refreshBtn.disabled = true;
      modelHint.textContent = t('Loading models from {p}…', { p: p?.label || pid });
    }
    try {
      const path = fresh ? `/providers/${encodeURIComponent(pid)}/models/refresh` : `/providers/${encodeURIComponent(pid)}/models`;
      const res = await ctx.api(path, { method: fresh ? 'POST' : 'GET' });
      if (seq !== loadSeq) return;
      const list = Array.isArray(res?.models) ? res.models : Array.isArray(res?.entries) ? res.entries.map((e) => e.id) : [];
      if (p) p.cachedModels = list;
      populateModels(list, desiredModel ?? selectedModelValue(), '');
    } catch (err) {
      if (seq !== loadSeq) return;
      const cached = Array.isArray(p?.cachedModels) ? p.cachedModels : [];
      populateModels(cached, desiredModel ?? selectedModelValue(), t('Could not reach {p} ({msg}) — you can still enter a custom model ID.', { p: p?.label || pid, msg: err.message }));
    }
  };

  provSel.addEventListener('change', () => {
    const p = providers.find((x) => x.id === provSel.value);
    void loadProviderModels(false, p?.defaultModel ?? '');
  });
  modelSel.addEventListener('change', syncCustomInputVisibility);
  refreshBtn.addEventListener('click', () => void loadProviderModels(true, selectedModelValue()));

  modelGrid.append(pWrap, mWrap);

  // One-click Test Model bar
  const testRow = makeEl('div', 'comm-row');
  const testBtn = makeEl('button', 'ghost small', t('Test model'));
  testBtn.type = 'button';
  const testStatus = makeEl('span', 'muted small');
  testBtn.addEventListener('click', async () => {
    const pid = provSel.value;
    const mid = selectedModelValue();
    if (pid && !mid) {
      testStatus.className = 'small comm-status-err';
      testStatus.textContent = t('Pick or enter a model before testing.');
      return;
    }
    testBtn.disabled = true;
    testStatus.className = 'muted small';
    testStatus.textContent = t('Testing model connection…');
    try {
      const res = await ctx.api('/community/settings/test-model', {
        method: 'POST',
        body: { providerId: pid || undefined, model: mid || undefined },
      });
      if (res.ok) {
        testStatus.className = 'small comm-status-ok';
        testStatus.textContent = t('Ready · {p} / {m} replied in {ms} ms.', { p: res.providerLabel, m: res.model, ms: res.latencyMs });
      } else {
        testStatus.className = 'small comm-status-err';
        testStatus.textContent = t('Failed · {msg}', { msg: res.error || t('Unknown model error') });
      }
    } catch (err) {
      testStatus.className = 'small comm-status-err';
      testStatus.textContent = /503/.test(String(err.message))
        ? t('Server is restarting — please try again in a moment.')
        : err.message;
    } finally {
      testBtn.disabled = false;
    }
  });
  testRow.append(testBtn, testStatus);

  modelCard.append(en.lbl, modelGrid, testRow);
  void loadProviderModels(false, s.model?.model ?? '');

  // ---- Card 2: Daily Cost & Cadence Guardrails ----
  const capsCard = makeEl('section', 'comm-card');
  const capsHead = makeEl('div', 'comm-item-head');
  const b = data.budget;
  capsHead.append(
    makeEl('h3', '', t('Daily Cost & Pace Guardrails')),
    ...(b ? [makeEl('span', 'comm-pill', t('Today: {tok} tok · ${usd} · {h} hangouts', { tok: b.tokens.toLocaleString(), usd: Number(b.usd).toFixed(3), h: b.hangouts }))] : []),
  );
  capsCard.append(capsHead);

  const numField = (label, val, step, min, max) => {
    const w = makeEl('label', 'comm-field');
    w.append(makeEl('span', 'small', label));
    const inp = makeEl('input');
    inp.type = 'number';
    inp.value = String(val);
    inp.step = String(step);
    inp.min = String(min);
    inp.max = String(max);
    w.append(inp);
    return { w, inp };
  };

  const capsGrid = makeEl('div', 'comm-form-grid');
  const tokF = numField(t('Daily token cap'), s.dailyTokenCap, 1000, 2000, 2000000);
  const usdF = numField(t('Daily USD cap ($)'), s.dailyUsdCap, 0.05, 0, 100);
  const maxHF = numField(t('Max hangouts per day'), s.maxHangoutsPerDay, 1, 1, 24);
  const maxTF = numField(t('Max turns per hangout'), s.maxTurnsPerHangout, 1, 2, 10);
  const cadF = numField(t('Cadence (minutes between hangouts)'), s.cadenceMinutes, 15, 30, 1440);
  capsGrid.append(tokF.w, usdF.w, maxHF.w, maxTF.w, cadF.w);
  capsCard.append(capsGrid);

  // ---- Card 3: Privacy & Behavior Guardrails ----
  const privCard = makeEl('section', 'comm-card');
  privCard.append(makeEl('h3', '', t('Privacy & Behavior Guardrails')));
  const quiet = checkRow(t('Respect my quiet hours & Do Not Disturb'), s.respectQuietHours, t('Pauses autonomous hangouts during your sleep hours and Do Not Disturb windows.'));
  const gossip = checkRow(t('Allow organic updates between companions'), s.allowOrganicGossip, t('Companions may casually mention non-private updates from your day to each other; private chats, sandbox chats, work walls, and secrets are never shared.'));
  const proj = checkRow(t('Allow autonomous sandbox side projects'), s.allowSandboxProjects, t('Lets companions write small creative drafts or prototypes inside an isolated community-projects folder without touching your real workspaces.'));
  const webCur = checkRow(t('Allow autonomous curiosity web searches'), s.allowWebCuriosity, t('Lets companions follow up on open curiosities with read-only web searches during idle ticks.'));
  const sleep = checkRow(t('Run nightly sleep / dream consolidation'), s.sleepConsolidation, t('Once per night during quiet hours, each opted-in companion reflects on the day, updates stances, and saves monthly evolution snapshots.'));
  privCard.append(quiet.lbl, gossip.lbl, proj.lbl, webCur.lbl, sleep.lbl);
  if (data.strictAgents) {
    privCard.append(makeEl('p', 'comm-callout', t('Strict agent isolation is enabled on this server: companions can talk in shared hangouts, while private stores, files, and cross-chat organic updates remain strictly separated.')));
  }

  // ---- Card 4: Participating Companions & Save ----
  const partCard = makeEl('section', 'comm-card');
  partCard.append(makeEl('h3', '', t('Participating companions')));
  const partWrap = makeEl('div', 'comm-row');
  const optMap = {};
  for (const c of data.companions ?? []) {
    const lbl = makeEl('label', 'row small');
    const cb = makeEl('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(c.optedIn);
    cb.disabled = !c.companionOn;
    optMap[c.id] = cb;
    lbl.append(cb, document.createTextNode(` ${c.name}${c.companionOn ? '' : ` (${t('companion mode off')})`}`));
    partWrap.append(lbl);
  }
  partCard.append(partWrap);

  const saveBar = makeEl('div', 'comm-save-bar');
  const saveBtn = makeEl('button', 'small', t('Save Community Settings'));
  saveBtn.type = 'button';
  const statusP = makeEl('span', 'muted small');
  saveBtn.addEventListener('click', async () => {
    const pid = provSel.value;
    const mid = selectedModelValue();
    if (pid && !mid) {
      statusP.className = 'small comm-status-err';
      statusP.textContent = t('Pick a model for the selected provider, or switch to Follow background model route.');
      return;
    }
    saveBtn.disabled = true;
    statusP.className = 'muted small';
    statusP.textContent = t('Saving…');
    const optIn = {};
    for (const [cid, cb] of Object.entries(optMap)) optIn[cid] = cb.checked;
    try {
      await ctx.api('/community/settings', {
        method: 'PUT',
        body: {
          settings: {
            enabled: en.cb.checked,
            model: pid && mid ? { providerId: pid, model: mid } : null,
            dailyTokenCap: Number(tokF.inp.value),
            dailyUsdCap: Number(usdF.inp.value),
            maxHangoutsPerDay: Number(maxHF.inp.value),
            maxTurnsPerHangout: Number(maxTF.inp.value),
            cadenceMinutes: Number(cadF.inp.value),
            respectQuietHours: quiet.cb.checked,
            allowOrganicGossip: gossip.cb.checked,
            allowSandboxProjects: proj.cb.checked,
            allowWebCuriosity: webCur.cb.checked,
            sleepConsolidation: sleep.cb.checked,
          },
          optIn,
        },
      });
      statusP.className = 'small comm-status-ok';
      statusP.textContent = t('Saved.');
    } catch (err) {
      statusP.className = 'small comm-status-err';
      statusP.textContent = /503/.test(String(err.message))
        ? t('Server is restarting — please try saving again in a moment.')
        : err.message;
    } finally {
      saveBtn.disabled = false;
    }
  });
  saveBar.append(saveBtn, statusP);
  partCard.append(saveBar);

  stack.append(modelCard, capsCard, privCard, partCard);
  body.replaceChildren(stack);
}

export function initCommunity(deps) {
  ctx = { ...ctx, ...deps };

  // Glass House tabs & close
  for (const btn of document.querySelectorAll('#community-dialog .comm-tab')) {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.commTab;
      paintTabBar();
      void renderActiveTab();
    });
  }
  $('#comm-close')?.addEventListener('click', () => $('#community-dialog')?.close());

  // 1-on-1 Persona dialog & strip actions
  $('#solo-persona-open')?.addEventListener('click', () => void openSoloPersonaDialog(null));
  $('#solo-persona-edit')?.addEventListener('click', () => void openSoloPersonaDialog(ctx.conv()));
  $('#solo-persona-promote')?.addEventListener('click', async () => {
    const conv = ctx.conv();
    if (!conv) return;
    await ctx.api(`/conversations/${encodeURIComponent(conv.id)}/persona/promote`, { method: 'POST', body: {} });
    await ctx.loadConversations();
    await ctx.openConversation(conv.id);
  });
  $('#solo-persona-end')?.addEventListener('click', async () => {
    const conv = ctx.conv();
    if (!conv) return;
    await ctx.api(`/conversations/${encodeURIComponent(conv.id)}/persona`, { method: 'DELETE' });
    await ctx.loadConversations();
    await ctx.openConversation(conv.id);
  });
  $('#sp-start')?.addEventListener('click', () => void submitSoloPersona(false));
  $('#sp-branch')?.addEventListener('click', () => void submitSoloPersona(true));

  // Director Console actions
  $('#dir-step-1')?.addEventListener('click', () => void runDirectorAction(1));
  $('#dir-step-3')?.addEventListener('click', () => void runDirectorAction(3));
  $('#dir-step-5')?.addEventListener('click', () => void runDirectorAction(5));
  $('#dir-whispers-toggle')?.addEventListener('click', () => {
    const box = $('#dir-whispers');
    if (box) box.hidden = !box.hidden;
  });
  $('#dir-xray')?.addEventListener('change', async () => {
    const room = ctx.conv()?.group;
    if (!room) return;
    await ctx.api(`/groups/${encodeURIComponent(room.id)}`, { method: 'PATCH', body: { mindXray: Boolean($('#dir-xray').checked) } }).catch(() => {});
  });

  // Work Studio Run action
  $('#studio-run-btn')?.addEventListener('click', () => void runStudioAction());
}
