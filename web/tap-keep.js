// T100 (E4): on a phone, a tap on + or Send while the keyboard is open could miss. The press blurs the
// message box, the keyboard starts closing, the page grows back and the composer moves down before the
// finger lifts, so the release lands beside the button and no click fires. Keeping the focus in the box
// on a touch press (no blur, no keyboard animation) lets the click land where it was pressed. The mouse
// and the keyboard are untouched; the click handlers do the work as before.

/** True when this press should keep the focus in `input` (a touch or pen press while it has focus). */
export function shouldKeepFocus(e, input, active) {
  if (!e || !input || active !== input) return false;
  return e.pointerType === 'touch' || e.pointerType === 'pen';
}

/** Keeps the keyboard open on a touch press of each button while `input` has the focus. */
export function keepFocusOnTap(buttons, input, doc = globalThis.document) {
  const offs = [];
  for (const b of buttons) {
    if (!b) continue;
    let touch;
    const on = (e) => {
      touch = undefined;
      if (!shouldKeepFocus(e, input, doc?.activeElement)) return;
      e.preventDefault();
      if (e.pointerType === 'touch' && e.isPrimary) touch = [e.clientX, e.clientY];
    };
    // WebKit can suppress the compatibility click along with pointerdown.
    // Consume a stationary touch once, leaving drags and multi-touch alone.
    const cancel = () => { touch = undefined; };
    const end = e => {
      const start = touch;
      cancel();
      if (!start || !e.cancelable || e.touches.length || e.changedTouches.length !== 1) return;
      const { clientX: x, clientY: y } = e.changedTouches[0];
      if (Math.hypot(x - start[0], y - start[1]) > 10 || !b.contains(doc.elementFromPoint(x, y))) return;
      e.preventDefault();
      b.click();
    };
    b.addEventListener('pointercancel', cancel);
    b.addEventListener('touchend', end, { passive: false });
    offs.push(() => { b.removeEventListener('touchend', end); b.removeEventListener('pointercancel', cancel); });
    b.addEventListener('pointerdown', on);
    offs.push(() => b.removeEventListener('pointerdown', on));
  }
  return () => { for (const off of offs) off(); };
}
