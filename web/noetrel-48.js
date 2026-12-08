// 4.8.0: Marquee UI Upgrades —
//   1. Complete Right Panel Rewrite ("Live Command Inspector": Context Ring, Living Memory Graph, Live Mission Control, Workspace Pulse)
//   2. Interactive Live Canvas ("Noetrel Canvas") split-screen co-creation studio
//   3. Noetrel Spaces 1-click environment switcher in the left sidebar
//   4. Live Screen + Voice Co-Pilot (tab/screen capture + voice-to-code dictation)
//   5. Per-Companion Model Pickers in Group Chats (inline for 2 bots, 2x2 grid for 3-4 bots next to +)
//   6. Opt-In Auto-Update toggle (default OFF) in Settings → Updates
import { t } from './naming.js';
import { normalizeVoiceCode } from './coder-tools.js';

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

let wired48 = false;

export function initNoetrel48({ getConv, getWorkspace, getInput, sendText, getModels } = {}) {
  if (wired48 || typeof document === 'undefined') return;
  wired48 = true;
  const input = typeof getInput === 'function' ? getInput() : document.getElementById('input');

  // --- 1. Noetrel Spaces Switcher (Left Sidebar) with instant live accent theming ---
  const SPACE_PALETTES = {
    'deep-code': { solid: '#7c5cfc', soft: 'rgba(124, 92, 252, 0.16)', glow: 'rgba(124, 92, 252, 0.42)', line: 'rgba(124, 92, 252, 0.52)', text: '#a78bfa', btn: 'linear-gradient(135deg, #7c5cfc, #5b3df5)' },
    personal: { solid: '#ec4899', soft: 'rgba(236, 72, 153, 0.16)', glow: 'rgba(236, 72, 153, 0.42)', line: 'rgba(236, 72, 153, 0.52)', text: '#f472b6', btn: 'linear-gradient(135deg, #ec4899, #db2777)' },
    homelab: { solid: '#06b6d4', soft: 'rgba(6, 182, 212, 0.16)', glow: 'rgba(6, 182, 212, 0.42)', line: 'rgba(6, 182, 212, 0.52)', text: '#22d3ee', btn: 'linear-gradient(135deg, #06b6d4, #0891b2)' },
    studio: { solid: '#f59e0b', soft: 'rgba(245, 158, 11, 0.16)', glow: 'rgba(245, 158, 11, 0.42)', line: 'rgba(245, 158, 11, 0.52)', text: '#fbbf24', btn: 'linear-gradient(135deg, #f59e0b, #d97706)' },
  };
  const applySpaceTheme = (sp, announce = false) => {
    if (!sp?.id) return;
    document.documentElement.dataset.space = sp.id;
    const pal = SPACE_PALETTES[sp.id] || SPACE_PALETTES['deep-code'];
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty('--accent-solid', pal.solid);
    rootStyle.setProperty('--accent-soft', pal.soft);
    rootStyle.setProperty('--acc-glow', pal.glow);
    rootStyle.setProperty('--accent-glow', pal.glow);
    rootStyle.setProperty('--acc-line', pal.line);
    rootStyle.setProperty('--accent-text', pal.text);
    rootStyle.setProperty('--btn-fill', pal.btn);
    if (announce) {
      let toast = document.getElementById('n48-space-toast');
      if (!toast) {
        toast = el('div', 'n48-space-toast');
        toast.id = 'n48-space-toast';
        document.body.append(toast);
      }
      toast.textContent = `${sp.icon || '✦'} ${sp.name} — ${sp.description || ''}`;
      toast.classList.add('show');
      clearTimeout(toast._t);
      toast._t = setTimeout(() => toast.classList.remove('show'), 2600);
    }
  };
  const sidebar = document.getElementById('sidebar') || document.querySelector('aside.sidebar, nav#sidebar');
  const spacesBar = el('div', 'n48-spaces');
  spacesBar.id = 'n48-spaces';
  const loadSpaces = async (announceId = null) => {
    try {
      const r = await fetch('/api/spaces', { credentials: 'same-origin' });
      const d = r.ok ? await r.json() : null;
      const spaces = Array.isArray(d?.spaces) ? d.spaces : [];
      if (!spaces.length) return;
      const activeSp = spaces.find((x) => x.id === (announceId || d?.active?.id)) || spaces[0];
      applySpaceTheme(activeSp, Boolean(announceId));
      spacesBar.replaceChildren();
      for (const sp of spaces) {
        const b = el('button', `n48-space-pill${sp.id === activeSp.id ? ' active' : ''}`, `${sp.icon} ${sp.name}`);
        b.type = 'button';
        b.title = sp.description;
        b.addEventListener('click', async () => {
          applySpaceTheme(sp, true);
          for (const sib of spacesBar.querySelectorAll('.n48-space-pill')) sib.classList.toggle('active', sib === b);
          await fetch('/api/spaces/active', {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: sp.id }),
          }).catch(() => {});
          void refreshInspector();
        });
        spacesBar.append(b);
      }
      if (sidebar && !spacesBar.parentElement) {
        const head = sidebar.querySelector('.side-head, header');
        if (head?.nextSibling) sidebar.insertBefore(spacesBar, head.nextSibling);
        else sidebar.prepend(spacesBar);
      }
    } catch {
      // Ignore if offline.
    }
  };
  void loadSpaces();

  // --- 2. Interactive Live Canvas ("Noetrel Canvas") ---
  const canvasDlg = el('dialog', 'n48-canvas-dlg');
  canvasDlg.id = 'n48-canvas-dlg';
  document.body.append(canvasDlg);

  const openCanvas = async (initialTitle = 'Live Canvas', initialContent = '') => {
    const conv = typeof getConv === 'function' ? getConv() : null;
    const convId = conv?.id || 'global';
    canvasDlg.replaceChildren();

    const head = el('div', 'n48-canvas-head');
    const titleIn = el('input', 'n48-canvas-title');
    titleIn.type = 'text';
    titleIn.value = initialTitle;
    const kindSel = el('select', 'n48-canvas-kind');
    for (const k of ['html', 'svg', 'markdown', 'code']) kindSel.append(new Option(k.toUpperCase(), k));
    const saveBtn = el('button', 'ghost small', t('Save'));
    saveBtn.type = 'button';
    const refineBtn = el('button', 'button small', t('Refine with Noetrel'));
    refineBtn.type = 'button';
    const dlBtn = el('button', 'ghost small', t('Download'));
    dlBtn.type = 'button';
    const closeBtn = el('button', 'ghost small', t('Close'));
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => canvasDlg.close());
    head.append(titleIn, kindSel, saveBtn, refineBtn, dlBtn, closeBtn);

    const split = el('div', 'n48-canvas-split');
    const editor = el('textarea', 'n48-canvas-src');
    editor.placeholder = t('Write or co-create HTML, SVG, Markdown, or code here…');
    editor.value = initialContent || '<div style="font-family:system-ui;padding:24px;color:#e5e7eb;background:#0b0d14;min-height:100vh">\n  <h2>Noetrel Live Canvas</h2>\n  <p>Edit on the left or click "Refine with Noetrel" to co-create live.</p>\n</div>';
    const frame = el('iframe', 'n48-canvas-preview');
    frame.setAttribute('sandbox', 'allow-scripts');
    split.append(editor, frame);

    const syncPreview = () => {
      const k = kindSel.value;
      if (k === 'html' || k === 'svg') {
        frame.srcdoc = editor.value;
      } else {
        const esc = editor.value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        frame.srcdoc = `<!doctype html><html><body style="font-family:ui-monospace,Consolas,monospace;background:#0b0d14;color:#e5e7eb;padding:18px;white-space:pre-wrap;margin:0">${esc}</body></html>`;
      }
    };
    editor.addEventListener('input', syncPreview);
    kindSel.addEventListener('change', syncPreview);

    saveBtn.addEventListener('click', async () => {
      await fetch('/api/canvas', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: `cv-${convId}`, conversationId: convId, title: titleIn.value, kind: kindSel.value, content: editor.value }),
      }).catch(() => {});
      saveBtn.textContent = t('Saved');
      setTimeout(() => { saveBtn.textContent = t('Save'); }, 1500);
    });

    refineBtn.addEventListener('click', () => {
      const ask = prompt(t('How should Noetrel refine this canvas?'));
      if (!ask?.trim()) return;
      canvasDlg.close();
      const msg = `Refine my Live Canvas ("${titleIn.value}", ${kindSel.value}): ${ask.trim()}\n\n\`\`\`${kindSel.value}\n${editor.value.slice(0, 6000)}\n\`\`\``;
      if (typeof sendText === 'function') sendText(msg);
      else if (input) {
        input.value = msg;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      }
    });

    dlBtn.addEventListener('click', () => {
      const ext = kindSel.value === 'markdown' ? 'md' : kindSel.value === 'code' ? 'txt' : kindSel.value;
      const blob = new Blob([editor.value], { type: 'text/plain;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${(titleIn.value || 'canvas').toLowerCase().replace(/[^a-z0-9-]+/g, '-')}.${ext}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });

    canvasDlg.append(head, split);
    canvasDlg.showModal();
    syncPreview();
    if (!initialContent) {
      void fetch(`/api/canvas?convId=${encodeURIComponent(convId)}`, { credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          const first = Array.isArray(d?.docs) ? d.docs[0] : null;
          if (first?.content) {
            titleIn.value = first.title || titleIn.value;
            kindSel.value = first.kind || 'html';
            editor.value = first.content;
            syncPreview();
          }
        })
        .catch(() => {});
    }
  };

  // --- 3. Live Screen + Voice Co-Pilot ---
  const startCoPilot = async () => {
    let screenSummary = '';
    if (navigator.mediaDevices?.getDisplayMedia) {
      try {
        const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        const track = stream.getVideoTracks()[0];
        const settings = track?.getSettings?.() ?? {};
        screenSummary = `[Screen Co-Pilot attached: ${track?.label || 'shared screen'} (${settings.width || '?'}x${settings.height || '?'})]`;
        stream.getTracks().forEach((tr) => tr.stop());
      } catch {
        // User cancelled screen picker — still allow voice dictation.
      }
    }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SR) {
      const rec = new SR();
      rec.lang = document.documentElement.lang || 'en-US';
      rec.interimResults = false;
      rec.onresult = (ev) => {
        const raw = ev.results?.[0]?.[0]?.transcript || '';
        const clean = normalizeVoiceCode(raw);
        if (!clean || !input) return;
        input.value = screenSummary ? `${screenSummary}\n${clean}` : clean;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      };
      rec.start();
    } else if (screenSummary && input) {
      input.value = `${screenSummary}\n`;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    }
  };

  // Mount Canvas + Co-Pilot buttons into the Coder Workstation bar
  const mount48Chips = () => {
    const bar = document.getElementById('coder-workstation-bar') || document.querySelector('#chat-head .chat-head-right, #chat-head');
    if (!bar) return;
    if (!document.getElementById('n48-canvas-chip')) {
      const b = el('button', 'ghost small coder-git-chip', t('Canvas'));
      b.type = 'button';
      b.id = 'n48-canvas-chip';
      b.title = t('Open Interactive Live Canvas');
      b.addEventListener('click', () => void openCanvas());
      bar.append(b);
    }
    if (!document.getElementById('n48-copilot-chip')) {
      const c = el('button', 'ghost small coder-git-chip', t('Co-Pilot'));
      c.type = 'button';
      c.id = 'n48-copilot-chip';
      c.title = t('Share screen & speak a command');
      c.addEventListener('click', () => void startCoPilot());
      bar.append(c);
    }
  };
  setTimeout(mount48Chips, 300);
  document.addEventListener('click', () => setTimeout(mount48Chips, 450));

  // --- 4. Per-Companion Model Pickers in Group Chats (inline for 2, 2x2 grid for 3-4, right next to +) ---
  const groupModelBox = el('div', 'n48-group-models');
  groupModelBox.id = 'n48-group-models';
  groupModelBox.hidden = true;
  let lastGroupKey = '';
  let cachedAvailModels = null;

  const loadAvailableModels = async () => {
    if (Array.isArray(cachedAvailModels) && cachedAvailModels.length) return cachedAvailModels;
    const fromHook = typeof getModels === 'function' ? getModels() : [];
    try {
      const r = await fetch('/api/models/available', { credentials: 'same-origin' });
      const d = r.ok ? await r.json() : null;
      const list = Array.isArray(d?.models) ? d.models : [];
      cachedAvailModels = list.length ? list : fromHook;
    } catch {
      cachedAvailModels = fromHook;
    }
    return cachedAvailModels;
  };

  const refreshGroupModels = async () => {
    const conv = typeof getConv === 'function' ? getConv() : null;
    const composer = document.getElementById('composer');
    if (!composer) return;
    if (!groupModelBox.parentElement) {
      const plusWrap = composer.querySelector('.plus-wrap');
      if (plusWrap?.parentElement) plusWrap.parentElement.insertBefore(groupModelBox, plusWrap.nextSibling);
      else composer.prepend(groupModelBox);
    }
    const isGrp = Boolean(conv && (conv.channel === 'group' || document.getElementById('main')?.classList.contains('in-group')));
    let members = Array.isArray(conv?.group?.members) ? conv.group.members : [];
    if (isGrp && members.length < 2) {
      // Fallback: read visible members from #group-strip-list if conv.group wasn't hydrated yet
      const items = [...document.querySelectorAll('#group-strip-list li')];
      if (items.length >= 2) {
        members = items.map((li, i) => ({ id: li.dataset.id || `m-${i}`, name: (li.textContent || '').trim() || `Bot ${i + 1}` }));
      }
    }
    if (!isGrp || members.length < 2) {
      groupModelBox.hidden = true;
      lastGroupKey = '';
      return;
    }
    const roomId = conv?.group?.id || conv?.channelKey || conv?.id || '';
    const key = `${roomId}:${members.map((m) => m.id).join(',')}`;
    if (key === lastGroupKey) {
      groupModelBox.hidden = false;
      return;
    }
    lastGroupKey = key;
    const models = await loadAvailableModels();
    groupModelBox.replaceChildren();
    groupModelBox.classList.toggle('grid-2x2', members.length > 2);
    const saved = conv?.group?.memberModels ?? {};
    members.forEach((m, idx) => {
      const pill = el('label', `n48-gm-pill spk-dot-${idx % 4}`);
      pill.append(el('span', 'n48-gm-name', m.name));
      const sel = el('select', 'n48-gm-sel');
      sel.append(new Option(t('Default'), ''));
      for (const opt of models) {
        if (conv?.private && !opt.local) continue;
        const val = `${opt.providerId}::${opt.model}`;
        sel.append(new Option(opt.label || opt.model, val));
      }
      const cur = saved[m.id];
      if (cur?.providerId && cur?.model) sel.value = `${cur.providerId}::${cur.model}`;
      sel.addEventListener('change', async () => {
        if (!roomId) return;
        const raw = sel.value;
        const val = raw ? { providerId: raw.split('::')[0], model: raw.split('::').slice(1).join('::') } : null;
        await fetch(`/api/groups/${encodeURIComponent(roomId)}/member-models`, {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ memberModels: { [m.id]: val } }),
        }).catch(() => {});
      });
      pill.append(sel);
      groupModelBox.append(pill);
    });
    groupModelBox.hidden = false;
  };
  const mainEl = document.getElementById('main');
  if (mainEl && typeof MutationObserver === 'function') {
    new MutationObserver(() => void refreshGroupModels()).observe(mainEl, { attributes: true, attributeFilter: ['class'] });
  }
  const stripEl = document.getElementById('group-strip-list');
  if (stripEl && typeof MutationObserver === 'function') {
    new MutationObserver(() => void refreshGroupModels()).observe(stripEl, { childList: true, subtree: true });
  }
  setTimeout(() => void refreshGroupModels(), 500);
  document.addEventListener('click', () => setTimeout(() => void refreshGroupModels(), 300));

  // --- 5. Complete Right Panel Rewrite ("Live Command Inspector" with real glowing Living Memory Graph) ---
  const KIND_COLORS = {
    fact: '#22d3ee',
    preference: '#f472b6',
    decision: '#a78bfa',
    milestone: '#fbbf24',
    rule: '#34d399',
    self: '#60a5fa',
  };

  const renderMemoryGraphSvg = (memories, filterText, onPick) => {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 300 186');
    svg.setAttribute('class', 'n48-mem-svg');
    const defs = document.createElementNS(NS, 'defs');
    defs.innerHTML =
      '<radialGradient id="n48-nebula" cx="50%" cy="50%" r="60%"><stop offset="0%" stop-color="rgba(124,92,252,0.28)"/><stop offset="65%" stop-color="rgba(15,23,42,0.85)"/><stop offset="100%" stop-color="rgba(9,11,18,0.98)"/></radialGradient>' +
      '<filter id="n48-glow" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="2.4" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>';
    svg.append(defs);
    const bg = document.createElementNS(NS, 'rect');
    bg.setAttribute('width', '300'); bg.setAttribute('height', '186'); bg.setAttribute('fill', 'url(#n48-nebula)');
    svg.append(bg);

    const cx = 150;
    const cy = 93;
    for (const r of [34, 62, 86]) {
      const ring = document.createElementNS(NS, 'ellipse');
      ring.setAttribute('cx', String(cx)); ring.setAttribute('cy', String(cy));
      ring.setAttribute('rx', String(Math.round(r * 1.45))); ring.setAttribute('ry', String(Math.round(r * 0.92)));
      ring.setAttribute('class', 'n48-mem-orbit');
      svg.append(ring);
    }

    const q = String(filterText ?? '').trim().toLowerCase();
    const list = memories.filter((m) => !q || (m.full || m.label).toLowerCase().includes(q) || (m.kind || '').toLowerCase().includes(q)).slice(0, 14);
    list.forEach((m, i) => {
      const ang = (i / Math.max(1, list.length)) * Math.PI * 2 - Math.PI / 2;
      const tier = m.pinned ? 0.56 : i % 2 === 0 ? 0.88 : 0.7;
      const x = Math.round(cx + Math.cos(ang) * 116 * tier);
      const y = Math.round(cy + Math.sin(ang) * 74 * tier);
      const color = KIND_COLORS[m.kind] || '#a78bfa';

      const line = document.createElementNS(NS, 'line');
      line.setAttribute('x1', String(cx)); line.setAttribute('y1', String(cy));
      line.setAttribute('x2', String(x)); line.setAttribute('y2', String(y));
      line.setAttribute('stroke', color);
      line.setAttribute('stroke-opacity', m.pinned ? '0.55' : '0.28');
      line.setAttribute('stroke-width', m.pinned ? '1.6' : '1');
      svg.append(line);

      const g = document.createElementNS(NS, 'g');
      g.setAttribute('class', 'n48-mem-pt');
      const dot = document.createElementNS(NS, 'circle');
      dot.setAttribute('cx', String(x)); dot.setAttribute('cy', String(y));
      dot.setAttribute('r', m.pinned ? '6.5' : '4.8');
      dot.setAttribute('fill', color);
      dot.setAttribute('filter', 'url(#n48-glow)');
      const tip = document.createElementNS(NS, 'title');
      tip.textContent = `[${m.kind}] ${m.full || m.label}`;
      dot.append(tip);
      g.append(dot);

      if (i < 8 || m.pinned) {
        const lbl = document.createElementNS(NS, 'text');
        lbl.setAttribute('x', String(x + (x >= cx ? 9 : -9)));
        lbl.setAttribute('y', String(y + 3));
        lbl.setAttribute('text-anchor', x >= cx ? 'start' : 'end');
        lbl.setAttribute('class', 'n48-mem-lbl');
        lbl.textContent = (m.label || '').slice(0, 16);
        g.append(lbl);
      }
      g.addEventListener('click', () => onPick?.(m));
      svg.append(g);
    });

    const coreHalo = document.createElementNS(NS, 'circle');
    coreHalo.setAttribute('cx', String(cx)); coreHalo.setAttribute('cy', String(cy)); coreHalo.setAttribute('r', '17');
    coreHalo.setAttribute('fill', 'rgba(34,211,238,0.18)');
    const core = document.createElementNS(NS, 'circle');
    core.setAttribute('cx', String(cx)); core.setAttribute('cy', String(cy)); core.setAttribute('r', '10');
    core.setAttribute('class', 'n48-mem-core');
    core.setAttribute('filter', 'url(#n48-glow)');
    svg.append(coreHalo, core);
    return svg;
  };

  let lastMemories = [];
  let memFilter = '';
  let pickedMem = null;

  const refreshInspector = async () => {
    const host = document.getElementById('n48-inspector');
    if (!host) return;
    const conv = typeof getConv === 'function' ? getConv() : null;
    const ws = typeof getWorkspace === 'function' ? getWorkspace() : '';
    try {
      const qs = new URLSearchParams();
      if (conv?.id) qs.set('convId', conv.id);
      if (ws) qs.set('ws', ws);
      const r = await fetch(`/api/right-panel/live?${qs.toString()}`, { credentials: 'same-origin' });
      if (!r.ok) return;
      const d = await r.json();
      lastMemories = Array.isArray(d.memories) ? d.memories : [];
      host.replaceChildren();

      // Card A: Live Context Ring + Model Pulse
      const c1 = el('section', 'n48-card');
      const pct = Number(d.context?.percentUsed ?? 0);
      const circ = 100;
      const ringWrap = el('div', 'n48-ctx-row');
      const NS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('viewBox', '0 0 36 36');
      svg.setAttribute('class', 'n48-ring');
      const bg = document.createElementNS(NS, 'circle');
      bg.setAttribute('cx', '18'); bg.setAttribute('cy', '18'); bg.setAttribute('r', '15.9'); bg.setAttribute('class', 'n48-ring-bg');
      const fg = document.createElementNS(NS, 'circle');
      fg.setAttribute('cx', '18'); fg.setAttribute('cy', '18'); fg.setAttribute('r', '15.9'); fg.setAttribute('class', 'n48-ring-fg');
      fg.setAttribute('stroke-dasharray', `${pct} ${circ}`);
      svg.append(bg, fg);
      const meta = el('div', 'n48-ctx-meta');
      meta.append(
        el('strong', '', `${pct}% ${t('context used')}`),
        el('div', 'muted small', `${(d.context?.usedTokens ?? 0).toLocaleString()} / ${(d.context?.windowTokens ?? 128000).toLocaleString()} tokens`),
      );
      if (d.scorecard?.[0]) {
        meta.append(el('div', 'muted small', `${d.scorecard[0].model} · ${d.scorecard[0].successRate}% ok`));
      }
      ringWrap.append(svg, meta);
      c1.append(el('h4', '', t('Live context & model')), ringWrap);

      // Card B: Interactive Living Memory Graph (Real Memories + Click-to-Inspect)
      const c2 = el('section', 'n48-card');
      const mHead = el('div', 'n48-card-head');
      const countLabel = d.totalMemories ? `${t('Living memory graph')} (${d.totalMemories})` : t('Living memory graph');
      mHead.append(el('h4', '', countLabel));
      const mSearch = el('input', 'n48-mem-search');
      mSearch.type = 'search';
      mSearch.placeholder = t('Filter nodes…');
      mSearch.value = memFilter;
      const graphSlot = el('div', 'n48-mem-graph');
      const detailSlot = el('div', 'n48-mem-detail small');
      const drawDetail = () => {
        if (!pickedMem) {
          detailSlot.textContent = lastMemories.length
            ? t('Click any node to inspect a memory.')
            : t('No saved memories yet.');
          return;
        }
        detailSlot.replaceChildren(
          el('strong', '', `[${pickedMem.kind}] `),
          document.createTextNode(pickedMem.full || pickedMem.label),
        );
      };
      const drawGraph = () => {
        graphSlot.replaceChildren(renderMemoryGraphSvg(lastMemories, memFilter, (m) => {
          pickedMem = m;
          drawDetail();
        }));
      };
      mSearch.addEventListener('input', () => {
        memFilter = mSearch.value;
        drawGraph();
      });
      drawGraph();
      drawDetail();
      c2.append(mHead, mSearch, graphSlot, detailSlot);

      // Card C: Live Mission Control & Quick Actions
      const c3 = el('section', 'n48-card');
      c3.append(el('h4', '', t('Live mission & workspace')));
      const runs = Array.isArray(d.runs) ? d.runs : [];
      if (runs.length) {
        for (const run of runs.slice(0, 3)) {
          c3.append(el('div', 'n48-run-pill small', `● [${run.role}] ${run.title} · step ${run.step}`));
        }
      } else {
        c3.append(el('p', 'muted small', t('Ready — no background runs active.')));
      }
      if (d.git?.branch) {
        c3.append(el('div', 'n48-ws-pill small', `⎇ ${d.git.branch} (${d.git.dirty?.length ?? 0}) · ${d.sandbox?.source || 'default'}`));
      }
      const qActs = el('div', 'n48-quick-acts');
      const cvBtn = el('button', 'ghost small', t('Open canvas'));
      cvBtn.type = 'button';
      cvBtn.addEventListener('click', () => void openCanvas());
      const arBtn = el('button', 'ghost small', t('Archive chat'));
      arBtn.type = 'button';
      arBtn.addEventListener('click', async () => {
        if (!conv?.id) return;
        const ar = await fetch(`/api/conversations/${encodeURIComponent(conv.id)}/safe-archive`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids: [conv.id] }),
        });
        const ad = ar.ok ? await ar.json() : null;
        if (ad?.message) alert(ad.message);
      });
      qActs.append(cvBtn, arBtn);
      c3.append(qActs);

      host.append(c1, c2, c3);
    } catch {
      // Ignore transient errors.
    }
  };
  setTimeout(() => void refreshInspector(), 600);
  setInterval(() => void refreshInspector(), 15_000);
  document.addEventListener('click', () => setTimeout(() => void refreshInspector(), 500));

  // --- 6. Opt-In Auto-Update checkbox in Settings → Updates ---
  const autoCb = document.getElementById('up-auto-install');
  if (autoCb) {
    void fetch('/api/updates/auto-config', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.config) autoCb.checked = d.config.enabled === true;
      })
      .catch(() => {});
    autoCb.addEventListener('change', () => {
      const backupCb = document.getElementById('up-backup');
      void fetch('/api/updates/auto-config', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: autoCb.checked, backupBeforeUpdate: backupCb ? backupCb.checked : true }),
      }).catch(() => {});
    });
  }
}
