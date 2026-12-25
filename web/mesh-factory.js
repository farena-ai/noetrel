/**
 * 8.4.0 Living Community Tab: Compute Mesh, Two-Tier Frontier -> Local Factory,
 * Overnight Realism Coach & Autobiographical Life Timeline.
 * Zero inline styles; semantic CSS classes only.
 */
import { t } from './naming.js';

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

function fmtUsd(v) {
  const n = Number(v || 0);
  return `$${n.toFixed(n >= 10 ? 2 : 3)}`;
}

function fmtTokens(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

export async function renderMeshCoachTab(container, deps) {
  const stack = el('div', 'comm-stack');

  const [mesh, factory, coach] = await Promise.all([
    deps.api('/mesh/status').catch(() => null),
    deps.api('/factory/missions').catch(() => null),
    deps.api('/coach/status').catch(() => null),
  ]);

  // 1. Multi-Node Compute Mesh & Local Savings Wall
  const meshCard = el('section', 'comm-card');
  const meshHead = el('div', 'comm-item-head');
  meshHead.append(el('h3', '', t('Compute Mesh & Local GPU Nodes')));
  const probeBtn = el('button', 'ghost small', t('Probe nodes'));
  probeBtn.type = 'button';
  probeBtn.addEventListener('click', async () => {
    probeBtn.disabled = true;
    try {
      await deps.api('/mesh/probe', { method: 'POST', body: {} });
      await deps.refresh();
    } finally {
      probeBtn.disabled = false;
    }
  });
  meshHead.append(probeBtn);
  meshCard.append(meshHead);

  if (mesh?.savings) {
    const sav = mesh.savings;
    const strip = el('div', 'comm-row');
    strip.append(
      el('span', 'comm-pill comm-pill-strong', `${t('Saved 7d')}: ${fmtUsd(sav.weekUsdSaved)}`),
      el('span', 'comm-pill', `${t('Local share')}: ${sav.localSharePct}%`),
      el('span', 'comm-pill', `${t('Local tokens')}: ${fmtTokens(sav.localTokens7d)}`),
      el('span', 'comm-pill', `${t('Frontier tokens')}: ${fmtTokens(sav.frontierTokens7d)}`),
      el('span', 'comm-pill', `${t('In flight')}: ${mesh.totalInFlight ?? 0}`),
    );
    meshCard.append(strip);
  }

  const nodeGrid = el('div', 'comm-grid');
  for (const n of mesh?.nodes ?? []) {
    const box = el('div', 'comm-item');
    const h = el('div', 'comm-item-head');
    h.append(
      el('strong', '', n.label),
      el('span', n.health?.state === 'healthy' ? 'comm-pill comm-pill-strong' : 'comm-pill', `${n.tier} · ${n.health?.state ?? 'healthy'}`),
    );
    box.append(h);
    const meta = [];
    if (n.probeLatencyMs != null) meta.push(`${n.probeLatencyMs}ms`);
    if (n.tokPerSec != null) meta.push(`${n.tokPerSec} tok/s`);
    if (n.availableCount > 0) meta.push(`${n.availableCount} ${t('models')}`);
    if (n.inFlight > 0) meta.push(`${n.inFlight} ${t('running')}`);
    if (n.note) meta.push(n.note);
    box.append(el('p', 'small muted', meta.join(' · ') || t('Ready')));
    if (n.warmModels?.length) {
      const warmRow = el('div', 'comm-row');
      for (const wm of n.warmModels.slice(0, 4)) warmRow.append(el('span', 'comm-pill comm-pill-strong', `${t('Warm')}: ${wm}`));
      box.append(warmRow);
    }
    if (n.health?.state !== 'healthy') {
      const resetBtn = el('button', 'ghost small', t('Reset circuit'));
      resetBtn.type = 'button';
      resetBtn.addEventListener('click', async () => {
        resetBtn.disabled = true;
        await deps.api(`/mesh/reset/${encodeURIComponent(n.providerId)}`, { method: 'POST', body: {} }).catch(() => {});
        await deps.refresh();
      });
      box.append(resetBtn);
    }
    nodeGrid.append(box);
  }
  if (!mesh?.nodes?.length) meshCard.append(el('p', 'small muted', t('No model providers configured yet.')));
  else meshCard.append(nodeGrid);
  stack.append(meshCard);

  // 2. Two-Tier Frontier -> Local Factory
  const facCard = el('section', 'comm-card');
  facCard.append(el('h3', '', t('Two-Tier Factory (Frontier Architect → Local Swarm)')));
  const plan = factory?.plan;
  if (plan) {
    const planRow = el('div', 'comm-row');
    planRow.append(
      el('span', 'comm-pill comm-pill-strong', `${t('Tier 1 Architect')}: ${plan.frontier ? `${plan.frontier.label} (${plan.frontier.model})` : t('None')}`),
      el('span', 'comm-pill', `${t('Tier 2 Local Worker')}: ${plan.localWorker ? `${plan.localWorker.label} (${plan.localWorker.model})` : t('None')}`),
    );
    facCard.append(planRow);
  }

  const form = el('form', 'comm-stack');
  const titleIn = el('input');
  titleIn.type = 'text';
  titleIn.placeholder = t('Mission title (e.g., Live VRAM Gauge Widget)');
  const goalIn = el('textarea');
  goalIn.rows = 2;
  goalIn.placeholder = t('Describe what the Frontier Architect should spec and your local GPU swarm should build & QA...');
  const launchRow = el('div', 'comm-row');
  const launchBtn = el('button', 'primary small', t('Launch Two-Tier Mission'));
  launchBtn.type = 'submit';
  const facStatus = el('span', 'small muted', '');
  launchRow.append(launchBtn, facStatus);
  form.append(titleIn, goalIn, launchRow);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const goal = goalIn.value.trim();
    if (!goal) return;
    launchBtn.disabled = true;
    facStatus.textContent = t('Running Frontier Architect → Local Worker → QA...');
    try {
      await deps.api('/factory/missions', { method: 'POST', body: { title: titleIn.value.trim(), goal } });
      titleIn.value = '';
      goalIn.value = '';
      await deps.refresh();
    } catch (err) {
      facStatus.textContent = err.message;
    } finally {
      launchBtn.disabled = false;
    }
  });
  facCard.append(form);

  const mList = el('div', 'comm-list');
  for (const m of (factory?.missions ?? []).slice(0, 6)) {
    const item = el('div', 'comm-item');
    const head = el('div', 'comm-item-head');
    head.append(
      el('strong', '', m.title),
      el('span', m.status === 'approved' || m.status === 'ready' ? 'comm-pill comm-pill-strong' : 'comm-pill', `${m.status} · QA ${m.qaVerdict}`),
    );
    item.append(head);
    item.append(el('p', 'small muted', `${t('Frontier')}: ${fmtTokens(m.frontierTokens)} · ${t('Local')}: ${fmtTokens(m.localTokens)} · ${t('Saved')}: ${fmtUsd(m.usdSaved)}`));
    if (m.status === 'ready' || m.status === 'needs_review') {
      const appBtn = el('button', 'ghost small', t('Approve mission'));
      appBtn.type = 'button';
      appBtn.addEventListener('click', async () => {
        appBtn.disabled = true;
        await deps.api(`/factory/missions/${m.id}/approve`, { method: 'POST', body: {} }).catch(() => {});
        await deps.refresh();
      });
      item.append(appBtn);
    }
    mList.append(item);
  }
  if (mList.childNodes.length) facCard.append(mList);
  stack.append(facCard);

  // 3. Overnight Realism Coach & Life Timeline
  const coachCard = el('section', 'comm-card');
  const coachHead = el('div', 'comm-item-head');
  coachHead.append(el('h3', '', t('Overnight Realism Coach & Life Timeline')));
  const coachBtns = el('div', 'comm-row');
  const auditBtn = el('button', 'ghost small', t('Run Realism Audit'));
  auditBtn.type = 'button';
  auditBtn.addEventListener('click', async () => {
    auditBtn.disabled = true;
    try {
      await deps.api('/coach/run', { method: 'POST', body: { lookbackDays: 7 } });
      await deps.refresh();
    } finally {
      auditBtn.disabled = false;
    }
  });
  const distillBtn = el('button', 'ghost small', t('Distill Life Timeline'));
  distillBtn.type = 'button';
  distillBtn.addEventListener('click', async () => {
    distillBtn.disabled = true;
    try {
      await deps.api('/coach/timeline', { method: 'POST', body: {} });
      await deps.refresh();
    } finally {
      distillBtn.disabled = false;
    }
  });
  coachBtns.append(auditBtn, distillBtn);
  coachHead.append(coachBtns);
  coachCard.append(coachHead);

  const latest = coach?.latest;
  if (latest) {
    const scoreRow = el('div', 'comm-row');
    scoreRow.append(
      el('span', 'comm-pill comm-pill-strong', `${t('Realism score')}: ${latest.score}/100`),
      el('span', 'comm-pill', `${t('Scanned')}: ${latest.messagesScanned}`),
      el('span', 'comm-pill', `${t('Echoes')}: ${latest.metrics?.echoCount ?? 0}`),
      el('span', 'comm-pill', `${t('Bloat ratio')}: ${latest.metrics?.bloatRatio ?? 1}x`),
      el('span', 'comm-pill', `${t('Fallbacks')}: ${latest.metrics?.fallbackFlipCount ?? 0}`),
    );
    coachCard.append(scoreRow);

    const recList = el('div', 'comm-list');
    for (const rec of latest.recommendations ?? []) {
      const rItem = el('div', 'comm-item');
      const rHead = el('div', 'comm-item-head');
      rHead.append(el('strong', '', rec.title));
      if (rec.action !== 'info') {
        const applyBtn = el('button', 'ghost small', rec.applied ? t('Applied') : t('Apply fix'));
        applyBtn.type = 'button';
        applyBtn.disabled = Boolean(rec.applied);
        applyBtn.addEventListener('click', async () => {
          applyBtn.disabled = true;
          await deps.api('/coach/apply', { method: 'POST', body: { auditId: latest.id, recommendationId: rec.id } }).catch(() => {});
          await deps.refresh();
        });
        rHead.append(applyBtn);
      }
      rItem.append(rHead, el('p', 'small muted', rec.detail));
      recList.append(rItem);
    }
    coachCard.append(recList);
  } else {
    coachCard.append(el('p', 'small muted', t('Run an offline Realism Audit to score recent Discord, Telegram, and web replies.')));
  }

  const tl = coach?.timeline ?? [];
  if (tl.length) {
    coachCard.append(el('h4', '', t('Distilled Life Timeline')));
    const tlList = el('div', 'comm-list');
    for (const entry of tl.slice(0, 8)) {
      const tItem = el('div', 'comm-item');
      const tHead = el('div', 'comm-item-head');
      tHead.append(el('strong', '', entry.title), el('span', 'comm-pill', `${entry.date} · ${entry.category}`));
      tItem.append(tHead, el('p', 'small muted', entry.summary));
      tlList.append(tItem);
    }
    coachCard.append(tlList);
  }
  stack.append(coachCard);

  container.replaceChildren(stack);
}
