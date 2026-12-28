// Noetrel 9.1.0 Live Pilot ("Skydive"-class model-agnostic Computer Use HUD).
// Guide Me vs Execute mode toggle, speed selector, live voice/text mid-task steering,
// and click-through desktop overlay controls. DOM textContent only (never innerHTML).
import { t } from './naming.js';

let ctx = null;
const lp = { conv: '', view: null, listening: false, rec: null, paintSig: '' };
const $ = (s) => document.querySelector(s);

function setPressed(id, on) {
  const b = $(id);
  if (!b) return;
  b.setAttribute('aria-pressed', String(Boolean(on)));
  b.classList.toggle('is-active', Boolean(on));
}

function paint() {
  const bar = $('#pilot-bar');
  if (!bar) return;
  const v = lp.view;
  const show = Boolean(v && (v.connectedDesktops > 0 || v.annotationsActive || (v.steps && v.steps.length > 0)));
  const lastSteer = v?.recentSteers?.length ? v.recentSteers[v.recentSteers.length - 1].text.slice(0, 48) : '';
  const sig = show ? `${v.mode}|${v.speed}|${v.annotationsActive ? v.annotations.length : 0}|${lastSteer}` : 'hidden';
  if (sig === lp.paintSig && bar.hidden === !show) return;
  lp.paintSig = sig;
  bar.hidden = !show;
  if (!show) return;

  setPressed('#pilot-mode-guide', v.mode === 'guide');
  setPressed('#pilot-mode-exec', v.mode === 'execute');
  const spd = $('#pilot-speed');
  if (spd && spd.value !== v.speed) spd.value = v.speed || 'default';

  const status = $('#pilot-status');
  if (status) {
    const modeTxt = v.mode === 'guide' ? t('Guide Me (visual overlays only)') : t('Execute (Live Pilot)');
    const ov = v.annotationsActive ? ` · ${t('{n} overlay(s) shown', { n: v.annotations.length })}` : '';
    const last = lastSteer ? ` · ${t('Steered:')} "${lastSteer}"` : '';
    status.textContent = `${modeTxt}${ov}${last}`;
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

export function initLivePilot(c) {
  ctx = c;
  $('#pilot-mode-guide')?.addEventListener('click', () => void updateConfig({ mode: 'guide' }));
  $('#pilot-mode-exec')?.addEventListener('click', () => void updateConfig({ mode: 'execute' }));
  $('#pilot-speed')?.addEventListener('change', (e) => void updateConfig({ speed: e.target.value }));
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
