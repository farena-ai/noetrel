// 8.0.0 Premier UI: Interactive Guided Setup Steppers, Global Setup Hub & Companion Settings Diff.
// Holds users' hands through the hardest real-world configurations (AI Brain + Failover, Discord +
// Voice + Boundaries, Local Voice + Morning Podcast, Living Community, Devices/GPU/Stream Deck,
// and Privacy/Backups) using live server checks, 1-click jump targets, and plain-English fixes.

import { showMe } from './howto.js';

/** Six flagship guided setups mapped to the pages where users most often get stuck. */
export const GUIDED_SETUPS = [
  {
    id: 'ai-brain',
    title: 'Connect an AI brain & smart failover',
    short: 'AI Brain',
    time: '2 min',
    cost: 'Free with Ollama or your plan',
    summary: 'Verify a working model, connect local Ollama or cloud keys, and optionally add a backup failover model so chat never stalls.',
    pages: ['models-providers', 'models-default', 'models-routes', 'dh-usage', 'models-local'],
    steps: [
      { id: 'provider', title: 'Add Ollama, a subscription, or an API key', desc: 'Pick free local Ollama (auto-detected on your PC), link Claude/ChatGPT/Grok/Google Gemini subscriptions, or paste an API key (including Google AI Studio).', page: 'models-providers', target: '#models-providers, [data-page="models-providers"]' },
      { id: 'default', title: 'Choose your default model & test it', desc: 'Pick the primary model for this companion and send a quick test ping until it shows Connected.', page: 'models-default', target: '#default-model' },
      { id: 'failover', title: 'Add a backup failover model (recommended)', desc: 'If your primary provider rate-limits or drops, Noetrel automatically switches to your backup and recovers cleanly.', page: 'models-routes', target: '#models-routes, [data-page="models-routes"]' },
      { id: 'cap', title: 'Set a daily spending guardrail', desc: 'Set a hard daily USD ceiling (or $0.00 for local-only) so you never get a surprise API bill.', page: 'dh-usage', target: '#spend-day' },
    ],
  },
  {
    id: 'discord',
    title: 'Set up Discord, Voice Channels & Per-Person Boundaries',
    short: 'Discord & Voice',
    time: '5 min',
    cost: 'Free',
    summary: 'Enable Message Content Intent, connect your bot token, pair yourself as owner, turn on Voice Channels, and configure per-person boundaries.',
    pages: ['co-discord', 'her-relationship'],
    steps: [
      { id: 'portal', title: 'Create bot & turn ON Message Content Intent', desc: 'In Discord Developer Portal → Bot, enable Message Content Intent. Under OAuth2 → URL Generator, include bot, Send Messages, Read Message History, Add Reactions, Connect, and Speak.', page: 'co-discord', target: '#dc-token' },
      { id: 'token', title: 'Paste Bot Token & turn Discord ON', desc: 'Paste the token for this companion (each companion gets her own bot and isolated channels) and flip Discord ON.', page: 'co-discord', target: '#dc-on' },
      { id: 'pair', title: 'DM the pairing code to confirm you are the owner', desc: 'Send the pairing code shown in Discord settings via direct message so she recognizes you across servers and protects your private wall.', page: 'co-discord', target: '#dc-pair-code, #dc-on' },
      { id: 'voice', title: 'Enable Discord Voice Channel presence (optional)', desc: 'Switch ON Voice Channels, join any Discord voice room, and type /voice join. Multiple companions automatically coordinate via the Voice Broker.', page: 'co-discord', target: '#dc-voice-on' },
      { id: 'bounds', title: 'Set per-person boundaries (optional)', desc: 'Under Relationship → Exclusivity & boundaries, assign Stranger, Friend, Flirty, Romantic, or Intimate per Discord User ID — enforced before the model runs.', page: 'her-relationship', target: '#ex-on, [data-page="her-relationship"]' },
    ],
  },
  {
    id: 'voice',
    title: 'Turn on free local voice & Morning House Podcast',
    short: 'Voice & Podcast',
    time: '3 min',
    cost: 'Free locally',
    summary: 'Install zero-cost Kokoro/Piper local voices + speech recognition, test how she sounds, and preview your two-companion Morning Podcast.',
    pages: ['her-voice', 'her-calls', 'her-hey'],
    steps: [
      { id: 'engine', title: 'Install free local voice or pick a cloud voice', desc: 'Click Install local voice for zero-cost Kokoro/Piper TTS and local speech recognition, or pick OpenAI / xAI / ElevenLabs.', page: 'her-voice', target: '#v-tts' },
      { id: 'sample', title: 'Pick her voice & play a sample', desc: 'Choose a distinct voice for this companion so every companion in the house sounds unmistakably like herself.', page: 'her-voice', target: '#v-voice' },
      { id: 'podcast', title: 'Generate a Morning House Podcast', desc: 'With 2+ companions, open Living Community → Podcast & Watch and press Generate Podcast for a 60–90s morning banter show.', communityTab: 'podcast' },
    ],
  },
  {
    id: 'living-house',
    title: 'Build your multi-companion Living House',
    short: 'Living House',
    time: '4 min',
    cost: '$0.00/day with local model',
    summary: 'Add contrasting companions with Organic Arrival, choose a dedicated budget-capped life model, and enable autonomous Between-Us Hangouts.',
    pages: ['her-companions'],
    steps: [
      { id: 'genesis', title: 'Create Companion #2 (or #3) in Companion Genesis', desc: 'Pick a contrasting archetype (e.g. Blunt Systems Architect or Chaotic Creative Director) so companions debate and evolve naturally instead of acting like clones.', communityTab: 'house' },
      { id: 'lifemodel', title: 'Pick & test a Dedicated Life Model', desc: 'In Community → Guardrails & Model, pick a fast low-cost or free local Ollama model and press Test model.', communityTab: 'settings' },
      { id: 'caps', title: 'Set daily caps & flip Autonomous Life ON', desc: 'Set hard daily USD and hangout ceilings (e.g. $0.50/day or $0.00 local, 3 hangouts/day) and save.', communityTab: 'settings' },
      { id: 'explore', title: 'Try Scenario Lab & Blinded Council', desc: 'Launch an NPC simulation with Before→After Inner Mind Diff or convene a Blinded Council with Minority Dissent.', communityTab: 'lab' },
    ],
  },
  {
    id: 'remote-triggers',
    title: 'Connect Phone, Remote GPU, Tailscale & Stream Deck',
    short: 'Devices & Triggers',
    time: '4 min',
    cost: 'Free',
    summary: 'Pair your phone or second computer, connect a remote ComfyUI GPU host, and mint secure tokens for Stream Deck or Apple Shortcuts.',
    pages: ['dh-devices', 'co-phone', 'co-tailscale', 'models-gpu'],
    steps: [
      { id: 'pair', title: 'Pair a phone or desktop app', desc: 'Generate a one-time pairing code in Devices and sign-in so your phone or laptop connects securely without typing your owner token.', page: 'dh-devices', target: '[data-page="dh-devices"]' },
      { id: 'tailscale', title: 'Reach Noetrel away from home with Tailscale', desc: 'Use Tailscale for private encrypted access to your server from anywhere without exposing public ports.', page: 'co-tailscale', target: '#ts-box' },
      { id: 'gpu', title: 'Connect a remote GPU (ComfyUI / Basalt)', desc: 'Point Image Studio & Audio/Video to your desktop GPU box and run a quick connection test.', page: 'models-gpu', target: '[data-page="models-gpu"]' },
      { id: 'streamdeck', title: 'Mint a Stream Deck or Apple Shortcut trigger token', desc: 'Create a hashed trigger token in House & War Room to toggle Focus/Gaming mode, Morning Podcast, or Private Local kill-switch with one physical button.', communityTab: 'house' },
    ],
  },
  {
    id: 'privacy-backup',
    title: 'Lock down Privacy, Strict Isolation & Backups',
    short: 'Privacy & Backups',
    time: '3 min',
    cost: 'Free',
    summary: 'Review your Safety check-up, confirm strict per-agent walls, verify Private Local mode, and make sure backups & recovery codes are saved.',
    pages: ['dh-privacy', 'dh-backups', 'dh-safety', 'her-workflows'],
    steps: [
      { id: 'safety', title: 'Run your Safety check-up', desc: 'Check for any amber or red alerts across auth, isolation, sandboxing, and bridges.', page: 'dh-safety', target: '[data-page="dh-safety"]' },
      { id: 'local', title: 'Review Private Local mode & what leaves this server', desc: 'Flip Nothing leaves this computer ON any time you want a hard local-only boundary (auto-disconnects cloud bridges and voice).', page: 'dh-privacy', target: '[data-page="dh-privacy"]' },
      { id: 'backups', title: 'Confirm automatic backups & offsite copy', desc: 'Enable scheduled backups so your companions, memories, and chats are always recoverable.', page: 'dh-backups', target: '[data-page="dh-backups"]' },
      { id: 'recovery', title: 'Save your 10 recovery codes', desc: 'Keep your one-time recovery codes in your password manager so you never lose access to your server.', page: 'dh-devices', target: '[data-page="dh-devices"]' },
    ],
  },
  {
    id: 'google-workspace',
    title: 'Connect Google Gemini & Workspace MCP (Feb 2027 Ready)',
    short: 'Google & MCP',
    time: '6 min',
    cost: 'Free tier or AI Pro/Ultra',
    summary: 'Link your Google Gemini subscription or AI Studio key, enable official Google Workspace MCP (Gmail, Calendar, Drive) with an AI-powered agent OAuth client, and enforce the 30-day retention cap.',
    pages: ['models-subs', 'ab-google'],
    steps: [
      { id: 'gemini', title: 'Connect Google Gemini subscription or AI Studio key', desc: 'Sign in with official Gemini CLI (Free, Google AI Pro or AI Ultra), plug in an approved AI Ultra partner OAuth client, or add a Google AI Studio API key.', page: 'models-subs', target: '#sub-gemini-card, [data-page="models-subs"]' },
      { id: 'oauth', title: 'Enable Workspace MCP APIs & AI-powered agent OAuth flag', desc: 'In Google Cloud Console, enable gmailmcp, calendarmcp and drivemcp, check "Use this client for an AI-powered agent" on your Web OAuth client, and add both redirect URIs.', page: 'ab-google', target: '#g-setup, #gw-agent-flag' },
      { id: 'provision', title: 'Enable Google Workspace MCP servers', desc: 'Confirm the AI-powered agent checkbox and press Enable Google Workspace MCP to register Gmail, Calendar and Drive MCP servers with HITL approvals.', page: 'ab-google', target: '#gw-provision' },
      { id: 'signin', title: 'Sign in to Gmail, Calendar & Drive MCP', desc: 'Sign in to each enabled Workspace MCP server. Derived Google cache is capped at 30 days and automatically purged on disconnect.', page: 'ab-google', target: '#gw-servers' },
    ],
  },
];

export const guideById = (id) => GUIDED_SETUPS.find((g) => g.id === id) ?? null;
export const guideForPage = (pageId) => GUIDED_SETUPS.find((g) => Array.isArray(g.pages) && g.pages.includes(pageId)) ?? null;

/** Probes live server endpoints safely to compute verified setup readiness. */
export async function probeReadiness(api) {
  const safe = (p) => api(p).catch(() => null);
  const [providers, companions, settings, pulse, ambient, safety, google] = await Promise.all([
    safe('/providers'),
    safe('/companions'),
    safe('/settings'),
    safe('/community/pulse'),
    safe('/ambient/state'),
    safe('/safety-check'),
    safe('/google'),
  ]);

  const hasModel = Boolean(providers?.providers?.length || providers?.defaultModel || settings?.defaultModel);
  const compList = Array.isArray(companions?.companions) ? companions.companions : Array.isArray(companions) ? companions : [];
  const hasMulti = compList.length >= 2;
  const commOn = Boolean(pulse?.settings?.enabled || pulse?.enabled);
  const voiceOk = Boolean(settings?.voice?.provider || settings?.voice?.ttsProvider || settings?.voice?.voiceId || settings?.voice?.enabled);
  const discordOk = Boolean(settings?.discord?.enabled || settings?.telegram?.enabled);
  const remoteOk = Boolean(ambient?.tokens?.length || settings?.tailscale?.enabled);
  const safetyOk = Boolean(safety && typeof safety.fine === 'number' && safety.fine === safety.total);
  const googleOk = Boolean(google?.workspaceCompliance?.compliant);

  return {
    aiBrain: hasModel,
    voice: voiceOk,
    discord: discordOk,
    community: hasMulti && commOn,
    hasMultiCompanions: hasMulti,
    remote: remoteOk,
    privacy: safetyOk,
    googleWorkspace: googleOk,
    safety,
    companions: compList,
    doneMap: {
      'ai-brain': hasModel,
      discord: discordOk,
      voice: voiceOk,
      'living-house': hasMulti && commOn,
      'remote-triggers': remoteOk,
      'privacy-backup': safetyOk,
      'google-workspace': googleOk,
    },
    completedCount: [hasModel, voiceOk, discordOk, hasMulti && commOn, remoteOk, safetyOk, googleOk].filter(Boolean).length,
    totalCount: 7,
  };
}

/** Updates the Left Rail Setup & Guides progress badge (`#n50-guides-badge`). */
export async function refreshDockGuidesBadge(api) {
  const badge = document.getElementById('n50-guides-badge');
  if (!badge || document.body.classList.contains('member') || document.body.classList.contains('demo')) return null;
  const r = await probeReadiness(api);
  badge.hidden = false;
  if (r.completedCount >= r.totalCount) {
    badge.textContent = '✓';
    badge.dataset.done = 'true';
  } else {
    badge.textContent = `${r.completedCount}/${r.totalCount}`;
    badge.dataset.done = 'false';
  }
  return r;
}

/**
 * Draws the contextual "Need a hand? Start the guided walkthrough" banner on complex Settings pages.
 */
export function renderGuideBanner(box, pageId, { t = (s) => s, openGuide } = {}) {
  if (!box) return;
  const g = guideForPage(pageId);
  if (!g || document.body.classList.contains('member') || document.body.classList.contains('demo')) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const wrap = document.createElement('div');
  wrap.className = 's3-gb-inner';
  const txt = document.createElement('div');
  txt.className = 's3-gb-text';
  const strong = document.createElement('strong');
  strong.textContent = t(g.title);
  const sub = document.createElement('span');
  sub.textContent = `${t(g.time)} · ${t(g.cost)}`;
  txt.append(strong, sub);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 's3-gb-btn';
  btn.textContent = t('Guide me');
  btn.addEventListener('click', () => openGuide?.(g.id));

  wrap.append(txt, btn);
  box.replaceChildren(wrap);
  box.hidden = false;
}

function ensureDialog() {
  let dlg = document.getElementById('guided-setup-dialog');
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.id = 'guided-setup-dialog';
    dlg.className = 'gs-dialog';
    dlg.setAttribute('aria-labelledby', 'gs-title');
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg) dlg.close();
    });
    document.body.appendChild(dlg);
  }
  return dlg;
}

/** Opens the Global Setup & Guides Hub modal (all 6 walkthroughs with live readiness pills). */
export async function openGuidedHub({ api, t = (s) => s, openSettings, openCommunity } = {}) {
  const dlg = ensureDialog();
  const mk = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  const render = (ready) => {
    const shell = mk('div', 'gs-shell');
    const head = mk('div', 'gs-head');
    const headTxt = mk('div', 'gs-head-txt');
    const title = mk('h2', '', t('Setup & Guides'));
    title.id = 'gs-title';
    const sub = mk('p', 'muted small', ready
      ? t('{done} of {total} core areas ready. Pick any walkthrough below for live step-by-step guidance.', { done: ready.completedCount, total: ready.totalCount })
      : t('Step-by-step guided walkthroughs for the most powerful parts of Noetrel.'));
    headTxt.append(title, sub);
    const closeBtn = mk('button', 'ghost small', '✕');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', t('Close'));
    closeBtn.addEventListener('click', () => dlg.close());
    head.append(headTxt, closeBtn);

    const grid = mk('div', 'gs-hub-grid');
    for (const g of GUIDED_SETUPS) {
      const done = Boolean(ready?.doneMap?.[g.id]);
      const card = mk('button', `gs-hub-card${done ? ' is-done' : ''}`);
      card.type = 'button';
      card.dataset.guide = g.id;
      const top = mk('div', 'gs-hub-top');
      top.append(
        mk('span', 'gs-hub-pill', done ? t('Ready ✓') : `${t(g.time)} · ${t(g.cost)}`),
      );
      card.append(top, mk('strong', 'gs-hub-title', t(g.title)), mk('p', 'gs-hub-desc', t(g.summary)));
      card.addEventListener('click', () => void openGuidedModal(g.id, { api, t, openSettings, openCommunity, readiness: ready }));
      grid.append(card);
    }

    const foot = mk('div', 'gs-foot');
    const openAll = mk('button', 'ghost small', t('Open full Settings Overview'));
    openAll.type = 'button';
    openAll.addEventListener('click', () => {
      dlg.close();
      openSettings?.('home');
    });
    const recheck = mk('button', 'ghost small', t('Re-check status'));
    recheck.type = 'button';
    recheck.addEventListener('click', async () => {
      recheck.disabled = true;
      const fresh = await probeReadiness(api);
      void refreshDockGuidesBadge(api);
      render(fresh);
    });
    foot.append(openAll, recheck);
    shell.append(head, grid, foot);
    dlg.replaceChildren(shell);
  };

  render(null);
  if (!dlg.open) dlg.showModal();
  const ready = await probeReadiness(api);
  void refreshDockGuidesBadge(api);
  render(ready);
}

/** Opens an interactive numbered walkthrough modal for a single hard setup (`guideId`). */
export async function openGuidedModal(guideId, { api, t = (s) => s, openSettings, openCommunity, readiness = null } = {}) {
  const g = guideById(guideId);
  if (!g) return void openGuidedHub({ api, t, openSettings, openCommunity });
  const dlg = ensureDialog();
  const mk = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  let ready = readiness;
  const render = () => {
    const done = Boolean(ready?.doneMap?.[g.id]);
    const shell = mk('div', 'gs-shell');
    const head = mk('div', 'gs-head');
    const headTxt = mk('div', 'gs-head-txt');
    const backBtn = mk('button', 'linkish small gs-back', `← ${t('All guides')}`);
    backBtn.type = 'button';
    backBtn.addEventListener('click', () => void openGuidedHub({ api, t, openSettings, openCommunity }));
    const title = mk('h2', '', t(g.title));
    title.id = 'gs-title';
    const meta = mk('p', 'muted small', `${t(g.time)} · ${t(g.cost)}${done ? ` · ${t('Verified ready ✓')}` : ''}`);
    headTxt.append(backBtn, title, meta);
    const closeBtn = mk('button', 'ghost small', '✕');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', t('Close'));
    closeBtn.addEventListener('click', () => dlg.close());
    head.append(headTxt, closeBtn);

    const lead = mk('p', 'gs-lead', t(g.summary));
    const list = mk('ol', 'gs-steps');
    for (const [i, st] of g.steps.entries()) {
      const li = mk('li', 'gs-step');
      const num = mk('span', 'gs-step-num', String(i + 1));
      const body = mk('div', 'gs-step-body');
      body.append(mk('strong', 'gs-step-title', t(st.title)), mk('p', 'gs-step-desc', t(st.desc)));
      const go = mk('button', 'ghost small gs-step-go', st.communityTab ? t('Open in Living Community') : t('Take me there'));
      go.type = 'button';
      go.addEventListener('click', () => {
        dlg.close();
        if (st.communityTab) {
          openCommunity?.(st.communityTab);
        } else if (st.page) {
          openSettings?.(st.page);
          if (st.target) {
            setTimeout(() => {
              showMe(st.target);
            }, 180);
          }
        }
      });
      body.append(go);
      li.append(num, body);
      list.append(li);
    }

    const foot = mk('div', 'gs-foot');
    const status = mk('span', 'muted small', done ? t('Status: Configured and ready ✓') : t('Complete the steps above, then click Re-check status.'));
    const recheck = mk('button', 'gs-recheck', t('Re-check status'));
    recheck.type = 'button';
    recheck.addEventListener('click', async () => {
      recheck.disabled = true;
      ready = await probeReadiness(api);
      void refreshDockGuidesBadge(api);
      render();
    });
    foot.append(status, recheck);
    shell.append(head, lead, list, foot);
    dlg.replaceChildren(shell);
  };

  render();
  if (!dlg.open) dlg.showModal();
  if (!ready && typeof api === 'function') {
    ready = await probeReadiness(api);
    render();
  }
}

/**
 * 8.0.0: Renders the "Compare companion settings" popover inside Settings (#settings-compare-pop),
 * showing every setting where the active companion diverges from Main with 1-click jumps.
 */
export async function toggleCompanionCompare(pop, { api, t = (s) => s, openPage } = {}) {
  if (!pop) return;
  if (!pop.hidden) {
    pop.hidden = true;
    return;
  }
  const mk = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  pop.replaceChildren(mk('p', 'muted small', t('Loading…')));
  pop.hidden = false;

  const own = await api('/companions/current/own').catch(() => null);
  if (!own) {
    pop.replaceChildren(mk('p', 'muted small', t('Could not read companion settings right now.')));
    return;
  }
  const head = mk('div', 's3-cmp-head');
  head.append(mk('strong', '', own.main ? t('{name} (Main defaults)', { name: own.name }) : t('{name} vs {main}', { name: own.name, main: own.mainName })));
  const close = mk('button', 'ghost small', '✕');
  close.type = 'button';
  close.setAttribute('aria-label', t('Close'));
  close.addEventListener('click', () => (pop.hidden = true));
  head.append(close);

  const list = mk('div', 's3-cmp-list');
  if (own.main) {
    list.append(mk('p', 'muted small', t('{name} is your main companion. Secondary companions inherit defaults from here unless customized.', { name: own.name })));
  } else if (!own.own?.length) {
    list.append(mk('p', 'muted small', t('{name} currently follows all inherited defaults from {main}. Her personality, voice, memory, Discord, and Telegram remain strictly her own.', { name: own.name, main: own.mainName })));
  } else {
    list.append(mk('p', 'muted small', t('{name} has {n} custom override(s) that differ from {main}:', { name: own.name, n: own.own.length, main: own.mainName })));
    const KEY_PAGE = {
      defaultProviderId: ['models-default', 'Default model'],
      defaultModel: ['models-default', 'Default model'],
      thinking: ['models-default', 'Default model'],
      routes: ['models-routes', 'Which model does what'],
      defaultFallbacks: ['models-routes', 'Which model does what'],
      toolPermissions: ['ab-tools', 'Tools and approvals'],
      precise: ['ab-precise', 'Check her edits'],
      sandboxGate: ['pj-safety', 'Code safety checks'],
      turnBudgets: ['dh-usage', 'Usage and costs'],
      spend: ['dh-usage', 'Usage and costs'],
      coAuthor: ['ab-projects', 'Coding projects'],
    };
    const seenPages = new Set();
    for (const k of own.own) {
      const [pageId, label] = KEY_PAGE[k] ?? ['models-default', k];
      if (seenPages.has(`${pageId}:${label}`)) continue;
      seenPages.add(`${pageId}:${label}`);
      const row = mk('button', 's3-cmp-row');
      row.type = 'button';
      row.append(mk('span', '', t(label)), mk('span', 'muted small', k));
      row.addEventListener('click', () => {
        pop.hidden = true;
        openPage?.(pageId);
      });
      list.append(row);
    }
  }
  pop.replaceChildren(head, list);
}
