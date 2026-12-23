// Noetrel 5.0: Reimagined UI & Harness
// Slim 56px icon rail · Clean clutter-free search · Adaptive Split-Workbench
// Quick Controls & Natural-Language Settings · Ambient Space Aura
import { scoped } from './coding-state.js';
import { t } from './naming.js';

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function svgIcon(pathD) {
  const ns = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(ns, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('width', '18');
  s.setAttribute('height', '18');
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '1.8');
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  for (const d of pathD) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    s.appendChild(p);
  }
  return s;
}

const SPACE_THEMES = {
  'deep-code': {
    aura: 'radial-gradient(circle at 80% 10%, rgba(99, 102, 241, 0.24), transparent 52%), radial-gradient(circle at 15% 88%, rgba(56, 189, 248, 0.13), transparent 48%)',
  },
  personal: {
    aura: 'radial-gradient(circle at 22% 14%, rgba(236, 72, 153, 0.23), transparent 52%), radial-gradient(circle at 85% 85%, rgba(244, 114, 182, 0.13), transparent 48%)',
  },
  homelab: {
    aura: 'radial-gradient(circle at 82% 84%, rgba(16, 185, 129, 0.24), transparent 52%), radial-gradient(circle at 18% 14%, rgba(6, 182, 212, 0.14), transparent 48%)',
  },
  studio: {
    aura: 'radial-gradient(circle at 52% 8%, rgba(245, 158, 11, 0.23), transparent 52%), radial-gradient(circle at 15% 85%, rgba(168, 85, 247, 0.14), transparent 48%)',
  },
};

export function initNoetrel50({ getActiveWorkspace, getActiveConversation, getConv, openCommunity, openSoloPersona, openNewGroup, runCompact } = {}) {
  if (document.getElementById('n50-rail')) return;
  document.body.classList.add('n50-ready');

  const getWs = () => (typeof getActiveWorkspace === 'function' ? getActiveWorkspace() : '') || '';
  const SPACE_AURA_KEY = 'noetrel.spaceAura';
  const readSpaceAura = () => {
    try { return localStorage.getItem(SPACE_AURA_KEY) === 'on'; } catch { return false; }
  };
  let tintAuraBySpace = readSpaceAura();

  // 1. Ambient Accent / Space Aura (7.16.0: follows Appearance Color by default; Space tint is opt-in)
  const aura = el('div', '');
  aura.id = 'n50-aura';
  aura.setAttribute('aria-hidden', 'true');
  document.body.prepend(aura);

  let activeSpace = 'deep-code';
  let wbOpen = false;
  let wbTab = 'canvas';
  let sandboxOn = false;

  const paintAura = () => {
    const decorOff = document.documentElement.dataset.decor === 'off' || document.documentElement.dataset.palette === 'contrast';
    if (decorOff) {
      aura.style.background = 'none';
      return;
    }
    if (tintAuraBySpace && SPACE_THEMES[activeSpace]) {
      aura.style.background = SPACE_THEMES[activeSpace].aura;
    } else {
      const light = document.documentElement.dataset.theme === 'light';
      const a1 = light ? '0.10' : '0.17';
      const a2 = light ? '0.06' : '0.10';
      aura.style.background = `radial-gradient(circle at 80% 10%, hsl(var(--acc-h, 262) var(--acc-s, 72%) var(--acc-l, 64%) / ${a1}), transparent 52%), radial-gradient(circle at 15% 88%, hsl(calc(var(--acc-h, 262) + 38) 70% 60% / ${a2}), transparent 48%)`;
    }
  };

  const applySpaceAura = (id) => {
    activeSpace = SPACE_THEMES[id] ? id : 'deep-code';
    document.documentElement.dataset.space = activeSpace;
    paintAura();
    document.querySelectorAll('.n50-sdot').forEach((b) => {
      b.dataset.active = String(b.dataset.space === activeSpace);
      const row = b.closest('.n50-space-row');
      if (row) row.setAttribute('aria-checked', String(b.dataset.space === activeSpace));
    });
    const spBtn = document.getElementById('n50-space-btn');
    if (spBtn) spBtn.dataset.space = activeSpace;
  };
  window.addEventListener('noetrel:appearance', paintAura);

  // 2. Slim 56px Left Icon Dock (#n50-rail)
  const rail = el('nav', '');
  rail.id = 'n50-rail';
  rail.setAttribute('aria-label', t('Primary navigation'));

  const topGroup = el('div', 'n50-rail-group');
  const brand = el('button', 'n50-brand', 'N');
  brand.type = 'button';
  brand.title = t('Today');
  brand.addEventListener('click', () => {
    (document.getElementById('open-today') ?? document.getElementById('brand-today'))?.click();
  });

  const div = el('div', 'n50-rail-div');

  const navBtns = [];
  const makeNav = (id, label, paths, onClick) => {
    const b = el('button', 'n50-nav-btn');
    b.type = 'button';
    b.dataset.nav = id;
    b.title = label;
    b.setAttribute('aria-label', label);
    b.appendChild(svgIcon(paths));
    b.addEventListener('click', () => {
      navBtns.forEach((x) => { x.dataset.active = String(x === b); });
      onClick();
    });
    navBtns.push(b);
    return b;
  };

  const bToday = makeNav('today', t('Today'), ['M3 10.5L12 3l9 7.5V20a1 1 0 01-1 1h-5.5v-6.5h-5V21H4a1 1 0 01-1-1v-9.5z'], () => {
    (document.getElementById('open-today') ?? document.getElementById('brand-today'))?.click();
  });
  const bChats = makeNav('chats', t('Chats & Groups'), ['M8 10h8', 'M8 14h5', 'M4 20l2.5-3H19a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v9a2 2 0 002 2h1v3z'], () => {
    const chatEl = document.getElementById('chat');
    if (chatEl && chatEl.hidden) {
      document.body.classList.remove('n50-side-collapsed');
      const activeConv = document.querySelector('#conversations a.active') || document.querySelector('#conversations a');
      if (activeConv) activeConv.click();
      return;
    }
    document.body.classList.toggle('n50-side-collapsed');
  });
  bChats.dataset.active = 'true';

  const bWorkspaces = makeNav('workspaces', t('Workspaces'), ['M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z'], () => {
    openWorkbench('files');
  });

  const bMemory = makeNav('memory', t('Living memory graph'), ['M12 5a2 2 0 100.01 0', 'M5.5 17a2 2 0 100.01 0', 'M18.5 17a2 2 0 100.01 0', 'M12 12a1.6 1.6 0 100.01 0', 'M12 7v3.4', 'M10.7 13.2L7 15.8', 'M13.3 13.2l3.7 2.6'], () => {
    void window.__noetrelDock?.openMemoryConstellation?.();
  });

  const bMission = makeNav('mission', t('Live Mission Control'), ['M13 2L4 14h7l-1 8 9-12h-7l1-8z'], () => {
    window.__noetrelDock?.openLiveMission?.();
  });
  const missionDot = el('span', 'n50-nav-dot');
  missionDot.hidden = true;
  bMission.appendChild(missionDot);

  const messages = makeNav('messages', t('Messages and communities'), [
    'M3 5h18v14H3z', 'M3 6l9 7 9-7',
  ], () => document.getElementById('open-msgs')?.click());
  messages.setAttribute('data-owner-only', '');
  const unread = document.getElementById('msgs-dot');
  if (unread) {
    const badge = el('span', 'n50-nav-dot');
    const sync = () => { badge.hidden = unread.hidden; };
    new MutationObserver(sync).observe(unread, { attributeFilter: ['hidden'] });
    sync();
    messages.append(badge);
  }

  // 7.16.0: Direct Living Community button on left rail (owner-only) + Quick Create (+) popover
  const bCommunity = makeNav('community', t('Living Community'), [
    'M16 11a3 3 0 100-6 3 3 0 000 6z',
    'M8 11a3 3 0 100-6 3 3 0 000 6z',
    'M2 19v-1a4 4 0 014-4h4a4 4 0 014 4v1',
    'M15 14h2a4 4 0 014 4v1',
  ], () => {
    if (typeof openCommunity === 'function') openCommunity('pulse');
    else document.getElementById('open-msgs')?.click();
  });
  bCommunity.id = 'n50-community-btn';
  bCommunity.setAttribute('data-owner-only', '');
  const commDot = el('span', 'n50-nav-dot');
  commDot.hidden = true;
  bCommunity.appendChild(commDot);

  const createPop = el('div', '');
  createPop.id = 'n50-create-pop';
  createPop.hidden = true;
  document.body.appendChild(createPop);

  const bCreate = el('button', 'n50-nav-btn n50-create-btn');
  bCreate.id = 'n50-create-btn';
  bCreate.type = 'button';
  bCreate.title = t('Quick Create');
  bCreate.setAttribute('aria-label', t('Quick Create'));
  bCreate.appendChild(svgIcon(['M12 5v14', 'M5 12h14']));
  const openCreatePop = () => {
    const willOpen = createPop.hidden;
    if (!willOpen) { createPop.hidden = true; return; }
    createPop.replaceChildren();
    const ownerOk = !document.body.classList.contains('member') && !document.body.classList.contains('demo');
    const actions = [
      { label: t('New chat'), sub: t('Start a fresh conversation'), fn: () => document.getElementById('new-chat')?.click() },
      { label: t('New project'), sub: t('Brief, plan, files and build in one place'), fn: () => document.getElementById('new-project')?.click() },
      ...(ownerOk ? [
        { label: t('Speak as someone else…'), sub: t('Test a scenario or guest persona'), fn: () => (typeof openSoloPersona === 'function' ? openSoloPersona() : document.getElementById('solo-persona-open')?.click()) },
        { label: t('New group / Director room'), sub: t('Multiple companions in one room'), fn: () => (typeof openNewGroup === 'function' ? openNewGroup() : document.getElementById('new-group')?.click()) },
        { label: t('Off the record'), sub: t('No memory, gone when closed'), fn: () => document.getElementById('new-offrecord')?.click() },
        { label: t('Living Community'), sub: t('House pulse, hangouts and labs'), fn: () => openCommunity?.('pulse') },
        { label: t('Scenario Lab'), sub: t('Run NPC guests and fork timelines'), fn: () => openCommunity?.('lab') },
        { label: t('Adversarial War Room'), sub: t('Architect, Builder and QA Breaker'), fn: () => openCommunity?.('house') },
      ] : []),
    ];
    for (const a of actions) {
      const btn = el('button', 'n50-comp-item n50-create-item');
      btn.type = 'button';
      btn.append(el('span', 'n50-item-title', a.label), el('span', 'n50-item-sub', a.sub));
      btn.addEventListener('click', () => {
        createPop.hidden = true;
        a.fn();
      });
      createPop.appendChild(btn);
    }
    createPop.hidden = false;
  };
  bCreate.addEventListener('click', (e) => {
    e.stopPropagation();
    openCreatePop();
  });
  document.addEventListener('click', (e) => {
    if (!createPop.hidden && !createPop.contains(e.target) && !bCreate.contains(e.target)) createPop.hidden = true;
  });

  topGroup.append(brand, bCreate, div, bToday, bChats, bCommunity, messages, bWorkspaces, bMemory, bMission);
  initWorkspaceSize();

  // Bottom group: Labeled Space Switcher + Setup & Guides Ring + Companion + Quick Controls + Settings
  const botGroup = el('div', 'n50-rail-group');
  const spacePop = el('div', 'n50-space-pop');
  spacePop.id = 'n50-space-pop';
  spacePop.setAttribute('role', 'menu');
  spacePop.setAttribute('aria-label', t('Workspace mode'));
  spacePop.hidden = true;
  const spaceDefs = [
    ['deep-code', t('Deep Code'), t('Coding workbench, diffs, terminal and builders')],
    ['personal', t('Personal'), t('Calm everyday chat, Today, calendar and memory')],
    ['studio', t('Creative Studio'), t('Images, audio, video and creative workspaces')],
    ['homelab', t('Homelab Ops'), t('All places, servers, monitoring and full controls')],
  ];
  const spaceDots = el('div', 'n50-space-dots');
  spacePop.appendChild(el('div', 'n50-pop-head', t('Workspace mode')));
  for (const [spId, spLabel, spDesc] of spaceDefs) {
    const row = el('button', 'n50-space-row');
    row.type = 'button';
    row.setAttribute('role', 'menuitemradio');
    row.setAttribute('aria-checked', String(spId === activeSpace));
    const dot = el('span', 'n50-sdot');
    dot.dataset.space = spId;
    dot.dataset.active = String(spId === activeSpace);
    dot.setAttribute('aria-hidden', 'true');
    const txt = el('span', 'n50-space-txt');
    txt.append(el('span', 'n50-item-title', spLabel), el('span', 'n50-item-sub', spDesc));
    row.append(dot, txt);
    row.addEventListener('click', async () => {
      spacePop.hidden = true;
      applySpaceAura(spId);
      await fetch('/api/spaces/active', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: spId }),
      }).catch(() => {});
      if (spId === 'personal') setWorkbench(false);
    });
    spaceDots.appendChild(row);
  }
  spacePop.appendChild(spaceDots);
  document.body.appendChild(spacePop);

  const bSpace = el('button', 'n50-nav-btn n50-space-btn');
  bSpace.id = 'n50-space-btn';
  bSpace.type = 'button';
  bSpace.dataset.space = activeSpace;
  bSpace.title = t('Workspace mode');
  bSpace.setAttribute('aria-label', t('Workspace mode'));
  bSpace.setAttribute('aria-haspopup', 'menu');
  bSpace.setAttribute('aria-expanded', 'false');
  bSpace.append(el('span', 'n50-space-ring'), svgIcon(['M12 2L2 7l10 5 10-5-10-5z', 'M2 17l10 5 10-5', 'M2 12l10 5 10-5']));
  bSpace.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = spacePop.hidden;
    spacePop.hidden = !open;
    bSpace.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('click', (e) => {
    if (!spacePop.hidden && !spacePop.contains(e.target) && !bSpace.contains(e.target)) {
      spacePop.hidden = true;
      bSpace.setAttribute('aria-expanded', 'false');
    }
  });

  // 8.0.0: Setup & Guided Walkthroughs Hub button with live completion badge
  const bGuides = el('button', 'n50-nav-btn n50-guides-btn');
  bGuides.id = 'n50-guides-btn';
  bGuides.type = 'button';
  bGuides.title = t('Setup & Guides');
  bGuides.setAttribute('aria-label', t('Setup & Guides'));
  bGuides.setAttribute('data-owner-only', '');
  bGuides.appendChild(svgIcon(['M12 22a10 10 0 100-20 10 10 0 000 20z', 'M16.24 7.76l-2.12 6.36-6.36 2.12 2.12-6.36 6.36-2.12z']));
  const guidesBadge = el('span', 'n50-guides-badge', '');
  guidesBadge.id = 'n50-guides-badge';
  guidesBadge.hidden = true;
  bGuides.appendChild(guidesBadge);
  bGuides.addEventListener('click', () => {
    if (typeof window.__noetrelGuides?.openHub === 'function') {
      void window.__noetrelGuides.openHub();
    } else {
      document.getElementById('open-settings')?.click();
    }
  });

  const compPop = el('div', '');
  compPop.id = 'n50-comp-pop';
  compPop.hidden = true;
  document.body.appendChild(compPop);

  const openCompPop = async () => {
    const willOpen = compPop.hidden;
    if (!willOpen) { compPop.hidden = true; return; }
    compPop.replaceChildren();
    compPop.appendChild(el('div', 'n50-pop-head', t('Companions')));
    const r = await fetch('/api/companions', { credentials: 'same-origin' }).catch(() => null);
    const d = r?.ok ? await r.json().catch(() => null) : null;
    const list = Array.isArray(d?.companions) ? d.companions : Array.isArray(d) ? d : [];
    for (const c of list) {
      const name = c.name || c.id;
      if (!name) continue;
      const item = el('button', `n50-comp-item${c.active ? ' is-active' : ''}`);
      item.type = 'button';
      const lead = el('span', 'n50-comp-lead');
      lead.append(el('span', 'n50-comp-avatar', name.slice(0, 1).toUpperCase()), el('span', '', name));
      item.append(lead);
      if (c.active) item.appendChild(el('span', 'n50-comp-active-dot', t('Active')));
      item.addEventListener('click', async () => {
        compPop.hidden = true;
        if (c.id && !c.active) {
          await fetch(`/api/companions/${encodeURIComponent(c.id)}/select`, { method: 'POST', credentials: 'same-origin' }).catch(() => {});
          window.location.reload();
        } else {
          document.getElementById('v4-word')?.click();
        }
      });
      compPop.appendChild(item);
    }
    compPop.appendChild(el('div', 'n50-pop-div'));
    const pageBtn = el('button', 'n50-comp-item', t('Open companion page'));
    pageBtn.type = 'button';
    pageBtn.addEventListener('click', () => {
      compPop.hidden = true;
      document.getElementById('v4-word')?.click();
    });
    const manageBtn = el('button', 'n50-comp-item', t('Manage companions'));
    manageBtn.type = 'button';
    manageBtn.addEventListener('click', () => {
      compPop.hidden = true;
      window.__noetrelSettings?.open?.('her-companions') ?? document.getElementById('open-settings')?.click();
    });
    compPop.append(pageBtn, manageBtn);
    compPop.hidden = false;
  };

  document.addEventListener('click', (e) => {
    if (!compPop.hidden && !compPop.contains(e.target) && !bComp.contains(e.target)) compPop.hidden = true;
  });

  const bComp = el('button', 'n50-nav-btn n50-comp-btn');
  bComp.id = 'n50-comp-btn';
  bComp.type = 'button';
  bComp.title = t('Companion');
  bComp.setAttribute('aria-label', t('Companion'));
  bComp.appendChild(svgIcon(['M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2', 'M12 11a4 4 0 100-8 4 4 0 000 8z']));
  bComp.addEventListener('click', (e) => {
    e.stopPropagation();
    void openCompPop();
  });

  // 8.0.0: Quick Controls uses a sliders icon; Settings uses the gear icon — zero ambiguity.
  const bQuick = el('button', 'n50-nav-btn');
  bQuick.id = 'n50-quick-btn';
  bQuick.type = 'button';
  bQuick.title = t('Quick Controls');
  bQuick.setAttribute('aria-label', t('Quick Controls'));
  bQuick.appendChild(svgIcon(['M4 21v-7', 'M4 10V3', 'M12 21v-9', 'M12 8V3', 'M20 21v-5', 'M20 12V3', 'M1 14h6', 'M9 8h6', 'M17 16h6']));
  bQuick.addEventListener('click', () => openQuickDrawer());

  const bSettings = el('button', 'n50-nav-btn');
  bSettings.id = 'n50-settings-btn';
  bSettings.type = 'button';
  bSettings.title = t('Settings (Ctrl+,)');
  bSettings.setAttribute('aria-label', t('Settings'));
  bSettings.appendChild(svgIcon(['M12 15a3 3 0 100-6 3 3 0 000 6z', 'M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06a1.65 1.65 0 001.82.33H9a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z']));
  bSettings.addEventListener('click', () => document.getElementById('open-settings')?.click());

  botGroup.append(bSpace, bGuides, bComp, bQuick, bSettings);
  rail.append(topGroup, botGroup);
  document.body.appendChild(rail);
  // Move the same controls, including their handlers, into More on small phones.
  const phone = matchMedia('(max-width: 720px)');
  const tools = el('nav', 'phone-tools');
  tools.setAttribute('aria-label', t('Quick Controls'));
  const arrangeDock = () => {
    const sidebar = document.getElementById('sidebar');
    if (phone.matches && sidebar) {
      document.body.classList.remove('n50-side-collapsed');
      sidebar.prepend(tools);
      tools.append(bCommunity, bWorkspaces, bMemory, bMission, bGuides, bComp, bQuick, bSettings);
    } else {
      topGroup.append(bCommunity, bWorkspaces, bMemory, bMission);
      botGroup.append(bSpace, bGuides, bComp, bQuick, bSettings);
      tools.remove();
    }
    compPop.hidden = true;
    createPop.hidden = true;
    spacePop.hidden = true;
  };
  tools.addEventListener('click', e => {
    if (e.target.closest('button')) document.getElementById('close-sidebar')?.click();
  }, true);
  phone.addEventListener('change', arrangeDock);
  arrangeDock();

  // 3. Calm Top Strip Controls (Live Run Pill + Workbench Toggle + Co-Pilot Orb)
  const strip = document.getElementById('v4-strip');
  const runPill = el('button', 'n50-pill');
  runPill.id = 'n50-run-pill';
  runPill.type = 'button';
  runPill.hidden = true;
  const runDot = el('span', 'n50-live-dot');
  const runText = el('span', '', '');
  runPill.append(runDot, runText);
  runPill.addEventListener('click', () => window.__noetrelDock?.openLiveMission?.());

  const wbBtn = el('button', 'n50-pill');
  wbBtn.id = 'n50-wb-btn';
  wbBtn.type = 'button';
  wbBtn.title = t('Toggle Split Workbench');
  wbBtn.append(svgIcon(['M3 4h18v16H3z', 'M13 4v16']), el('span', '', t('Workbench')));
  wbBtn.addEventListener('click', () => setWorkbench(!wbOpen));

  const copilotBtn = el('button', 'n50-pill n50-pill-orb');
  copilotBtn.id = 'n50-copilot-orb';
  copilotBtn.type = 'button';
  copilotBtn.title = t('Co-Pilot');
  copilotBtn.setAttribute('aria-label', t('Co-Pilot'));
  copilotBtn.appendChild(svgIcon(['M12 14a3 3 0 003-3V6a3 3 0 10-6 0v5a3 3 0 003 3z', 'M17 11a5 5 0 01-10 0', 'M12 16v4', 'M9 20h6']));
  copilotBtn.addEventListener('click', () => window.__noetrelDock?.startCoPilot?.());

  if (strip) {
    const themeBtn = document.getElementById('v4-theme');
    if (themeBtn) strip.insertBefore(runPill, themeBtn);
    if (themeBtn) strip.insertBefore(wbBtn, themeBtn);
    if (themeBtn) strip.insertBefore(copilotBtn, themeBtn);
    else strip.append(runPill, wbBtn, copilotBtn);
  }

  // 4. Adaptive Split-Workbench (#n50-workbench)
  const wb = el('aside', '');
  wb.id = 'n50-workbench';
  wb.setAttribute('aria-label', t('Workbench'));

  const wbHead = el('div', 'n50-wb-head');
  const wbTabs = el('div', 'n50-wb-tabs');
  const tabDefs = [
    ['canvas', t('Live Canvas')],
    ['diff', t('Side-by-Side Diff')],
    ['files', t('Workspace Files')],
    ['terminal', t('Streaming Terminal')],
    ['issues', t('GitHub Issues')],
    ['improve', t('Self-Improve')],
    ['brand', t('Brand Kit')],
    ['ops', t('TaskFlow & Ops')],
    ['blueprints', t('Blueprints')],
    ['os6', t('History and recovery')],
    ['inspector', t('Live')],
  ];
  const tabBtns = new Map();
  for (const [id, label] of tabDefs) {
    const tb = el('button', 'n50-wb-tab', label);
    tb.type = 'button';
    tb.dataset.tab = id;
    tb.addEventListener('click', () => void renderWorkbenchTab(id));
    tabBtns.set(id, tb);
    wbTabs.appendChild(tb);
  }
  const wbClose = el('button', 'ghost small', '✕');
  wbClose.type = 'button';
  wbClose.title = t('Close');
  wbClose.addEventListener('click', () => setWorkbench(false));
  wbHead.append(wbTabs, wbClose);

  const wbContainer = el('div', 'n50-wb-body');
  wb.append(wbHead, wbContainer);
  wb.inert = true;
  document.body.appendChild(wb);

  function setWorkbench(open) {
    wbOpen = Boolean(open);
    wb.inert = !wbOpen;
    wb.classList.toggle('open', wbOpen);
    document.body.classList.toggle('n50-wb-open', wbOpen);
    wbBtn.dataset.active = String(wbOpen);
    if (wbOpen) {
      const mainEl = document.getElementById('main');
      if (mainEl?.classList.contains('panel-open')) {
        document.getElementById('panel-toggle')?.click();
      }
      void renderWorkbenchTab(wbTab);
    }
  }

  let activeTask;
  window.addEventListener('noetrel:conversation', () => {
    const next = getWs() + '/' + getActiveConversation?.();
    if (activeTask !== next && wbOpen) setWorkbench(false);
    activeTask = next;
  });

  function openWorkbench(tab) {
    if (tab) wbTab = tab;
    setWorkbench(true);
  }

  async function renderWorkbenchTab(tab) {
    wbTab = tab;
    for (const [id, btn] of tabBtns.entries()) {
      btn.dataset.active = String(id === tab);
    }
    // Detached bodies receive obsolete responses without repainting another tab.
    const wbBody = el('div', 'n50-wb-content');
    wbContainer.replaceChildren(wbBody);
    const ws = getWs();
    const selectedId = getActiveConversation?.();
    if (!ws && ['terminal','files','diff','issues'].includes(tab)) {
      wbBody.append(el('p', 'muted small', t('This project has no workspace.')));
      return;
    }

    if (tab === 'canvas') {
      const top = el('div', 'n50-row');
      top.append(el('strong', '', t('Live Canvas')));
      const openFull = el('button', 'ghost small', t('Open canvas'));
      openFull.type = 'button';
      openFull.addEventListener('click', () => window.__noetrelDock?.openCanvas?.());
      top.append(openFull);
      wbBody.append(top);

      const r = await fetch('/api/canvas', { credentials: 'same-origin' }).catch(() => null);
      const d = r?.ok ? await r.json() : { docs: [] };
      const docs = Array.isArray(d.docs) ? d.docs : [];
      if (!docs.length) {
        wbBody.append(el('div', 'n50-card muted small', t('No saved canvas documents yet. Click Open canvas to start co-creating HTML, SVG, or code.')));
        return;
      }
      const doc = docs[0];
      const card = el('div', 'n50-card');
      const titleRow = el('div', 'n50-row');
      titleRow.append(el('strong', 'small', doc.title || t('Live Canvas')));
      const refBtn = el('button', 'ghost small', t('Refine in chat'));
      refBtn.type = 'button';
      refBtn.addEventListener('click', () => {
        const inp = document.getElementById('input');
        if (inp) {
          inp.value = `Refine canvas "${doc.title}": `;
          inp.focus();
        }
      });
      titleRow.append(refBtn);
      card.append(titleRow);
      if (doc.kind === 'html' || doc.kind === 'svg') {
        const frame = document.createElement('iframe');
        frame.className = 'n50-canvas-frame';
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.srcdoc = doc.content || '';
        card.append(frame);
      } else {
        card.append(el('pre', 'n50-term-out', doc.content || ''));
      }
      wbBody.append(card);
      return;
    }

    if (tab === 'diff') {
      const r = await fetch(scoped(`/api/workspaces/${encodeURIComponent(ws)}/diff-split`, selectedId), { credentials: 'same-origin' }).catch(() => null);
      const d = r?.ok ? await r.json() : { files: [] };
      const files = Array.isArray(d.files) ? d.files : [];
      if (!files.length) {
        wbBody.append(el('div', 'n50-card muted small', r?.ok ? t('No unstaged diff.') : t('Git unavailable')));
        return;
      }
      for (const f of files.slice(0, 8)) {
        const card = el('div', 'n50-card');
        card.append(el('strong', 'small', f.path || f.file || 'diff'));
        const rows = Array.isArray(f.rows) ? f.rows : [];
        for (const row of rows.slice(0, 40)) {
          const text = row.right ?? row.left ?? '';
          const cls = row.kind === 'add' ? 'n50-diff-line n50-diff-add' : row.kind === 'del' ? 'n50-diff-line n50-diff-del' : 'n50-diff-line n50-diff-ctx';
          const lineEl = el('div', cls, `${row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '} ${text}`);
          lineEl.addEventListener('click', () => {
            const inp = document.getElementById('input');
            if (inp) {
              inp.value = `Comment on ${f.path || f.file} (${text.trim().slice(0, 60)}): `;
              inp.focus();
            }
          });
          card.append(lineEl);
        }
        wbBody.append(card);
      }
      return;
    }

    if (tab === 'files') {
      const r = await fetch(scoped(`/api/workspaces/${encodeURIComponent(ws)}/tree`, selectedId), { credentials: 'same-origin' }).catch(() => null);
      const d = r?.ok ? await r.json() : { entries: [] };
      const entries = Array.isArray(d.entries) ? d.entries : [];
      if (!entries.length) {
        wbBody.append(el('div', 'n50-card muted small', t('No workspace files found.')));
        return;
      }
      const list = el('div', 'n50-card');
      for (const entry of entries.slice(0, 60)) {
        const p = typeof entry === 'string' ? entry : entry.path || entry.name;
        if (!p) continue;
        const row = el('div', 'n50-toggle-row');
        row.append(el('span', 'small', p));
        const pin = el('button', 'ghost small', t('Pin @file'));
        pin.type = 'button';
        pin.addEventListener('click', () => {
          const inp = document.getElementById('input');
          if (inp) {
            inp.value = (`@${p} ${inp.value}`).trim() + ' ';
            inp.focus();
          }
        });
        row.append(pin);
        list.append(row);
      }
      wbBody.append(list);
      return;
    }

    if (tab === 'terminal') {
      const head = el('div', 'n50-row');
      head.append(el('strong', 'small', t('Streaming Terminal') + ' · ' + ws));
      const sbBtn = el('button', 'n50-pill', sandboxOn ? t('Sandbox: ON') : t('Sandbox: OFF'));
      sbBtn.type = 'button';
      sbBtn.addEventListener('click', async () => {
        const rr = await fetch(`/api/workspaces/${encodeURIComponent(ws)}/sandbox`, {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: !sandboxOn }),
        }).catch(() => null);
        const dd = rr?.ok ? await rr.json() : null;
        if (dd) {
          sandboxOn = Boolean(dd.enabled);
          sbBtn.textContent = sandboxOn ? t('Sandbox: ON') : t('Sandbox: OFF');
        }
      });
      head.append(sbBtn);
      const out = el('pre', 'n50-term-out', t('Ready. Enter a workspace command below.'));
      const form = el('div', 'n50-nl-row');
      const cmdIn = document.createElement('input');
      cmdIn.type = 'text';
      cmdIn.placeholder = t('Run workspace command…');
      const runBtn = el('button', 'ghost small', t('Run'));
      runBtn.type = 'button';
      const runCmd = async () => {
        const command = cmdIn.value.trim();
        if (!command || getWs() !== ws || selectedId !== getActiveConversation?.()) return;
        out.textContent += `\n$ ${command}\n`;
        cmdIn.value = '';
        const res = await fetch(scoped(`/api/workspaces/${encodeURIComponent(ws)}/terminal/stream`, selectedId), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ command }),
        }).catch(() => null);
        if (!res?.ok || !res.body) {
          out.textContent += `${t('Command failed to start.')}\n`;
          return;
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buffered = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffered += dec.decode(value, { stream: true });
          const blocks = buffered.split('\n\n');
          buffered = blocks.pop();
          for (const block of blocks) {
            if (!block.startsWith('data: ')) continue;
            const ev = JSON.parse(block.slice(6));
            out.append(ev.stream === 'exit' ? '\n' + t('Exit code') + ' ' + (ev.code ?? '?') + '\n' : ev.text || '');
          }
          out.scrollTop = out.scrollHeight;
        }
        window.dispatchEvent(new Event('noetrel:edited'));
      };
      runBtn.addEventListener('click', () => void runCmd());
      cmdIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') void runCmd(); });
      form.append(cmdIn, runBtn);
      wbBody.append(head, out, form);
      return;
    }

    if (tab === 'issues') {
      const r = await fetch(`/api/workspaces/${encodeURIComponent(ws)}/issues`, { credentials: 'same-origin' }).catch(() => null);
      const d = r?.ok ? await r.json() : { issues: [] };
      const issues = Array.isArray(d.issues) ? d.issues : [];
      if (!issues.length) {
        wbBody.append(el('div', 'n50-card muted small', t('No open GitHub issues found for this workspace.')));
        return;
      }
      for (const iss of issues.slice(0, 15)) {
        const card = el('div', 'n50-card n50-row');
        card.append(el('span', 'small', `#${iss.number} · ${iss.title}`));
        const go = el('button', 'ghost small', t('Work on issue'));
        go.type = 'button';
        go.addEventListener('click', async () => {
          await fetch(`/api/workspaces/${encodeURIComponent(ws)}/issues/${iss.number}/work`, {
            method: 'POST',
            credentials: 'same-origin',
          }).catch(() => {});
          const inp = document.getElementById('input');
          if (inp) {
            inp.value = `Work on GitHub issue #${iss.number}: ${iss.title}`;
            inp.focus();
          }
        });
        card.append(go);
        wbBody.append(card);
      }
      return;
    }

    if (tab === 'improve') {
      const r = await fetch('/api/self-improve', { credentials: 'same-origin' }).catch(() => null);
      const d = r?.ok ? await r.json().catch(() => null) : null;
      if (!d) {
        wbBody.append(el('div', 'n50-card muted small', t('Self-improvement is available to the owner.')));
        return;
      }
      const headCard = el('div', 'n50-card');
      const topRow = el('div', 'n50-row');
      topRow.append(el('strong', 'small', t('Recursive Self-Improvement')));
      const runBtn = el('button', 'ghost small', t('Run reflection cycle'));
      runBtn.type = 'button';
      topRow.append(runBtn);
      headCard.append(topRow);
      const st = d.stats || {};
      const metrics = el('div', 'n50-si-metrics');
      for (const [val, lbl] of [
        [String(st.promotedLessons ?? 0), t('Promoted')],
        [String(st.activeLessons ?? 0), t('Active rules')],
        [String(st.skillsCreated ?? 0), t('Skills')],
        [String(st.openProposals ?? 0), t('Proposals')],
        [`${st.successRate ?? 100}%`, t('Verified')],
      ]) {
        const box = el('div', 'n50-si-metric');
        box.append(el('strong', '', val), el('span', 'muted small', lbl));
        metrics.append(box);
      }
      headCard.append(metrics);
      const statusMsg = el('p', 'muted small', '');
      statusMsg.hidden = true;
      runBtn.addEventListener('click', async () => {
        runBtn.disabled = true;
        statusMsg.hidden = false;
        statusMsg.textContent = t('Running self-improvement reflection…');
        const cr = await fetch('/api/self-improve/cycle', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ domain: 'general' }),
        }).catch(() => null);
        const co = cr?.ok ? await cr.json().catch(() => null) : null;
        statusMsg.textContent = co?.cycle?.summary || t('Reflection cycle finished.');
        runBtn.disabled = false;
        setTimeout(() => void renderWorkbenchTab('improve'), 500);
      });
      headCard.append(statusMsg);

      const cfg = d.config || { enabled: true, autoSkills: true, autoPropose: true };
      const saveCfg = async (patch) => {
        await fetch('/api/self-improve/config', {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        }).catch(() => {});
      };
      for (const [key, label] of [
        ['enabled', t('Auto-learn from mistakes and corrections')],
        ['autoSkills', t('Auto-create reusable skills for gaps')],
        ['autoPropose', t('Auto-log harness improvement proposals')],
      ]) {
        const row = el('label', 'n50-toggle-row');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = cfg[key] !== false;
        cb.addEventListener('change', () => void saveCfg({ [key]: cb.checked }));
        row.append(el('span', 'small', label), cb);
        headCard.append(row);
      }
      wbBody.append(headCard);

      const lessonsCard = el('div', 'n50-card');
      lessonsCard.append(el('strong', 'small', t('Learned rules')));
      const liveLessons = (d.lessons || []).filter((l) => l.status !== 'retired');
      if (!liveLessons.length) {
        lessonsCard.append(el('p', 'muted small', t('No learned rules yet. Noetrel records and verifies lessons automatically whenever she catches a mistake or correction.')));
      } else {
        for (const l of liveLessons.slice(0, 15)) {
          const row = el('div', 'n50-si-item');
          const meta = el('div', 'n50-row');
          meta.append(el('span', 'n50-si-badge', `${l.domain} · ${l.status} · ${Math.round((l.confidence || 0) * 100)}%`));
          const ret = el('button', 'ghost small', t('Retire'));
          ret.type = 'button';
          ret.addEventListener('click', async () => {
            await fetch(`/api/self-improve/lessons/${l.id}/retire`, { method: 'POST', credentials: 'same-origin' }).catch(() => {});
            void renderWorkbenchTab('improve');
          });
          meta.append(ret);
          row.append(meta, el('p', 'small', l.rule));
          lessonsCard.append(row);
        }
      }
      wbBody.append(lessonsCard);

      const propsCard = el('div', 'n50-card');
      propsCard.append(el('strong', 'small', t('Harness proposals')));
      const openProps = (d.proposals || []).filter((p) => p.status === 'open');
      if (!openProps.length) {
        propsCard.append(el('p', 'muted small', t('No open harness proposals right now.')));
      } else {
        for (const p of openProps.slice(0, 10)) {
          const row = el('div', 'n50-si-item');
          const top = el('div', 'n50-row');
          top.append(el('strong', 'small', p.title));
          const dismiss = el('button', 'ghost small', t('Dismiss'));
          dismiss.type = 'button';
          dismiss.addEventListener('click', async () => {
            await fetch(`/api/self-improve/proposals/${p.id}/status`, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ status: 'dismissed' }),
            }).catch(() => {});
            void renderWorkbenchTab('improve');
          });
          top.append(dismiss);
          row.append(top, el('p', 'small muted', p.suggestedAction || p.symptom));
          propsCard.append(row);
        }
      }
      wbBody.append(propsCard);
      return;
    }

    if (tab === 'brand') {
      const r = await fetch('/api/brand-kits', { credentials: 'same-origin' }).catch(() => null);
      const d = r?.ok ? await r.json() : null;
      if (!d) {
        wbBody.append(el('div', 'n50-card muted small', t('Brand Kits are available to the owner.')));
        return;
      }
      const rtCard = el('div', 'n50-card');
      rtCard.append(el('strong', 'small', t('Data & media runtime')));
      const rt = d.runtime || {};
      const pyLabel = rt.pythonBin
        ? `${rt.pythonBin}${Array.isArray(rt.pythonPackages) && rt.pythonPackages.length ? ` (${rt.pythonPackages.join(', ')})` : ''}`
        : t('Not installed');
      const ffLabel = rt.ffmpegBin ? t('Ready') : t('Not installed');
      rtCard.append(el('p', 'small muted', t('Runtime: Node, Python ({py}), ffmpeg ({ff})', { py: pyLabel, ff: ffLabel })));
      wbBody.append(rtCard);

      const formCard = el('div', 'n50-card');
      formCard.append(el('strong', 'small', t('Company Brand Kit')));
      const nameIn = el('input', 'n50-input');
      nameIn.placeholder = t('Company or brand name');
      const tagIn = el('input', 'n50-input');
      tagIn.placeholder = t('Tagline or short description');
      const colorRow = el('div', 'n50-row');
      const priIn = el('input', 'n50-input');
      priIn.type = 'color';
      priIn.value = '#0f172a';
      priIn.title = t('Primary color');
      const accIn = el('input', 'n50-input');
      accIn.type = 'color';
      accIn.value = '#2563eb';
      accIn.title = t('Accent color');
      const prefIn = el('input', 'n50-input');
      prefIn.placeholder = t('Invoice prefix');
      prefIn.value = 'INV-';
      colorRow.append(priIn, accIn, prefIn);
      const footIn = el('input', 'n50-input');
      footIn.placeholder = t('Legal footer or payment terms');
      const saveBtn = el('button', 'primary small', t('Save Brand Kit'));
      saveBtn.type = 'button';
      const msg = el('p', 'small muted');
      saveBtn.addEventListener('click', async () => {
        if (!nameIn.value.trim()) {
          msg.textContent = t('Enter a brand name first.');
          return;
        }
        const sr = await fetch('/api/brand-kits', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: nameIn.value.trim(),
            companyName: nameIn.value.trim(),
            tagline: tagIn.value.trim(),
            primaryHex: priIn.value,
            accentHex: accIn.value,
            invoicePrefix: prefIn.value.trim() || 'INV-',
            footerText: footIn.value.trim(),
            isDefault: true,
          }),
        }).catch(() => null);
        if (sr?.ok) void renderWorkbenchTab('brand');
      });
      formCard.append(nameIn, tagIn, colorRow, footIn, saveBtn, msg);
      wbBody.append(formCard);

      const listCard = el('div', 'n50-card');
      listCard.append(el('strong', 'small', t('Saved Brand Kits')));
      const kits = Array.isArray(d.kits) ? d.kits : [];
      if (!kits.length) {
        listCard.append(el('p', 'muted small', t('No Brand Kits saved yet.')));
      } else {
        for (const k of kits) {
          const item = el('div', 'n50-si-item');
          const top = el('div', 'n50-row');
          top.append(el('strong', 'small', `${k.name}${k.isDefault ? ` (${t('Default')})` : ''}`));
          const actions = el('div', 'n50-row');
          if (!k.isDefault) {
            const defBtn = el('button', 'ghost small', t('Set default'));
            defBtn.type = 'button';
            defBtn.addEventListener('click', async () => {
              await fetch(`/api/brand-kits/${k.id}/default`, { method: 'POST', credentials: 'same-origin' }).catch(() => {});
              void renderWorkbenchTab('brand');
            });
            actions.append(defBtn);
          }
          const delBtn = el('button', 'ghost small', t('Delete'));
          delBtn.type = 'button';
          delBtn.addEventListener('click', async () => {
            await fetch(`/api/brand-kits/${k.id}`, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
            void renderWorkbenchTab('brand');
          });
          actions.append(delBtn);
          top.append(actions);
          item.append(top, el('p', 'small muted', `${k.primaryHex} · ${k.accentHex} · ${k.invoicePrefix}${k.tagline ? ` · ${k.tagline}` : ''}`));
          listCard.append(item);
        }
      }
      wbBody.append(listCard);
      return;
    }

    if (tab === 'ops') {
      const [tfRes, tbRes, fmRes] = await Promise.all([
        fetch('/api/taskflows', { credentials: 'same-origin' }).catch(() => null),
        fetch('/api/ops-tables', { credentials: 'same-origin' }).catch(() => null),
        fetch('/api/hosted-forms', { credentials: 'same-origin' }).catch(() => null),
      ]);
      if (!tfRes?.ok) {
        wbBody.append(el('div', 'n50-card muted small', t('Business operations are available to the owner.')));
        return;
      }
      const tfData = await tfRes.json();
      const tbData = tbRes?.ok ? await tbRes.json() : { tables: [] };
      const fmData = fmRes?.ok ? await fmRes.json() : { forms: [] };

      const tfCard = el('div', 'n50-card');
      tfCard.append(el('strong', 'small', t('Durable TaskFlows')));
      const flows = Array.isArray(tfData.flows) ? tfData.flows : [];
      if (!flows.length) {
        tfCard.append(el('p', 'muted small', t('No TaskFlows yet.')));
      } else {
        for (const f of flows.slice(0, 8)) {
          const row = el('div', 'n50-si-item');
          const top = el('div', 'n50-row');
          top.append(el('strong', 'small', `#${f.id} ${f.title}`), el('span', 'n50-badge', `${f.status} · ${f.progressPct}%`));
          row.append(top);
          if (f.status === 'waiting_approval') {
            const actRow = el('div', 'n50-row');
            const appBtn = el('button', 'primary small', t('Approve'));
            appBtn.type = 'button';
            appBtn.addEventListener('click', async () => {
              await fetch(`/api/taskflows/${f.id}/approve`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {});
              void renderWorkbenchTab('ops');
            });
            const rejBtn = el('button', 'ghost small', t('Reject'));
            rejBtn.type = 'button';
            rejBtn.addEventListener('click', async () => {
              await fetch(`/api/taskflows/${f.id}/reject`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {});
              void renderWorkbenchTab('ops');
            });
            actRow.append(appBtn, rejBtn);
            row.append(actRow);
          }
          tfCard.append(row);
        }
      }
      wbBody.append(tfCard);

      const tbCard = el('div', 'n50-card');
      tbCard.append(el('strong', 'small', t('Business Tables')));
      const tables = Array.isArray(tbData.tables) ? tbData.tables : [];
      if (!tables.length) {
        tbCard.append(el('p', 'muted small', t('No business tables created yet.')));
      } else {
        for (const tb of tables.slice(0, 10)) {
          const row = el('div', 'n50-si-item');
          row.append(el('strong', 'small', tb.name), el('p', 'small muted', t('{n} rows · {cols}', { n: tb.rowCount, cols: (tb.columns || []).map((c) => c.name).join(', ') })));
          tbCard.append(row);
        }
      }
      wbBody.append(tbCard);

      const fmCard = el('div', 'n50-card');
      fmCard.append(el('strong', 'small', t('Live Hosted Forms')));
      const forms = Array.isArray(fmData.forms) ? fmData.forms : [];
      if (!forms.length) {
        fmCard.append(el('p', 'muted small', t('No live forms published yet.')));
      } else {
        for (const fm of forms.slice(0, 10)) {
          const row = el('div', 'n50-si-item');
          const link = document.createElement('a');
          link.href = fm.urlPath;
          link.target = '_blank';
          link.rel = 'noopener';
          link.className = 'small';
          link.textContent = `${fm.title} (${fm.urlPath})`;
          row.append(link, el('p', 'small muted', t('{n} submissions', { n: fm.submissionCount })));
          fmCard.append(row);
        }
      }
      wbBody.append(fmCard);
      return;
    }

    if (tab === 'blueprints') {
      const r = await fetch('/api/blueprints', { credentials: 'same-origin' }).catch(() => null);
      const d = r?.ok ? await r.json() : null;
      if (!d) {
        wbBody.append(el('div', 'n50-card muted small', t('Blueprints are available to the owner.')));
        return;
      }

      const archCard = el('div', 'n50-card');
      archCard.append(el('strong', 'small', t('Natural-Language Blueprint Architect')));
      const descIn = el('input', 'n50-input');
      descIn.placeholder = t('Describe your business or workflow to build a full Space…');
      const buildBtn = el('button', 'primary small', t('Build Workspace'));
      buildBtn.type = 'button';
      const statusMsg = el('p', 'small muted');
      buildBtn.addEventListener('click', async () => {
        if (descIn.value.trim().length < 8) {
          statusMsg.textContent = t('Describe your workflow in a short sentence first.');
          return;
        }
        statusMsg.textContent = t('Scaffolding Space, tables, Brand Kit, and playbook…');
        const ar = await fetch('/api/blueprints/architect', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ description: descIn.value.trim() }),
        }).catch(() => null);
        if (ar?.ok) void renderWorkbenchTab('blueprints');
      });
      archCard.append(descIn, buildBtn, statusMsg);
      wbBody.append(archCard);

      const memCard = el('div', 'n50-card');
      memCard.append(el('strong', 'small', t('Transparent MEMORY.md Sync')));
      const memRow = el('div', 'n50-row');
      const expBtn = el('button', 'ghost small', t('Export MEMORY.md'));
      expBtn.type = 'button';
      const impBtn = el('button', 'ghost small', t('Import edits'));
      impBtn.type = 'button';
      const memMsg = el('p', 'small muted');
      expBtn.addEventListener('click', async () => {
        const er = await fetch('/api/memory-markdown/export', { method: 'POST', credentials: 'same-origin' }).catch(() => null);
        if (er?.ok) {
          const j = await er.json();
          memMsg.textContent = t('Exported {n} memories to MEMORY.md.', { n: j.exportedCount || 0 });
        }
      });
      impBtn.addEventListener('click', async () => {
        const ir = await fetch('/api/memory-markdown/import', { method: 'POST', credentials: 'same-origin' }).catch(() => null);
        if (ir?.ok) {
          const j = await ir.json();
          memMsg.textContent = t('Imported {n} new memories from MEMORY.md.', { n: j.importedCount || 0 });
        }
      });
      memRow.append(expBtn, impBtn);
      memCard.append(memRow, memMsg);
      wbBody.append(memCard);

      const catCard = el('div', 'n50-card');
      catCard.append(el('strong', 'small', t('Vertical Blueprint Packs')));
      for (const bp of Array.isArray(d.catalog) ? d.catalog : []) {
        const row = el('div', 'n50-si-item');
        const top = el('div', 'n50-row');
        top.append(el('strong', 'small', bp.name));
        const instBtn = el('button', 'ghost small', t('Install'));
        instBtn.type = 'button';
        instBtn.addEventListener('click', async () => {
          await fetch('/api/blueprints/install', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ blueprintId: bp.id }),
          }).catch(() => {});
          void renderWorkbenchTab('blueprints');
        });
        top.append(instBtn);
        row.append(top, el('p', 'small muted', bp.description));
        catCard.append(row);
      }
      wbBody.append(catCard);
      return;
    }

    if (tab === 'os6') {
      const [ttRes, psRes, ocRes, bpRes] = await Promise.all([
        fetch('/api/time-travel', { credentials: 'same-origin' }).catch(() => null),
        fetch('/api/procedural-skills', { credentials: 'same-origin' }).catch(() => null),
        fetch('/api/omnichannel', { credentials: 'same-origin' }).catch(() => null),
        fetch('/api/browser-operator/profiles', { credentials: 'same-origin' }).catch(() => null),
      ]);
      if (!ttRes?.ok) {
        wbBody.append(el('div', 'n50-card muted small', t('Autonomous OS controls are available to the owner.')));
        return;
      }
      const ttData = await ttRes.json();
      const psData = psRes?.ok ? await psRes.json() : { macros: [], evals: [] };
      const ocData = ocRes?.ok ? await ocRes.json() : { events: [] };
      const bpData = bpRes?.ok ? await bpRes.json() : { profiles: [] };

      const evalCard = el('div', 'n50-card');
      const evalTop = el('div', 'n50-row');
      evalTop.append(el('strong', 'small', t('Compiled Macros & Self-Eval')));
      const evalBtn = el('button', 'primary small', t('Run Overnight Eval'));
      evalBtn.type = 'button';
      const evalMsg = el('p', 'small muted');
      evalBtn.addEventListener('click', async () => {
        const er = await fetch('/api/procedural-skills/overnight-eval', { method: 'POST', credentials: 'same-origin' }).catch(() => null);
        if (er?.ok) {
          const j = await er.json();
          evalMsg.textContent = j.report?.summary || t('Overnight evaluation finished.');
          void renderWorkbenchTab('os6');
        }
      });
      evalTop.append(evalBtn);
      evalCard.append(evalTop, evalMsg);
      const macros = Array.isArray(psData.macros) ? psData.macros : [];
      if (!macros.length) {
        evalCard.append(el('p', 'muted small', t('No compiled macro skills yet.')));
      } else {
        for (const m of macros.slice(0, 6)) {
          evalCard.append(el('p', 'small', `${m.name} (${t('{n} steps', { n: (m.steps || []).length })})`));
        }
      }
      wbBody.append(evalCard);

      const ttCard = el('div', 'n50-card');
      ttCard.append(el('strong', 'small', t('Time-Travel Replay & Rollback')));
      const timeline = Array.isArray(ttData.timeline) ? ttData.timeline : [];
      if (!timeline.length) {
        ttCard.append(el('p', 'muted small', t('No action snapshots recorded yet.')));
      } else {
        for (const s of timeline.slice(0, 8)) {
          const row = el('div', 'n50-si-item');
          const top = el('div', 'n50-row');
          top.append(el('strong', 'small', `#${s.id} ${s.label}`), el('span', 'n50-badge', s.status));
          if (s.status === 'applied') {
            const file = s.kind === 'file_edit';
            const rbBtn = el('button', 'ghost small', file ? t('Preview') : t('Rollback'));
            const cancel = el('button', 'ghost small', t('Cancel'));
            const message = el('p', 'small');
            const changes = el('pre', 'n50-term-out');
            rbBtn.type = cancel.type = 'button';
            message.setAttribute('role', 'alert');
            if (s.workspace) top.append(el('span', 'small muted', s.workspace));
            const conversationId = getActiveConversation?.();
            let confirmation;
            function resetRollback() {
              confirmation = undefined;
              changes.textContent = message.textContent = '';
              changes.hidden = cancel.hidden = true;
              rbBtn.textContent = file ? t('Preview') : t('Rollback');
            }
            resetRollback();
            cancel.addEventListener('click', resetRollback);
            rbBtn.addEventListener('click', async () => {
              rbBtn.disabled = cancel.disabled = true;
              const preview = file && !confirmation;
              try {
                const workspace = getWs();
                if (file && s.workspace && (!workspace || workspace !== ws || workspace !== s.workspace || getActiveConversation?.() !== conversationId)) {
                  throw new Error(`${t('Workspace')} · ${s.workspace} · ${t('Unavailable')}`);
                }
                const response = await fetch(`/api/time-travel/${s.id}/${preview ? 'preview' : 'rollback'}`, {
                  method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(file ? { workspace, conversationId, confirmation } : {}),
                });
                if (!row.isConnected || wbTab !== 'os6') return;
                const result = await response.json();
                if (!response.ok || result.error) throw new Error(result.error || t('Something went wrong.'));
                if (!preview) {
                  if (!result.ok) throw new Error(t('Something went wrong.'));
                  void renderWorkbenchTab('os6');
                  return;
                }
                if (workspace !== getWs() || getActiveConversation?.() !== conversationId) throw new Error(`${t('Workspace')} · ${t('Unavailable')}`);
                message.textContent = result.detail || '';
                changes.textContent = [result.diff, result.conflictDiff].filter(Boolean).join('\n\n');
                changes.hidden = !changes.textContent;
                confirmation = result.confirmation;
                if (confirmation) {
                  rbBtn.textContent = t('Confirm');
                  cancel.hidden = false;
                }
              } catch (error) {
                resetRollback();
                message.textContent = error.message || t('Something went wrong.');
              } finally {
                rbBtn.disabled = cancel.disabled = false;
              }
            });
            top.append(rbBtn, cancel);
            row.append(message, changes);
          }
          row.append(top);
          ttCard.append(row);
        }
      }
      wbBody.append(ttCard);

      const ocCard = el('div', 'n50-card');
      ocCard.append(el('strong', 'small', t('Omnichannel Continuity & Browser Profiles')));
      const profs = Array.isArray(bpData.profiles) ? bpData.profiles : [];
      ocCard.append(el('p', 'small muted', t('Browser profiles: {n}', { n: profs.length })));
      const events = Array.isArray(ocData.events) ? ocData.events : [];
      if (!events.length) {
        ocCard.append(el('p', 'muted small', t('No omnichannel events yet.')));
      } else {
        for (const ev of events.slice(0, 6)) {
          ocCard.append(el('p', 'small', `[${ev.channel}] ${ev.summary}`));
        }
      }
      wbBody.append(ocCard);
      return;
    }

    // Inspector tab
    const r = await fetch('/api/right-panel/live', { credentials: 'same-origin' }).catch(() => null);
    const d = r?.ok ? await r.json() : null;
    const card = el('div', 'n50-card');
    card.append(el('strong', 'small', t('Live context & model')));
    if (d) {
      card.append(el('p', 'small muted', `${d.model || 'default'} · ${d.contextPct || 0}% ${t('context used')} · ${d.totalMemories || 0} ${t('Memory')}`));
    }
    const memBtn = el('button', 'ghost small', t('Expand memory graph'));
    memBtn.type = 'button';
    memBtn.addEventListener('click', () => void window.__noetrelDock?.openMemoryConstellation?.());
    card.append(memBtn);
    wbBody.append(card);
  }

  // 5. Quick Controls & Natural-Language Settings Slide-Over
  const overlay = el('dialog', '');
  overlay.id = 'n50-quick-overlay';
  overlay.setAttribute('aria-label', t('Quick Controls'));
  const sheet = el('div', 'n50-quick-sheet');
  const qHead = el('div', 'n50-quick-head');
  qHead.append(el('strong', '', t('Quick Controls')));
  const qClose = el('button', 'ghost small', '✕');
  qClose.type = 'button';
  qClose.setAttribute('aria-label', t('Close'));
  qClose.addEventListener('click', () => { overlay.close(); });
  qHead.append(qClose);

  const qBody = el('div', 'n50-quick-body');

  // Configure by asking card
  const nlCard = el('div', 'n50-card');
  nlCard.append(el('strong', 'small', t('Configure by asking')));
  nlCard.append(el('p', 'muted small', t('Change everyday settings without hunting through menus.')));
  const nlRow = el('div', 'n50-nl-row');
  const nlInput = document.createElement('input');
  nlInput.type = 'text';
  nlInput.placeholder = t('e.g. Turn on Sandbox or switch to Personal space');
  const nlBtn = el('button', 'ghost small', t('Apply'));
  nlBtn.type = 'button';
  const nlStatus = el('p', 'small muted', '');
  nlStatus.hidden = true;
  const submitNl = async () => {
    const prompt = nlInput.value.trim();
    if (!prompt) return;
    nlBtn.disabled = true;
    const r = await fetch('/api/settings/nl-apply', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt, ws: getWs() }),
    }).catch(() => null);
    const d = r?.ok ? await r.json() : null;
    nlBtn.disabled = false;
    nlStatus.hidden = false;
    nlStatus.textContent = d?.summary || t('Could not apply that setting.');
    if (d?.space) applySpaceAura(d.space);
    if (typeof d?.sandbox === 'boolean') sandboxOn = d.sandbox;
  };
  nlBtn.addEventListener('click', () => void submitNl());
  nlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') void submitNl(); });
  nlRow.append(nlInput, nlBtn);
  nlCard.append(nlRow, nlStatus);

  // Chat width setting (persisted per device; live in Quick Controls + Settings → Appearance)
  const WIDTH_KEY = 'noetrel.chatWidth';
  const WIDTH_MAP = { cozy: '820px', wide: '1120px', xwide: '1440px', full: '100%' };
  const readChatWidth = () => {
    try {
      const v = localStorage.getItem(WIDTH_KEY);
      return v && WIDTH_MAP[v] ? v : 'wide';
    } catch {
      return 'wide';
    }
  };
  const applyChatWidth = (mode) => {
    const key = WIDTH_MAP[mode] ? mode : 'wide';
    document.documentElement.style.setProperty('--n50-chat-max', WIDTH_MAP[key]);
    document.body.dataset.chatWidth = key;
    try { localStorage.setItem(WIDTH_KEY, key); } catch { /* ignore */ }
    const apSel = document.getElementById('ap-chat-width');
    if (apSel && apSel.value !== key) apSel.value = key;
    if (qWidthSel && qWidthSel.value !== key) qWidthSel.value = key;
  };

  const widthCard = el('div', 'n50-card');
  const widthRow = el('div', 'n50-toggle-row');
  widthRow.append(el('strong', 'small', t('Chat width')));
  const qWidthSel = document.createElement('select');
  qWidthSel.setAttribute('aria-label', t('Chat width'));
  const widthOptions = document.getElementById('ap-chat-width')?.options ?? [];
  for (const option of widthOptions) qWidthSel.appendChild(option.cloneNode(true));
  qWidthSel.addEventListener('change', () => applyChatWidth(qWidthSel.value));
  widthRow.append(qWidthSel);
  widthCard.append(widthRow);

  const apWidthSel = document.getElementById('ap-chat-width');
  if (apWidthSel) apWidthSel.addEventListener('change', () => applyChatWidth(apWidthSel.value));
  applyChatWidth(readChatWidth());

  // 7.16.0: Quick Color, Theme & Ambient Aura card in Quick Controls (synced with Appearance)
  const lookCard = el('div', 'n50-card');
  lookCard.id = 'n50-quick-look';
  lookCard.append(el('strong', 'small', t('Color & Theme')));
  const qThemeRow = el('div', 'n50-quick-themes');
  const qThemeBtns = [];
  for (const [mode, lbl] of [['dark', t('Night')], ['light', t('Day')], ['system', t('System')]]) {
    const tb = el('button', 'n50-fpill', lbl);
    tb.type = 'button';
    tb.dataset.themeMode = mode;
    tb.addEventListener('click', () => {
      const apTheme = document.getElementById('ap-theme');
      if (apTheme) {
        apTheme.value = mode;
        apTheme.dispatchEvent(new Event('change'));
      }
      syncQuickLook();
    });
    qThemeBtns.push(tb);
    qThemeRow.appendChild(tb);
  }
  const qSwatchRow = el('div', 'ap-swatches n50-quick-swatches');
  const qSwatches = [];
  const quickColors = ['violet', 'blue', 'pink', 'emerald', 'amber', 'cyan', 'green', 'red', 'grey', 'rose'];
  const apAccSel = document.getElementById('ap-accent');
  for (const col of quickColors) {
    const sb = el('button', 'ap-swatch');
    sb.type = 'button';
    sb.dataset.accent = col;
    const optLbl = [...(apAccSel?.options ?? [])].find((o) => o.value === col)?.textContent || col;
    sb.title = optLbl;
    sb.setAttribute('aria-label', optLbl);
    sb.addEventListener('click', () => {
      if (apAccSel) {
        apAccSel.value = col;
        apAccSel.dispatchEvent(new Event('change'));
      }
      syncQuickLook();
    });
    qSwatches.push(sb);
    qSwatchRow.appendChild(sb);
  }
  const spaceAuraLbl = el('label', 'n50-toggle-row');
  const spaceAuraCb = document.createElement('input');
  spaceAuraCb.type = 'checkbox';
  spaceAuraCb.id = 'n50-space-aura-cb';
  spaceAuraCb.checked = tintAuraBySpace;
  spaceAuraCb.addEventListener('change', () => {
    tintAuraBySpace = spaceAuraCb.checked;
    try { localStorage.setItem(SPACE_AURA_KEY, tintAuraBySpace ? 'on' : 'off'); } catch { /* ignore */ }
    paintAura();
  });
  spaceAuraLbl.append(el('span', 'small', t('Tint background aura by Space')), spaceAuraCb);
  const syncQuickLook = () => {
    const curTheme = document.getElementById('ap-theme')?.value || document.documentElement.dataset.theme || 'dark';
    const curAcc = document.getElementById('ap-accent')?.value || document.documentElement.dataset.accent || 'violet';
    for (const tb of qThemeBtns) tb.dataset.active = String(tb.dataset.themeMode === curTheme);
    for (const sb of qSwatches) sb.setAttribute('aria-pressed', String(sb.dataset.accent === curAcc));
    spaceAuraCb.checked = tintAuraBySpace;
  };
  window.addEventListener('noetrel:appearance', syncQuickLook);
  lookCard.append(qThemeRow, qSwatchRow, spaceAuraLbl);
  syncQuickLook();

  // Full Settings jump
  const allSettingsBtn = el('button', 'ghost small', t('Open all settings'));
  allSettingsBtn.type = 'button';
  allSettingsBtn.addEventListener('click', () => {
    overlay.close();
    (document.getElementById('open-settings') ?? document.getElementById('v4-settings'))?.click();
  });

  qBody.append(nlCard, lookCard, widthCard, allSettingsBtn);
  sheet.append(qHead, qBody);
  overlay.appendChild(sheet);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.close(); });
  document.body.appendChild(overlay);

  function openQuickDrawer() {
    syncQuickLook();
    if (!overlay.open) overlay.showModal();
    if (!phone.matches) nlInput.focus();
  }

  // Prototype-faithful Filter Pills + Workspace Footer inside #sidebar
  const convList = document.getElementById('conversations');
  const sidebarEl = document.getElementById('sidebar');
  if (convList && sidebarEl && !document.getElementById('n50-side-filters')) {
    const filters = el('div', '');
    filters.id = 'n50-side-filters';
    const filterDefs = [
      ['all', t('All')],
      ['direct', t('Direct')],
      ['group', t('Groups')],
      ['project', t('Projects')],
    ];
    let activeFilter = 'all';
    const applyFilter = () => {
      convList.querySelectorAll('a').forEach((a) => {
        const cls = a.className || '';
        const txt = (a.textContent || '').toLowerCase();
        const isGroup = cls.includes('group') || Boolean(a.querySelector('[data-icon="group"]'));
        const isProj = Boolean(a.closest('.proj-group, .project-group')) || cls.includes('proj');
        const show = activeFilter === 'all'
          || (activeFilter === 'group' && isGroup)
          || (activeFilter === 'project' && isProj)
          || (activeFilter === 'direct' && !isGroup && !isProj && txt.length > 0);
        a.hidden = !show;
      });
    };
    const fBtns = [];
    for (const [fid, flabel] of filterDefs) {
      const fb = el('button', 'n50-fpill', flabel);
      fb.type = 'button';
      fb.dataset.active = String(fid === 'all');
      fb.addEventListener('click', () => {
        activeFilter = fid;
        fBtns.forEach((x) => { x.dataset.active = String(x === fb); });
        applyFilter();
      });
      fBtns.push(fb);
      filters.appendChild(fb);
    }
    convList.before(filters);

    const foot = el('div', '');
    foot.id = 'n50-side-foot';
    const footMeta = el('span', '', t('Workspace'));
    footMeta.id = 'n50-side-foot-meta';
    const footActs = el('div', 'n50-row');
    const orgBtn = el('button', 'ghost small', t('Organize'));
    orgBtn.id = 'n50-org-btn';
    orgBtn.type = 'button';
    orgBtn.title = t('Organize chats: suggest projects & archive old one-offs');
    orgBtn.addEventListener('click', () => void openOrganizeModal());
    const graphBtn = el('button', 'ghost small', t('Graph'));
    graphBtn.type = 'button';
    graphBtn.addEventListener('click', () => void window.__noetrelDock?.openMemoryConstellation?.());
    footActs.append(orgBtn, graphBtn);
    foot.append(footMeta, footActs);
    sidebarEl.appendChild(foot);
  }

  async function openOrganizeModal() {
    let dlg = document.getElementById('n50-org-dlg');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'n50-org-dlg';
      dlg.className = 'n49-dlg';
      document.body.appendChild(dlg);
    }
    dlg.replaceChildren();
    const head = el('div', 'n50-row');
    head.append(el('strong', '', t('Organize chats')));
    const closeBtn = el('button', 'ghost small', t('Close'));
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => dlg.close());
    head.append(closeBtn);
    const body = el('div', 'n50-quick-body');
    body.append(el('p', 'muted small', t('Scanning your chats for related topics and old one-offs…')));
    dlg.append(head, body);
    if (!dlg.open) dlg.showModal();

    const r = await fetch('/api/chats/organize/plan', { credentials: 'same-origin' }).catch(() => null);
    const plan = r?.ok ? await r.json().catch(() => null) : null;
    body.replaceChildren();
    if (!plan) {
      body.append(el('p', 'muted small', t('Could not analyze chats right now.')));
      return;
    }
    body.append(el('p', 'small', plan.summary));

    const newProjChecks = [];
    const moveChecks = [];
    const archChecks = [];

    if (plan.suggestedProjects?.length) {
      const card = el('div', 'n50-card');
      card.append(el('strong', 'small', t('Suggested new projects')));
      for (const p of plan.suggestedProjects) {
        const lbl = el('label', 'n50-toggle-row');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = true;
        newProjChecks.push({ cb, name: p.name, chatIds: p.chats.map((c) => c.id) });
        lbl.append(el('span', 'small', `${p.name} (${p.chats.length}) — ${p.chats.map((c) => c.title).slice(0, 3).join(', ')}`), cb);
        card.append(lbl);
      }
      body.append(card);
    }

    if (plan.moveToExisting?.length) {
      const card = el('div', 'n50-card');
      card.append(el('strong', 'small', t('Move to existing projects')));
      for (const m of plan.moveToExisting) {
        const lbl = el('label', 'n50-toggle-row');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = true;
        moveChecks.push({ cb, projectId: m.projectId, chatIds: m.chats.map((c) => c.id) });
        lbl.append(el('span', 'small', `${m.projectName} (+${m.chats.length}): ${m.chats.map((c) => c.title).slice(0, 3).join(', ')}`), cb);
        card.append(lbl);
      }
      body.append(card);
    }

    if (plan.staleOneOffs?.length) {
      const card = el('div', 'n50-card');
      card.append(el('strong', 'small', t('Old one-off chats to archive')));
      for (const c of plan.staleOneOffs.slice(0, 20)) {
        const lbl = el('label', 'n50-toggle-row');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = true;
        archChecks.push({ cb, id: c.id });
        lbl.append(el('span', 'small', `${c.title} (${c.ageDays}d)`), cb);
        card.append(lbl);
      }
      body.append(card);
    }

    const total = newProjChecks.length + moveChecks.length + archChecks.length;
    if (total > 0) {
      const applyBtn = el('button', 'ghost small', t('Apply selected'));
      applyBtn.type = 'button';
      const status = el('p', 'muted small', '');
      status.hidden = true;
      applyBtn.addEventListener('click', async () => {
        applyBtn.disabled = true;
        status.hidden = false;
        status.textContent = t('Organizing chats…');
        const res = await fetch('/api/chats/organize/apply', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            createProjects: newProjChecks.filter((x) => x.cb.checked).map((x) => ({ name: x.name, chatIds: x.chatIds })),
            moveChats: moveChecks.filter((x) => x.cb.checked).map((x) => ({ projectId: x.projectId, chatIds: x.chatIds })),
            archiveIds: archChecks.filter((x) => x.cb.checked).map((x) => x.id),
          }),
        }).catch(() => null);
        const out = res?.ok ? await res.json().catch(() => null) : null;
        status.textContent = out?.summary || t('Could not apply changes.');
        applyBtn.disabled = false;
        if (out?.ok) setTimeout(() => window.location.reload(), 900);
      });
      body.append(applyBtn, status);
    }
  }

  // 5.1.0: Graphical Live Update Progress Tracker (#n50-up-tracker)
  (() => {
    const upMsg = document.getElementById('up-message');
    if (!upMsg || document.getElementById('n50-up-tracker')) return;
    const tracker = el('div', 'n50-up-tracker');
    tracker.id = 'n50-up-tracker';
    tracker.hidden = true;

    const head = el('div', 'n50-up-head');
    const titleWrap = el('div', 'n50-up-title-wrap');
    const pulse = el('span', 'n50-up-pulse');
    const title = el('strong', 'small', t('Update progress'));
    titleWrap.append(pulse, title);
    const meta = el('span', 'muted small', '');
    head.append(titleWrap, meta);

    const barTrack = el('div', 'n50-up-track');
    const barFill = el('div', 'n50-up-fill');
    barTrack.append(barFill);

    const stepper = el('div', 'n50-up-steps');
    const stepDefs = [
      ['check', t('Check')],
      ['backup', t('Backup')],
      ['download', t('Download')],
      ['install', t('Install & Restart')],
      ['done', t('Verified')],
    ];
    const stepNodes = new Map();
    for (const [id, lbl] of stepDefs) {
      const s = el('div', 'n50-up-step');
      s.dataset.step = id;
      const dot = el('span', 'n50-up-dot', '○');
      const txt = el('span', 'small', lbl);
      s.append(dot, txt);
      stepNodes.set(id, { s, dot, txt, baseLabel: lbl });
      stepper.append(s);
    }

    const logList = el('ul', 'n50-up-log');
    tracker.append(head, barTrack, stepper, logList);
    upMsg.insertAdjacentElement('afterend', tracker);

    let startedAt = 0;
    let tickTimer = null;
    let lastLog = '';
    const pushLog = (line) => {
      const clean = String(line || '').trim();
      if (!clean || clean === lastLog) return;
      lastLog = clean;
      const ts = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const li = el('li', 'small muted', `${ts} — ${clean}`);
      logList.prepend(li);
      while (logList.children.length > 8) logList.lastChild?.remove();
    };
    const updateClock = () => {
      if (!startedAt) return;
      const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      const mm = String(Math.floor(sec / 60)).padStart(2, '0');
      const ss = String(sec % 60).padStart(2, '0');
      meta.dataset.elapsed = `${mm}:${ss}`;
      if (meta.dataset.pct) meta.textContent = `${meta.dataset.pct}% · ${mm}:${ss}`;
    };

    const setStageIndex = (activeIdx, opts = {}) => {
      const ids = ['check', 'backup', 'download', 'install', 'done'];
      ids.forEach((id, idx) => {
        const node = stepNodes.get(id);
        if (!node) return;
        node.s.classList.remove('done', 'active', 'skipped', 'error');
        if (id === 'backup' && opts.skipBackup && activeIdx >= 1) {
          node.s.classList.add('skipped');
          node.dot.textContent = '–';
          node.txt.textContent = t('Backup skipped');
          return;
        }
        node.txt.textContent = node.baseLabel;
        if (opts.failed && idx === activeIdx) {
          node.s.classList.add('error');
          node.dot.textContent = '!';
        } else if (idx < activeIdx || (opts.allDone && idx <= activeIdx)) {
          node.s.classList.add('done');
          node.dot.textContent = '✓';
        } else if (idx === activeIdx) {
          node.s.classList.add('active');
          node.dot.textContent = '●';
        } else {
          node.dot.textContent = '○';
        }
      });
    };

    window.addEventListener('noetrel:update-status', (ev) => {
      const d = ev?.detail || {};
      const st = d.status || {};
      const skipBackup = d.backup === false;

      if (d.starting) {
        tracker.hidden = false;
        tracker.classList.add('is-busy');
        tracker.classList.remove('is-done', 'is-error');
        startedAt = Date.now();
        if (!tickTimer) tickTimer = setInterval(updateClock, 1000);
        const pct = d.action === 'update' ? 10 : 20;
        barFill.style.width = `${pct}%`;
        meta.dataset.pct = String(pct);
        updateClock();
        title.textContent = d.action === 'update' ? t('Updating Noetrel…') : t('Checking for updates…');
        setStageIndex(d.action === 'update' ? (skipBackup ? 2 : 1) : 0, { skipBackup });
        pushLog(d.action === 'update' ? t('Update requested — handing off to updater…') : t('Contacting release server…'));
        return;
      }

      if (d.restarting) {
        tracker.hidden = false;
        tracker.classList.add('is-busy');
        if (!startedAt) startedAt = Date.now();
        if (!tickTimer) tickTimer = setInterval(updateClock, 1000);
        barFill.style.width = '88%';
        meta.dataset.pct = '88';
        updateClock();
        title.textContent = t('Restarting server & waiting for reconnect…');
        setStageIndex(3, { skipBackup });
        pushLog(t('Server is restarting — polling health endpoint automatically…'));
        return;
      }

      const active = Boolean(d.busy) || ['updated', 'failed', 'rolledback'].includes(st.state);
      if (!active && !startedAt) {
        tracker.hidden = true;
        return;
      }
      tracker.hidden = false;
      const isBusy = Boolean(d.busy);
      tracker.classList.toggle('is-busy', isBusy);
      tracker.classList.toggle('is-done', st.state === 'updated' || st.state === 'current' || st.state === 'available');
      tracker.classList.toggle('is-error', st.state === 'failed' || st.state === 'rolledback');

      if (isBusy) {
        if (!startedAt) startedAt = Date.now();
        if (!tickTimer) tickTimer = setInterval(updateClock, 1000);
      } else if (tickTimer) {
        clearInterval(tickTimer);
        tickTimer = null;
      }

      let pct = typeof st.pct === 'number' ? st.pct : 0;
      let idx = 0;
      if (st.stage === 'backup' || /backing up|backup snapshot/i.test(st.message || '')) {
        idx = 1;
        pct = pct || 22;
      } else if (st.stage === 'download' || st.state === 'downloading' || /download|getting the new|pulling/i.test(st.message || '')) {
        idx = 2;
        pct = pct || 48;
      } else if (st.stage === 'install' || st.stage === 'verify' || /installing|restarting|verifying/i.test(st.message || '')) {
        idx = 3;
        pct = pct || 78;
      } else if (st.state === 'updated') {
        idx = 4;
        pct = 100;
      } else if (st.state === 'available' || st.state === 'current') {
        idx = 0;
        pct = 100;
      } else if (st.state === 'checking' || st.pending === 'check') {
        idx = 0;
        pct = pct || 25;
      } else if (st.pending === 'update' || st.state === 'updating') {
        idx = skipBackup ? 2 : 1;
        pct = pct || 30;
      }

      barFill.style.width = `${Math.max(8, Math.min(100, pct))}%`;
      meta.dataset.pct = String(pct);
      meta.textContent = meta.dataset.elapsed ? `${pct}% · ${meta.dataset.elapsed}` : `${pct}%`;
      title.textContent = st.message || (isBusy ? t('Updating Noetrel…') : t('Update progress'));
      setStageIndex(idx, {
        skipBackup,
        allDone: st.state === 'updated' || st.state === 'current' || st.state === 'available',
        failed: st.state === 'failed' || st.state === 'rolledback',
      });
      if (st.message) pushLog(st.message);
    });
  })();

  // 5.1.0: Universal Image Generation Engines & Cloud ComfyUI Panel (#n50-img-engines)
  (() => {
    const gpuPage = document.querySelector('section.settings-page[data-page="models-gpu"]');
    if (!gpuPage || document.getElementById('n50-img-engines')) return;
    const card = el('div', 'pl-card n50-img-engines');
    card.id = 'n50-img-engines';
    card.setAttribute('data-noauto', '');
    card.setAttribute('data-nodirty', '');

    const h = el('h3', '', t('Image generation engines & Cloud ComfyUI'));
    const lead = el('p', 'muted small', t('Pick your default engine for generated images, add Cloud ComfyUI, or mark any API provider as image-capable. Smart Auto routes text-heavy designs (postcards, posters, logos) to OpenAI or Grok when available and uses ComfyUI for local art, characters, and workflows.'));

    const defRow = el('label', 'n50-ie-field');
    defRow.append(el('span', 'small', t('Default image engine')));
    const defSel = document.createElement('select');
    defSel.id = 'n50-ie-default';
    defRow.append(defSel);

    const verifyRow = el('label', 'n50-toggle-row');
    const verifyCb = document.createElement('input');
    verifyCb.type = 'checkbox';
    verifyCb.id = 'n50-ie-verify';
    verifyCb.checked = true;
    verifyRow.append(el('span', 'small', t('Auto-verify generated images (Vision Self-Critique)')), verifyCb);

    const cloudUrlRow = el('label', 'n50-ie-field');
    cloudUrlRow.append(el('span', 'small', t('Cloud ComfyUI URL')));
    const cloudUrlInp = document.createElement('input');
    cloudUrlInp.type = 'url';
    cloudUrlInp.id = 'n50-ie-cloud-url';
    cloudUrlInp.placeholder = 'https://cloud.comfy.org';
    cloudUrlRow.append(cloudUrlInp);

    const cloudKeyRow = el('label', 'n50-ie-field');
    const cloudKeyLbl = el('span', 'small', t('Cloud ComfyUI API key'));
    const cloudKeyInp = document.createElement('input');
    cloudKeyInp.type = 'password';
    cloudKeyInp.id = 'n50-ie-cloud-key';
    cloudKeyInp.autocomplete = 'off';
    cloudKeyInp.placeholder = t('Stored encrypted in vault');
    cloudKeyRow.append(cloudKeyLbl, cloudKeyInp);

    const provHead = el('strong', 'small', t('Image-capable API providers'));
    const provList = el('div', 'n50-ie-provs');

    const actions = el('p', 'actions-left');
    const saveBtn = el('button', '', t('Save image engines'));
    saveBtn.type = 'button';
    const saveMsg = el('span', 'muted small', '');
    actions.append(saveBtn, saveMsg);

    card.append(h, lead, defRow, verifyRow, cloudUrlRow, cloudKeyRow, provHead, provList, actions);
    const gpuCard = gpuPage.querySelector('.gpu-card');
    if (gpuCard) gpuCard.insertAdjacentElement('afterend', card);
    else gpuPage.append(card);

    let provControls = [];
    const loadEngines = async () => {
      const r = await fetch('/api/studio/engines', { credentials: 'same-origin' }).catch(() => null);
      const d = r?.ok ? await r.json().catch(() => null) : null;
      if (!d) return;
      const st = d.status || {};
      const prefs = d.prefs || {};
      const opts = [
        ['auto', t('Smart Auto (text-aware routing)')],
        ['comfyui', `${t('Local / Remote ComfyUI')}${st.comfyui ? ` (${t('ready')})` : ''}`],
        ['comfyui-cloud', `${t('Cloud ComfyUI')}${st.comfyuiCloud ? ` (${t('configured')})` : ''}`],
        ['openai', `${t('OpenAI (gpt-image-1)')}${st.openai ? ` (${t('ready')})` : ''}`],
        ['grok', `${t('Grok Imagine (xAI)')}${st.grok ? ` (${t('ready')})` : ''}`],
      ];
      for (const p of d.providers || []) {
        if (p.imageCapable) opts.push([`provider:${p.id}`, `${p.label}${p.imageModel ? ` (${p.imageModel})` : ''}`]);
      }
      defSel.replaceChildren(
        ...opts.map(([val, text]) => {
          const o = document.createElement('option');
          o.value = val;
          o.textContent = text;
          return o;
        }),
      );
      defSel.value = prefs.defaultEngine || 'auto';
      verifyCb.checked = prefs.visionVerify !== false;
      cloudUrlInp.value = prefs.cloudComfyUrl || '';
      cloudKeyInp.value = '';
      cloudKeyInp.placeholder = d.cloudComfyHasKey ? t('Saved in vault — enter new key to replace') : t('Stored encrypted in vault');

      provControls = [];
      provList.replaceChildren();
      if (!(d.providers || []).length) {
        provList.append(el('p', 'muted small', t('Add an OpenAI-compatible provider in Models first to enable it for image generation.')));
      } else {
        for (const p of d.providers) {
          if (p.basalt) continue;
          const row = el('div', 'n50-ie-prov-row');
          const lbl = el('label', 'n50-ie-prov-chk');
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = Boolean(p.imageCapable);
          lbl.append(cb, el('span', 'small', p.label));
          const mod = document.createElement('input');
          mod.type = 'text';
          mod.className = 'n50-ie-model';
          mod.value = p.imageModel || '';
          mod.placeholder = t('Optional image model');
          row.append(lbl, mod);
          provControls.push({ id: p.id, cb, mod });
          provList.append(row);
        }
      }
    };

    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      saveMsg.textContent = t('Saving…');
      const payload = {
        defaultEngine: defSel.value,
        visionVerify: verifyCb.checked,
        cloudComfyUrl: cloudUrlInp.value.trim(),
        providers: provControls.map((x) => ({ id: x.id, imageCapable: x.cb.checked, imageModel: x.mod.value.trim() })),
      };
      if (cloudKeyInp.value.trim()) payload.cloudComfyKey = cloudKeyInp.value.trim();
      const r = await fetch('/api/studio/engines', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(() => null);
      saveBtn.disabled = false;
      saveMsg.textContent = r?.ok ? t('Image engine settings saved.') : t('Could not save image engines.');
      if (r?.ok) void loadEngines();
    });

    window.addEventListener('basalt-change',()=>void loadEngines());
    // Load whenever GPU settings page opens
    const obs = new MutationObserver(() => {
      if (!gpuPage.hidden) void loadEngines();
    });
    obs.observe(gpuPage, { attributes: true, attributeFilter: ['hidden'] });
    if (!gpuPage.hidden) void loadEngines();
  })();

  window.addEventListener('noetrel:space', (e) => {
    const id = e?.detail?.id;
    if (id) applySpaceAura(id);
  });

  // Register on dock
  window.__noetrelDock = Object.assign(window.__noetrelDock || {}, {
    openWorkbench,
    openQuickDrawer,
  });

  // 7.16.0: Live Context Fill Indicator above #composer with 1-click Compact when >= 70%
  const composerEl = document.getElementById('composer');
  const ctxPill = el('div', 'n50-ctx-pill');
  ctxPill.id = 'n50-ctx-pill';
  ctxPill.hidden = true;
  const ctxTrack = el('span', 'n50-ctx-track');
  const ctxFill = el('span', 'n50-ctx-fill');
  ctxTrack.appendChild(ctxFill);
  const ctxTxt = el('span', 'small muted', '');
  const ctxCompact = el('button', 'ghost small', t('Compact'));
  ctxCompact.type = 'button';
  ctxCompact.hidden = true;
  ctxCompact.addEventListener('click', () => runCompact?.());
  ctxPill.append(ctxTrack, ctxTxt, ctxCompact);
  if (composerEl) composerEl.before(ctxPill);

  // Initial sync of active Space + Sandbox + Mission status + quiet Organize momentum badge + Context fill + Community unread
  let orgChecked = false;
  const syncLive = async () => {
    const conv = typeof getConv === 'function' ? getConv() : null;
    const qs = new URLSearchParams();
    if (conv?.id) qs.set('convId', conv.id);
    if (getWs()) qs.set('ws', getWs());
    const r = await fetch(`/api/right-panel/live?${qs.toString()}`, { credentials: 'same-origin' }).catch(() => null);
    const d = r?.ok ? await r.json() : null;
    if (d?.activeSpace) applySpaceAura(d.activeSpace);
    else applySpaceAura(activeSpace);
    const footMeta = document.getElementById('n50-side-foot-meta');
    if (footMeta && d) {
      footMeta.textContent = `${getWs()} · ${d.totalMemories || 0} ${t('Memory')}`;
    }
    const pct = Number(d?.context?.percentUsed ?? d?.contextPct ?? 0);
    if (pct >= 35 && conv?.id) {
      ctxPill.hidden = false;
      ctxPill.dataset.level = pct >= 85 ? 'high' : pct >= 70 ? 'warn' : 'ok';
      ctxFill.style.width = `${Math.min(100, Math.max(4, pct))}%`;
      ctxTxt.textContent = `${pct}% ${t('context used')}`;
      ctxCompact.hidden = pct < 70 || conv.channel === 'group' || Boolean(conv.partner);
    } else {
      ctxPill.hidden = true;
    }
    const activeRuns = Array.isArray(d?.runs) ? d.runs.filter((x) => x.status === 'running' || x.status === 'paused').length : 0;
    missionDot.hidden = activeRuns === 0;
    runPill.hidden = activeRuns === 0;
    if (activeRuns > 0) runText.textContent = `${activeRuns} ${t('active')}`;
    if (!document.body.classList.contains('member') && !document.body.classList.contains('demo')) {
      const cr = await fetch('/api/community/pulse', { credentials: 'same-origin' }).catch(() => null);
      const cd = cr?.ok ? await cr.json().catch(() => null) : null;
      const latestDigest = cd?.digest?.[0]?.createdAt ?? '';
      let seenDigest = '';
      try { seenDigest = localStorage.getItem('noetrel.commSeen') || ''; } catch { /* ignore */ }
      commDot.hidden = !latestDigest || latestDigest === seenDigest;
      bCommunity.onclick = null;
      if (latestDigest) {
        bCommunity.dataset.latestDigest = latestDigest;
      }
    }
    if (!orgChecked) {
      orgChecked = true;
      const orgBtn = document.getElementById('n50-org-btn');
      if (orgBtn) {
        const pr = await fetch('/api/chats/organize/plan', { credentials: 'same-origin' }).catch(() => null);
        const plan = pr?.ok ? await pr.json().catch(() => null) : null;
        const count = (plan?.suggestedProjects?.length || 0) + (plan?.moveToExisting?.length || 0) + (plan?.staleOneOffs?.length ? 1 : 0);
        if (count > 0) orgBtn.textContent = `${t('Organize')} (${count})`;
      }
    }
  };
  bCommunity.addEventListener('click', () => {
    if (bCommunity.dataset.latestDigest) {
      try { localStorage.setItem('noetrel.commSeen', bCommunity.dataset.latestDigest); } catch { /* ignore */ }
    }
    commDot.hidden = true;
  });
  let syncing = false;
  const refreshLive = async () => {
    if (document.hidden || syncing) return;
    syncing = true;
    try { await syncLive(); } finally { syncing = false; }
  };
  void refreshLive();
  document.addEventListener('visibilitychange', refreshLive);
  setInterval(refreshLive, 60_000);
}

function initWorkspaceSize() {
  const link = document.getElementById('coding-link');
  if (!link) return;
  const grip = el('div', 'workspace-size');
  grip.id = 'workspace-size';
  grip.tabIndex = 0;
  grip.setAttribute('role', 'separator');
  grip.setAttribute('aria-orientation', 'horizontal');
  grip.setAttribute('aria-controls', 'coding-link');
  grip.setAttribute('aria-label', t('Resize coding workspace'));
  grip.title = t('Drag to resize. Double-click to reset.');
  link.after(grip);
  const key = 'noetrel.workspace.height';
  const low = 40, normal = 64;
  let wanted = normal;
  try { wanted = Number(localStorage.getItem(key)) || normal; } catch {}
  const max = () => Math.max(low, Math.min(360, Math.floor(link.parentElement.clientHeight * .4)));
  function apply(height, save = false) {
    const px = Math.round(Math.max(low, Math.min(max(), height)));
    link.style.setProperty('--workspace-size', px + 'px');
    grip.setAttribute('aria-valuemin', String(low));
    grip.setAttribute('aria-valuemax', String(max()));
    grip.setAttribute('aria-valuenow', String(px));
    if (save) {
      wanted = px;
      try { localStorage.setItem(key, String(px)); } catch {}
    }
  }
  new ResizeObserver(() => apply(wanted)).observe(link.parentElement);
  apply(wanted);
  let start;
  grip.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !e.isPrimary) return;
    start = { y: e.clientY, height: link.offsetHeight };
    grip.setPointerCapture(e.pointerId);
  });
  grip.addEventListener('pointermove', e => {
    if (start && grip.hasPointerCapture(e.pointerId)) apply(start.height + e.clientY - start.y);
  });
  grip.addEventListener('pointerup', e => {
    if (start && grip.hasPointerCapture(e.pointerId)) apply(start.height + e.clientY - start.y, true);
  });
  grip.addEventListener('lostpointercapture', () => { start = null; apply(wanted); });
  grip.addEventListener('dblclick', () => apply(normal, true));
  grip.addEventListener('keydown', e => {
    const sizes = { ArrowUp: link.offsetHeight - 12, ArrowDown: link.offsetHeight + 12, Home: low, End: max(), Enter: normal };
    if (!Object.hasOwn(sizes, e.key)) return;
    e.preventDefault();
    apply(sizes[e.key], true);
  });
}
