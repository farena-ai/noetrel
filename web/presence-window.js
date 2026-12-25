/**
 * 9.0.0 Pillar 3: Live Animated Desk Presence Window (`#view=presence` / floating second-monitor mode).
 * Renders a distraction-free living companion orb driven by live circadian energy, ambient activity,
 * and the latest subconscious thought pulse — respecting `prefers-reduced-motion` and zero inline styles.
 */
import { t } from './naming.js';

let pollTimer = null;

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

export async function openDeskPresenceOverlay(api) {
  let dlg = document.getElementById('desk-presence-dialog');
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.id = 'desk-presence-dialog';
    dlg.className = 'os-presence-dialog';
    document.body.append(dlg);
    dlg.addEventListener('close', () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    });
  }

  const paint = async () => {
    const st = await api('/living-os/presence').catch(() => null);
    const wrap = el('div', 'os-presence-stage');
    const head = el('div', 'comm-item-head');
    head.append(el('strong', '', `${st?.companionName || 'Noetrel'} · ${t('Desk Presence')}`));
    const closeBtn = el('button', 'ghost small', t('Close'));
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => dlg.close());
    head.append(closeBtn);

    const orbWrap = el('div', 'os-presence-orb-wrap');
    const orb = el('div', `os-presence-orb os-phase-${st?.circadian?.phase || 'evening'}`);
    orbWrap.append(orb);

    const meta = el('div', 'comm-row');
    if (st?.circadian) {
      meta.append(
        el('span', 'comm-pill comm-pill-strong', `${st.circadian.phase} · ${st.circadian.energy}%`),
        el('span', 'comm-pill', st.circadian.mood),
      );
    }
    if (st?.ambient) meta.append(el('span', 'comm-pill', `${t('Desk')}: ${st.ambient.activity}`));

    const whisper = el(
      'p',
      'small muted os-presence-whisper',
      st?.latestThought?.thought || t('Quietly present beside the workspace — ready whenever you speak or glance over.'),
    );

    const actions = el('div', 'comm-row');
    const talkBtn = el('button', 'primary small', t('Talk Now'));
    talkBtn.type = 'button';
    talkBtn.addEventListener('click', () => {
      dlg.close();
      document.querySelector('#call-start, #voice-call-btn, [data-action="call"]')?.click();
    });
    const popBtn = el('button', 'ghost small', t('Pop Out Window'));
    popBtn.type = 'button';
    popBtn.addEventListener('click', () => {
      window.open(`${location.origin}/#view=presence`, 'noetrel-presence', 'width=420,height=520');
    });
    actions.append(talkBtn, popBtn);

    wrap.append(head, orbWrap, meta, whisper, actions);
    dlg.replaceChildren(wrap);
  };

  await paint();
  if (!dlg.open) dlg.showModal();
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (dlg.open) void paint();
  }, 15_000);
}
