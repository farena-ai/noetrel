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

export function initNoetrel48({ getConv, getWorkspace, getInput, sendText, getModels, addFiles } = {}) {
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
    // Space colors belong to the switcher. The document accent comes from Appearance.
    const rootStyle = spacesBar.style;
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

  // --- 3. Live Screen + Voice Co-Pilot (7.16.0: captures a real JPEG frame for vision models) ---
  const captureScreenFrame = async (stream) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await new Promise((resolve) => {
      const done = () => resolve();
      video.addEventListener('loadeddata', done, { once: true });
      setTimeout(done, 1500);
      video.play().catch(done);
    });
    const vw = video.videoWidth || 1280;
    const vh = video.videoHeight || 720;
    const scale = Math.min(1, 1280 / Math.max(vw, vh));
    const cw = Math.max(1, Math.round(vw * scale));
    const ch = Math.max(1, Math.round(vh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) return null;
    ctx2d.drawImage(video, 0, 0, cw, ch);
    const blob = await new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.82));
    video.srcObject = null;
    if (!blob) return null;
    return { file: new File([blob], 'screen-copilot.jpg', { type: 'image/jpeg' }), width: cw, height: ch };
  };

  const startCoPilot = async () => {
    let screenSummary = '';
    let attachedRealFrame = false;
    if (navigator.mediaDevices?.getDisplayMedia) {
      let stream = null;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        const track = stream.getVideoTracks()[0];
        const settings = track?.getSettings?.() ?? {};
        const shot = await captureScreenFrame(stream).catch(() => null);
        if (shot?.file && typeof addFiles === 'function') {
          await addFiles([shot.file]);
          attachedRealFrame = true;
          screenSummary = t('Look at this screenshot of my screen ({label}, {w}x{h}):', {
            label: track?.label || t('shared screen'),
            w: shot.width,
            h: shot.height,
          });
        } else {
          screenSummary = `[Screen Co-Pilot: ${track?.label || 'shared screen'} (${settings.width || '?'}x${settings.height || '?'})]`;
        }
      } catch {
        // User cancelled screen picker — still allow voice dictation.
      } finally {
        stream?.getTracks().forEach((tr) => tr.stop());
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
        input.value = screenSummary ? `${screenSummary} ${clean}` : clean;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      };
      rec.onerror = () => {
        if (screenSummary && input && !input.value.trim()) {
          input.value = `${screenSummary} `;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus();
        }
      };
      try {
        rec.start();
      } catch {
        if (screenSummary && input) {
          input.value = `${screenSummary} `;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus();
        }
      }
    } else if ((screenSummary || attachedRealFrame) && input) {
      input.value = screenSummary ? `${screenSummary} ` : '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    }
  };

  // Register Canvas + Co-Pilot on the unified Studio Dock (no loose top-bar buttons).
  const dockApi = (window.__noetrelDock = window.__noetrelDock || {});
  dockApi.openCanvas = () => void openCanvas();
  dockApi.startCoPilot = () => void startCoPilot();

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

  // --- 5. 4.9.3 Living Memory Constellation (Real Animated Force-Directed Canvas) + Tabbed Right Rail ---
  const KIND_COLORS = {
    fact: '#22d3ee',
    preference: '#f472b6',
    decision: '#a78bfa',
    milestone: '#fbbf24',
    rule: '#34d399',
    self: '#60a5fa',
  };
  const STOP = new Set(['that', 'this', 'with', 'from', 'have', 'your', 'they', 'them', 'were', 'been', 'will', 'about', 'into', 'when', 'what', 'there', 'their', 'always', 'never', 'user', 'sara', 'noetrel']);
  const tokensOf = (s) => new Set(String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 4 && !STOP.has(w)));

  const createMemoryConstellation = (memories, filterText, { width = 280, height = 228, onPick, maxNodes = 26 } = {}) => {
    const canvas = document.createElement('canvas');
    canvas.className = 'n48-mem-canvas';
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return canvas;
    ctx.scale(dpr, dpr);

    const q = String(filterText ?? '').trim().toLowerCase();
    const list = memories.slice(0, maxNodes);
    const cx = width / 2;
    const cy = height / 2;

    // Build physics nodes with deterministic seeded initial positions
    const nodes = list.map((m, i) => {
      const ang = (i / Math.max(1, list.length)) * Math.PI * 2 + (i % 3) * 0.37;
      const dist = (m.pinned ? 0.28 : 0.42 + ((i * 29) % 45) / 100) * Math.min(cx, cy) * 0.85;
      const match = !q || (m.full || m.label || '').toLowerCase().includes(q) || (m.kind || '').toLowerCase().includes(q);
      return {
        m,
        x: cx + Math.cos(ang) * dist,
        y: cy + Math.sin(ang) * dist,
        vx: 0,
        vy: 0,
        r: m.pinned ? 6.4 : 4.6,
        color: KIND_COLORS[m.kind] || '#a78bfa',
        toks: tokensOf(m.full || m.label),
        phase: i * 1.13,
        match,
      };
    });

    // Build real semantic edges (shared keywords or same category cluster)
    const edges = [];
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        let shared = 0;
        for (const tk of nodes[i].toks) if (nodes[j].toks.has(tk)) shared++;
        const sameKind = nodes[i].m.kind && nodes[i].m.kind === nodes[j].m.kind;
        if (shared > 0 || (sameKind && ((i + j) % 3 === 0))) {
          edges.push({ a: i, b: j, strength: shared > 0 ? 1 : 0.45, pulse: Math.random(), speed: 0.004 + Math.random() * 0.005 });
        }
      }
    }

    // Subtle background stars
    const stars = Array.from({ length: 28 }, (_, i) => ({
      x: ((i * 73.1) % width),
      y: ((i * 41.7) % height),
      r: (i % 3 === 0 ? 1.1 : 0.65),
      a: 0.14 + (i % 5) * 0.05,
    }));

    let hovered = -1;
    let selected = -1;
    let dragging = -1;
    let rafId = 0;
    let tick = 0;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    const hitIndex = (mx, my) => {
      for (let i = nodes.length - 1; i >= 0; i--) {
        const dx = nodes[i].x - mx;
        const dy = nodes[i].y - my;
        if (dx * dx + dy * dy <= (nodes[i].r + 7) ** 2) return i;
      }
      return -1;
    };

    const coords = (ev) => {
      const rect = canvas.getBoundingClientRect();
      return { x: ((ev.clientX - rect.left) / Math.max(1, rect.width)) * width, y: ((ev.clientY - rect.top) / Math.max(1, rect.height)) * height };
    };

    canvas.addEventListener('pointermove', (ev) => {
      const p = coords(ev);
      if (dragging >= 0) {
        nodes[dragging].x = Math.max(14, Math.min(width - 14, p.x));
        nodes[dragging].y = Math.max(14, Math.min(height - 14, p.y));
        nodes[dragging].vx = 0;
        nodes[dragging].vy = 0;
        return;
      }
      hovered = hitIndex(p.x, p.y);
      canvas.style.cursor = hovered >= 0 ? 'pointer' : 'default';
    });
    canvas.addEventListener('pointerdown', (ev) => {
      const p = coords(ev);
      const idx = hitIndex(p.x, p.y);
      if (idx >= 0) {
        dragging = idx;
        selected = idx;
        onPick?.(nodes[idx].m);
        canvas.setPointerCapture?.(ev.pointerId);
      }
    });
    const endDrag = () => { dragging = -1; };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', () => { if (dragging < 0) hovered = -1; });

    const stepPhysics = () => {
      const pad = 16;
      for (let i = 0; i < nodes.length; i++) {
        const a = nodes[i];
        // Soft pull to center
        a.vx += (cx - a.x) * 0.0022;
        a.vy += (cy - a.y) * 0.0022;
        // Organic breathing drift
        if (!reduced) {
          a.vx += Math.cos(tick * 0.015 + a.phase) * 0.012;
          a.vy += Math.sin(tick * 0.013 + a.phase) * 0.012;
        }
        // Repulsion
        for (let j = i + 1; j < nodes.length; j++) {
          const b = nodes[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const d2 = dx * dx + dy * dy + 28;
          const f = 140 / d2;
          const dist = Math.sqrt(d2);
          const fx = (dx / dist) * f;
          const fy = (dy / dist) * f;
          a.vx -= fx; a.vy -= fy;
          b.vx += fx; b.vy += fy;
        }
      }
      // Spring attraction along real edges
      for (const e of edges) {
        const a = nodes[e.a];
        const b = nodes[e.b];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const target = e.strength > 0.7 ? 52 : 76;
        const f = (dist - target) * 0.0045 * e.strength;
        const fx = (dx / dist) * f;
        const fy = (dy / dist) * f;
        a.vx += fx; a.vy += fy;
        b.vx -= fx; b.vy -= fy;
      }
      for (let i = 0; i < nodes.length; i++) {
        if (i === dragging) continue;
        const n = nodes[i];
        n.vx *= 0.86;
        n.vy *= 0.86;
        n.x = Math.max(pad, Math.min(width - pad, n.x + n.vx));
        n.y = Math.max(pad, Math.min(height - pad, n.y + n.vy));
      }
    };

    const draw = () => {
      if (!canvas.isConnected) {
        cancelAnimationFrame(rafId);
        return;
      }
      tick++;
      if (!reduced || tick < 45) stepPhysics();

      // Deep nebula backdrop
      const grad = ctx.createRadialGradient(cx, cy, 8, cx, cy, Math.max(width, height) * 0.68);
      grad.addColorStop(0, 'rgba(99, 102, 241, 0.22)');
      grad.addColorStop(0.55, 'rgba(15, 23, 42, 0.90)');
      grad.addColorStop(1, 'rgba(7, 9, 16, 0.99)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);

      // Starfield dust
      for (const st of stars) {
        ctx.fillStyle = `rgba(226, 232, 240, ${st.a})`;
        ctx.beginPath();
        ctx.arc(st.x, st.y, st.r, 0, Math.PI * 2);
        ctx.fill();
      }

      const focus = hovered >= 0 ? hovered : selected;
      const neighbors = new Set();
      if (focus >= 0) {
        neighbors.add(focus);
        for (const e of edges) {
          if (e.a === focus) neighbors.add(e.b);
          else if (e.b === focus) neighbors.add(e.a);
        }
      }

      // Draw edges + glowing synaptic pulses
      for (const e of edges) {
        const a = nodes[e.a];
        const b = nodes[e.b];
        const hi = focus >= 0 && (e.a === focus || e.b === focus);
        const dim = (focus >= 0 && !hi) || (!a.match && !b.match);
        ctx.strokeStyle = hi ? a.color : 'rgba(148, 163, 184, 0.45)';
        ctx.globalAlpha = dim ? 0.08 : hi ? 0.72 : e.strength > 0.7 ? 0.34 : 0.16;
        ctx.lineWidth = hi ? 1.4 : 0.9;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();

        // Traveling synaptic pulse
        if (!reduced && !dim && (hi || e.strength > 0.7)) {
          e.pulse = (e.pulse + e.speed) % 1;
          const px = a.x + (b.x - a.x) * e.pulse;
          const py = a.y + (b.y - a.y) * e.pulse;
          ctx.globalAlpha = hi ? 0.95 : 0.6;
          ctx.fillStyle = a.color;
          ctx.beginPath();
          ctx.arc(px, py, hi ? 2.2 : 1.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // Draw nodes with glowing halos
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const isFocus = i === focus;
        const isNeighbor = neighbors.has(i);
        const dim = (focus >= 0 && !isNeighbor) || !n.match;
        const pulseR = n.r + (reduced ? 0 : Math.sin(tick * 0.04 + n.phase) * 0.55);

        ctx.globalAlpha = dim ? 0.16 : 0.24;
        ctx.fillStyle = n.color;
        ctx.beginPath();
        ctx.arc(n.x, n.y, pulseR * 2.2, 0, Math.PI * 2);
        ctx.fill();

        ctx.globalAlpha = dim ? 0.22 : 1;
        ctx.fillStyle = n.color;
        ctx.beginPath();
        ctx.arc(n.x, n.y, isFocus ? pulseR + 1.5 : pulseR, 0, Math.PI * 2);
        ctx.fill();

        if (isFocus) {
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(n.x, n.y, pulseR + 4.5, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      // Draw crisp floating label for focused/hovered node or pinned highlights
      ctx.globalAlpha = 1;
      ctx.font = '10.5px ui-sans-serif, system-ui, sans-serif';
      const labelIdx = focus >= 0 ? [focus] : nodes.map((n, i) => (n.m.pinned && n.match ? i : -1)).filter((i) => i >= 0).slice(0, 4);
      for (const idx of labelIdx) {
        const n = nodes[idx];
        const text = (n.m.label || '').slice(0, focus === idx ? 32 : 16);
        if (!text) continue;
        const tw = ctx.measureText(text).width + 10;
        const lx = Math.max(4, Math.min(width - tw - 4, n.x - tw / 2));
        const ly = n.y - n.r - 20 < 4 ? n.y + n.r + 6 : n.y - n.r - 20;
        ctx.fillStyle = 'rgba(9, 12, 20, 0.86)';
        ctx.strokeStyle = n.color;
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.roundRect(lx, ly, tw, 17, 6);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#f1f5f9';
        ctx.fillText(text, lx + 5, ly + 12);
      }

      if (!reduced) rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);
    return canvas;
  };

  let lastMemories = [];
  window.__noetrelDock = Object.assign(window.__noetrelDock || {}, {
    openMemoryConstellation: async () => {
      const r = await fetch('/api/right-panel/live', { credentials: 'same-origin' }).catch(() => null);
      const d = r?.ok ? await r.json() : null;
      if (d?.memories?.length) lastMemories = d.memories;
      openExpandedMemory();
    },
  });
  let memFilter = '';
  let pickedMem = null;
  let activeTab = 'memory';

  const openExpandedMemory = () => {
    const dlg = document.getElementById('n49-dlg') || canvasDlg;
    dlg.replaceChildren();
    const head = el('div', 'n48-card-head');
    head.append(el('strong', '', `${t('Living memory graph')} (${lastMemories.length})`));
    const close = el('button', 'ghost small', t('Close'));
    close.type = 'button';
    close.addEventListener('click', () => dlg.close());
    head.append(close);
    const detail = el('div', 'n48-mem-detail small', pickedMem ? `[${pickedMem.kind}] ${pickedMem.full || pickedMem.label}` : t('Click or drag any node to explore your memory constellation.'));
    const cvs = createMemoryConstellation(lastMemories, memFilter, {
      width: 820,
      height: 460,
      maxNodes: 48,
      onPick: (m) => {
        pickedMem = m;
        detail.replaceChildren(el('strong', '', `[${m.kind}] `), document.createTextNode(m.full || m.label));
      },
    });
    dlg.append(head, cvs, detail);
    if (!dlg.open) dlg.showModal();
  };

  let lastInspectorSig = '';
  const refreshInspector = async () => {
    const host = document.getElementById('n48-inspector');
    if (!host || document.hidden) return;
    // Skip polling/rebuilding while hidden (e.g. body.n50-ready hides #n48-inspector) or while user is interacting inside it.
    if (host.offsetParent === null || getComputedStyle(host).display === 'none') return;
    if (host.contains(document.activeElement)) return;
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
      const sig = JSON.stringify({
        convId: conv?.id ?? '',
        ws,
        activeTab,
        totalMemories: d.totalMemories ?? 0,
        memIds: lastMemories.map((m) => `${m.id ?? ''}:${m.label ?? ''}:${m.pinned ? 1 : 0}`),
        ctx: d.context ?? null,
        runs: Array.isArray(d.runs) ? d.runs.map((x) => `${x.id}:${x.status}:${x.step}`) : [],
        git: d.git ? `${d.git.branch ?? ''}:${d.git.dirty?.length ?? 0}` : '',
        sandbox: d.sandbox?.source ?? '',
        topModel: d.scorecard?.[0] ? `${d.scorecard[0].model}:${d.scorecard[0].successRate}` : '',
      });
      if (sig === lastInspectorSig && host.childElementCount > 0) return;
      lastInspectorSig = sig;

      const renderTabs = () => {
        host.replaceChildren();
        // Clean 3-pill segmented header so the right panel is never a cluttered wall of boxes
        const tabs = el('div', 'n48-tabs');
        const tabDefs = [
          ['memory', d.totalMemories ? `${t('Memory')} (${d.totalMemories})` : t('Memory')],
          ['live', t('Live')],
          ['workspace', t('Workspace')],
        ];
        for (const [id, label] of tabDefs) {
          const b = el('button', `n48-tab${activeTab === id ? ' active' : ''}`, label);
          b.type = 'button';
          b.addEventListener('click', () => {
            activeTab = id;
            lastInspectorSig = '';
            renderTabs();
          });
          tabs.append(b);
        }
        host.append(tabs);

        if (activeTab === 'memory') {
          const c2 = el('section', 'n48-card n48-mem-card');
          const mHead = el('div', 'n48-card-head');
          mHead.append(el('h4', '', t('Living memory graph')));
          const expBtn = el('button', 'ghost small', '⤢');
          expBtn.type = 'button';
          expBtn.title = t('Expand memory graph');
          expBtn.addEventListener('click', () => openExpandedMemory());
          mHead.append(expBtn);

          const mSearch = el('input', 'n48-mem-search');
          mSearch.type = 'search';
          mSearch.placeholder = t('Filter nodes…');
          mSearch.value = memFilter;
          const graphSlot = el('div', 'n48-mem-graph');
          const detailSlot = el('div', 'n48-mem-detail small');
          const drawDetail = () => {
            if (!pickedMem) {
              detailSlot.textContent = lastMemories.length
                ? t('Hover, drag, or click any node to inspect a memory.')
                : t('No saved memories yet.');
              return;
            }
            detailSlot.replaceChildren(
              el('strong', '', `[${pickedMem.kind}] `),
              document.createTextNode(pickedMem.full || pickedMem.label),
            );
            const askBtn = el('button', 'ghost small n48-mem-ask', t('Ask about this'));
            askBtn.type = 'button';
            askBtn.addEventListener('click', () => {
              if (!input) return;
              input.value = `About this memory (${pickedMem.full || pickedMem.label}): `;
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.focus();
            });
            detailSlot.append(' ', askBtn);
          };
          const drawGraph = () => {
            graphSlot.replaceChildren(createMemoryConstellation(lastMemories, memFilter, {
              width: 280,
              height: 228,
              onPick: (m) => {
                pickedMem = m;
                drawDetail();
              },
            }));
          };
          mSearch.addEventListener('input', () => {
            memFilter = mSearch.value;
            drawGraph();
          });
          drawGraph();
          drawDetail();
          c2.append(mHead, mSearch, graphSlot, detailSlot);
          host.append(c2);
        } else if (activeTab === 'live') {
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

          const cRuns = el('section', 'n48-card');
          cRuns.append(el('h4', '', t('Live Mission Control')));
          const runs = Array.isArray(d.runs) ? d.runs : [];
          if (runs.length) {
            for (const run of runs.slice(0, 4)) {
              cRuns.append(el('div', 'n48-run-pill small', `● [${run.role}] ${run.title} · step ${run.step}`));
            }
          } else {
            cRuns.append(el('p', 'muted small', t('Ready — no background runs active.')));
          }
          host.append(c1, cRuns);
        } else {
          const c3 = el('section', 'n48-card');
          c3.append(el('h4', '', t('Live mission & workspace')));
          if (d.git?.branch) {
            c3.append(el('div', 'n48-ws-pill small', `⎇ ${d.git.branch} (${d.git.dirty?.length ?? 0}) · ${d.sandbox?.source || 'default'}`));
          }
          const qActs = el('div', 'n48-quick-acts');
          const cvBtn = el('button', 'ghost small', t('Open canvas'));
          cvBtn.type = 'button';
          cvBtn.addEventListener('click', () => void openCanvas());
          const filesBtn = el('button', 'ghost small', t('Workspace Files'));
          filesBtn.type = 'button';
          filesBtn.addEventListener('click', () => window.__noetrelDock?.openFiles?.());
          const diffBtn = el('button', 'ghost small', t('Side-by-Side Diff'));
          diffBtn.type = 'button';
          diffBtn.addEventListener('click', () => window.__noetrelDock?.openSplitDiff?.());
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
          qActs.append(cvBtn, filesBtn, diffBtn, arBtn);
          c3.append(qActs);
          host.append(c3);
        }
      };
      renderTabs();
    } catch {
      // Ignore transient errors.
    }
  };
  setTimeout(() => void refreshInspector(), 600);
  setInterval(() => void refreshInspector(), 30_000);

  // --- 6. Opt-In Auto-Update & Pre-Update Backup persistence in Settings → Updates ---
  const autoCb = document.getElementById('up-auto-install');
  const backupCb = document.getElementById('up-backup');
  const BACKUP_LS_KEY = 'noetrel.updateBackup';
  if (backupCb) {
    try {
      const saved = localStorage.getItem(BACKUP_LS_KEY);
      if (saved === 'false') backupCb.checked = false;
      else if (saved === 'true') backupCb.checked = true;
    } catch {
      /* ignore */
    }
  }
  if (autoCb || backupCb) {
    const saveUpdatePrefs = () => {
      if (backupCb) {
        try { localStorage.setItem(BACKUP_LS_KEY, String(backupCb.checked)); } catch { /* ignore */ }
      }
      void fetch('/api/updates/auto-config', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: autoCb ? autoCb.checked : false,
          backupBeforeUpdate: backupCb ? backupCb.checked : true,
        }),
      }).catch(() => {});
    };
    void fetch('/api/updates/auto-config', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d?.config) return;
        if (autoCb) autoCb.checked = d.config.enabled === true;
        if (backupCb && typeof d.config.backupBeforeUpdate === 'boolean') {
          backupCb.checked = d.config.backupBeforeUpdate;
          try { localStorage.setItem(BACKUP_LS_KEY, String(backupCb.checked)); } catch { /* ignore */ }
        }
      })
      .catch(() => {});
    autoCb?.addEventListener('change', saveUpdatePrefs);
    backupCb?.addEventListener('change', saveUpdatePrefs);
  }
}
