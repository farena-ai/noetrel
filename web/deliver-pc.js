// 9.3.0 Studio Pro: 1-click "Send to PC" delivery for documents, images, and shared files
// via the connected desktop's f.write + c.open channel (POST /api/hands/deliver).
import { t } from './naming.js';

let ready = false;
const listeners = new Set();

/** Updates whether a connected desktop with file-write (f.write) is online. */
export function setDeliverReady(on) {
  const next = Boolean(on);
  if (next === ready) return;
  ready = next;
  for (const fn of listeners) {
    try { fn(ready); } catch { /* ignore */ }
  }
}

export const canDeliverToPc = () => ready;

function onReadyChange(node, fn) {
  const wrap = (v) => {
    if (!node.isConnected) {
      listeners.delete(wrap);
      return;
    }
    fn(v);
  };
  listeners.add(wrap);
  fn(ready);
}

/** Delivers a made document or shared file straight to the connected PC and opens it. */
export async function deliverToPc({ madeId, fileId, folder = 'desktop', open = true }) {
  const res = await fetch('/api/hands/deliver', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...(madeId != null ? { madeId: Number(madeId) } : {}),
      ...(fileId ? { fileId: String(fileId) } : {}),
      folder,
      open,
    }),
  });
  const data = await res.json().catch(() => ({ ok: false, error: { message: t('Could not reach your computer.') } }));
  if (!res.ok && !data.error) return { ok: false, error: { message: data.error?.message || data.message || `HTTP ${res.status}` } };
  return data;
}

/**
 * Attaches a sleek "Send to PC" button (auto-hidden when no paired desktop supports file delivery).
 * Works from any browser, phone, tablet, or desktop window.
 */
export function addDeliverButton(container, spec) {
  if (!container || (!spec?.madeId && !spec?.fileId)) return null;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'ghost small deliver-pc-btn';
  btn.textContent = t('Send to PC');
  btn.title = t('Save to Desktop and open on your connected computer');
  btn.hidden = !ready;
  let resetTimer = 0;
  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    clearTimeout(resetTimer);
    btn.disabled = true;
    btn.dataset.state = 'busy';
    btn.textContent = t('Sending…');
    try {
      const r = await deliverToPc(spec);
      if (r?.ok) {
        btn.dataset.state = 'ok';
        btn.textContent = r.opened ? t('Opened on PC') : t('Sent to PC');
        resetTimer = setTimeout(() => {
          btn.disabled = false;
          delete btn.dataset.state;
          btn.textContent = t('Send to PC');
        }, 3200);
      } else {
        btn.dataset.state = 'err';
        btn.textContent = r?.error?.message || t('Could not send');
        resetTimer = setTimeout(() => {
          btn.disabled = false;
          delete btn.dataset.state;
          btn.textContent = t('Send to PC');
        }, 4200);
      }
    } catch {
      btn.dataset.state = 'err';
      btn.textContent = t('Could not send');
      resetTimer = setTimeout(() => {
        btn.disabled = false;
        delete btn.dataset.state;
        btn.textContent = t('Send to PC');
      }, 4200);
    }
  });
  container.append(btn);
  onReadyChange(btn, (v) => {
    btn.hidden = !v;
  });
  return btn;
}
