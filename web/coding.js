// Focused entry for an owner's coding conversations. The full app owns sign-in,
// rich approvals, terminal sessions and recovery. Drafts never leave this page.
import { browserLang, serverText, setIdentity, setLanguage, t } from './naming.js';
import { diagnostic, trackGit, scoped, shellOutcome } from './coding-state.js';

const $ = selector => document.querySelector(selector);
const node = (tag, text = '', cls = '') => {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = text;
  return el;
};
const action = (text, run) => {
  const button = node('button', text);
  button.type = 'button';
  button.onclick = run;
  return button;
};
const enc = encodeURIComponent;
const drafts = new Map();
let tasks = [], task, hosts = {}, generation = 0, timer, loading = false, sequence = 0, request = 0;
const workspace = () => $('#workspace').value;
const repo = suffix => scoped('/workspaces/' + enc(workspace()) + '/' + suffix, task?.id);
const conversation = suffix => '/conversations/' + enc(task.id) + suffix;

async function api(path, body) {
  const res = await fetch('/api' + path, body ? { method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify(body) } : {});
  if (res.status === 401) location.replace('/');
  const data = await res.json();
  if (!res.ok) throw new Error(serverText(data, 'HTTP ' + res.status));
  return data;
}
function fail(e) {
  $('#error').textContent = e.message;
  $('#error').hidden = false;
}

const git = trackGit(() => hosts[workspace()] ? '' : workspace(), () => task?.id, (ws, state, error) => {
  $('#branch').textContent = state ? '⎇ ' + state.branch : '';
  const patch = $('#patch');
  patch.replaceChildren();
  if (error) return patch.append(node('p', t('Git unavailable') + ' · ' + error.message));
  if (!state) return patch.append(node('p', t('Git unavailable')));
  patch.append(node('p', t('Changes') + ' · ' + state.dirty.length + (state.truncated ? '+' : '')));
  for (const entry of state.dirty) {
    const path = entry.slice(3);
    const details = node('details');
    details.append(node('summary', entry), action(t('Open file'), () => void showFile(path)));
    patch.append(details);
  }
  if (!state.dirty.length) return;
  const diff = node('details');
  diff.append(node('summary', t('Review diff')));
  patch.append(diff);
  diff.ontoggle = async () => {
    if (!diff.open || diff.querySelector('pre')) return;
    const pre = node('pre', t('Loading diff…'));
    diff.append(pre);
    try {
      const data = await api(repo('diff'));
      pre.replaceChildren();
      for (const line of (data.diff || t('No unstaged diff.')).split('\n')) {
        pre.append(node('span', line + '\n', line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : ''));
      }
    } catch (e) { pre.textContent = e.message; }
  };
});

async function showFile(path, line = 0) {
  const n = generation;
  try {
    const file = await api(repo('file?path=' + enc(path)));
    if (generation !== n) return;
    $('dialog strong').textContent = file.path + (file.truncated ? ' …' : '');
    const rows = file.content.split('\n');
    const pre = $('dialog pre');
    pre.textContent = file.content;
    if (line && rows[line - 1] !== undefined) {
      pre.replaceChildren(rows.slice(0, line - 1).join('\n') + '\n', node('mark', rows[line - 1]), '\n' + rows.slice(line).join('\n'));
    }
    $('dialog').showModal();
    pre.querySelector('mark')?.scrollIntoView({ block:'center' });
  } catch (e) { if (generation === n) fail(e); }
}

async function search() {
  const n = ++sequence;
  const box = $('#files');
  box.replaceChildren();
  try {
    const { files } = await api(repo('files?q=' + enc($('#search').value)));
    if (n === sequence) box.replaceChildren(...files.map(path => action(path, () => void showFile(path))));
  } catch (e) { if (n === sequence) fail(e); }
}

const tabs = ['changes', 'checks', 'preview'];
const panes = ['patch', 'commands', 'apps'];
async function select(index) {
  tabs.forEach((id, i) => {
    $('#' + id).setAttribute('aria-pressed', String(i === index));
    $('#' + panes[i]).hidden = i !== index;
  });
  if (index !== 2) return;
  const n = generation;
  const apps = $('#apps');
  apps.replaceChildren();
  try {
    const { previews } = await api('/previews?workspace=' + enc(workspace()) + (task ? '&conversationId=' + enc(task.id) : ''));
    if (generation !== n) return;
    for (const preview of previews) {
      if (!preview.url.startsWith('/preview/')) continue;
      const link = node('a', preview.jobLabel || preview.path);
      link.href = preview.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      apps.append(link, node('br'));
    }
    if (!apps.childElementCount) apps.textContent = t('No app is being previewed here right now.');
  } catch (e) { if (n === generation) apps.textContent = e.message; }
}

function renderMessages(messages, initial) {
  const log = $('#log');
  const commands = $('#commands');
  const bottom = initial || log.scrollHeight - log.clientHeight - log.scrollTop < 40;
  const pos = log.scrollTop;
  const open = new Set([...commands.querySelectorAll('details[open]')].map(d => d.id));
  log.replaceChildren();
  const previous = commands.querySelector('details')?.id;
  commands.replaceChildren(node('small', t('Recorded output · not verified against current files')));
  let latest;
  for (const m of messages) {
    if (m.role === 'tool') {
      const meta = m.meta || {};
      const command = meta.name === 'shell' ? meta.args?.command : null;
      const exit = shellOutcome(meta.name === 'shell' ? m.content : '');
      const failed = ['error','denied','failed'].includes(meta.status) || meta.timedOut || exit.failed;
      if (!command && meta.name !== 'shell' && !failed && !meta.checksCard) continue;
      const detail = node('details');
      detail.id = 'step-' + m.id;
      detail.open = open.has(detail.id);
      const title = [failed ? t('Failed') : '', exit.code ? t('Exit code') + ' ' + exit.code : failed ? '' : meta.status, command || meta.summary || meta.name].filter(Boolean).join(' · ');
      detail.append(node('summary', title, failed ? 'del' : ''));
      const ref = diagnostic(m.content);
      if (ref && !hosts[workspace()]) detail.append(action(ref.path + ':' + ref.line, () => void showFile(ref.path, ref.line)));
      detail.append(node('pre', m.content));
      if (command) detail.append(action(t('Rerun'), () => {
        const draft = $('#draft');
        draft.value += (draft.value ? '\n' : '') + t('Rerun') + ':\n' + command;
        draft.focus();
      }));
      commands.prepend(detail);
      latest = { detail, failed };
    } else if (['user','assistant','notice'].includes(m.role) && m.content) {
      const row = node('div', '', m.role);
      if (m.role !== 'notice') row.append(node('b', m.role === 'user' ? t('You') : m.meta?.model || t('Sara')));
      row.append(m.content);
      log.append(row);
    }
  }
  if (!log.childElementCount) log.append(node('p', t('What should change?')));
  if (latest?.failed && !initial && previous !== latest.detail.id) {
    latest.detail.open = true;
    void select(1);
  }
  $('#checks').textContent = t('Checks') + ' · ' + (commands.children.length - 1);
  log.scrollTop = bottom ? log.scrollHeight : pos;
}

function controls(run) {
  const active = task?.activity;
  const approval = active?.approvals?.[0];
  $('#resume').hidden = true;
  $('#stop').hidden = !active;
  $('#pause').hidden = !active || !run || !['paused','running'].includes(run.status);
  $('#pause').textContent = run?.status === 'paused' ? t('Resume') : t('Pause');
  $('#status').textContent = approval ? t('Approval needed') : run?.status === 'paused' && active ? t('Paused') : active ? t('Running') : t('Ready');
  $('#detail').textContent = active?.detail || '';
  $('#send').textContent = active ? t('Steer') : t('Send');
  $('#approval').hidden = !approval;
  if (approval) {
    $('#approval pre').textContent = [approval.name, approval.summary, JSON.stringify(approval.args, null, 2)].filter(Boolean).join('\n');
    $('#approval').open = true;
  }
}

async function refresh(initial = false) {
  clearTimeout(timer);
  if (!task) return;
  const n = generation;
  const ticket = ++request;
  const id = task.id;
  try {
    const next = await api(conversation('?limit=100'));
    if (n !== generation || ticket !== request) return;
    if (next.workspace !== workspace() || next.mode !== 'coding' || next.id !== id) {
      $('#draft').disabled = $('#send').disabled = true;
      clearTimeout(timer);
      generation++;
      return fail(new Error(t('Task workspace changed.')));
    }
    const edited = task.messages?.length !== next.messages.length || next.messages.some((m, i) => m.id !== task.messages[i].id || m.content !== task.messages[i].content);
    if (edited || initial) renderMessages(next.messages, initial);
    if (!initial && (edited || task.activity && !next.activity)) void git.refresh(true);
    task = next;
    const current = tasks.find(c => c.id === id);
    if (current) {
      current.title = task.title;
      current.working = Boolean(task.activity);
      current.needsYou = Boolean(task.activity?.approvals?.length);
      const title = task.title || t('New task');
      $('#task-title').textContent = title;
      $('#tasks').selectedOptions[0].textContent = title;
      $('#recent [aria-current=true]').textContent = (current.needsYou ? t('Needs input') + ' · ' : current.working ? t('Running') + ' · ' : '') + title;
    }
    controls();
    if (task.activity) {
      const { runs } = await api('/mission-control');
      if (n === generation && ticket === request) controls(runs.find(r => r.id === id && r.workspace === workspace()));
    } else {
      const { checkpoints } = await api('/checkpoints');
      if (n !== generation || ticket !== request) return;
      const hit = checkpoints.find(c => c.conversationId === id && c.step >= 1);
      if (hit) {
        $('#status').textContent = t('Interrupted at step {step} — resume where you left off?', { step:hit.step });
        $('#resume').textContent = t('Resume');
        $('#resume').hidden = false;
      }
    }
  } catch (e) { if (n === generation) fail(e); }
  finally {
    if (n === generation && ticket === request && task?.activity && !document.hidden) timer = setTimeout(() => void refresh(), 2000);
  }
}

async function choose(ws, id) {
  if (task) drafts.set(task.id, $('#draft').value);
  const n = ++generation;
  sequence++;
  clearTimeout(timer);
  $('#workspace').value = ws;
  const available = tasks.filter(c => c.workspace === ws);
  task = available.find(c => c.id === id) || available[0];
  $('#tasks').replaceChildren(...available.map(c => new Option(c.title, c.id)));
  $('#tasks').value = task?.id || '';
  $('#recent').replaceChildren(...available.map(c => {
    const b = action((c.needsYou ? t('Needs input') + ' · ' : c.working ? t('Running') + ' · ' : '') + c.title, () => void choose(ws, c.id));
    b.setAttribute('aria-current', String(c.id === task?.id));
    return b;
  }));
  $('#draft').value = drafts.get(task?.id) || '';
  drafts.delete(task?.id);
  $('#draft').disabled = $('#send').disabled = !task;
  $('#task-title').textContent = task?.title || t('New task');
  $('#log').replaceChildren();
  $('#commands').replaceChildren();
  $('#model').textContent = '';
  $('#search').value = '';
  $('#browse').open = false;
  $('#error').hidden = true;
  const remote = hosts[ws];
  $('#terminal').hidden = !task || Boolean(remote);
  $('#browse').hidden = Boolean(remote);
  $('#history').hidden = !task;
  $('#scope summary').textContent = [t('AI companion'), t('runs on {host}', {host:remote?.label || t('Server')})].join(' · ');
  const hash = task ? '#c=' + enc(task.id) : '';
  history.replaceState(null, '', location.pathname + hash);
  $('#home').href = $('#resume').href = $('#approval a').href = '/' + hash;
  $('#terminal').href = '/' + hash + '&panel=terminal';
  $('#history').href = '/' + hash + '&panel=os6';
  controls();
  void select(0);
  void git.refresh();
  if (!task) return;
  void refresh(true);
  try {
    const [model, fill] = await Promise.all([api(conversation('/model')), api(conversation('/fill'))]);
    if (generation === n) $('#model').textContent = [model.next?.model, Number.isFinite(fill.percent) ? fill.percent + '% ' + t('context used') : ''].filter(Boolean).join(' · ');
  } catch (e) { if (generation === n) fail(e); }
}

async function perform(fn) {
  if (loading) return;
  loading = true;
  $('#error').hidden = true;
  const n = generation;
  try { await fn(); }
  catch (e) { if (n === generation) fail(e); }
  finally { loading = false; }
}

async function init() {
  const session = await api('/session');
  if (!session.authenticated || session.role !== 'owner' || session.demo || session.needsName || !session.disclosureAccepted) return location.replace('/');
  await setLanguage(session.language && session.language !== 'auto' ? session.language : browserLang());
  setIdentity(session.identity);
  document.title = t('Coding workspace');
  $('#workspace').setAttribute('aria-label', t('Workspace'));
  $('#tasks').setAttribute('aria-label', t('Tasks'));
  $('aside label').textContent = t('Tasks');
  $('#new').textContent = '+ ' + t('New task');
  $('#browse summary').textContent = t('Files');
  $('#search').placeholder = t('Search files');
  $('#search').setAttribute('aria-label', t('Search files'));
  $('#approval summary').textContent = t('Approval needed');
  $('#approval a').textContent = t('Review request');
  $('#history').textContent = t('History and recovery');
  $('#terminal').textContent = t('Terminal');
  $('#changes').textContent = t('Changes');
  $('#checks').textContent = t('Checks');
  $('#preview').textContent = t('Preview');
  $('#stop').textContent = t('Stop');
  $('#reload').setAttribute('aria-label', t('Refresh'));
  $('#draft').placeholder = t('What should change?');
  $('#draft').setAttribute('aria-label', t('Message'));
  $('dialog button').textContent = t('Close');
  $('#scope p').textContent = session.disclosure;
  void Promise.all([api('/tools'), api('/budgets')]).then(([tools, budgets]) => {
    const coding = budgets.coding;
    const labels = {auto:t('Allowed'), ask:t('Ask me first'), never:t('Off')};
    const permissions = tools.tools.filter(tool => ['shell','write_file','edit_file'].includes(tool.name))
      .map(tool => tool.name + ' · ' + (tool.available ? labels[tool.permission] : t('Unavailable')));
    $('#scope small').textContent = [
      tools.sandbox?.mode === 'none' ? t('Sandbox: off.') : t('Sandbox: on.'),
      ...permissions,
      t('Budget') + ' · ' + (coding.on ? [coding.steps + ' ' + t('steps'), coding.tokens + ' ' + t('tokens')].join(' · ') : t('Off')),
    ].join('\n');
  }).catch(() => { $('#scope small').textContent = t('Unavailable'); });
  const [list, workspaces, machines] = await Promise.all([api('/conversations?cap=200'), api('/workspaces'), api('/workspace-hosts')]);
  hosts = machines.hosts || {};
  tasks = (list.conversations || list).filter(c => c.mode === 'coding' && !c.archivedAt && !c.offRecord && !c.group && !c.partner);
  const spaces = [...new Set([...tasks.map(c => c.workspace), ...workspaces, 'main'])];
  $('#workspace').replaceChildren(...spaces.map(ws => new Option(ws, ws)));
  const id = new URLSearchParams(location.hash.slice(1)).get('c');
  const first = id ? tasks.find(c => c.id === id) : tasks[0];
  if (id && !first) throw new Error(t('Coding task not found.'));
  $('#workspace').onchange = () => void choose(workspace());
  $('#tasks').onchange = () => void choose(workspace(), $('#tasks').value);
  $('#browse').ontoggle = () => { if ($('#browse').open) void search(); };
  $('#search').oninput = search;
  $('#reload').onclick = () => { void git.refresh(true); void refresh(); if (!$('#apps').hidden) void select(2); };
  $('#new').onclick = () => perform(async () => {
    const n = generation;
    const created = await api('/conversations', { mode:'coding', workspace:workspace() });
    tasks.unshift(created);
    if (n !== generation) return;
    await choose(created.workspace, created.id);
    $('#draft').focus();
  });
  $('#pause').onclick = () => perform(async () => {
    const n = generation;
    const { run } = await api('/mission-control/steer', { id:task.id, action:'pause' });
    if (n === generation) controls(run);
  });
  $('#stop').onclick = () => perform(async () => {
    await api(conversation('/stop'), {});
    await refresh();
  });
  $('#chat form').onsubmit = e => {
    e.preventDefault();
    const content = $('#draft').value.trim();
    if (!task || !content || $('#draft').disabled) return;
    void perform(async () => {
      const n = generation;
      const id = task.id;
      await api(conversation('/messages'), { content, background:true, whileBusy:'steer' });
      if (n !== generation) {
        if (drafts.get(id)?.trim() === content) drafts.delete(id);
        return;
      }
      if ($('#draft').value.trim() === content) $('#draft').value = '';
      await refresh();
    });
  };
  $('#draft').onkeydown = e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#chat form').requestSubmit();
  };
  tabs.forEach((id, i) => {
    $('#' + id).onclick = () => void select(i);
    $('#' + id).onkeydown = e => {
      if (!['ArrowRight','ArrowLeft'].includes(e.key)) return;
      e.preventDefault();
      const next = (i + (e.key === 'ArrowRight' ? 1 : 2)) % 3;
      $('#' + tabs[next]).focus();
      void select(next);
    };
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
  window.addEventListener('beforeunload', e => {
    if ($('#draft').value || [...drafts.values()].some(Boolean)) { e.preventDefault(); e.returnValue = true; }
  });
  $('main').hidden = false;
  await choose(first?.workspace || spaces[0], first?.id);
}
void init().catch(fail);
