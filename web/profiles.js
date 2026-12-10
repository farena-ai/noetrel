// UI Overhaul Phase 2 (docs/design/NOETREL_UI_PHASES.md):
// 1. Workspace Profiles: one-click layout presets (Personal, Creator Studio, Builder, Everything)
//    that set sidebar pins (web/nav.js) and Simple/Expert level (web/ui-level.js) without removing
//    any feature.
// 2. Calm Top Bar: compact Day tools popover (#day-tools-btn / #day-tools-pop) grouping Capture,
//    Focus, Do not disturb, and What's next while keeping every original button id and handler.
import { t } from './naming.js';
import { DEFAULT_PINS, setPins } from './nav.js';
import { setLevel } from './ui-level.js';

const $ = (s) => document.querySelector(s);
const PROFILE_KEY = 'sara.uiProfile';

/** Pure data for the four Workspace Profiles (exported for unit tests). */
export const WORKSPACE_PROFILES = [
  {
    id: 'personal',
    name: 'Personal',
    desc: 'Everyday chat, Today, calendar, memory and moments',
    level: 'simple',
    pins: ['today', 'planner', 'calendar', 'memory', 'moments'],
  },
  {
    id: 'creator',
    name: 'Creator Studio',
    desc: 'Image studio, audio and video, create, library and projects',
    level: 'simple',
    pins: ['today', 'projects', 'create', 'images', 'av', 'library'],
  },
  {
    id: 'builder',
    name: 'Builder',
    desc: 'Projects, board, work desk, runs, library and add-ons',
    level: 'expert',
    pins: ['today', 'projects', 'board', 'desk', 'runs', 'library', 'addons'],
  },
  {
    id: 'all',
    name: 'Everything',
    desc: 'Full navigation with studios, work desk and developer tools',
    level: 'expert',
    pins: [...new Set([...DEFAULT_PINS, 'images', 'av', 'desk', 'runs'])],
  },
];

/** Returns the profile object by id, or null. */
export const profileById = (id) => WORKSPACE_PROFILES.find((p) => p.id === id) ?? null;

/** Currently saved profile id (or '' if custom/unset). */
export function getProfile() {
  try {
    const id = globalThis.localStorage?.getItem(PROFILE_KEY) ?? '';
    return profileById(id) ? id : '';
  } catch {
    return '';
  }
}

/** Applies a Workspace Profile (sets pins + Simple/Expert level and saves the choice on this device). */
export async function applyProfile(id, o = {}) {
  const p = profileById(id);
  if (!p) throw new Error('Unknown workspace profile.');
  const applyPins = o.setPins ?? setPins;
  const applyLvl = o.setLevel ?? setLevel;
  applyPins(p.pins);
  try {
    globalThis.localStorage?.setItem(PROFILE_KEY, p.id);
  } catch {
    /* private window */
  }
  await applyLvl(p.level);
  syncProfileUi();
  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
    const map = { personal: 'personal', creator: 'studio', builder: 'deep-code', all: 'homelab' };
    window.dispatchEvent(new CustomEvent('noetrel:space', { detail: { id: map[p.id] || 'deep-code' } }));
  }
  return p;
}

function syncProfileUi() {
  if (typeof document === 'undefined') return;
  const active = getProfile();
  const btn = $('#profile-btn');
  const word = $('#profile-word');
  const p = profileById(active);
  if (word) word.textContent = p ? t(p.name) : t('Layout');
  if (btn) btn.setAttribute('aria-pressed', String(Boolean(p)));
  for (const item of document.querySelectorAll('#profile-menu [data-profile]')) {
    item.setAttribute('aria-checked', String(item.dataset.profile === active));
  }
}

function setProfileMenu(open, { focus = false } = {}) {
  const m = $('#profile-menu');
  const b = $('#profile-btn');
  if (!m || !b || m.hidden === !open) return;
  m.hidden = !open;
  b.setAttribute('aria-expanded', String(open));
  if (open && focus) m.querySelector('[data-profile]')?.focus();
}

function placeFixedPop(pop, anchor, minWidth = 220) {
  if (!pop || !anchor || typeof window === 'undefined') return;
  const r = anchor.getBoundingClientRect();
  if (!r || (!r.width && !r.height)) return;
  const w = Math.min(Math.max(minWidth, pop.offsetWidth || minWidth), window.innerWidth - 16);
  pop.style.top = `${Math.round(r.bottom + 6)}px`;
  pop.style.left = `${Math.round(Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w)))}px`;
}

function setDayTools(open, { focus = false } = {}) {
  const pop = $('#day-tools-pop');
  const btn = $('#day-tools-btn');
  if (!pop || !btn || pop.hidden === !open) return;
  pop.hidden = !open;
  btn.setAttribute('aria-expanded', String(open));
  if (open) {
    placeFixedPop(pop, btn, 224);
    if (focus) pop.querySelector('button:not([hidden])')?.focus();
  }
}

function syncDayToolsDot() {
  const dot = $('#day-tools-dot');
  if (!dot) return;
  const dnd = $('#day-dnd-btn')?.getAttribute('aria-pressed') === 'true';
  const count = $('#day-capture-count');
  const hasCaptures = Boolean(count && !count.hidden && count.textContent?.trim());
  dot.hidden = !(dnd || hasCaptures);
}

/** Wires Workspace Profiles and the Day tools popover. */
export function initPhase2Nav(o = {}) {
  // 1. Workspace Profiles popover
  const pBtn = $('#profile-btn');
  const pMenu = $('#profile-menu');
  if (pBtn && pMenu) {
    pBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      o.closeMenus?.();
      setProfileMenu(pMenu.hidden, { focus: e.detail === 0 });
    });
    pMenu.addEventListener('click', (e) => {
      const item = e.target instanceof Element ? e.target.closest('[data-profile]') : null;
      if (!item) return;
      setProfileMenu(false);
      void applyProfile(item.dataset.profile);
    });
    document.addEventListener('click', (e) => {
      if (!pMenu.hidden && e.target instanceof Element && !e.target.closest('#profile-menu, #profile-btn')) setProfileMenu(false);
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !pMenu.hidden) {
        e.stopPropagation();
        setProfileMenu(false);
        pBtn.focus();
      }
    }, true);
    syncProfileUi();
  }

  // 2. Calm Top Bar: Day tools popover
  const dBtn = $('#day-tools-btn');
  const dPop = $('#day-tools-pop');
  if (dBtn && dPop) {
    dBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      o.closeMenus?.();
      setDayTools(dPop.hidden, { focus: e.detail === 0 });
    });
    dPop.addEventListener('click', (e) => {
      if (e.target instanceof Element && e.target.closest('button')) setDayTools(false);
    });
    document.addEventListener('click', (e) => {
      if (!dPop.hidden && e.target instanceof Element && !e.target.closest('#day-tools-pop, #day-tools-btn')) setDayTools(false);
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !dPop.hidden) {
        e.stopPropagation();
        setDayTools(false);
        dBtn.focus();
      }
    }, true);
    window.addEventListener('resize', () => {
      if (!dPop.hidden) placeFixedPop(dPop, dBtn, 224);
    });
    for (const id of ['#day-dnd-btn', '#day-capture-count']) {
      const target = $(id);
      if (target) new MutationObserver(syncDayToolsDot).observe(target, { attributes: true, childList: true, characterData: true });
    }
    syncDayToolsDot();
  }
}

export const relabelPhase2Nav = () => syncProfileUi();
