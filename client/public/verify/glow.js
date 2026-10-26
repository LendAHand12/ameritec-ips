// Colour glow around the oval for CHALLENGE_POLICY=single-turn-glow-v2. The engine draws the
// schedule and judges the reflection. This file only displays it.
//
// Timing follows engine/facetech_engine/checks/glow.py. Every *_ms is an offset from frame 0's
// capture time, which the SDK's 'capture-start' event gives as frame0Ts on the performance.now()
// clock the frames use. The screen shows `neutral` until the first step, fades linearly over
// fade_ms to each step's rgb at its start_ms, and fades back to neutral at end_ms. Changes are
// at least 1.3 s apart and the colours soft, so reduced-motion users see the same schedule.
// Keep this file free of imports: tests/engine/test_glow.py loads it in node to check that
// glowColour() matches the engine's displayed().

const rgbOk = (c) => Array.isArray(c) && c.length === 3 && c.every((v) => Number.isInteger(v) && v >= 0 && v <= 255);
const msOk = (v) => Number.isInteger(v) && v >= 0 && v <= 60000;

/** The challenge's glow schedule (the SDK's instruction.glow), or null when absent or malformed. */
export function glowOf(g) {
  if (!g || typeof g !== 'object' || g.version !== 'glow-v2') return null;
  if (!rgbOk(g.neutral) || !msOk(g.fade_ms) || !msOk(g.end_ms)) return null;
  if (!Array.isArray(g.steps) || g.steps.length < 1 || g.steps.length > 8) return null;
  let last = -1;
  for (const s of g.steps) {
    if (!s || typeof s !== 'object' || !rgbOk(s.rgb) || !msOk(s.start_ms) || s.start_ms <= last) return null;
    last = s.start_ms;
  }
  if (g.end_ms <= last) return null;
  return {
    neutral: [...g.neutral], fadeMs: g.fade_ms, endMs: g.end_ms,
    steps: g.steps.map((s) => ({ rgb: [...s.rgb], startMs: s.start_ms })),
  };
}

/** The unrounded colour t ms after frame 0, computed in the same order as glow.displayed(). */
export function glowColour(glow, t) {
  const keys = [...glow.steps.map((s) => [s.startMs, s.rgb]), [glow.endMs, glow.neutral]];
  let colour = glow.neutral.map(Number), previous = colour;
  for (const [start, rgb] of keys) {
    if (t < start) break;
    const w = glow.fadeMs <= 0 ? 1 : Math.min(1, (t - start) / glow.fadeMs);
    colour = previous.map((p, i) => p + (rgb[i] - p) * w);
    previous = rgb.map(Number);
  }
  return colour;
}

/** "r g b" for the CSS custom property --glow. */
export const glowCss = (colour) => colour.map((v) => Math.round(v)).join(' ');

// The one-line note shown before a person's first glow capture, remembered per browser.
export const GLOW_NOTE = 'Your screen will softly change colour — keep your face in the oval.';
const NOTE_KEY = 'facetech.glow-note-seen';
export function glowNoteSeen(storage) {
  try { return storage?.getItem(NOTE_KEY) === '1'; } catch { return false; }
}
export function rememberGlowNote(storage) {
  try { storage?.setItem(NOTE_KEY, '1'); } catch { /* storage blocked, so the note shows again */ }
}

/**
 * Paints the schedule onto `el` through the `glow` class and --glow property. show() puts up
 * `neutral`, start(frame0Ts) runs the clock from frame 0's capture time, and stop() clears it.
 */
export function createGlowView(el, {
  raf = (fn) => requestAnimationFrame(fn),
  caf = (id) => cancelAnimationFrame(id),
  now = () => performance.now(),
} = {}) {
  let glow = null, origin = null, handle = 0;
  const paint = (t) => el.style.setProperty('--glow', glowCss(glowColour(glow, t)));
  function frame() {
    handle = 0;
    if (!glow || origin === null) return;
    paint(now() - origin);
    handle = raf(frame);
  }
  function stop() {
    if (handle) caf(handle);
    handle = 0; glow = null; origin = null;
    el.classList.remove('glow');
    el.style.removeProperty('--glow');
  }
  return {
    get active() { return glow !== null; },
    show(schedule) {
      stop();
      glow = glowOf(schedule);
      if (!glow) return false;
      paint(-1); // neutral until frame 0
      el.classList.add('glow');
      return true;
    },
    start(frame0Ts) {
      if (!glow || !Number.isFinite(frame0Ts)) return;
      origin = frame0Ts;
      if (!handle) frame();
    },
    stop,
  };
}
