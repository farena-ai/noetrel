// Per-agent reviewed workflows, timer alignment (0–59 s), feed pacing cooldowns,
// and sealed archive status (Settings → Sara → Workflows and timing).
// Deliberately read-only + Pause/Stop + timer cadence only; enrollment and signing stay in scripts/preserve.ts.
import { t } from './naming.js';
import { api, el } from './setup-card.js';

const $ = (sel) => document.querySelector(sel);

let initialized = false;
let lastData = null;

function formatTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  try {
    return new Date(ms).toLocaleString(document.documentElement.lang || undefined, { dateStyle: 'short', timeStyle: 'medium' });
  } catch {
    return new Date(ms).toISOString();
  }
}

function setStatus(msg) {
  const elStatus = $('#wf-cadence-status');
  if (elStatus) elStatus.textContent = msg ?? '';
}

function syncCadenceInputs() {
  const mode = $('#wf-cadence-mode')?.value ?? 'default';
  const sec = $('#wf-cadence-sec');
  if (sec) sec.disabled = mode !== 'second';
}

function renderJobs(jobs) {
  const box = $('#wf-jobs');
  if (!box) return;
  if (!jobs?.length) {
    box.replaceChildren(el('p', 'muted small', t('No reviewed native workflows are enrolled for this companion yet. Use the offline preservation CLI to review and enroll workflows.')));
    return;
  }
  const list = el('div', 'wf-list');
  for (const job of jobs) {
    const row = el('div', 'wf-row');
    const info = el('div', 'wf-info');
    const title = el('div', 'wf-title');
    title.append(el('strong', '', job.id), ' ', el('span', `wf-badge wf-state-${job.state}`, job.state));
    const meta = el(
      'p',
      'muted small wf-meta',
      t('Action: {action} · Trigger: {trigger} · Runs: {runs} · Failures: {failures} · Next: {next}', {
        action: job.action,
        trigger: job.trigger,
        runs: String(job.runs ?? 0),
        failures: String(job.failures ?? 0),
        next: formatTime(job.next),
      }),
    );
    info.append(title, meta);
    row.append(info);
    if (job.state === 'ready' || job.state === 'running') {
      const pause = el('button', 'ghost small', t('Pause'));
      pause.type = 'button';
      pause.dataset.wfPause = job.id;
      pause.addEventListener('click', async () => {
        pause.disabled = true;
        try {
          const next = await api(`/workflows/${encodeURIComponent(job.id)}/pause`, { method: 'POST', body: {} });
          render(next);
          setStatus(t('Paused {id}.', { id: job.id }));
        } catch (err) {
          pause.disabled = false;
          setStatus(err.message);
        }
      });
      row.append(pause);
    }
    list.append(row);
  }
  box.replaceChildren(list);
}

function renderPacing(pacing) {
  const box = $('#wf-pacing');
  if (!box) return;
  if (!pacing?.length) {
    box.replaceChildren(el('p', 'muted small', t('No provider feed pacing windows recorded for this companion.')));
    return;
  }
  const list = el('div', 'wf-list');
  for (const row of pacing) {
    const item = el('div', 'wf-row');
    const stateLabel = row.activeWait ? t('Cooling down until {when}', { when: formatTime(row.next) }) : t('Ready');
    const detail = el(
      'p',
      'small wf-meta',
      t('Feed {bucket} · Status: {status} · Failures: {failures} · {state}', {
        bucket: row.bucket,
        status: row.status === null ? t('In progress') : String(row.status),
        failures: String(row.failures),
        state: stateLabel,
      }),
    );
    item.append(detail);
    list.append(item);
  }
  box.replaceChildren(list);
}

function render(data) {
  lastData = data;
  const strict = $('#wf-strict-note');
  if (strict) {
    strict.hidden = !data.strict;
    if (data.strict) strict.textContent = t('Strict agent isolation is active on this server. Workflows, timers, and archives stay strictly scoped to {name}.', { name: data.name });
  }
  const errBox = $('#wf-vault-error');
  if (errBox) {
    errBox.hidden = !data.vaultError;
    if (data.vaultError) errBox.textContent = t('This companion’s private workflow store could not be read. Check the local preservation store before changing settings.');
  }
  const mode = $('#wf-cadence-mode');
  const sec = $('#wf-cadence-sec');
  if (mode && sec) {
    if (data.cadenceSecond === null || data.cadenceSecond === undefined) {
      mode.value = 'default';
      sec.value = '0';
    } else {
      mode.value = 'second';
      sec.value = String(data.cadenceSecond);
    }
    syncCadenceInputs();
  }
  renderJobs(data.jobs);
  const rev = $('#wf-reviews');
  if (rev) {
    const r = data.reviews ?? { total: 0, pending: 0, decided: 0 };
    rev.textContent = t('Saved reviews: {total} · Waiting for owner decision: {pending} · Decided: {decided}', {
      total: String(r.total),
      pending: String(r.pending),
      decided: String(r.decided),
    });
  }
  renderPacing(data.pacing);
  const arch = $('#wf-archives');
  if (arch) {
    const a = data.archives ?? {};
    arch.replaceChildren(
      el(
        'p',
        'muted small',
        t('Archived history: {archived} · Private history grants: {privateGrants} · Project grants: {projectGrants} · Approved identity files: {identity} · Service grants: {services}', {
          archived: String(a.archived ?? 0),
          privateGrants: String(a.reviewedPrivateHistory ?? 0),
          projectGrants: String(a.reviewedProjects ?? 0),
          identity: String(a.identityDocuments ?? 0),
          services: String(a.serviceGrants ?? 0),
        }),
      ),
    );
  }
  const bakBox = $('#wf-backup-status');
  if (bakBox && data.backup) {
    const b = data.backup;
    const freeGiB = b.storage?.availableBytes > 0 ? (b.storage.availableBytes / 1073741824).toFixed(1) : '—';
    const sizeKB = b.lastArchiveSizeBytes > 0 ? `${(b.lastArchiveSizeBytes / 1024).toFixed(1)} KB` : '—';
    const chain = b.recoveryChain
      ? `${b.recoveryChain.length ?? 0} link(s) (${b.recoveryChain.valid ? 'valid' : 'unverified'})`
      : '—';
    const parts = [
      `Last attempt: ${b.lastAttemptAt ? formatTime(Date.parse(b.lastAttemptAt)) : 'none'}`,
      `Encrypted backup: ${b.lastSuccessAt ? formatTime(Date.parse(b.lastSuccessAt)) : 'none'}`,
      `Verified restore: ${b.lastVerifiedRestoreAt ? formatTime(Date.parse(b.lastVerifiedRestoreAt)) : 'none'}`,
      `Next scheduled: ${b.nextScheduledAt ? formatTime(Date.parse(b.nextScheduledAt)) : 'off'}`,
      `Archive size: ${sizeKB}`,
      `Recovery chain: ${chain}`,
      `Scheduled: ${b.config?.scheduledEnabled ? 'on' : 'off'}`,
      `Free disk: ${freeGiB} GiB`,
    ];
    const items = [el('p', 'muted small', parts.join(' · '))];
    if (b.lastError) {
      const errLine = `Last failure: ${b.lastError}`;
      items.push(el('p', 'muted small', errLine));
    }
    for (const w of (b.warnings ?? []).slice(0, 3)) items.push(el('p', 'muted small', w));
    bakBox.replaceChildren(...items);
  }
  const rdyBox = $('#wf-readiness-summary');
  if (rdyBox && data.readiness) {
    const r = data.readiness;
    const summary = [
      `Cutover phase: ${r.sourceInventory?.phase ?? 'uninitialized'}`,
      `Exclusive writer: ${r.exclusiveWriter?.holder ?? 'none'} (epoch ${r.exclusiveWriter?.epoch ?? 0})`,
      `Unresolved deps: ${r.dependencies?.unresolvedRequired ?? 0}`,
      `Pending receipts: ${r.messaging?.pendingDeliveries ?? 0}`,
      `Rollback ready: ${r.rollbackReadiness?.rollbackReady ? 'yes' : 'no'}`,
      `Blockers: ${(r.blockers ?? []).length}`,
    ].join(' · ');
    rdyBox.replaceChildren(el('p', 'muted small', summary));
  }
}

export function initWorkflowsSettings() {
  if (initialized) return;
  initialized = true;
  $('#wf-cadence-mode')?.addEventListener('change', syncCadenceInputs);
  $('#wf-cadence-save')?.addEventListener('click', async () => {
    const mode = $('#wf-cadence-mode')?.value ?? 'default';
    const second = mode === 'second' ? Number($('#wf-cadence-sec')?.value ?? 0) : null;
    const btn = $('#wf-cadence-save');
    if (btn) btn.disabled = true;
    try {
      const next = await api('/workflows/cadence', { method: 'PUT', body: { second } });
      render(next);
      setStatus(second === null ? t('Saved. Using default polling.') : t('Saved. Due timers align to second {sec}.', { sec: String(second) }));
    } catch (err) {
      setStatus(err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $('#wf-refresh')?.addEventListener('click', () => void loadWorkflowsSettings());
}

export async function loadWorkflowsSettings() {
  initWorkflowsSettings();
  const box = $('#wf-jobs');
  if (!box) return;
  setStatus('');
  try {
    const data = await api('/workflows/agent');
    render(data);
  } catch (err) {
    box.replaceChildren(el('p', 'muted small', err.message));
  }
}

export const lastWorkflowsData = () => lastData;
