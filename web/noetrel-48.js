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

  // --- 1. Noetrel Spaces Switcher (Left Sidebar) ---
  const sidebar = document.getElementById('sidebar') || document.querySelector('aside.sidebar, nav#sidebar');
  const spacesBar = el('div', 'n48-spaces');
  spacesBar.id = 'n48-spaces';
  const loadSpaces = async () => {
    try {
      const r = await fetch('/api/spaces', { credentials: 'same-origin' });
      const d = r.ok ? await r.json() : null;
      const spaces = Array.isArray(d?.spaces) ? d.spaces : [];
      if (!spaces.length) return;
      const activeId = d?.active?.id || spaces[0].id;
      document.documentElement.dataset.space = activeId;
      spacesBar.replaceChildren();
      for (const sp of spaces) {
        const b = el('button', `n48-space-pill${sp.id === activeId ? ' active' : ''}`, `${sp.icon} ${sp.name}`);
        b.type = 'button';
        b.title = sp.description;
        b.addEventListener('click', async () => {
          document.documentElement.dataset.space = sp.id;
          await fetch('/api/spaces/active', {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: sp.id }),
          }).catch(() => {});
          void loadSpaces();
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

  // --- 4. Per-Companion Model Pickers in Group Chats (inline for 2, 2x2 grid for 3-4) ---
  const groupModelBox = el('div', 'n48-group-models');
  groupModelBox.id = 'n48-group-models';
  groupModelBox.hidden = true;
  let lastGroupKey = '';

  const refreshGroupModels = () => {
    const conv = typeof getConv === 'function' ? getConv() : null;
    const composer = document.getElementById('composer');
    if (!composer) return;
    if (!groupModelBox.parentElement) {
      const plus = composer.querySelector('#attach-btn, .plus-btn, button');
      if (plus?.parentElement) plus.parentElement.insertBefore(groupModelBox, plus.nextSibling);
      else composer.prepend(groupModelBox);
    }
    if (!conv || conv.channel !== 'group' || !Array.isArray(conv.group?.members) || conv.group.members.length < 2) {
      groupModelBox.hidden = true;
      lastGroupKey = '';
      return;
    }
    const members = conv.group.members;
    const roomId = conv.group.id || conv.channelKey || conv.id;
    const key = `${roomId}:${members.map((m) => m.id).join(',')}`;
    if (key === lastGroupKey) {
      groupModelBox.hidden = false;
      return;
    }
    lastGroupKey = key;
    groupModelBox.replaceChildren();
    groupModelBox.classList.toggle('grid-2x2', members.length > 2);
    const models = typeof getModels === 'function' ? getModels() : [];
    const saved = conv.group.memberModels ?? {};
    members.forEach((m, idx) => {
      const pill = el('label', `n48-gm-pill spk-dot-${idx % 4}`);
      pill.append(el('span', 'n48-gm-name', m.name));
      const sel = el('select', 'n48-gm-sel');
      sel.append(new Option(t('Default'), ''));
      for (const opt of models) {
        const val = `${opt.providerId}::${opt.model}`;
        sel.append(new Option(opt.label || opt.model, val));
      }
      const cur = saved[m.id];
      if (cur?.providerId && cur?.model) sel.value = `${cur.providerId}::${cur.model}`;
      sel.addEventListener('change', async () => {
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
  document.addEventListener('click', () => setTimeout(refreshGroupModels, 350));

  // --- 5. Complete Right Panel Rewrite ("Live Command Inspector") ---
  const renderMemoryGraphSvg = (memories, filterText) => {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 260 150');
    svg.setAttribute('class', 'n48-mem-svg');
    const q = String(filterText ?? '').trim().toLowerCase();
    const list = memories.filter((m) => !q || m.label.toLowerCase().includes(q)).slice(0, 10);
    const cx = 130;
    const cy = 75;
    list.forEach((m, i) => {
      const ang = (i / Math.max(1, list.length)) * Math.PI * 2 - Math.PI / 2;
      const rad = i % 2 === 0 ? 58 : 44;
      const x = Math.round(cx + Math.cos(ang) * rad * 1.45);
      const y = Math.round(cy + Math.sin(ang) * rad * 0.92);
      const line = document.createElementNS(NS, 'line');
      line.setAttribute('x1', String(cx));
      line.setAttribute('y1', String(cy));
      line.setAttribute('x2', String(x));
      line.setAttribute('y2', String(y));
      line.setAttribute('class', 'n48-mem-edge');
      svg.append(line);
      const dot = document.createElementNS(NS, 'circle');
      dot.setAttribute('cx', String(x));
      dot.setAttribute('cy', String(y));
      dot.setAttribute('r', m.kind === 'rule' ? '6' : '5');
      dot.setAttribute('class', m.kind === 'rule' ? 'n48-mem-node rule' : 'n48-mem-node');
      const tip = document.createElementNS(NS, 'title');
      tip.textContent = m.label;
      dot.append(tip);
      svg.append(dot);
    });
    const core = document.createElementNS(NS, 'circle');
    core.setAttribute('cx', String(cx));
    core.setAttribute('cy', String(cy));
    core.setAttribute('r', '10');
    core.setAttribute('class', 'n48-mem-core');
    svg.append(core);
    return svg;
  };

  let lastMemories = [];
  let memFilter = '';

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

      // Card B: Interactive Living Memory Graph
      const c2 = el('section', 'n48-card');
      const mHead = el('div', 'n48-card-head');
      mHead.append(el('h4', '', t('Living memory graph')));
      const mSearch = el('input', 'n48-mem-search');
      mSearch.type = 'search';
      mSearch.placeholder = t('Filter nodes…');
      mSearch.value = memFilter;
      const graphSlot = el('div', 'n48-mem-graph');
      const drawGraph = () => {
        graphSlot.replaceChildren(renderMemoryGraphSvg(lastMemories, memFilter));
      };
      mSearch.addEventListener('input', () => {
        memFilter = mSearch.value;
        drawGraph();
      });
      drawGraph();
      c2.append(mHead, mSearch, graphSlot);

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
