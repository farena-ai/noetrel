/**
 * 8.5.0 Living Community Tab: Portable Soul Auto-Calibration, Live Desk/Gaming Co-Presence 2.0,
 * Hands-Free Car/Phone-Call Voice Barge-In launcher, and Autonomous House 2.0 Circadian Momentum.
 * Zero inline styles; semantic CSS classes only.
 */
import { t } from './naming.js';

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

let deskStream = null;
let deskTimer = null;

function stopDeskStream() {
  if (deskTimer) {
    clearInterval(deskTimer);
    deskTimer = null;
  }
  if (deskStream) {
    for (const tr of deskStream.getTracks()) tr.stop();
    deskStream = null;
  }
}

export async function renderSoulPresenceTab(container, deps) {
  const stack = el('div', 'comm-stack');

  const [soul, profilesRes, momentum] = await Promise.all([
    deps.api('/soul/status').catch(() => null),
    deps.api('/desk-copilot/profiles').catch(() => null),
    deps.api('/house-momentum/status').catch(() => null),
  ]);

  // 1. Portable Soul Auto-Calibration
  const soulCard = el('section', 'comm-card');
  const sHead = el('div', 'comm-item-head');
  sHead.append(el('h3', '', t('Portable Soul & Per-Model Auto-Calibration')));
  const sBtns = el('div', 'comm-row');
  const calBtn = el('button', 'primary small', t('Calibrate active model'));
  calBtn.type = 'button';
  const calStatus = el('span', 'small muted', '');
  calBtn.addEventListener('click', async () => {
    calBtn.disabled = true;
    calStatus.textContent = t('Running 3-probe voice calibration…');
    try {
      await deps.api('/soul/calibrate', { method: 'POST', body: {} });
      await deps.refresh();
    } catch (err) {
      calStatus.textContent = err.message;
    } finally {
      calBtn.disabled = false;
    }
  });
  const expBtn = el('button', 'ghost small', t('Export Soul Bundle'));
  expBtn.type = 'button';
  expBtn.addEventListener('click', async () => {
    expBtn.disabled = true;
    try {
      const bundle = await deps.api('/soul/export');
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `noetrel-soul-${(soul?.companionName || 'companion').toLowerCase()}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } finally {
      expBtn.disabled = false;
    }
  });
  sBtns.append(calBtn, expBtn);
  sHead.append(sBtns);
  soulCard.append(sHead);

  if (soul?.genome) {
    const g = soul.genome;
    const gRow = el('div', 'comm-row');
    gRow.append(
      el('span', 'comm-pill comm-pill-strong', g.companionName),
      el('span', 'comm-pill', `${t('Target casual length')}: ~${g.targetCasualWords}w`),
      el('span', 'comm-pill', g.warmthStyle),
    );
    soulCard.append(gRow, calStatus);
  }

  const adList = el('div', 'comm-list');
  for (const a of soul?.adapters ?? []) {
    const item = el('div', 'comm-item');
    const h = el('div', 'comm-item-head');
    h.append(
      el('strong', '', `${a.providerId} / ${a.model}`),
      el('span', a.fidelityScore >= 85 ? 'comm-pill comm-pill-strong' : 'comm-pill', `${t('Voice fidelity')}: ${a.fidelityScore}/100`),
    );
    item.append(h);
    item.append(el('p', 'small muted', a.adapterPrompt || t('Model already matches her natural voice — no correction needed.')));
    adList.append(item);
  }
  if (!adList.childNodes.length) {
    soulCard.append(el('p', 'small muted', t('Calibrate any model to automatically synthesize a compact per-model voice adapter that survives model swaps and nerfs.')));
  } else {
    soulCard.append(adList);
  }
  stack.append(soulCard);

  // 2. Live Desk / Gaming Co-Presence 2.0 & Car Call Mode
  const deskCard = el('section', 'comm-card');
  deskCard.append(el('h3', '', t('Desk & Gaming Co-Presence 2.0 · Car Voice Mode')));
  const pRow = el('div', 'comm-row');
  const profSel = el('select');
  for (const p of profilesRes?.profiles ?? [{ id: 'gaming', label: 'Gaming Co-Pilot' }]) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.label;
    profSel.append(opt);
  }
  const deskBtn = el('button', 'ghost small', deskStream ? t('Stop Desk Co-Pilot') : t('Start Desk Co-Pilot'));
  deskBtn.type = 'button';
  const deskLog = el('p', 'small muted', t('Delta-gated local screen awareness: 0 tokens on static frames, 1-line live reactions when real action happens.'));
  deskBtn.addEventListener('click', async () => {
    if (deskStream) {
      stopDeskStream();
      deskBtn.textContent = t('Start Desk Co-Pilot');
      deskLog.textContent = t('Desk Co-Pilot stopped.');
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      deskLog.textContent = t('Screen capture is not supported in this browser.');
      return;
    }
    try {
      deskStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const video = document.createElement('video');
      video.srcObject = deskStream;
      await video.play();
      const canvas = document.createElement('canvas');
      deskBtn.textContent = t('Stop Desk Co-Pilot');
      deskLog.textContent = t('Watching screen with static-frame delta gating…');
      const sid = `desk-${Date.now().toString(36)}`;
      deskTimer = setInterval(async () => {
        if (!deskStream || !video.videoWidth) return;
        const w = Math.min(960, video.videoWidth);
        const h = Math.round((video.videoHeight / video.videoWidth) * w);
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d')?.drawImage(video, 0, 0, w, h);
        const b64 = canvas.toDataURL('image/jpeg', 0.72).split(',')[1] || '';
        const res = await deps.api('/desk-copilot/frame', {
          method: 'POST',
          body: { sessionId: sid, profile: profSel.value, memberIds: ['main'], imageBase64: b64, mime: 'image/jpeg' },
        }).catch(() => null);
        const line = res?.reactions?.find((r) => !r.passed && r.text)?.text;
        if (line) deskLog.textContent = line;
      }, 6000);
    } catch (err) {
      deskLog.textContent = err.message;
    }
  });
  const carBtn = el('button', 'primary small', t('Launch Hands-Free Voice Call'));
  carBtn.type = 'button';
  carBtn.addEventListener('click', () => {
    deps.closeDialog?.();
    document.querySelector('#call-start, #voice-call-btn, [data-action="call"]')?.click();
  });
  pRow.append(profSel, deskBtn, carBtn);
  deskCard.append(pRow, deskLog);
  stack.append(deskCard);

  // 3. Autonomous House 2.0 — Circadian Momentum & Shared Divergent Activities
  const momCard = el('section', 'comm-card');
  momCard.append(el('h3', '', t('Autonomous House 2.0 · Circadian Momentum & Shared Activities')));
  const cRow = el('div', 'comm-row');
  for (const c of momentum?.companions ?? []) {
    cRow.append(el('span', 'comm-pill comm-pill-strong', `${c.companionName}: ${c.phase} · ${c.energy}% · ${c.mood}`));
  }
  if (cRow.childNodes.length) momCard.append(cRow);

  const actForm = el('form', 'comm-stack');
  const actTitle = el('input');
  actTitle.type = 'text';
  actTitle.placeholder = t('Shared topic, video or article title');
  const actBody = el('textarea');
  actBody.rows = 2;
  actBody.placeholder = t('Paste a quick clip summary, article point, or debate question for divergent companion takes…');
  const actRow = el('div', 'comm-row');
  const actBtn = el('button', 'ghost small', t('Run Shared Activity'));
  actBtn.type = 'submit';
  const actStatus = el('span', 'small muted', '');
  actRow.append(actBtn, actStatus);
  actForm.append(actTitle, actBody, actRow);
  actForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!actBody.value.trim()) return;
    actBtn.disabled = true;
    actStatus.textContent = t('Gathering divergent takes…');
    try {
      await deps.api('/house-momentum/activity', {
        method: 'POST',
        body: { kind: 'debate', title: actTitle.value.trim(), promptText: actBody.value.trim() },
      });
      actTitle.value = '';
      actBody.value = '';
      await deps.refresh();
    } catch (err) {
      actStatus.textContent = err.message;
    } finally {
      actBtn.disabled = false;
    }
  });
  momCard.append(actForm);

  const aList = el('div', 'comm-list');
  for (const act of (momentum?.activities ?? []).slice(0, 4)) {
    const box = el('div', 'comm-item');
    const h = el('div', 'comm-item-head');
    h.append(el('strong', '', act.title), el('span', 'comm-pill', `${t('Divergence')}: ${act.divergenceScore}%`));
    box.append(h);
    for (const tk of act.takes ?? []) {
      box.append(el('p', 'small muted', `${tk.companionName} (${tk.stance}): ${tk.text}`));
    }
    aList.append(box);
  }
  if (aList.childNodes.length) momCard.append(aList);
  stack.append(momCard);

  container.replaceChildren(stack);
}
