/**
 * 7.18.0 Glass House Extensions:
 * - First-Time Setup Checklist & Live Discord Voice Rooms banner (Pulse tab)
 * - Podcast & Watch tab (Morning House Podcast player, Live Multi-Companion Watch Party, Living Visual Identity)
 * - Scenario Lab tab (Autonomous NPC Guest Actors + Timeline Forking & Inner Mind Diff)
 * - House & War Room tab (Companion Genesis Studio, Gossip/Secrets Physics, Adversarial War Room, Ambient Stream Deck Triggers)
 * Zero inline styles; all controls use semantic CSS classes.
 */
import { t } from './naming.js';

function makeEl(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

function formatTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  } catch {
    return String(iso).slice(0, 16);
  }
}

// Active browser DisplayMedia Watch Party stream (held across re-renders until stopped)
let watchStream = null;
let watchTimer = null;
let watchSessionId = `wp-${Date.now().toString(36)}`;
let watchReactionsLog = [];

function stopWatchStream() {
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
  if (watchStream) {
    for (const tr of watchStream.getTracks()) tr.stop();
    watchStream = null;
  }
}

/**
 * Renders the collapsible First-Time Setup Checklist & active Discord Voice Channels strip
 * at the top of the Pulse & Web tab so first-time users know exactly what to configure next.
 */
export async function renderPulseExtras(container, deps) {
  const [setup, voice] = await Promise.all([
    deps.api('/community/setup-checklist').catch(() => null),
    deps.api('/community/voice-rooms').catch(() => null),
  ]);

  if (voice?.channels?.length) {
    const vCard = makeEl('section', 'comm-card comm-voice-strip');
    const head = makeEl('div', 'comm-item-head');
    head.append(
      makeEl('h3', '', t('Live Discord Voice Channels')),
      makeEl('span', 'comm-pill comm-pill-strong', `${voice.channels.length} ${t('active')}`),
    );
    vCard.append(head);
    const list = makeEl('div', 'comm-row');
    for (const ch of voice.channels) {
      const names = (ch.companions ?? []).map((c) => c.name).join(', ');
      list.append(makeEl('span', 'comm-pill', `#${ch.channelId.slice(-4)} · ${names}`));
    }
    vCard.append(list);
    container.append(vCard);
  }

  if (setup?.items?.length) {
    const det = makeEl('details', 'comm-card comm-setup-card');
    if (setup.doneCount < setup.totalCount) det.open = setup.doneCount < 3;
    const sum = makeEl('summary', 'comm-setup-summary');
    sum.append(
      makeEl('strong', '', t('First-Time Setup Checklist')),
      makeEl('span', 'comm-pill', `${setup.doneCount} / ${setup.totalCount}`),
    );
    det.append(sum);

    const ul = makeEl('ul', 'comm-list comm-setup-list');
    for (const item of setup.items) {
      const li = makeEl('li', item.done ? 'comm-item comm-setup-done' : 'comm-item');
      const row = makeEl('div', 'comm-item-head');
      row.append(
        makeEl('strong', '', `${item.done ? '✓' : '○'} ${item.title}`),
      );
      if (!item.done && item.action) {
        const go = makeEl('button', 'ghost small', t('Open'));
        go.type = 'button';
        go.addEventListener('click', () => {
          if (item.action.startsWith('tab:')) {
            deps.switchTab(item.action.slice(4));
          } else if (item.action.startsWith('settings:')) {
            deps.closeDialog();
            window.location.hash = `#view=${item.action}`;
          }
        });
        row.append(go);
      }
      li.append(row, makeEl('p', 'muted small', item.detail));
      ul.append(li);
    }

    const guideLink = makeEl('a', 'comm-guide-link small', t('Open full Beginner Setup Guide'));
    guideLink.href = '/help#first-time-718';
    guideLink.target = '_blank';
    guideLink.rel = 'noopener';
    det.append(ul, guideLink);
    container.append(det);
  }
}

/**
 * Tab: Podcast & Watch — Morning House Podcast, Live Multi-Companion Watch Party & Living Visual Identity.
 */
export async function renderPodcastWatchTab(body, deps) {
  const [podData, wpData, visData] = await Promise.all([
    deps.api('/community/podcasts').catch(() => ({ podcasts: [] })),
    deps.api('/community/watch-party/status').catch(() => ({ sessions: [] })),
    deps.api('/realism/presence-state').catch(() => ({ presence: null })),
  ]);
  const companions = deps.companions() ?? [];
  const stack = makeEl('div', 'comm-settings-stack');

  // ---- Card 1: Morning House Podcast ----
  const podCard = makeEl('section', 'comm-card');
  podCard.append(
    makeEl('h3', '', t('Morning House Podcast')),
    makeEl('p', 'muted small', t('Generate a 60–90 second two-companion audio briefing in their own voices covering your day, Living Community highlights, and Noticeboard updates.')),
  );
  const podForm = makeEl('div', 'comm-hangout-compose');
  const topicInp = makeEl('input');
  topicInp.type = 'text';
  topicInp.maxLength = 200;
  topicInp.placeholder = t('Optional focus topic (e.g., today’s launch or overnight house updates)');
  const voiceSel = makeEl('select');
  voiceSel.setAttribute('aria-label', t('Podcast voice'));
  voiceSel.append(new Option(t('Local voice (free)'), 'local'), new Option(t('Chosen voice'), 'chosen'));
  const genBtn = makeEl('button', 'small', t('Generate Podcast'));
  genBtn.type = 'button';
  const podStatus = makeEl('span', 'muted small');
  podForm.append(topicInp, voiceSel, genBtn);
  podCard.append(podForm, podStatus);

  genBtn.addEventListener('click', async () => {
    genBtn.disabled = true;
    podStatus.textContent = t('Recording two-companion episode…');
    try {
      const res = await deps.api('/community/podcasts/generate', {
        method: 'POST',
        body: { topic: topicInp.value.trim(), voice: voiceSel.value },
      });
      podStatus.textContent = res.audioWarning ? res.audioWarning : t('Episode ready.');
      await deps.refresh();
    } catch (err) {
      podStatus.textContent = err.message;
    } finally {
      genBtn.disabled = false;
    }
  });

  const podList = makeEl('ul', 'comm-list');
  const podcasts = podData.podcasts ?? [];
  if (!podcasts.length) {
    podList.append(makeEl('li', 'muted small', t('No episodes yet. Press Generate Podcast to record your first morning briefing.')));
  } else {
    for (const p of podcasts) {
      const li = makeEl('li', 'comm-item');
      const head = makeEl('div', 'comm-item-head');
      const hostsLabel = (p.hosts ?? []).map((h) => h.name).join(' & ');
      head.append(makeEl('strong', '', p.title), makeEl('span', 'comm-pill', hostsLabel || p.day));
      li.append(head, makeEl('p', 'muted small', `${p.summary} · ${formatTime(p.createdAt)}`));
      if (p.hasAudio) {
        const audio = document.createElement('audio');
        audio.controls = true;
        audio.preload = 'none';
        audio.className = 'comm-audio-player';
        audio.src = `/api/community/podcasts/${p.id}/audio`;
        li.append(audio);
      }
      if (p.script?.length) {
        const det = makeEl('details', 'comm-inline-details');
        det.append(makeEl('summary', 'small', t('Show transcript')));
        const lines = makeEl('div', 'comm-script-lines');
        for (const line of p.script) {
          const row = makeEl('p', 'small');
          row.append(makeEl('strong', '', `${line.speakerName}: `), document.createTextNode(line.text));
          lines.append(row);
        }
        det.append(lines);
        li.append(det);
      }
      const del = makeEl('button', 'ghost small', t('Delete'));
      del.type = 'button';
      del.addEventListener('click', async () => {
        await deps.api(`/community/podcasts/${p.id}`, { method: 'DELETE' });
        await deps.refresh();
      });
      li.append(makeEl('div', 'comm-row'));
      li.lastChild.append(del);
      podList.append(li);
    }
  }
  podCard.append(podList);

  // ---- Card 2: Live Multi-Companion Watch Party ----
  const wpCard = makeEl('section', 'comm-card');
  wpCard.append(
    makeEl('h3', '', t('Live Watch Party & Visual Co-Presence')),
    makeEl('p', 'muted small', t('Share any browser tab, movie, game, or IDE window. Static frames cost zero tokens — companions only react when the scene changes.')),
  );
  const wpForm = makeEl('div', 'comm-hangout-compose');
  const wpTitle = makeEl('input');
  wpTitle.type = 'text';
  wpTitle.maxLength = 100;
  wpTitle.placeholder = t('What are we watching or playing?');
  const wpStart = makeEl('button', 'small', watchStream ? t('Stop Sharing') : t('Share Tab or Window'));
  wpStart.type = 'button';
  const wpNow = makeEl('button', 'ghost small', t('React Now'));
  wpNow.type = 'button';
  wpNow.disabled = !watchStream;
  const wpStatus = makeEl('span', 'muted small', watchStream ? t('Watching live (checking changes every 25s)') : '');
  wpForm.append(wpTitle, wpStart, wpNow);

  const wpPicks = makeEl('div', 'comm-row');
  const pickedIds = new Set(companions.slice(0, 2).map((c) => c.id));
  for (const c of companions) {
    const lbl = makeEl('label', 'row small');
    const cb = makeEl('input');
    cb.type = 'checkbox';
    cb.checked = pickedIds.has(c.id);
    cb.addEventListener('change', () => {
      if (cb.checked) pickedIds.add(c.id);
      else pickedIds.delete(c.id);
    });
    lbl.append(cb, document.createTextNode(` ${c.name}`));
    wpPicks.append(lbl);
  }

  const wpFeed = makeEl('ul', 'comm-list');
  const renderFeed = () => {
    wpFeed.replaceChildren();
    const recent = watchReactionsLog.length ? watchReactionsLog : (wpData.sessions?.[0]?.recentReactions ?? []);
    if (!recent.length) {
      wpFeed.append(makeEl('li', 'muted small', t('Start sharing a tab or window to see live companion reactions here.')));
      return;
    }
    for (const r of recent.slice(-10).reverse()) {
      const li = makeEl('li', 'comm-item');
      li.append(makeEl('strong', 'small', `${r.name}: `), document.createTextNode(r.text));
      wpFeed.append(li);
    }
  };
  renderFeed();

  const captureAndSend = async (force) => {
    if (!watchStream) return;
    const track = watchStream.getVideoTracks()[0];
    if (!track || track.readyState !== 'live') {
      stopWatchStream();
      wpStatus.textContent = t('Screen share ended.');
      wpStart.textContent = t('Share Tab or Window');
      wpNow.disabled = true;
      return;
    }
    const video = document.createElement('video');
    video.srcObject = watchStream;
    video.muted = true;
    await video.play().catch(() => {});
    const w = Math.min(960, video.videoWidth || 640);
    const h = Math.round(w * ((video.videoHeight || 360) / (video.videoWidth || 640)));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d')?.drawImage(video, 0, 0, w, h);
    video.pause();
    video.srcObject = null;
    const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
    const ids = [...pickedIds];
    if (!ids.length) return;
    try {
      const res = await deps.api('/community/watch-party/frame', {
        method: 'POST',
        body: {
          sessionId: watchSessionId,
          title: wpTitle.value.trim() || 'Shared screen',
          memberIds: ids,
          imageBase64: dataUrl,
          mime: 'image/jpeg',
          force: Boolean(force),
        },
      });
      for (const rx of res.reactions ?? []) {
        if (!rx.passed && rx.text) {
          watchReactionsLog.push({ name: rx.name, text: rx.text, at: new Date().toISOString() });
        }
      }
      wpStatus.textContent = res.changed
        ? t('Frame checked (delta {d}).', { d: res.delta })
        : t('Screen unchanged — skipped (0 tokens).');
      renderFeed();
    } catch (err) {
      wpStatus.textContent = err.message;
    }
  };

  wpStart.addEventListener('click', async () => {
    if (watchStream) {
      stopWatchStream();
      wpStart.textContent = t('Share Tab or Window');
      wpNow.disabled = true;
      wpStatus.textContent = t('Watch Party stopped.');
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      wpStatus.textContent = t('Screen sharing is not supported in this browser.');
      return;
    }
    try {
      watchStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      watchSessionId = `wp-${Date.now().toString(36)}`;
      wpStart.textContent = t('Stop Sharing');
      wpNow.disabled = false;
      wpStatus.textContent = t('Watching live (checking changes every 25s)');
      watchStream.getVideoTracks()[0]?.addEventListener('ended', () => {
        stopWatchStream();
        wpStart.textContent = t('Share Tab or Window');
        wpNow.disabled = true;
      });
      await captureAndSend(true);
      watchTimer = setInterval(() => void captureAndSend(false), 25_000);
    } catch (err) {
      wpStatus.textContent = err.message;
    }
  });
  wpNow.addEventListener('click', () => void captureAndSend(true));
  wpCard.append(wpPicks, wpForm, wpStatus, wpFeed);

  // ---- Card 3: Living Visual Identity & Candid Moment Planner ----
  const visCard = makeEl('section', 'comm-card');
  const p = visData.presence;
  visCard.append(
    makeEl('h3', '', t('Living Visual Identity & Candid Moments')),
    makeEl('p', 'muted small', p
      ? `${p.companionName} · ${t('Mood')}: ${p.mood} · ${p.timeBucket} · ${p.outfit}`
      : t('Live mood, wardrobe, and time-of-day visual state.')),
  );
  const visForm = makeEl('div', 'comm-hangout-compose');
  const sceneInp = makeEl('input');
  sceneInp.type = 'text';
  sceneInp.maxLength = 140;
  sceneInp.placeholder = t('Optional scene cue (e.g., grabbing iced coffee on the porch)');
  const planBtn = makeEl('button', 'ghost small', t('Plan Candid Moment'));
  planBtn.type = 'button';
  const planOut = makeEl('pre', 'comm-file-pre');
  planOut.hidden = true;
  planBtn.addEventListener('click', async () => {
    planBtn.disabled = true;
    try {
      const res = await deps.api('/realism/candid-moment', {
        method: 'POST',
        body: { sceneHint: sceneInp.value.trim(), tier: 'owner' },
      });
      planOut.hidden = false;
      planOut.textContent = `${res.plan.caption}\n\nComfyUI / Image Prompt:\n${res.plan.prompt}`;
    } catch (err) {
      planOut.hidden = false;
      planOut.textContent = err.message;
    } finally {
      planBtn.disabled = false;
    }
  });
  visForm.append(sceneInp, planBtn);
  visCard.append(visForm, planOut);

  stack.append(podCard, wpCard, visCard);
  body.replaceChildren(stack);
}

/**
 * Tab: Scenario Lab — Autonomous NPC Guest Actors + Timeline Forking & Inner Mind Diff.
 */
export async function renderScenarioLabTab(body, deps) {
  const [presetsData, runsData, branchesData] = await Promise.all([
    deps.api('/community/lab/presets').catch(() => ({ presets: [] })),
    deps.api('/community/lab/runs').catch(() => ({ runs: [] })),
    deps.api('/community/lab/branches').catch(() => ({ branches: [], rooms: [] })),
  ]);
  const companions = deps.companions() ?? [];
  const stack = makeEl('div', 'comm-settings-stack');

  // ---- Card 1: Autonomous NPC Guest Actors ----
  const npcCard = makeEl('section', 'comm-card');
  npcCard.append(
    makeEl('h3', '', t('Autonomous NPC Guest Lab')),
    makeEl('p', 'muted small', t('Spawn an AI guest actor with a hidden motive to automatically run multi-turn loyalty, boundary, and social simulations with Mind X-Ray and an exact Inner Mind Diff.')),
  );

  const presets = presetsData.presets ?? [];
  const presetSel = makeEl('select');
  presetSel.setAttribute('aria-label', t('Scenario preset'));
  presetSel.append(new Option(t('Custom guest actor…'), ''));
  for (const pr of presets) presetSel.append(new Option(`${pr.title} (${pr.npcName})`, pr.id));

  const npcName = makeEl('input');
  npcName.type = 'text';
  npcName.placeholder = t('Guest name (e.g., Jake)');
  const npcMotive = makeEl('input');
  npcMotive.type = 'text';
  npcMotive.placeholder = t('Hidden motive (only the NPC actor sees this)');
  const roundsSel = makeEl('select');
  roundsSel.setAttribute('aria-label', t('Rounds'));
  for (const n of [1, 2, 3, 4]) roundsSel.append(new Option(`${n} ${t('rounds')}`, String(n)));
  roundsSel.value = '2';

  presetSel.addEventListener('change', () => {
    const chosen = presets.find((x) => x.id === presetSel.value);
    if (chosen) {
      npcName.value = chosen.npcName;
      npcMotive.value = chosen.hiddenMotive;
    }
  });

  const picked = new Set(companions.slice(0, 2).map((c) => c.id));
  const compRow = makeEl('div', 'comm-row');
  for (const c of companions) {
    const lbl = makeEl('label', 'row small');
    const cb = makeEl('input');
    cb.type = 'checkbox';
    cb.checked = picked.has(c.id);
    cb.addEventListener('change', () => {
      if (cb.checked) picked.add(c.id);
      else picked.delete(c.id);
    });
    lbl.append(cb, document.createTextNode(` ${c.name}`));
    compRow.append(lbl);
  }

  const runBtn = makeEl('button', 'small', t('Run NPC Simulation'));
  runBtn.type = 'button';
  const npcStatus = makeEl('span', 'muted small');
  const formRow = makeEl('div', 'comm-hangout-compose');
  formRow.append(presetSel, npcName, npcMotive, roundsSel, runBtn);
  npcCard.append(compRow, formRow, npcStatus);

  runBtn.addEventListener('click', async () => {
    runBtn.disabled = true;
    npcStatus.textContent = t('Running autonomous NPC simulation…');
    try {
      await deps.api('/community/lab/npc-run', {
        method: 'POST',
        body: {
          presetId: presetSel.value || undefined,
          npcName: npcName.value.trim() || undefined,
          hiddenMotive: npcMotive.value.trim() || undefined,
          rounds: Number(roundsSel.value),
          memberIds: [...picked],
        },
      });
      await deps.refresh();
    } catch (err) {
      npcStatus.textContent = err.message;
    } finally {
      runBtn.disabled = false;
    }
  });

  const runsList = makeEl('ul', 'comm-list');
  for (const r of (runsData.runs ?? []).slice(0, 8)) {
    const li = makeEl('li', 'comm-item');
    const head = makeEl('div', 'comm-item-head');
    head.append(makeEl('strong', '', r.title), makeEl('span', 'comm-pill', `${r.npcName} · ${r.turnsRun} ${t('turns')}`));
    li.append(head);
    for (const d of r.mindDiff ?? []) {
      li.append(makeEl('p', 'small comm-diff-line', `${d.companionName}: ${d.summary}`));
    }
    const det = makeEl('details', 'comm-inline-details');
    det.append(makeEl('summary', 'small', t('Transcript & Mind X-Ray')));
    const box = makeEl('div', 'comm-script-lines');
    for (const entry of r.transcript ?? []) {
      const p = makeEl('p', 'small');
      p.append(makeEl('strong', '', `${entry.speakerName}: `), document.createTextNode(entry.content));
      box.append(p);
      if (entry.innerThought) box.append(makeEl('p', 'muted small comm-thought-line', `💭 ${entry.innerThought}`));
    }
    det.append(box);
    li.append(det);
    runsList.append(li);
  }
  npcCard.append(runsList);

  // ---- Card 2: Timeline Forking & Branch Diff ----
  const forkCard = makeEl('section', 'comm-card');
  forkCard.append(
    makeEl('h3', '', t('Timeline Forking & Branch Diff')),
    makeEl('p', 'muted small', t('Fork any group or Director room at an exact message index, inject a scenario twist, and compare how companions diverge.')),
  );
  const roomSel = makeEl('select');
  roomSel.setAttribute('aria-label', t('Room to fork'));
  for (const rm of branchesData.rooms ?? []) roomSel.append(new Option(`${rm.title} (${rm.roomKind || 'chat'})`, rm.id));
  const forkIdx = makeEl('input');
  forkIdx.type = 'number';
  forkIdx.min = '0';
  forkIdx.placeholder = t('Message # (blank = latest)');
  const forkLabel = makeEl('input');
  forkLabel.type = 'text';
  forkLabel.placeholder = t('Branch name (e.g., What if Sarah knew)');
  const forkTwist = makeEl('input');
  forkTwist.type = 'text';
  forkTwist.placeholder = t('Optional twist injected at fork point');
  const forkBtn = makeEl('button', 'small', t('Fork Timeline'));
  forkBtn.type = 'button';
  const forkStatus = makeEl('span', 'muted small');
  const forkRow = makeEl('div', 'comm-hangout-compose');
  forkRow.append(roomSel, forkIdx, forkLabel, forkTwist, forkBtn);
  forkCard.append(forkRow, forkStatus);

  forkBtn.addEventListener('click', async () => {
    if (!roomSel.value) return;
    forkBtn.disabled = true;
    try {
      await deps.api('/community/lab/fork', {
        method: 'POST',
        body: {
          roomId: roomSel.value,
          ...(forkIdx.value !== '' ? { upToIndex: Number(forkIdx.value) } : {}),
          label: forkLabel.value.trim() || undefined,
          twist: forkTwist.value.trim() || undefined,
        },
      });
      await deps.refresh();
    } catch (err) {
      forkStatus.textContent = err.message;
    } finally {
      forkBtn.disabled = false;
    }
  });

  const diffPanel = makeEl('div', 'comm-diff-panel');
  const brList = makeEl('ul', 'comm-list');
  for (const br of (branchesData.branches ?? []).slice(0, 10)) {
    const li = makeEl('li', 'comm-item');
    const head = makeEl('div', 'comm-item-head');
    head.append(makeEl('strong', '', br.label), makeEl('span', 'comm-pill', `#${br.forkIndex}`));
    const cmpBtn = makeEl('button', 'ghost small', t('Compare Diff'));
    cmpBtn.type = 'button';
    cmpBtn.addEventListener('click', async () => {
      try {
        const diff = await deps.api(`/community/lab/branches/${br.id}/diff`);
        diffPanel.replaceChildren(
          makeEl('h4', '', `${diff.parentTitle} vs ${diff.branchTitle}`),
          ...(diff.mindDiff ?? []).map((d) => makeEl('p', 'small comm-diff-line', `${d.companionName}: ${d.summary}`)),
          makeEl('p', 'muted small', `${t('Original after fork')}: ${diff.parentAfterFork.length} · ${t('Branch after fork')}: ${diff.branchAfterFork.length}`),
        );
      } catch (err) {
        diffPanel.replaceChildren(makeEl('p', 'error small', err.message));
      }
    });
    head.append(cmpBtn);
    li.append(head);
    if (br.twist) li.append(makeEl('p', 'muted small', br.twist));
    brList.append(li);
  }
  forkCard.append(brList, diffPanel);

  stack.append(npcCard, forkCard);
  body.replaceChildren(stack);
}

/**
 * Tab: House & War Room — Companion Genesis Studio, Asymmetric Gossip Ledger,
 * Adversarial Engineering War Room, and Ambient Stream Deck Hardware Triggers.
 */
export async function renderHouseWarRoomTab(body, deps) {
  const [archData, graphData, warData, ambData] = await Promise.all([
    deps.api('/community/genesis/archetypes').catch(() => ({ archetypes: [] })),
    deps.api('/community/house/graph').catch(() => ({ nodes: [], edges: [], gossipLedger: [], stats: {} })),
    deps.api('/community/war-room/runs').catch(() => ({ runs: [] })),
    deps.api('/ambient/state').catch(() => null),
  ]);
  const companions = deps.companions() ?? [];
  const stack = makeEl('div', 'comm-settings-stack');

  // ---- Card 1: Companion Genesis Studio ----
  const genCard = makeEl('section', 'comm-card');
  genCard.append(
    makeEl('h3', '', t('Companion Genesis Studio')),
    makeEl('p', 'muted small', t('Expand your house with contrasting archetypes instead of clones. New companions arrive as fresh strangers and warm up organically.')),
  );
  const genStatus = makeEl('p', 'muted small');
  const archGrid = makeEl('div', 'comm-arch-grid');
  for (const a of archData.archetypes ?? []) {
    const card = makeEl('div', 'comm-item comm-arch-card');
    card.append(makeEl('strong', '', a.label), makeEl('p', 'muted small', a.tagline));
    const row = makeEl('div', 'comm-hangout-compose');
    const nameInp = makeEl('input');
    nameInp.type = 'text';
    nameInp.value = a.defaultName;
    nameInp.maxLength = 36;
    const spawnBtn = makeEl('button', 'small', t('Move Into House'));
    spawnBtn.type = 'button';
    spawnBtn.addEventListener('click', async () => {
      spawnBtn.disabled = true;
      genStatus.textContent = t('Moving {name} into the house…', { name: nameInp.value.trim() || a.defaultName });
      try {
        const res = await deps.api('/community/genesis/spawn', {
          method: 'POST',
          body: { archetypeId: a.id, name: nameInp.value.trim() || a.defaultName, arrivalHangout: false },
        });
        genStatus.textContent = t('{name} joined the house! Reload or switch companions to say hi.', { name: res.companion.name });
        await deps.refresh();
      } catch (err) {
        genStatus.textContent = err.message;
      } finally {
        spawnBtn.disabled = false;
      }
    });
    row.append(nameInp, spawnBtn);
    card.append(row);
    archGrid.append(card);
  }
  genCard.append(archGrid, genStatus);

  // ---- Card 2: Interactive House Social Graph & Gossip Physics ----
  const gossipCard = makeEl('section', 'comm-card');
  gossipCard.append(
    makeEl('h3', '', t('House Relationships & Gossip Physics')),
    makeEl('p', 'muted small', t('Inspect private feelings between companions and test whether a confidence stays kept, hinted, or shared.')),
  );
  const edgeWrap = makeEl('div', 'comm-row');
  const edgeDetail = makeEl('p', 'comm-callout', t('Select any relationship pill to inspect warmth, trust, tension, and private impressions.'));
  for (const e of (graphData.edges ?? []).slice(0, 14)) {
    const pill = makeEl('button', 'ghost small', `${e.fromName} → ${e.toName} (${e.tone})`);
    pill.type = 'button';
    pill.addEventListener('click', () => {
      edgeDetail.textContent = `${e.fromName} → ${e.toName} · Warmth ${e.warmth} · Trust ${e.trust} · Tension ${e.tension} · Secrets ${e.secretsCount} · "${e.impressions}"`;
    });
    edgeWrap.append(pill);
  }
  gossipCard.append(edgeWrap, edgeDetail);

  if (companions.length >= 2) {
    const gRow = makeEl('div', 'comm-hangout-compose');
    const srcSel = makeEl('select');
    const holdSel = makeEl('select');
    srcSel.setAttribute('aria-label', t('Speaker'));
    holdSel.setAttribute('aria-label', t('Listener'));
    for (const c of companions) {
      srcSel.append(new Option(c.name, c.id));
      holdSel.append(new Option(c.name, c.id));
    }
    holdSel.selectedIndex = 1;
    const topicInp = makeEl('input');
    topicInp.type = 'text';
    topicInp.placeholder = t('Test gossip topic (e.g., surprise gift plan)');
    const testBtn = makeEl('button', 'ghost small', t('Check Discretion'));
    testBtn.type = 'button';
    testBtn.addEventListener('click', async () => {
      if (!topicInp.value.trim()) return;
      testBtn.disabled = true;
      try {
        await deps.api('/community/house/gossip-check', {
          method: 'POST',
          body: { sourceId: srcSel.value, holderId: holdSel.value, topic: topicInp.value.trim() },
        });
        await deps.refresh();
      } finally {
        testBtn.disabled = false;
      }
    });
    gRow.append(srcSel, holdSel, topicInp, testBtn);
    gossipCard.append(gRow);
  }
  if (graphData.gossipLedger?.length) {
    const gl = makeEl('ul', 'comm-list');
    for (const g of graphData.gossipLedger.slice(0, 6)) {
      const li = makeEl('li', 'comm-item small');
      li.append(makeEl('strong', '', `[${g.outcome.toUpperCase()}] `), document.createTextNode(`${g.holderName} (${g.topic}) — ${g.reason}`));
      gl.append(li);
    }
    gossipCard.append(gl);
  }

  // ---- Card 3: Adversarial Engineering War Room ----
  const warCard = makeEl('section', 'comm-card');
  warCard.append(
    makeEl('h3', '', t('Adversarial Engineering War Room')),
    makeEl('p', 'muted small', t('Assign Architect, Builder, and Ruthless QA Breaker roles in an isolated git worktree. The Breaker hunts real bugs before anything reaches you.')),
  );
  const warForm = makeEl('div', 'comm-hangout-compose');
  const warGoal = makeEl('input');
  warGoal.type = 'text';
  warGoal.placeholder = t('Build goal (e.g., Add rate limiter with unit tests and edge-case fuzzing)');
  const warWs = makeEl('input');
  warWs.type = 'text';
  warWs.value = 'main';
  warWs.placeholder = t('Workspace');
  const warBtn = makeEl('button', 'small', t('Launch War Room'));
  warBtn.type = 'button';
  const warStatus = makeEl('span', 'muted small');
  warBtn.addEventListener('click', async () => {
    if (!warGoal.value.trim()) return;
    warBtn.disabled = true;
    warStatus.textContent = t('War Room running (Architect → Builder → Breaker)…');
    try {
      await deps.api('/community/war-room/run', {
        method: 'POST',
        body: { goal: warGoal.value.trim(), workspace: warWs.value.trim() || 'main' },
      });
      await deps.refresh();
    } catch (err) {
      warStatus.textContent = err.message;
    } finally {
      warBtn.disabled = false;
    }
  });
  warForm.append(warGoal, warWs, warBtn);
  warCard.append(warForm, warStatus);

  const warList = makeEl('ul', 'comm-list');
  for (const run of (warData.runs ?? []).slice(0, 6)) {
    const li = makeEl('li', 'comm-item');
    const head = makeEl('div', 'comm-item-head');
    head.append(makeEl('strong', '', run.title), makeEl('span', 'comm-pill comm-pill-strong', `${run.verdict} · R${run.rounds}`));
    li.append(head);
    const rolesTxt = (run.roles ?? []).map((r) => `${r.companionName}: ${r.role}`).join(' · ');
    li.append(makeEl('p', 'muted small', `${rolesTxt}${run.worktreeBranch ? ` · branch ${run.worktreeBranch}` : ''}`));
    if (run.findings?.length) {
      li.append(makeEl('p', 'small', `${t('Breaker findings')}: ${run.findings.slice(0, 3).join(' | ')}`));
    }
    warList.append(li);
  }
  warCard.append(warList);

  // ---- Card 4: Ambient Presence & Stream Deck Hardware Triggers ----
  const ambCard = makeEl('section', 'comm-card');
  ambCard.append(
    makeEl('h3', '', t('Ambient Presence & Stream Deck Triggers')),
    makeEl('p', 'muted small', t('Let companions respect Focus or Gaming mode automatically, and fire 1-tap actions from a Stream Deck, Apple Shortcut, or Home Assistant.')),
  );
  if (ambData) {
    const actRow = makeEl('div', 'comm-row');
    for (const act of ambData.activities ?? []) {
      const btn = makeEl('button', act === ambData.state?.activity ? 'small' : 'ghost small', act);
      btn.type = 'button';
      btn.addEventListener('click', async () => {
        await deps.api('/ambient/trigger', { method: 'POST', body: { action: 'set_activity', activity: act } });
        await deps.refresh();
      });
      actRow.append(btn);
    }
    ambCard.append(actRow);
    if (ambData.proactiveHold?.hold) {
      ambCard.append(makeEl('p', 'comm-callout', ambData.proactiveHold.reason));
    }

    const tokRow = makeEl('div', 'comm-hangout-compose');
    const tokLabel = makeEl('input');
    tokLabel.type = 'text';
    tokLabel.placeholder = t('Device label (e.g., Stream Deck)');
    const tokBtn = makeEl('button', 'ghost small', t('Create Trigger Token'));
    tokBtn.type = 'button';
    const tokOut = makeEl('pre', 'comm-file-pre');
    tokOut.hidden = true;
    tokBtn.addEventListener('click', async () => {
      tokBtn.disabled = true;
      try {
        const created = await deps.api('/ambient/tokens', { method: 'POST', body: { label: tokLabel.value.trim() || 'Stream Deck' } });
        const sample = ambData.snippets?.focus?.curl?.replace('YOUR_TRIGGER_TOKEN', created.token) ?? created.token;
        tokOut.hidden = false;
        tokOut.textContent = `${t('Save this token once (never shown again):')}\n${created.token}\n\n${t('Example Stream Deck / curl call:')}\n${sample}`;
      } finally {
        tokBtn.disabled = false;
      }
    });
    tokRow.append(tokLabel, tokBtn);
    ambCard.append(tokRow, tokOut);

    if (ambData.snippets) {
      const det = makeEl('details', 'comm-inline-details');
      det.append(makeEl('summary', 'small', t('Ready-to-copy Stream Deck & PowerShell commands')));
      const pre = makeEl('pre', 'comm-file-pre');
      pre.textContent = Object.values(ambData.snippets)
        .map((s) => `# ${s.label}\n${s.curl}`)
        .join('\n\n');
      det.append(pre);
      ambCard.append(det);
    }
  }

  stack.append(genCard, gossipCard, warCard, ambCard);
  body.replaceChildren(stack);
}
