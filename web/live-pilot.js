// Noetrel 9.1.0 / 9.2.0 Live Pilot ("Skydive 2.0"-class model-agnostic Computer Use & Co-Pilot HUD).
// Guide Me vs Execute mode toggle, speed selector, continuous Talk-Through voice co-pilot,
// quick Doc/Code/Image/Screen workflow chips, live voice/text mid-task steering,
// and click-through desktop overlay controls. DOM textContent only (never innerHTML).
import { t } from './naming.js';
import { setDeliverReady } from './deliver-pc.js';

let ctx = null;
const lp = { conv: '', view: null, listening: false, rec: null, talkMode: false, talkRec: null, paintSig: '' };
const $ = (s) => document.querySelector(s);

const WORKFLOW_STARTERS = {
  doc: 'Let’s create a document together and open it on my computer: ',
  code: 'Let’s build and test code together on my computer: ',
  image: 'Let’s create an image together and open it on my computer: ',
  screen: 'Look at my screen and help me with what’s open right now.',
};

function setPressed(id, on) {
  const b = $(id);
  if (!b) return;
  b.setAttribute('aria-pressed', String(Boolean(on)));
  b.classList.toggle('is-active', Boolean(on));
}

function paint() {
  const bar = $('#pilot-bar');
  const v = lp.view;
  setDeliverReady(Boolean(v?.supportsFileWrite));
  if (!bar) return;
  const show = Boolean(v && (v.connectedDesktops > 0 || v.connectedFiles > 0 || v.annotationsActive || (v.steps && v.steps.length > 0)));
  const lastSteer = v?.recentSteers?.length ? v.recentSteers[v.recentSteers.length - 1].text.slice(0, 48) : '';
  const sig = show ? `${v.mode}|${v.speed}|${v.allowAll ? 1 : 0}|${lp.talkMode ? 1 : 0}|${v.annotationsActive ? v.annotations.length : 0}|${lastSteer}` : 'hidden';
  if (sig === lp.paintSig && bar.hidden === !show) return;
  lp.paintSig = sig;
  bar.hidden = !show;
  if (!show) return;

  setPressed('#pilot-mode-guide', v.mode === 'guide');
  setPressed('#pilot-mode-exec', v.mode === 'execute');
  setPressed('#pilot-talk-btn', lp.talkMode);
  const badge = $('#pilot-allowed-badge');
  if (badge) badge.hidden = !v.allowAll;
  const spd = $('#pilot-speed');
  if (spd && spd.value !== v.speed) spd.value = v.speed || 'default';

  const status = $('#pilot-status');
  if (status) {
    const modeTxt = v.mode === 'guide' ? t('Guide Me (visual overlays only)') : t('Execute (Live Pilot)');
    const talkTxt = lp.talkMode ? ' · Talk-Through' : '';
    const ov = v.annotationsActive ? ` · ${t('{n} overlay(s) shown', { n: v.annotations.length })}` : '';
    const last = lastSteer ? ` · ${t('Steered:')} "${lastSteer}"` : '';
    status.textContent = `${modeTxt}${talkTxt}${ov}${last}`;
  }
  const clearBtn = $('#pilot-clear');
  if (clearBtn) clearBtn.hidden = !v.annotationsActive;
}

export async function refreshLivePilot(conversationId) {
  if (!ctx) return;
  lp.conv = conversationId || '';
  if (!lp.conv) {
    lp.view = null;
    return paint();
  }
  try {
    const v = await ctx.api(`/computer/pilot/${encodeURIComponent(lp.conv)}`);
    if (lp.conv === conversationId) lp.view = v;
  } catch {
    lp.view = null;
  }
  paint();
}

export function onLivePilotEvent(ev) {
  if (!ctx || !ev || !ev.pilot) return false;
  if (!ev.conversationId || ev.conversationId === lp.conv) {
    lp.view = { ...(lp.view ?? {}), ...ev.pilot };
    paint();
  }
  return true;
}

async function updateConfig(patch) {
  if (!ctx || !lp.conv) return;
  try {
    const v = await ctx.api(`/computer/pilot/${encodeURIComponent(lp.conv)}`, { method: 'PUT', body: patch });
    lp.view = { ...(lp.view ?? {}), ...v };
    paint();
  } catch {
    /* next refresh syncs */
  }
}

async function sendSteer(text, source = 'text') {
  const clean = String(text ?? '').trim();
  if (!ctx || !lp.conv || !clean) return;
  try {
    const r = await ctx.api(`/computer/steer/${encodeURIComponent(lp.conv)}`, { method: 'POST', body: { text: clean, source } });
    if (r?.pilot) lp.view = { ...(lp.view ?? {}), ...r.pilot };
    if (r?.steer?.immediate === 'stop') ctx.stop?.();
    const inp = $('#pilot-steer-input');
    if (inp && source === 'text') inp.value = '';
    paint();
  } catch {
    /* ignore */
  }
}

function sendOrSteerSpoken(phrase) {
  const clean = String(phrase ?? '').trim();
  if (!clean) return;
  const stopBtn = $('#stop');
  const busy = Boolean(stopBtn && !stopBtn.hidden);
  if (busy) {
    void sendSteer(clean, 'voice');
    return;
  }
  const inp = $('#input');
  const form = $('#composer');
  if (inp && form) {
    inp.value = clean;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  } else {
    void sendSteer(clean, 'voice');
  }
}

function stopTalkThrough() {
  lp.talkMode = false;
  if (lp.talkRec) {
    try { lp.talkRec.onend = null; lp.talkRec.stop(); } catch { /* ignore */ }
    lp.talkRec = null;
  }
  paint();
}

function toggleTalkThrough() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    const st = $('#pilot-status');
    if (st) st.textContent = t('Voice steering needs browser speech recognition; type a steer instead.');
    return;
  }
  if (lp.talkMode) return stopTalkThrough();
  const startRec = () => {
    if (!lp.talkMode) return;
    const rec = new SR();
    rec.lang = document.documentElement.lang || 'en-US';
    rec.continuous = true;
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onresult = (e) => {
      for (let i = e.resultIndex || 0; i < (e.results?.length || 0); i++) {
        const res = e.results[i];
        if (!res?.isFinal) continue;
        const phrase = res?.[0]?.transcript?.trim();
        if (phrase) sendOrSteerSpoken(phrase);
      }
    };
    rec.onend = () => {
      if (lp.talkMode) setTimeout(startRec, 250);
    };
    rec.onerror = (ev) => {
      if (ev?.error === 'not-allowed' || ev?.error === 'service-not-allowed') stopTalkThrough();
    };
    lp.talkRec = rec;
    try { rec.start(); } catch { stopTalkThrough(); }
  };
  lp.talkMode = true;
  paint();
  startRec();
}

function toggleVoiceSteer() {
  const btn = $('#pilot-steer-mic');
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    const st = $('#pilot-status');
    if (st) st.textContent = t('Voice steering needs browser speech recognition; type a steer instead.');
    return;
  }
  if (lp.listening && lp.rec) {
    try { lp.rec.stop(); } catch { /* ignore */ }
    lp.listening = false;
    btn?.classList.remove('is-active');
    return;
  }
  const rec = new SR();
  rec.lang = document.documentElement.lang || 'en-US';
  rec.interimResults = false;
  rec.maxAlternatives = 1;
  rec.onresult = (e) => {
    const phrase = e.results?.[0]?.[0]?.transcript?.trim();
    if (phrase) void sendSteer(phrase, 'voice');
  };
  rec.onend = () => {
    lp.listening = false;
    btn?.classList.remove('is-active');
  };
  rec.onerror = () => {
    lp.listening = false;
    btn?.classList.remove('is-active');
  };
  lp.rec = rec;
  lp.listening = true;
  btn?.classList.add('is-active');
  try { rec.start(); } catch { lp.listening = false; btn?.classList.remove('is-active'); }
}

function launchWorkflow(kind, extra = '') {
  const starter = WORKFLOW_STARTERS[kind];
  const inp = $('#input');
  const form = $('#composer');
  if (!starter || !inp) return;
  const extraClean = String(extra ?? '').trim();
  inp.value = extraClean ? `${starter}${extraClean}` : starter;
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  inp.focus();
  inp.setSelectionRange(inp.value.length, inp.value.length);
  if ((kind === 'screen' || extraClean) && form) {
    form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  }
}

export const getPilotState = () => ({ mode: lp.view?.mode || 'execute', speed: lp.view?.speed || 'default', talkMode: lp.talkMode, connectedDesktops: Number(lp.view?.connectedDesktops || 0), supportsFileWrite: Boolean(lp.view?.supportsFileWrite), annotationsActive: Boolean(lp.view?.annotationsActive) });
export const setPilotMode = (mode) => updateConfig({ mode });
export const setPilotSpeed = (speed) => updateConfig({ speed });
export const togglePilotTalk = () => toggleTalkThrough();
export const launchPilotWorkflow = (kind, extra = '') => launchWorkflow(kind, extra);
export async function clearPilotOverlays() {
  if (!ctx || !lp.conv) return;
  try {
    const v = await ctx.api(`/computer/pilot/${encodeURIComponent(lp.conv)}/annotations`, { method: 'DELETE' });
    lp.view = { ...(lp.view ?? {}), ...v };
    paint();
  } catch { /* ignore */ }
}

export function initLivePilot(c) {
  ctx = c;
  $('#pilot-mode-guide')?.addEventListener('click', () => void updateConfig({ mode: 'guide' }));
  $('#pilot-mode-exec')?.addEventListener('click', () => void updateConfig({ mode: 'execute' }));
  $('#pilot-speed')?.addEventListener('change', (e) => void updateConfig({ speed: e.target.value }));
  $('#pilot-talk-btn')?.addEventListener('click', () => toggleTalkThrough());
  document.querySelectorAll('.pilot-chip').forEach((btn) => {
    btn.addEventListener('click', () => launchWorkflow(btn.getAttribute('data-pilot-workflow') || ''));
  });
  $('#pilot-clear')?.addEventListener('click', async () => {
    if (!lp.conv) return;
    try {
      const v = await ctx.api(`/computer/pilot/${encodeURIComponent(lp.conv)}/annotations`, { method: 'DELETE' });
      lp.view = { ...(lp.view ?? {}), ...v };
      paint();
    } catch { /* ignore */ }
  });
  $('#pilot-steer-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = $('#pilot-steer-input');
    if (inp) void sendSteer(inp.value, 'text');
  });
  $('#pilot-steer-mic')?.addEventListener('click', () => toggleVoiceSteer());
}
