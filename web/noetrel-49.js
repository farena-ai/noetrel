// 4.9.0: Workstation & Autonomy Suite —
//   1. Live SSE Mission Control + Mid-Turn Pause & Steer
//   2. Streaming Interactive Terminal (SSE) + Ctrl+C Cancel + Workspace File Explorer Drawer
//   3. Side-by-Side Git Diff Viewer + Inline Line Comments + "Fork Chat From Here"
//   4. Live 1-Click "Benchmark My Models" Runner + Backup Manager in Settings → Updates
//   5. Per-Workspace Container Sandbox Execution Toggle
//   6. GitHub Issue-to-PR Workflow Drawer + Global Instant Search (Ctrl+Shift+F)
import { t } from './naming.js';

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

let wired49 = false;

export function initNoetrel49({ getConv, getWorkspace, getInput, openConv } = {}) {
  if (wired49 || typeof document === 'undefined') return;
  wired49 = true;

  const getWs = () => (typeof getWorkspace === 'function' ? getWorkspace() : '') || 'main';
  const getInp = () => (typeof getInput === 'function' ? getInput() : document.getElementById('input'));
  const putPrompt = (text) => {
    const inp = getInp();
    if (!inp) return;
    inp.value = text;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.focus();
  };

  const dlg = el('dialog', 'n49-dlg');
  dlg.id = 'n49-dlg';
  document.body.append(dlg);
  const showModal = (title, bodyNode) => {
    dlg.replaceChildren();
    const head = el('div', 'n49-dlg-head');
    head.append(el('strong', '', title));
    const close = el('button', 'ghost small', t('Close'));
    close.type = 'button';
    close.addEventListener('click', () => dlg.close());
    head.append(close);
    dlg.append(head, bodyNode);
    if (!dlg.open) dlg.showModal();
  };

  // --- 1. Live SSE Mission Control Stream ---
  let liveRuns = [];
  if (typeof EventSource === 'function') {
    try {
      const es = new EventSource('/api/mission-control/stream');
      es.onmessage = (ev) => {
        try {
          const d = JSON.parse(ev.data);
          if (Array.isArray(d?.runs)) {
            liveRuns = d.runs;
            const badge = document.getElementById('n49-live-mc');
            const active = liveRuns.filter((r) => r.status === 'running' || r.status === 'paused').length;
            if (badge) badge.textContent = active ? `${t('Live Runs')} (${active})` : t('Live Runs');
          }
        } catch {}
      };
    } catch {}
  }

  const openLiveMission = () => {
    const wrap = el('div', 'n49-body');
    const draw = () => {
      wrap.replaceChildren();
      if (!liveRuns.length) {
        wrap.append(el('p', 'muted small', t('No active or recent runs yet.')));
        return;
      }
      for (const r of liveRuns.slice(0, 12)) {
        const row = el('div', 'n49-row');
        row.append(el('span', 'small', `[${r.status}] ${r.title} · step ${r.step}`));
        const acts = el('div', 'n49-acts');
        const pBtn = el('button', 'ghost small', r.status === 'paused' ? t('Resume') : t('Pause'));
        pBtn.type = 'button';
        pBtn.addEventListener('click', async () => {
          await fetch(`/api/mission-control/${encodeURIComponent(r.id)}/pause`, { method: 'POST', credentials: 'same-origin' });
        });
        const sBtn = el('button', 'ghost small', t('Steer'));
        sBtn.type = 'button';
        sBtn.addEventListener('click', async () => {
          const note = prompt(t('Enter a mid-turn steering note:'));
          if (!note?.trim()) return;
          await fetch(`/api/mission-control/${encodeURIComponent(r.id)}/steer`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ note: note.trim() }),
          });
        });
        acts.append(pBtn, sBtn);
        row.append(acts);
        wrap.append(row);
      }
    };
    draw();
    showModal(t('Live Mission Control'), wrap);
  };

  // --- 2. Workspace File Explorer Drawer ---
  const openFiles = async () => {
    const ws = getWs();
    const wrap = el('div', 'n49-split');
    const left = el('div', 'n49-tree');
    const right = el('div', 'n49-preview');
    right.append(el('p', 'muted small', t('Select a file to preview or pin to chat.')));
    wrap.append(left, right);
    showModal(`${t('Workspace Files')} (${ws})`, wrap);
    const res = await fetch(`/api/workspaces/${encodeURIComponent(ws)}/tree`, { credentials: 'same-origin' }).catch(() => null);
    const data = res?.ok ? await res.json() : { entries: [] };
    for (const item of data.entries ?? []) {
      const btn = el('button', `n49-tree-item ${item.kind}`, `${'  '.repeat(item.depth)}${item.kind === 'dir' ? '▸ ' : ''}${item.name}`);
      btn.type = 'button';
      if (item.kind === 'file') {
        btn.addEventListener('click', async () => {
          const fr = await fetch(`/api/workspaces/${encodeURIComponent(ws)}/file?path=${encodeURIComponent(item.path)}`, { credentials: 'same-origin' }).catch(() => null);
          const fd = fr?.ok ? await fr.json() : null;
          right.replaceChildren();
          const bar = el('div', 'n49-row');
          bar.append(el('strong', 'small', item.path));
          const pin = el('button', 'button small', t('Pin to chat'));
          pin.type = 'button';
          pin.addEventListener('click', () => {
            dlg.close();
            putPrompt(`@file:${item.path} `);
          });
          bar.append(pin);
          const pre = el('pre', 'n49-code', fd?.content ?? '');
          right.append(bar, pre);
        });
      }
      left.append(btn);
    }
  };

  // --- 3. Interactive Streaming Terminal (SSE) ---
  const openStreamShell = () => {
    const ws = getWs();
    const wrap = el('div', 'n49-body');
    const form = el('div', 'n49-row');
    const cmdIn = el('input', 'n49-input');
    cmdIn.placeholder = t('Run a command in workspace…');
    const runBtn = el('button', 'button small', t('Run'));
    runBtn.type = 'button';
    const stopBtn = el('button', 'ghost small', t('Cancel'));
    stopBtn.type = 'button';
    stopBtn.disabled = true;
    const out = el('pre', 'n49-code n49-term');
    let curSession = '';
    const exec = async () => {
      const command = cmdIn.value.trim();
      if (!command) return;
      out.textContent = '';
      stopBtn.disabled = false;
      const res = await fetch(`/api/workspaces/${encodeURIComponent(ws)}/terminal/stream`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command }),
      }).catch(() => null);
      if (!res?.body) {
        stopBtn.disabled = true;
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() || '';
        for (const chunk of parts) {
          if (!chunk.startsWith('data: ')) continue;
          try {
            const ev = JSON.parse(chunk.slice(6));
            if (ev.sessionId) curSession = ev.sessionId;
            if (ev.text) out.textContent += ev.text;
            if (ev.stream === 'exit') out.textContent += `\n[exit ${ev.code}]\n`;
            out.scrollTop = out.scrollHeight;
          } catch {}
        }
      }
      stopBtn.disabled = true;
      curSession = '';
    };
    runBtn.addEventListener('click', () => void exec());
    cmdIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') void exec(); });
    stopBtn.addEventListener('click', async () => {
      if (!curSession) return;
      await fetch(`/api/workspaces/${encodeURIComponent(ws)}/terminal/cancel`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: curSession }),
      });
    });
    form.append(cmdIn, runBtn, stopBtn);
    wrap.append(form, out);
    showModal(`${t('Streaming Terminal')} (${ws})`, wrap);
    cmdIn.focus();
  };

  // --- 4. Side-by-Side Git Diff + Inline Comments ---
  const openSplitDiff = async () => {
    const ws = getWs();
    const wrap = el('div', 'n49-body');
    showModal(`${t('Side-by-Side Diff')} (${ws})`, wrap);
    const res = await fetch(`/api/workspaces/${encodeURIComponent(ws)}/diff-split`, { credentials: 'same-origin' }).catch(() => null);
    const data = res?.ok ? await res.json() : { files: [] };
    if (!data.files?.length) {
      wrap.append(el('p', 'muted small', t('No unstaged diff in this workspace.')));
      return;
    }
    for (const f of data.files) {
      const det = el('details', 'n49-diff-file');
      det.open = true;
      det.append(el('summary', 'small', `${f.file} (+${f.additions} / -${f.deletions})`));
      const tbl = el('div', 'n49-split-grid');
      for (const r of f.rows) {
        const l = el('div', `n49-cell ${r.leftKind}`, `${r.leftNum ?? ''} ${r.leftText}`);
        const rt = el('div', `n49-cell ${r.rightKind}`, `${r.rightNum ?? ''} ${r.rightText}`);
        const onComment = () => {
          const ask = prompt(t('Comment on this diff line:'));
          if (!ask?.trim()) return;
          dlg.close();
          const ln = r.rightNum ?? r.leftNum ?? '';
          putPrompt(`Regarding ${f.file}:${ln} (\`${(r.rightText || r.leftText).trim().slice(0, 120)}\`): ${ask.trim()}`);
        };
        l.addEventListener('click', onComment);
        rt.addEventListener('click', onComment);
        tbl.append(l, rt);
      }
      det.append(tbl);
      wrap.append(det);
    }
  };

  // --- 5. Fork Chat From Here ---
  const forkCurrentChat = async () => {
    const conv = typeof getConv === 'function' ? getConv() : null;
    if (!conv?.id) return;
    const withWt = confirm(t('Also create a fresh git worktree for the forked chat?'));
    const res = await fetch(`/api/conversations/${encodeURIComponent(conv.id)}/fork`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ createWorktree: withWt }),
    }).catch(() => null);
    const d = res?.ok ? await res.json() : null;
    if (d?.ok && d.conversationId) {
      if (typeof openConv === 'function') openConv(d.conversationId);
      else location.reload();
    }
  };

  // --- 6. Live 1-Click Benchmark My Models Runner ---
  const openBenchmark = async () => {
    const wrap = el('div', 'n49-body');
    const go = el('button', 'button small', t('Run coding benchmark now'));
    go.type = 'button';
    const out = el('div', 'n49-bench-out');
    go.addEventListener('click', async () => {
      go.disabled = true;
      out.replaceChildren(el('p', 'muted small', t('Running coding eval tasks across your models…')));
      const res = await fetch('/api/scorecard/benchmark', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ maxTasks: 3 }),
      }).catch(() => null);
      const d = res?.ok ? await res.json() : null;
      out.replaceChildren();
      for (const row of d?.results ?? []) {
        out.append(el('div', 'n49-row small', `${row.providerId}/${row.model} — ${row.passRate}% (${row.passed}/${row.total}) · ${row.avgLatencyMs}ms${row.error ? ` · ${row.error}` : ''}`));
      }
      if (!d?.results?.length) out.append(el('p', 'muted small', t('No configured models to benchmark.')));
      go.disabled = false;
    });
    wrap.append(go, out);
    showModal(t('Benchmark My Models'), wrap);
  };

  // --- 7. GitHub Issue-to-PR Drawer ---
  const openIssues = async () => {
    const ws = getWs();
    const wrap = el('div', 'n49-body');
    showModal(`${t('GitHub Issues')} (${ws})`, wrap);
    const res = await fetch(`/api/workspaces/${encodeURIComponent(ws)}/issues`, { credentials: 'same-origin' }).catch(() => null);
    const d = res?.ok ? await res.json() : { issues: [] };
    if (!d.issues?.length) {
      wrap.append(el('p', 'muted small', d.error || t('No open GitHub issues found for this workspace.')));
      return;
    }
    for (const iss of d.issues) {
      const row = el('div', 'n49-row');
      row.append(el('span', 'small', `#${iss.number} ${iss.title}`));
      const btn = el('button', 'button small', t('Work on issue'));
      btn.type = 'button';
      btn.addEventListener('click', async () => {
        const sr = await fetch(`/api/workspaces/${encodeURIComponent(ws)}/issues/${iss.number}/start`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: iss.title }),
        }).catch(() => null);
        const sd = sr?.ok ? await sr.json() : null;
        if (sd?.ok && sd.prompt) {
          dlg.close();
          putPrompt(sd.prompt);
        }
      });
      row.append(btn);
      wrap.append(row);
    }
  };

  // --- 8. Global Instant Search (Ctrl+Shift+F) ---
  const openGlobalSearch = () => {
    const wrap = el('div', 'n49-body');
    const inp = el('input', 'n49-input');
    inp.type = 'search';
    inp.placeholder = t('Search chats, archived chats, memories, rules, and files…');
    const list = el('div', 'n49-search-list');
    let timer;
    inp.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const q = inp.value.trim();
        if (!q) { list.replaceChildren(); return; }
        const res = await fetch(`/api/search/global?q=${encodeURIComponent(q)}&ws=${encodeURIComponent(getWs())}`, { credentials: 'same-origin' }).catch(() => null);
        const d = res?.ok ? await res.json() : { hits: [] };
        list.replaceChildren();
        for (const h of d.hits ?? []) {
          const row = el('button', 'n49-row n49-hit', `[${h.kind}] ${h.title} — ${h.snippet}`);
          row.type = 'button';
          row.addEventListener('click', () => {
            dlg.close();
            if ((h.kind === 'chat' || h.kind === 'archived') && typeof openConv === 'function') openConv(h.id);
            else if (h.kind === 'file') putPrompt(`@file:${h.id} `);
            else putPrompt(h.snippet);
          });
          list.append(row);
        }
      }, 160);
    });
    wrap.append(inp, list);
    showModal(t('Global Instant Search'), wrap);
    inp.focus();
  };

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      openGlobalSearch();
    }
  });

  // --- 9. Per-Workspace Sandbox Toggle + Workstation Chips ---
  const mount49Chips = () => {
    const bar = document.getElementById('coder-workstation-bar') || document.querySelector('#chat-head .chat-head-right, #chat-head');
    if (!bar || document.getElementById('n49-files-chip')) return;
    const addChip = (id, label, onClick) => {
      const b = el('button', 'ghost small coder-git-chip', label);
      b.type = 'button';
      b.id = id;
      b.addEventListener('click', onClick);
      bar.append(b);
      return b;
    };
    addChip('n49-files-chip', t('Files'), () => void openFiles());
    addChip('n49-stream-chip', t('Shell'), () => openStreamShell());
    addChip('n49-diff-chip', t('Split Diff'), () => void openSplitDiff());
    addChip('n49-fork-chip', t('Fork'), () => void forkCurrentChat());
    addChip('n49-issues-chip', t('Issues'), () => void openIssues());
    addChip('n49-bench-chip', t('Benchmark'), () => void openBenchmark());
    addChip('n49-live-mc', t('Live Runs'), () => openLiveMission());
    const sbBtn = addChip('n49-sandbox-chip', t('Sandbox'), async () => {
      const ws = getWs();
      const next = sbBtn.dataset.on !== '1';
      const r = await fetch(`/api/workspaces/${encodeURIComponent(ws)}/sandbox`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
      }).catch(() => null);
      const d = r?.ok ? await r.json() : null;
      if (d) {
        sbBtn.dataset.on = d.enabled ? '1' : '0';
        sbBtn.textContent = d.enabled ? t('Sandbox: ON') : t('Sandbox: OFF');
      }
    });
    void fetch(`/api/workspaces/${encodeURIComponent(getWs())}/sandbox`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d) {
          sbBtn.dataset.on = d.enabled ? '1' : '0';
          sbBtn.textContent = d.enabled ? t('Sandbox: ON') : t('Sandbox: OFF');
        }
      })
      .catch(() => {});
  };
  setTimeout(mount49Chips, 450);

  // --- 10. Backup Manager UI inside Settings → Updates ---
  const mountBackupManager = () => {
    const anchor = document.getElementById('up-auto-install')?.closest('label') || document.getElementById('up-backup')?.closest('label');
    if (!anchor || document.getElementById('n49-backups')) return;
    const box = el('div', 'n49-backups');
    box.id = 'n49-backups';
    const head = el('div', 'n49-row');
    head.append(el('strong', 'small', t('Backup Manager')));
    const acts = el('div', 'n49-acts');
    const makeBtn = el('button', 'ghost small', t('Back up now'));
    makeBtn.type = 'button';
    const pruneBtn = el('button', 'ghost small', t('Prune old backups'));
    pruneBtn.type = 'button';
    acts.append(makeBtn, pruneBtn);
    head.append(acts);
    const list = el('div', 'n49-backup-list small');
    const load = async () => {
      const r = await fetch('/api/backups', { credentials: 'same-origin' }).catch(() => null);
      const d = r?.ok ? await r.json() : { backups: [] };
      list.replaceChildren();
      if (!d.backups?.length) {
        list.append(el('p', 'muted small', t('No backups found yet.')));
        return;
      }
      for (const b of d.backups.slice(0, 10)) {
        const mb = (b.sizeBytes / (1024 * 1024)).toFixed(1);
        list.append(el('div', 'n49-row', `${b.name} · ${mb} MB · ${b.mtimeIso.slice(0, 16).replace('T', ' ')}`));
      }
    };
    makeBtn.addEventListener('click', async () => {
      makeBtn.disabled = true;
      await fetch('/api/backups/create', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
      await load();
      makeBtn.disabled = false;
    });
    pruneBtn.addEventListener('click', async () => {
      pruneBtn.disabled = true;
      await fetch('/api/backups/prune', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keep: 10 }),
      }).catch(() => {});
      await load();
      pruneBtn.disabled = false;
    });
    box.append(head, list);
    anchor.after(box);
    void load();
  };
  setTimeout(mountBackupManager, 600);
}
