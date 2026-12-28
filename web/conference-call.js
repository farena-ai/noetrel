// 9.4.0: Multi-companion Conference Call launcher & mid-call companion invite.
// Lets the owner call 2–4 companions at once (each answering with her own model, full memories,
// persona, and distinct voice via VoiceRoomPace + RoomCall), or add another companion mid-call.
// DOM textContent only (never innerHTML).
import { t } from './naming.js';
import { faceUrl, isGroup } from './group.js';

let ctx = null;

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

/** Matches comma/and-separated companion names against the owner's companions. */
export function matchCompanionNames(raw, companions) {
  const parts = String(raw ?? '')
    .split(/(?:,|&|\band\b|\+)/i)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  if (!parts.length) return [];
  const picked = [];
  for (const p of parts) {
    const found = companions.find((c) => c.name.toLowerCase() === p)
      || companions.find((c) => c.name.toLowerCase().startsWith(p));
    if (found && !picked.includes(found.id)) picked.push(found.id);
  }
  return picked.slice(0, 4);
}

/** Finds an existing non-private owner group conversation with the exact same companion set. */
export function findMatchingConference(conversations, memberIds) {
  const want = [...new Set(memberIds)].sort().join(',');
  return (conversations ?? []).find((c) => {
    if (!isGroup(c) || c.private || c.group?.household || c.group?.ownerAbsent || c.group?.roomKind === 'director') return false;
    const ids = (c.group?.members ?? []).filter((m) => !m.gone).map((m) => m.id).sort().join(',');
    return ids === want;
  }) ?? null;
}

export function initConferenceCall(c) {
  ctx = c;
}

/** Starts (or upgrades into) a multi-companion conference call with the chosen member ids. */
export async function startConferenceCallWith(memberIds, { video = false, turnStyle = 'fits', banter = 1 } = {}) {
  if (!ctx) return { ok: false, error: 'Not ready' };
  const comps = ctx.companions();
  const ids = [...new Set(memberIds)].filter((id) => comps.some((c) => c.id === id)).slice(0, 4);
  if (ids.length < 2) return { ok: false, error: t('Pick at least two companions for a conference call.') };

  // End any active 1-on-1 call cleanly before opening the conference room.
  await ctx.endSoloCalls?.();

  let targetConvId = null;
  const existing = findMatchingConference(ctx.conversations(), ids);
  if (existing) {
    targetConvId = existing.id;
    const g = existing.group;
    if (g && (g.turnStyle !== turnStyle || Number(g.banter ?? 0) !== Number(banter))) {
      await ctx.api(`/groups/${encodeURIComponent(g.id)}`, { method: 'PATCH', body: { turnStyle, banter: Number(banter) } }).catch(() => {});
    }
  } else {
    const names = ids.map((id) => comps.find((c) => c.id === id)?.name ?? id);
    const title = t('Conference: {names}', { names: names.join(' & ') });
    const created = await ctx.api('/groups', {
      method: 'POST',
      body: { title, members: ids, turnStyle, banter: Number(banter), private: false },
    });
    targetConvId = created.conversationId;
    await ctx.loadConversations();
  }
  if (!targetConvId) return { ok: false, error: t('Could not open the conference room.') };
  await ctx.openConversation(targetConvId);
  await ctx.startRoomCall(video);
  return { ok: true, conversationId: targetConvId };
}

/** Opens the Conference Call picker dialog (pre-selects the current companion + next companion). */
export function openConferenceCallDialog({ video = false } = {}) {
  if (!ctx) return;
  const comps = ctx.companions();
  if (comps.length < 2) {
    ctx.notice?.(t('Add a second companion first to start a conference call.'));
    return;
  }
  const cur = ctx.current();
  const initial = [cur, comps.find((c) => c.id !== cur)?.id].filter(Boolean);
  let picked = [...new Set(initial)].slice(0, 4);
  let turnStyle = 'fits';
  let banter = 1;

  let dlg = document.getElementById('conf-call-dialog');
  if (!dlg) {
    dlg = el('dialog', 'small-dialog conf-call-dialog');
    dlg.id = 'conf-call-dialog';
    dlg.setAttribute('aria-labelledby', 'conf-call-title');
    document.body.append(dlg);
  }

  const render = () => {
    const head = el('div', 'conf-call-head');
    const title = el('h3', '', t('Conference call'));
    title.id = 'conf-call-title';
    const sub = el('p', 'muted small', t('Talk with multiple companions together. Each one uses their own model, memories, and voice.'));
    head.append(title, sub);

    const grid = el('div', 'conf-call-members');
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', t('Choose companions'));
    for (const c of comps) {
      const on = picked.includes(c.id);
      const b = el('button', `conf-call-chip${on ? ' is-picked' : ''}`);
      b.type = 'button';
      b.setAttribute('role', 'checkbox');
      b.setAttribute('aria-checked', String(on));
      const img = el('img', 'spk-face');
      img.src = faceUrl(c.id);
      img.alt = '';
      const info = el('span', 'conf-call-chip-txt');
      info.append(el('strong', '', c.name));
      if (c.id === cur) info.append(el('small', 'muted', t('on now')));
      b.append(img, info);
      b.addEventListener('click', () => {
        picked = on ? picked.filter((x) => x !== c.id) : picked.length >= 4 ? picked : [...picked, c.id];
        render();
      });
      grid.append(b);
    }

    const optsBox = el('div', 'conf-call-opts');
    const styleLabel = el('label', 'conf-call-field');
    styleLabel.append(el('span', 'small muted', t('Who answers')));
    const styleSel = document.createElement('select');
    for (const [val, label] of [
      ['fits', t('Who fits best (or whoever you name)')],
      ['everyone', t('Everyone answers in turn')],
      ['turns', t('Take turns (one per message)')],
    ]) {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = label;
      o.selected = val === turnStyle;
      styleSel.append(o);
    }
    styleSel.addEventListener('change', () => { turnStyle = styleSel.value; });
    styleLabel.append(styleSel);

    const banterLabel = el('label', 'conf-call-field');
    banterLabel.append(el('span', 'small muted', t('Back-and-forth banter')));
    const banterSel = document.createElement('select');
    for (const [val, label] of [
      ['0', t('Calm (0)')],
      ['1', t('Some (1)')],
      ['2', t('Lively (2)')],
    ]) {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = label;
      o.selected = Number(val) === banter;
      banterSel.append(o);
    }
    banterSel.addEventListener('change', () => { banter = Number(banterSel.value); });
    banterLabel.append(banterSel);
    optsBox.append(styleLabel, banterLabel);

    const errLine = el('p', 'error small conf-call-err', '');
    errLine.hidden = true;

    const foot = el('div', 'conf-call-acts');
    const count = el('span', 'muted small conf-call-count', t('{n} of 2 to 4 picked', { n: picked.length }));
    const cancelBtn = el('button', 'ghost', t('Cancel'));
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => dlg.close());

    const startAudio = el('button', '', t('Start voice conference'));
    startAudio.type = 'button';
    startAudio.disabled = picked.length < 2;
    const startVideo = el('button', 'ghost', t('Video conference'));
    startVideo.type = 'button';
    startVideo.disabled = picked.length < 2;

    const go = (asVideo) => async () => {
      startAudio.disabled = true;
      startVideo.disabled = true;
      errLine.hidden = true;
      try {
        const res = await startConferenceCallWith(picked, { video: asVideo, turnStyle, banter });
        if (!res.ok) {
          errLine.textContent = res.error || t('Could not start the conference call.');
          errLine.hidden = false;
          startAudio.disabled = picked.length < 2;
          startVideo.disabled = picked.length < 2;
          return;
        }
        dlg.close();
      } catch (err) {
        errLine.textContent = err?.message || t('Could not start the conference call.');
        errLine.hidden = false;
        startAudio.disabled = picked.length < 2;
        startVideo.disabled = picked.length < 2;
      }
    };
    startAudio.addEventListener('click', go(false));
    startVideo.addEventListener('click', go(true));
    if (video) {
      startVideo.className = '';
      startAudio.className = 'ghost';
    }
    foot.append(count, cancelBtn, startVideo, startAudio);

    const wrap = el('div', 'conf-call-shell');
    wrap.append(head, grid, optsBox, errLine, foot);
    dlg.replaceChildren(wrap);
  };

  render();
  if (!dlg.open) dlg.showModal();
}
