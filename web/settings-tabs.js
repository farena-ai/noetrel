// 8.0.0 Premier UI: Clean sticky sub-tabs for the densest Settings pages (Discord, Voice,
// Relationship, Devices, My Details, Phone, Policy).
// Zero DOM control movement: runs after cardify() and tags each `.s3-card` (and merged host section)
// with `data-s3-tab-panel`, so every existing DOM id, tip, autosave listener, and test stays intact.
// Search jumps and `showMe()` automatically switch to the matching tab before scrolling.

const STORE_KEY = 'sara.settingsSubTabs';

/**
 * Declarative sub-tab definitions per mega-page.
 * Each tab lists `match` (lowercased heading substrings or merged host page ids); the first tab
 * acts as the default fallback for unmatched intro cards.
 */
export const MEGA_PAGE_TABS = {
  'co-discord': {
    summary: 'Connect your bot, tune how she joins channels, enable voice presence, and manage multi-companion rules.',
    tabs: [
      { id: 'connect', label: 'Connect & pair', match: ['connection', 'remote work', 'always respond'] },
      { id: 'channels', label: 'Channels & behavior', match: ['servers', 'rooms', 'pictures', 'progress'] },
      { id: 'voice', label: 'Voice channels', match: ['voice channel'] },
      { id: 'advanced', label: 'Bots & commands', match: ['other bots', 'commands'] },
    ],
  },
  'her-voice': {
    summary: 'Pick a free local voice or cloud voice, tune microphone listening, and configure interpreter or meeting modes.',
    tabs: [
      { id: 'speak', label: 'Speaking & listening', match: ['talk with'] },
      { id: 'interpreter', label: 'Interpreter', match: ['interpreter'] },
      { id: 'meetings', label: 'Meetings', match: ['meetings'] },
    ],
  },
  'her-relationship': {
    summary: 'Shape your bond, set deterministic per-person Discord/Telegram boundaries, and tune natural conversation rhythm.',
    tabs: [
      { id: 'bond', label: 'Bond & dials', match: ['your relationship', 'dials', 'intimacy'] },
      { id: 'boundaries', label: 'Exclusivity & boundaries', match: ['exclusivity'] },
      { id: 'realism', label: 'Conversation flow', match: ['conversation flow', 'realism'] },
    ],
  },
  'dh-devices': {
    summary: 'Pair phones and computers, manage sign-in approvals, set up passkeys or 2FA, and protect your recovery codes.',
    tabs: [
      { id: 'pair', label: 'Pair & devices', match: ['offline', 'phone as a helper', 'apps asking', 'household members', 'browser extension'] },
      { id: 'security', label: 'Security & sign-in', match: ['approve new', 'passkeys', 'two-step', 'sign in with'] },
      { id: 'recovery', label: 'Recovery', match: ['lose your token'] },
    ],
  },
  'you-details': {
    summary: 'Keep addresses, sizes, vehicles, insurance, and upkeep handy so she can help without asking twice.',
    tabs: [
      { id: 'essentials', label: 'Essentials', match: ['name and contact', 'date of birth', 'work and emergency'] },
      { id: 'addresses', label: 'Addresses', match: ['home address', 'work address', 'shipping address'] },
      { id: 'records', label: 'Vehicles & accounts', match: ['vehicles', 'insurance', 'loyalty', 'store checks'] },
      { id: 'upkeep', label: 'Car & house upkeep', hosts: ['you-upkeep'], match: ['upkeep'] },
    ],
  },
  'co-phone': {
    summary: 'Connect the phone app, choose alert destinations, set up phone calls, and configure iPhone Shortcuts.',
    tabs: [
      { id: 'alerts', label: 'App & notifications', match: ['phone app', 'notifications'] },
      { id: 'calls', label: 'Calls & devices', match: ['phone calls', 'continue on', 'wear os', 'shared projects'] },
      { id: 'shortcuts', label: 'iPhone Shortcuts', hosts: ['co-shortcuts'], match: ['shortcuts'] },
    ],
  },
  'dh-policy': {
    summary: 'Pin server-wide provider allowances, tool rules, and safety policies for everyone on this host.',
    tabs: [
      { id: 'providers', label: 'Model providers', match: ['provider'] },
      { id: 'tools', label: 'Tools', match: ['tools'] },
      { id: 'safety', label: 'Safety', match: ['safety'] },
    ],
  },
};

function readSaved() {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(STORE_KEY) ?? '{}') || {};
  } catch {
    return {};
  }
}

function writeSaved(pageId, tabId) {
  try {
    const cur = readSaved();
    cur[pageId] = tabId;
    globalThis.localStorage?.setItem(STORE_KEY, JSON.stringify(cur));
  } catch {
    /* private mode */
  }
}

/** Pure classifier: picks the matching tab id for a card heading (or merged host page id). */
export function classifyCardTab(pageId, headingText = '', hostPageId = '') {
  const def = MEGA_PAGE_TABS[pageId];
  if (!def) return '';
  if (hostPageId) {
    const byHost = def.tabs.find((tab) => Array.isArray(tab.hosts) && tab.hosts.includes(hostPageId));
    if (byHost) return byHost.id;
  }
  const h = String(headingText ?? '').toLowerCase();
  for (const tab of def.tabs) {
    if (Array.isArray(tab.match) && tab.match.some((m) => h.includes(m))) return tab.id;
  }
  return def.tabs[0]?.id ?? '';
}

function headingOfCard(card) {
  const h = card.querySelector(':scope > h3:first-child, :scope > .kit-card > h3:first-child, :scope > .kit-card > .card-head > h3, :scope > div:first-child > h3:first-child');
  if (!h) return '';
  return [...h.childNodes]
    .filter((n) => n.nodeType === 3 || (n.nodeType === 1 && !n.matches('button, .tip')))
    .map((n) => n.textContent)
    .join('')
    .trim();
}

/** Shows one tab (or `'all'` for every section at once) on a mega-page. */
export function showPageTab(sec, parts = [], tabId = '', { remember = true } = {}) {
  if (!sec) return;
  const pageId = sec.dataset.page;
  const def = MEGA_PAGE_TABS[pageId];
  if (!def) return;
  const valid = tabId === 'all' || def.tabs.some((x) => x.id === tabId);
  const pick = valid ? tabId : def.tabs[0].id;
  sec.dataset.s3TabActive = pick;

  const bar = sec.querySelector(':scope > .s3-subtabs');
  if (bar) {
    for (const b of bar.querySelectorAll('[data-s3-tab]')) {
      const on = b.dataset.s3Tab === pick;
      b.setAttribute('aria-selected', String(on));
      b.classList.toggle('is-active', on);
      b.tabIndex = on ? 0 : -1;
    }
  }

  for (const panel of sec.querySelectorAll(':scope > [data-s3-tab-panel]')) {
    panel.hidden = pick !== 'all' && panel.dataset.s3TabPanel !== pick;
  }
  for (const part of parts) {
    if (part.dataset.s3TabPanel) {
      part.hidden = pick !== 'all' && part.dataset.s3TabPanel !== pick;
    }
  }
  if (remember) writeSaved(pageId, pick);
}

/**
 * Mounts sticky sub-tabs on a mega-page (after `cardify()` has run on `sec` and its merged `parts`).
 * Safe to call repeatedly when revisiting the page.
 */
export function applyPageTabs(sec, parts = [], t = (s) => s) {
  if (!sec || typeof document === 'undefined') return;
  const pageId = sec.dataset.page;
  const def = MEGA_PAGE_TABS[pageId];
  if (!def) return;

  // Promote any card inside an Advanced fold that belongs to a dedicated sub-tab (e.g., Voice
  // channel on Discord) so dedicated sub-tabs are always directly reachable without expanding More options.
  for (const adv of [...sec.children].filter((n) => n.matches('details.s3-adv'))) {
    const inner = [...adv.children].filter((n) => n.matches('.s3-card'));
    const advDefault = inner[0] ? classifyCardTab(pageId, headingOfCard(inner[0])) : def.tabs.at(-1).id;
    for (const card of inner) {
      const tab = classifyCardTab(pageId, headingOfCard(card));
      if (tab && tab !== advDefault) {
        adv.after(card);
        card.dataset.s3TabPanel = tab;
      }
    }
  }

  // Tag direct card children and Advanced folds once.
  const cards = [...sec.children].filter((n) => n.matches('.s3-card, details.s3-adv'));
  for (const card of cards) {
    if (card.dataset.s3TabPanel) continue;
    if (card.matches('details.s3-adv')) {
      const firstCard = card.querySelector(':scope > .s3-card');
      const tab = firstCard ? classifyCardTab(pageId, headingOfCard(firstCard)) : def.tabs.at(-1).id;
      card.dataset.s3TabPanel = tab;
      continue;
    }
    card.dataset.s3TabPanel = classifyCardTab(pageId, headingOfCard(card));
  }
  for (const part of parts) {
    if (!part.dataset.s3TabPanel) {
      part.dataset.s3TabPanel = classifyCardTab(pageId, part.dataset.title, part.dataset.page);
    }
  }

  // Only show tabs that actually have content on screen.
  const present = new Set([
    ...cards.map((c) => c.dataset.s3TabPanel),
    ...parts.map((p) => p.dataset.s3TabPanel),
  ]);
  const tabs = def.tabs.filter((tab) => present.has(tab.id));
  if (tabs.length < 2) return;

  let bar = sec.querySelector(':scope > .s3-subtabs');
  if (!bar) {
    bar = document.createElement('div');
    bar.className = 's3-subtabs';
    bar.setAttribute('role', 'tablist');
    bar.setAttribute('aria-label', t(sec.dataset.title));

    const tabBtns = [];
    for (const tab of tabs) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 's3-subtab';
      b.setAttribute('role', 'tab');
      b.dataset.s3Tab = tab.id;
      b.textContent = t(tab.label);
      b.addEventListener('click', () => showPageTab(sec, parts, tab.id));
      tabBtns.push(b);
      bar.append(b);
    }
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = 's3-subtab s3-subtab-all';
    allBtn.setAttribute('role', 'tab');
    allBtn.dataset.s3Tab = 'all';
    allBtn.textContent = t('All sections');
    allBtn.addEventListener('click', () => showPageTab(sec, parts, 'all'));
    tabBtns.push(allBtn);
    bar.append(allBtn);

    bar.addEventListener('keydown', (e) => {
      const idx = tabBtns.indexOf(document.activeElement);
      if (idx < 0) return;
      const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!step) return;
      e.preventDefault();
      const next = tabBtns[(idx + step + tabBtns.length) % tabBtns.length];
      showPageTab(sec, parts, next.dataset.s3Tab);
      next.focus();
    });

    sec.prepend(bar);
  }

  const saved = readSaved()[pageId];
  showPageTab(sec, parts, saved || tabs[0].id, { remember: false });
}

/** Switches the sub-tab of `el`'s Settings page so `el` is visible before `showMe()` scrolls. */
export function revealTabForElement(el) {
  if (!el || typeof el.closest !== 'function') return false;
  const panel = el.closest('[data-s3-tab-panel]');
  if (!panel) return false;
  const page = panel.closest('.settings-page[data-page]');
  if (!page) return false;
  const hostId = page.dataset.host;
  const host = hostId ? document.querySelector(`#settings .settings-page[data-page="${hostId}"]`) : page;
  const tabId = panel.dataset.s3TabPanel;
  if (!host || !tabId) return false;
  const btn = host.querySelector(`:scope > .s3-subtabs [data-s3-tab="${CSS.escape(tabId)}"]`);
  if (btn) {
    btn.click();
    return true;
  }
  return false;
}
