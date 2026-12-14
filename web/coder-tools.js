// 4.5.2: Coder workstation power tools:
//   1. Slash commands in the composer (/diff, /test, /fix, /review, /commit) with autocomplete
//   2. @file fuzzy workspace file picker (GET /api/workspaces/:ws/files?q=...)
//   3. Clickable live Git branch & dirty-file chip + inline Diff/Commit drawer
//   4. 1-click "Fix this failure" button on failed command/test receipt cards
//   5. Model performance scorecard table in Settings → Usage (GET /api/models/scorecard)
import { scoped, trackGit } from './coding-state.js';
import { t } from './naming.js';

export const CODER_SLASH_COMMANDS = [
  { cmd: '/diff', desc: () => t('Inspect uncommitted git changes'), prompt: 'Summarize and inspect my uncommitted git changes in this workspace.' },
  { cmd: '/test', desc: () => t('Run the project test suite'), prompt: 'Run the project test suite and report any failures.' },
  { cmd: '/fix', desc: () => t('Diagnose and fix the last failure'), prompt: 'Diagnose and fix the most recent build or test failure, then re-run to verify.' },
  { cmd: '/review', desc: () => t('Review current diff for bugs and security'), prompt: 'Review my uncommitted git diff for bugs, security issues, and edge cases.' },
  { cmd: '/commit', desc: () => t('Draft a commit message and ask to commit'), prompt: 'Draft a concise commit message for my uncommitted changes and ask for approval to commit.' },
  { cmd: '/verify', desc: () => t('Verify local dev server for UI or console errors'), prompt: 'Verify my running local dev server URL for HTTP errors, blank screens, and runtime issues.' },
  { cmd: '/remember', desc: () => t('Save a project convention into NOETREL.md'), prompt: 'Save this convention into NOETREL.md for this workspace so future turns follow it:' },
  { cmd: '/skill', desc: () => t('Turn this workflow into a reusable skill'), prompt: 'Package the steps we just used into a reusable skill draft.' },
];

/** Normalizes spoken voice-to-code phrases ("slash test", "at file server dot ts") into coder syntax. */
export function normalizeVoiceCode(text) {
  let s = String(text ?? '').trim();
  if (!s) return '';
  s = s.replace(/^slash\s+(diff|test|fix|review|commit|verify|remember|skill)\b/i, (_, cmd) => `/${cmd.toLowerCase()}`);
  s = s.replace(/\bat\s+file\s+([a-z0-9_/-]+(?:\s+dot\s+[a-z0-9]+)?)/gi, (_, raw) => `@${raw.replace(/\s+dot\s+/gi, '.')}`);
  return s;
}

/** Expands a leading coder slash command (e.g. "/test" or "/fix auth") into a full prompt, or null if not one. */
export function expandCoderSlash(text) {
  const s = normalizeVoiceCode(text);
  if (!s.startsWith('/')) return null;
  const sp = s.indexOf(' ');
  const head = (sp < 0 ? s : s.slice(0, sp)).toLowerCase();
  const rest = sp < 0 ? '' : s.slice(sp + 1).trim();
  const hit = CODER_SLASH_COMMANDS.find((c) => c.cmd === head);
  if (!hit) return null;
  return rest ? `${hit.prompt} Focus on: ${rest}` : hit.prompt;
}

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

let wired = false;

export function initCoderTools({ getWorkspace, getConvId, getInput, sendText, resumeTurn } = {}) {
  if (wired || typeof document === 'undefined') return;
  wired = true;
  const input = typeof getInput === 'function' ? getInput() : document.getElementById('input');
  if (!input) return;

  // --- 1 & 2. Composer autocomplete popup (/slash commands & @file picker) ---
  const pop = el('div', 'coder-ac');
  pop.hidden = true;
  pop.setAttribute('role', 'listbox');
  const form = input.closest('form') || input.parentElement;
  form?.append(pop);

  let items = [];
  let activeIdx = 0;
  let mode = null; // 'slash' | 'file'
  let tokenStart = 0;
  let fileFetchId = 0;

  const hidePop = () => {
    pop.hidden = true;
    pop.replaceChildren();
    items = [];
    mode = null;
  };

  const renderPop = () => {
    if (!items.length) return hidePop();
    pop.replaceChildren();
    items.forEach((it, idx) => {
      const b = el('button', `coder-ac-item${idx === activeIdx ? ' active' : ''}`);
      b.type = 'button';
      b.setAttribute('role', 'option');
      b.append(el('span', 'coder-ac-main', it.label));
      if (it.sub) b.append(el('span', 'coder-ac-sub muted small', it.sub));
      b.addEventListener('mousedown', (e) => {
        e.preventDefault();
        pick(idx);
      });
      pop.append(b);
    });
    pop.hidden = false;
  };

  const pick = (idx) => {
    const it = items[idx];
    if (!it) return hidePop();
    if (mode === 'slash') {
      input.value = it.prompt;
    } else if (mode === 'file') {
      const cur = input.selectionStart ?? input.value.length;
      const before = input.value.slice(0, tokenStart);
      const after = input.value.slice(cur);
      input.value = `${before}@${it.label} ${after}`;
    }
    hidePop();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  };

  input.addEventListener('input', () => {
    const val = input.value;
    const pos = input.selectionStart ?? val.length;
    const head = val.slice(0, pos);
    // Slash commands at start of empty/leading composer
    const sm = /^(\/[a-z]*)$/i.exec(head);
    if (sm) {
      const q = sm[1].toLowerCase();
      const hits = CODER_SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q));
      if (hits.length) {
        mode = 'slash';
        activeIdx = 0;
        items = hits.map((c) => ({ label: c.cmd, sub: c.desc(), prompt: c.prompt }));
        return renderPop();
      }
    }
    // @file workspace fuzzy picker
    const ws = typeof getWorkspace === 'function' ? getWorkspace() : null;
    const fm = /(?:^|\s)@([^\s@]{0,60})$/.exec(head);
    if (ws && fm) {
      const q = fm[1];
      tokenStart = pos - q.length - 1;
      const fid = ++fileFetchId;
      const id = getConvId();
      void fetch(scoped(`/api/workspaces/${encodeURIComponent(ws)}/files?q=${encodeURIComponent(q)}`, id), { credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (fid !== fileFetchId || id !== getConvId() || ws !== getWorkspace()) return;
          const files = Array.isArray(data?.files) ? data.files : [];
          if (!files.length) return hidePop();
          mode = 'file';
          activeIdx = 0;
          items = files.slice(0, 12).map((f) => ({ label: f, sub: '' }));
          renderPop();
        })
        .catch(() => {});
      return;
    }
    hidePop();
  });

  input.addEventListener('keydown', (e) => {
    if (pop.hidden || !items.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeIdx = (activeIdx + 1) % items.length;
      renderPop();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeIdx = (activeIdx - 1 + items.length) % items.length;
      renderPop();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      pick(activeIdx);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      hidePop();
    }
  });

  input.addEventListener('blur', () => {
    setTimeout(hidePop, 150);
  });

  // --- 3. Live Git branch & dirty-file chip + Diff/Commit drawer ---
  const chip = el('button', 'ghost small coder-git-chip');
  chip.type = 'button';
  chip.id = 'coder-git-chip';
  chip.hidden = true;
  const drawer = el('dialog', 'coder-git-drawer');
  drawer.id = 'coder-git-drawer';
  document.body.append(drawer);

  let lastWs = '';
  let lastGit = null;

  const renderColorDiff = (pre, rawDiff) => {
    pre.replaceChildren();
    if (!rawDiff || !rawDiff.trim()) {
      pre.textContent = t('No unstaged diff.');
      return;
    }
    const frag = document.createDocumentFragment();
    for (const line of rawDiff.split('\n')) {
      const span = document.createElement('span');
      span.className = line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git')
        ? 'diff-line diff-hdr'
        : line.startsWith('@@')
          ? 'diff-line diff-hunk'
          : line.startsWith('+')
            ? 'diff-line diff-add'
            : line.startsWith('-')
              ? 'diff-line diff-del'
              : 'diff-line';
      span.textContent = `${line}\n`;
      frag.append(span);
    }
    pre.append(frag);
  };

  const openGitDrawer = async () => {
    if (!lastWs || !lastGit || lastWs !== getWorkspace()) return;
    const workspace = lastWs;
    const id = getConvId();
    drawer.replaceChildren();
    const head = el('div', 'coder-git-head');
    head.append(el('strong', '', `${lastGit.branch} (${lastGit.dirty.length})`));
    const close = el('button', 'ghost small', t('Close'));
    close.type = 'button';
    close.addEventListener('click', () => drawer.close());
    head.append(close);
    const files = el('ul', 'coder-git-files');
    const pre = el('pre', 'coder-git-diff', t('Loading diff…'));
    for (const line of lastGit.dirty) {
      const li = el('li', 'coder-git-file-row small');
      const relFile = line.slice(3).trim();
      li.append(el('span', '', line));
      if (relFile && !line.startsWith('??') && !relFile.includes(' -> ') && !relFile.startsWith('"')) {
        const stg = el('button', 'ghost small coder-revert-btn', t('Stage'));
        stg.type = 'button';
        stg.addEventListener('click', async () => {
          const r = await fetch(scoped(`/api/workspaces/${encodeURIComponent(workspace)}/stage`, id), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ file: relFile, stage: true }),
          });
          if (r.ok && id === getConvId()) {
            await refreshGitChip(true);
            void openGitDrawer();
          }
        });
        li.append(stg);
      }
      files.append(li);
    }
    const acts = el('div', 'coder-git-acts');
    const fillPrompt = (p) => {
      if (id !== getConvId() || workspace !== getWorkspace()) return;
      drawer.close();
      if (typeof sendText === 'function') sendText(p);
      else {
        input.value = p;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      }
    };
    const wtBtn = el('button', 'ghost small', t('New isolated branch'));
    wtBtn.type = 'button';
    wtBtn.addEventListener('click', async () => {
      const name = prompt(t('Branch name for isolated worktree (e.g. fix-auth):'));
      if (!name?.trim()) return;
      const r = await fetch('/api/worktrees', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversationId: id, task: name.trim() }),
      });
      const d = await r.json().catch(() => null);
      if (r.ok && d?.worktree && getConvId() === id) {
        await refreshGitChip(true);
        drawer.close();
      } else {
        alert(d?.error || t('Could not create isolated branch.'));
      }
    });
    const prBtn = el('button', 'ghost small', t('Draft PR'));
    prBtn.type = 'button';
    prBtn.addEventListener('click', async () => {
      const r = await fetch(scoped(`/api/workspaces/${encodeURIComponent(workspace)}/pr-draft`, id), { credentials: 'same-origin' });
      const d = r.ok ? await r.json() : null;
      const title = d?.draft?.title || 'Update workspace';
      fillPrompt(`Create a GitHub pull request for this branch titled "${title}" with a concise summary of our changes.`);
    });
    const revBtn = el('button', 'ghost small', t('Review diff'));
    revBtn.type = 'button';
    revBtn.addEventListener('click', () => fillPrompt(CODER_SLASH_COMMANDS[3].prompt));
    const comBtn = el('button', 'button small', t('Commit changes'));
    comBtn.type = 'button';
    comBtn.addEventListener('click', () => fillPrompt(CODER_SLASH_COMMANDS[4].prompt));
    const history = el('button', 'ghost small', t('History and recovery'));
    history.type = 'button';
    history.onclick = () => {
      drawer.close();
      if (id === getConvId()) window.__noetrelDock?.openWorkbench('os6');
    };
    acts.append(history, wtBtn, prBtn, revBtn, comBtn);
    drawer.append(head, files, pre, acts);
    drawer.showModal();
    try {
      const r = await fetch(scoped(`/api/workspaces/${encodeURIComponent(workspace)}/diff`, id), { credentials: 'same-origin' });
      const d = r.ok ? await r.json() : null;
      renderColorDiff(pre, d?.diff ?? '');
    } catch {
      pre.textContent = t('Could not load diff.');
    }
  };
  chip.addEventListener('click', () => void openGitDrawer());

  // --- 3b. 1-click Checkpoint Resume Banner for interrupted multi-step turns ---
  const cpBanner = el('div', 'coder-cp-banner');
  cpBanner.id = 'coder-cp-banner';
  cpBanner.hidden = true;
  document.getElementById('chat-head')?.after(cpBanner);
  const folded = new Map();
  const reopen = el('button', 'ghost small', t('Resume') + '…');
  reopen.type = 'button';
  reopen.id = 'checkpoint-show';
  reopen.hidden = true;
  reopen.setAttribute('aria-controls', cpBanner.id);
  document.getElementById('chat-head')?.append(reopen);
  const activity = document.getElementById('activity');
  const busy = () => activity && !activity.hidden;
  let checkpointRequest = 0;
  const refreshCheckpoint = async () => {
    const request = ++checkpointRequest;
    cpBanner.hidden = reopen.hidden = true;
    const cid = getConvId?.();
    if (!cid || busy()) return;
    try {
      const r = await fetch('/api/checkpoints', { credentials: 'same-origin' });
      const d = r?.ok ? await r.json() : null;
      if (request !== checkpointRequest || cid !== getConvId() || busy()) return;
      const hit = Array.isArray(d?.checkpoints) ? d.checkpoints.find((c) => c.conversationId === cid) : null;
      if (!Number.isInteger(hit?.step) || hit.step < 1) return;
      cpBanner.replaceChildren();
      const hint = el('span', 'small', t('Interrupted at step {step} — resume where you left off?', { step: hit.step }));
      cpBanner.append(hint);
      const resumeBtn = el('button', 'button small', t('Resume'));
      resumeBtn.type = 'button';
      resumeBtn.addEventListener('click', () => {
        if (cpBanner.hidden || cid !== getConvId() || busy()) return;
        cpBanner.hidden = true;
        void resumeTurn(cid, hit.updatedAt);
      });
      const dismissBtn = el('button', 'ghost small', t('Discard'));
      dismissBtn.type = 'button';
      dismissBtn.addEventListener('click', async () => {
        if (cpBanner.hidden || cid !== getConvId() || busy()) return;
        cpBanner.hidden = true;
        try {
          const url = '/api/checkpoints/' + encodeURIComponent(cid) + '?checkpointAt=' + encodeURIComponent(hit.updatedAt);
          const response = await fetch(url, { method: 'DELETE', credentials: 'same-origin' });
          if (response.ok) return;
        } catch { /* Reload the durable checkpoint if the dismissal did not reach the server. */ }
        if (cid === getConvId()) await refreshCheckpoint();
      });
      const hide = el('button', 'ghost small', t('Dismiss'));
      hide.type = 'button';
      const fold = compact => {
        cpBanner.hidden = compact;
        reopen.hidden = !compact;
      };
      reopen.onclick = () => {
        if (request !== checkpointRequest || cid !== getConvId() || busy()) return;
        folded.delete(cid);
        fold(false);
        resumeBtn.focus();
      };
      hide.addEventListener('click', () => {
        folded.set(cid, hit.updatedAt);
        if (folded.size > 100) folded.delete(folded.keys().next().value);
        fold(true);
        reopen.focus();
      });
      cpBanner.append(resumeBtn, dismissBtn, hide);
      fold(folded.has(cid) && folded.get(cid) === hit.updatedAt);
    } catch {
      if (request === checkpointRequest) cpBanner.hidden = true;
    }
  };
  // Hide during a running turn or approval, then re-check the durable state on completion.
  if (activity) new MutationObserver(() => void refreshCheckpoint()).observe(activity, { attributeFilter: ['hidden'] });
  const { refresh: refreshGitChip } = trackGit(getWorkspace, getConvId, (ws, git) => {
    if (lastWs !== ws && drawer.open) drawer.close();
    lastWs = ws;
    lastGit = git;
    chip.hidden = !git;
    if (!git) return;
    const host = document.querySelector('#chat-head .chat-head-right, #chat-head, .chat-bar');
    if (host && !chip.parentElement) host.append(chip);
    chip.textContent = '⎇ ' + git.branch + (git.dirty.length ? ' · ' + git.dirty.length : '');
    chip.title = git.branch;
  });
  let selected;
  window.addEventListener('noetrel:conversation', () => {
    const id = getConvId();
    if (selected === id && getWorkspace() === lastWs) return;
    selected = id;
    if (drawer.open) drawer.close();
    if (termDlg.open) termDlg.close();
    hidePop();
    cpBanner.hidden = true;
    void refreshGitChip();
    void refreshCheckpoint();
  });

  // --- 3c. 4.6.0 Mission Control Board & Collapsible Project Terminal + Project Memory ---
  const missionChip = el('button', 'ghost small coder-git-chip', t('Mission'));
  missionChip.type = 'button';
  missionChip.id = 'coder-mission-chip';
  const missionDlg = el('dialog', 'coder-git-drawer');
  missionDlg.id = 'coder-mission-drawer';
  document.body.append(missionDlg);

  const openMissionDrawer = async () => {
    missionDlg.replaceChildren();
    const head = el('div', 'coder-git-head');
    head.append(el('strong', '', t('Mission control')));
    const close = el('button', 'ghost small', t('Close'));
    close.type = 'button';
    close.addEventListener('click', () => missionDlg.close());
    head.append(close);
    const body = el('div', 'coder-mission-list', t('Loading…'));
    missionDlg.append(head, body);
    missionDlg.showModal();
    try {
      const r = await fetch('/api/mission-control', { credentials: 'same-origin' });
      const d = r.ok ? await r.json() : null;
      const runs = Array.isArray(d?.runs) ? d.runs : [];
      body.replaceChildren();
      if (!runs.length) {
        body.append(el('p', 'muted small', t('No active agent runs right now.')));
        return;
      }
      for (const run of runs.slice(0, 12)) {
        const row = el('div', 'coder-mission-row');
        const info = el('div', 'small');
        const sec = Math.round((run.elapsedMs || 0) / 1000);
        info.append(
          el('strong', '', `[${run.role}] ${run.title}`),
          el('div', 'muted small', `${run.status} · step ${run.step}${run.currentTool ? ` · ${run.currentTool}` : ''} · ${sec}s`),
        );
        const btns = el('div', 'coder-mission-btns');
        const pauseBtn = el('button', 'ghost small', run.status === 'paused' ? t('Resume') : t('Pause'));
        pauseBtn.type = 'button';
        pauseBtn.addEventListener('click', async () => {
          await fetch('/api/mission-control/steer', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: run.id, action: 'pause' }),
          });
          void openMissionDrawer();
        });
        const steerBtn = el('button', 'ghost small', t('Steer'));
        steerBtn.type = 'button';
        steerBtn.addEventListener('click', async () => {
          const note = prompt(t('Steering note for this run:'));
          if (!note?.trim()) return;
          await fetch('/api/mission-control/steer', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: run.id, action: 'steer', note: note.trim() }),
          });
          void openMissionDrawer();
        });
        btns.append(pauseBtn, steerBtn);
        row.append(info, btns);
        body.append(row);
      }
    } catch {
      body.textContent = t('Could not load mission control.');
    }
  };
  missionChip.addEventListener('click', () => void openMissionDrawer());

  const termChip = el('button', 'ghost small coder-git-chip', t('Terminal'));
  termChip.type = 'button';
  termChip.id = 'coder-term-chip';
  termChip.hidden = true;
  const termDlg = el('dialog', 'coder-git-drawer');
  termDlg.id = 'coder-term-drawer';
  document.body.append(termDlg);

  const openTermDrawer = async () => {
    const ws = typeof getWorkspace === 'function' ? getWorkspace() : null;
    if (!ws) return;
    const conversationId = getConvId();
    termDlg.replaceChildren();
    const head = el('div', 'coder-git-head');
    head.append(el('strong', '', `${t('Terminal')} · ${ws}`));
    const sandboxBadge = el('span', 'muted small', '');
    const gateBtn = el('button', 'ghost small', t('Verify workspace'));
    gateBtn.type = 'button';
    const verifyBtn = el('button', 'ghost small', t('Verify URL'));
    verifyBtn.type = 'button';
    const memBtn = el('button', 'ghost small', t('Project memory'));
    memBtn.type = 'button';
    const close = el('button', 'ghost small', t('Close'));
    close.type = 'button';
    close.addEventListener('click', () => termDlg.close());
    head.append(sandboxBadge, gateBtn, verifyBtn, memBtn, close);

    const quick = el('div', 'coder-term-quick');
    const cmdInput = el('input', 'coder-term-input');
    cmdInput.type = 'text';
    cmdInput.placeholder = t('Run a command in this workspace (e.g. npm test)');
    const runBtn = el('button', 'button small', t('Run'));
    runBtn.type = 'button';
    const out = el('pre', 'coder-git-diff', '');
    const fixRow = el('div', 'coder-git-acts');
    fixRow.hidden = true;

    const execCmd = async (command) => {
      const clean = String(command ?? '').trim();
      if (!clean) return;
      cmdInput.value = clean;
      out.textContent = `$ ${clean}\n${t('Running…')}`;
      fixRow.hidden = true;
      try {
        const r = await fetch(scoped(`/api/workspaces/${encodeURIComponent(ws)}/exec`, conversationId), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ command: clean }),
        });
        const d = await r.json().catch(() => null);
        void refreshGitChip(true);
        const combined = [d?.stdout, d?.stderr].filter(Boolean).join('\n').trim() || t('(no output)');
        out.textContent = `$ ${clean}  [exit ${d?.exitCode ?? '?'} · ${d?.durationMs ?? 0}ms]\n\n${combined}`;
        if (!d?.ok) {
          fixRow.replaceChildren();
          const fixBtn = el('button', 'button small', t('Fix this failure'));
          fixBtn.type = 'button';
          fixBtn.addEventListener('click', () => {
            termDlg.close();
            const p = `Command \`${clean}\` failed (exit ${d?.exitCode ?? '?'}):\n${combined.slice(0, 600)}\nFix this failure and re-run to verify.`;
            if (typeof sendText === 'function') sendText(p);
            else {
              input.value = p;
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.focus();
            }
          });
          fixRow.append(fixBtn);
          fixRow.hidden = false;
        }
      } catch {
        out.textContent = t('Command failed to run.');
      }
    };

    for (const preset of ['git status -sb', 'npm run typecheck', 'npm test']) {
      const b = el('button', 'ghost small', preset);
      b.type = 'button';
      b.addEventListener('click', () => void execCmd(preset));
      quick.append(b);
    }
    const bar = el('div', 'coder-term-bar');
    bar.append(cmdInput, runBtn);
    runBtn.addEventListener('click', () => void execCmd(cmdInput.value));
    cmdInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void execCmd(cmdInput.value);
      }
    });

    gateBtn.addEventListener('click', async () => {
      out.textContent = t('Running verification gate…');
      fixRow.hidden = true;
      try {
        const r = await fetch(`/api/workspaces/${encodeURIComponent(ws)}/verify-gate`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        });
        const d = await r.json().catch(() => null);
        const detail = [d?.stdout, d?.stderr].filter(Boolean).join('\n').trim();
        out.textContent = `${d?.summary || t('Verification failed.')}${detail ? `\n\n${detail}` : ''}`;
      } catch {
        out.textContent = t('Verification failed.');
      }
    });

    verifyBtn.addEventListener('click', async () => {
      const url = prompt(t('Local dev server URL to verify (e.g. http://127.0.0.1:3000):'), 'http://127.0.0.1:3000');
      if (!url?.trim()) return;
      out.textContent = `${t('Verifying…')} ${url.trim()}`;
      fixRow.hidden = true;
      try {
        const r = await fetch(`/api/workspaces/${encodeURIComponent(ws)}/visual-verify`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: url.trim() }),
        });
        const d = await r.json().catch(() => null);
        out.textContent = d?.summary || t('Verification failed.');
        if (d && !d.ok) {
          fixRow.replaceChildren();
          const fixBtn = el('button', 'button small', t('Fix this failure'));
          fixBtn.type = 'button';
          fixBtn.addEventListener('click', () => {
            termDlg.close();
            const p = `Visual verification of ${url.trim()} failed:\n${d.summary}\nDiagnose and fix the UI/server issue and re-verify.`;
            if (typeof sendText === 'function') sendText(p);
            else {
              input.value = p;
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.focus();
            }
          });
          fixRow.append(fixBtn);
          fixRow.hidden = false;
        }
      } catch {
        out.textContent = t('Verification failed.');
      }
    });

    memBtn.addEventListener('click', async () => {
      const r = await fetch(`/api/workspaces/${encodeURIComponent(ws)}/memory`, { credentials: 'same-origin' });
      const d = r.ok ? await r.json() : null;
      const rule = prompt(t('Add a convention or lesson to NOETREL.md:'), '');
      if (rule && rule.trim()) {
        const w = await fetch(`/api/workspaces/${encodeURIComponent(ws)}/memory`, {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ rule: rule.trim() }),
        });
        if (w.ok) {
          const saved = await w.json().catch(() => null);
          out.textContent = saved?.content || '';
        }
      } else if (d?.content) {
        out.textContent = d.content;
      }
    });

    termDlg.append(head, quick, bar, out, fixRow);
    termDlg.showModal();
    cmdInput.focus();
    void fetch(`/api/workspaces/${encodeURIComponent(ws)}/sandbox`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.sandbox?.image) sandboxBadge.textContent = `${d.sandbox.source}: ${d.sandbox.image}`;
      })
      .catch(() => {});
  };
  termChip.addEventListener('click', () => void openTermDrawer());

  const cmdChip = el('button', 'ghost small coder-git-chip', '⌘K');
  cmdChip.type = 'button';
  cmdChip.id = 'coder-cmd-chip';
  cmdChip.title = t('Command palette (Ctrl+K)');
  const cmdDlg = el('dialog', 'coder-cmd-dlg');
  cmdDlg.id = 'coder-cmd-palette';
  document.body.append(cmdDlg);

  const openCmdPalette = () => {
    cmdDlg.replaceChildren();
    const search = el('input', 'coder-term-input');
    search.type = 'text';
    search.placeholder = t('Jump to command, tool, or workspace action…');
    const list = el('div', 'coder-cmd-list');
    const actions = [
      { label: t('Mission control'), run: () => void openMissionDrawer() },
      { label: t('Terminal'), run: () => void openTermDrawer() },
      { label: t('Review diff'), run: () => void openGitDrawer() },
      ...CODER_SLASH_COMMANDS.map((c) => ({
        label: `${c.cmd} — ${c.desc()}`,
        run: () => {
          input.value = c.prompt;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus();
        },
      })),
    ];
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      list.replaceChildren();
      for (const a of actions.filter((x) => !q || x.label.toLowerCase().includes(q))) {
        const b = el('button', 'coder-ac-item', a.label);
        b.type = 'button';
        b.addEventListener('click', () => {
          cmdDlg.close();
          a.run();
        });
        list.append(b);
      }
    };
    search.addEventListener('input', draw);
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') cmdDlg.close();
      else if (e.key === 'Enter') {
        const first = list.querySelector('button');
        if (first) {
          e.preventDefault();
          first.click();
        }
      }
    });
    draw();
    cmdDlg.append(search, list);
    cmdDlg.showModal();
    search.focus();
  };
  cmdChip.addEventListener('click', openCmdPalette);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (cmdDlg.open) cmdDlg.close();
      else openCmdPalette();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'j') {
      const ws = typeof getWorkspace === 'function' ? getWorkspace() : null;
      if (ws) {
        e.preventDefault();
        if (termDlg.open) termDlg.close();
        else void openTermDrawer();
      }
    }
  });

  const barWrap = el('div', 'coder-bar');
  barWrap.id = 'coder-workstation-bar';

  // 4.9.3: keep legacy chips off the top header (unified into the Studio Dock in noetrel-49.js)
  // while registering clean triggers so zero functionality is lost.
  const dockApi = (window.__noetrelDock = window.__noetrelDock || {});
  dockApi.openGit = () => void openGitDrawer();
  dockApi.openMission = () => missionChip.click();
  dockApi.openTerminal = () => termChip.click();
  dockApi.openPalette = () => cmdChip.click();

  const mountCoderChips = () => {
    const host = document.querySelector('#chat-head .chat-head-right, #chat-head, .chat-bar');
    if (host && !barWrap.parentElement) host.append(barWrap);
  };
  mountCoderChips();

  // --- 4. 1-click "Fix this failure" on failed command/tool receipt cards ---
  const messagesEl = document.getElementById('messages');
  if (messagesEl && typeof MutationObserver === 'function') {
    const enhanceFailures = () => {
      for (const card of messagesEl.querySelectorAll('.tool-card.err, .receipt-err, [data-tool-status="error"]')) {
        if (card.querySelector('.coder-fix-btn')) continue;
        const b = el('button', 'ghost small coder-fix-btn', t('Fix this failure'));
        b.type = 'button';
        b.addEventListener('click', () => {
          const snippet = (card.textContent || '').trim().slice(0, 260);
          const p = `Fix this failure and re-run to verify:\n${snippet}`;
          if (typeof sendText === 'function') sendText(p);
          else {
            input.value = p;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus();
          }
        });
        card.append(b);
      }
    };
    new MutationObserver(enhanceFailures).observe(messagesEl, { childList: true, subtree: true });
  }

  // --- 5. Model Performance Scorecard inside Settings → Usage ---
  const settingsDlg = document.getElementById('settings');
  if (settingsDlg) {
    const loadScorecard = async () => {
      const host = document.getElementById('usage-summary') || document.querySelector('#settings [data-page="usage"], #settings .usage-panel');
      if (!host) return;
      let box = document.getElementById('coder-scorecard');
      if (!box) {
        box = el('section', 'coder-scorecard');
        box.id = 'coder-scorecard';
        host.append(box);
      }
      try {
        const r = await fetch('/api/models/scorecard?days=30', { credentials: 'same-origin' });
        const d = r.ok ? await r.json() : null;
        const rows = Array.isArray(d?.models) ? d.models : [];
        if (!rows.length) {
          box.hidden = true;
          return;
        }
        box.hidden = false;
        box.replaceChildren(el('h4', '', t('Model scorecard (30 days)')));
        const tbl = el('table', 'coder-sc-table small');
        const tr0 = el('tr');
        tr0.append(el('th', '', t('Model')), el('th', '', t('Turns')), el('th', '', t('Success')), el('th', '', t('Avg time')), el('th', '', t('Checks')), el('th', '', t('Cached input')));
        tbl.append(tr0);
        for (const m of rows.slice(0, 10)) {
          const tr = el('tr');
          tr.append(
            el('td', '', m.model),
            el('td', 'num', String(m.turns)),
            el('td', 'num', `${m.successRate}%`),
            el('td', 'num', m.avgMs ? `${(m.avgMs / 1000).toFixed(1)}s` : '—'),
            el('td', 'num', m.checks ? m.checks.passed + '/' + m.checks.total : '—'),
            el('td', 'num', m.cache?.input ? Math.round(100 * m.cache.cached / m.cache.input) + '%' : '—'),
          );
          tbl.append(tr);
        }
        box.append(tbl);
        const evalBtn = el('button', 'ghost small', t('Coding eval tasks'));
        evalBtn.type = 'button';
        evalBtn.addEventListener('click', async () => {
          const er = await fetch('/api/models/coding-eval', { credentials: 'same-origin' });
          const ed = er.ok ? await er.json() : null;
          const tasks = Array.isArray(ed?.tasks) ? ed.tasks : [];
          if (!tasks.length) return;
          const list = el('ul', 'small');
          for (const tk of tasks) list.append(el('li', '', `${tk.title}: ${tk.prompt}`));
          evalBtn.replaceWith(list);
        });
        box.append(evalBtn);
      } catch {
        // Ignore if unavailable.
      }
    };
    settingsDlg.addEventListener('click', () => setTimeout(() => void loadScorecard(), 250));
  }
}
