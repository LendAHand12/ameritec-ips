// Turns the face guide's cue (/shared/face-guide.js, 15 a second) into one steady line for the
// camera screen. No DOM or timers. This only guides the person; the server decides the check.
import { SINGLE_TURN_ADVISED_TURN, SINGLE_TURN_TOO_FAR } from '/sdk/index.js';
import { visible, yawLogRatio } from '/shared/face-guide.js';
import { TURN_HOLD_MS, TURN_PACE_MS } from './cues.js';

export const SETTLE_MS = 1000; // a new line must be true for this long before it is shown, so lines don't flash past

// Line shown per guide cue. Several cues share a line to keep the messages few and calm.
const LINE = {
  none: 'find', notface: 'find', hidden: 'find', multi: 'one',
  far: 'closer', close: 'back', offcentre: 'centre',
  dark: 'hold', bright: 'hold', hold: 'hold', shaky: 'hold', good: 'hold',
};

// Pre-checks before the automatic start, most important first. One face and distance come from
// the guide's cue above, then frontal, light and blur here. The light and blur limits are
// provisional until measured on real phones. They are only hints, so after HINT_CAP_MS of the
// same light or blur hint the check starts anyway.
export const FRONTAL_MAX = 0.30;   // page yaw units, the engine head gate's "frontal"
export const START_FRONTAL_MAX = 0.45;
export const HINT_LUMA_MIN = 75;   // mean luma of the face crop, 0-255; PAD refused real faces at 66-73 (2026-10-13)
export const BACKLIGHT_GAP = 60;   // frame this much brighter than the face counts as backlight
export const HINT_SHARP_MIN = 12;  // Laplacian variance of the 64x64 face crop
export const HINT_CAP_MS = 10000;

/** @returns 'frontal' | 'light' | 'steady' | null */
export function precheck(guide, { yaw = null, frameLuma = null } = {}) {
  if (Number.isFinite(yaw) && Math.abs(yaw) > START_FRONTAL_MAX) return 'frontal';
  const luma = guide.luma;
  if (Number.isFinite(luma) && (luma < HINT_LUMA_MIN || (Number.isFinite(frameLuma) && frameLuma - luma > BACKLIGHT_GAP))) return 'light';
  if (Number.isFinite(guide.sharp) && guide.sharp < HINT_SHARP_MIN) return 'steady';
  return null;
}

// The numbers behind the last pre-check. They go out with the capture (X-Facetech-Precheck) so
// the trace can be used to tune the hint limits above from real phones.
export function precheckReading(guide, { frameLuma = null } = {}, F = null) {
  const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
  const luma = r1(guide.luma), frame = r1(frameLuma);
  return {
    luma, frame_luma: frame, backlight: luma !== null && frame !== null ? r1(frame - luma) : null,
    sharp: r1(guide.sharp), hint: F?.hint ?? null, capped: F?.hint === 'light' || F?.hint === 'steady', // started under the 10 s hint cap
  };
}

export function createFraming() {
  return { shown: 'find', pending: null, since: 0, hint: null, hintSince: 0 };
}

/** @returns the line to show now: find | one | closer | back | centre | frontal | light | steady | hold | good */
export function framingStep(F, guide, now, extra) {
  let want = guide.armed ? 'good' : LINE[guide.cue] ?? 'find';
  if (want === 'good' || want === 'hold') {
    const pre = precheck(guide, extra);
    if (pre !== F.hint) { F.hint = pre; F.hintSince = now; }
    const capped = (pre === 'light' || pre === 'steady') && now - F.hintSince >= HINT_CAP_MS;
    if (pre && !capped) want = pre;
  } else {
    F.hint = null;
  }
  // A small wobble keeps "Good". A real problem such as distance or centring still replaces it.
  const next = want === 'hold' && F.shown === 'good' ? 'good' : want;
  if (next === F.shown) { F.pending = null; return F.shown; }
  if (next === 'good') { F.shown = 'good'; F.pending = null; return F.shown; } // the guide already held it 800 ms
  if (F.pending !== next) { F.pending = next; F.since = now; }
  else if (now - F.since >= SETTLE_MS) { F.shown = next; F.pending = null; }
  return F.shown;
}

// Page yaw from the detector's keypoints, 4 x nose offset / interocular distance, as in the
// engine's head gate. Positive means the nose is towards image-right. Null unless one face.
export function yawOf(dets, frame) {
  if (!dets || dets.length !== 1) return null;
  const k = dets[0].keypoints;
  if (!k || k.length < 3) return null;
  const dx = (k[1].x - k[0].x) * frame.videoW;
  const dy = (k[1].y - k[0].y) * frame.videoH;
  const d2 = dx * dx + dy * dy;
  if (!(d2 > 64)) return null;
  const nx = (k[2].x - (k[0].x + k[1].x) / 2) * frame.videoW;
  const ny = (k[2].y - (k[0].y + k[1].y) / 2) * frame.videoH;
  return 4 * (nx * dx + ny * dy) / d2;
}

// Stillness check before the automatic start. Guidance only.
export const READY_MS = 800; // how long the face must stay placed and still
export const STALE_MS = 1000;
export const STILL_YAW = 0.20, STILL_SHIFT = 0.10, STILL_SCALE = 0.15;
export const BLIP_MS = 300;
export const DISTURB_MS = 500;
// Once the face has been placed and still, it may rest this far from straight without the count
// starting again: someone resting right at START_FRONTAL_MAX would otherwise flip in and out.
export const HOLD_FRONTAL_MAX = 0.65;
// The detector can miss a face for a moment in poor light. During the hold a miss this long is
// forgiven; the SDK's own face-lost limit (FACE_LOST_MS) is longer.
export const LOST_MS = 1000;
// When the scan starts, a slow laptop can pause the face guide while the SDK sets up its
// capture. A pause this long in the hold still counts as losing the face.
export const HOLD_STALE_MS = 2500;
export function sampleOf(g, dets, frame) {
  if (!g.face || !g.shape?.ok || !['good', 'hold', 'shaky'].includes(g.cue) || dets.length !== 1) return null;
  const yaw = yawOf(dets, frame);
  return yaw === null ? null : { ...g.face, yaw };
}
// During the hold only the same single face matters. Distance and centring cues ('far',
// 'close', 'offcentre') don't count as losing it: a laptop user who settles back a little
// isn't gone, and drifting from the start place is still 'moved' through STILL_SHIFT and STILL_SCALE.
// A face seen from below (phone held low) or against a bright wall scores under the guide's
// MIN_SCORE on and off. In the hold that is still the same face, down to this score.
export const HOLD_MIN_SCORE = 0.6;
export function holdSampleOf(g, dets, frame) {
  const seen = g.shape?.ok || (g.shape?.reason === 'score' && g.shape.score >= HOLD_MIN_SCORE);
  if (!g.face || !seen || dets.length !== 1) return null;
  const yaw = yawOf(dets, frame);
  return yaw === null ? null : { ...g.face, yaw };
}
const facing = (s, max) => s && Number.isFinite(s.yaw) && Math.abs(s.yaw) <= max;
const frontal = s => facing(s, START_FRONTAL_MAX);
const near = (a, b) => Math.abs(a.yaw - b.yaw) <= STILL_YAW
  && Math.hypot(a.cx - b.cx, a.cy - b.cy) <= STILL_SHIFT && Math.abs(a.h / b.h - 1) <= STILL_SCALE;
const middle = (xs) => ({
  cx: median(xs.map(s => s.cx)), cy: median(xs.map(s => s.cy)), h: median(xs.map(s => s.h)), yaw: median(xs.map(s => s.yaw)),
});
function strayOf(s, base, strict) {
  if (!s || !Number.isFinite(s.yaw)) return 'lost';
  if ((strict && !facing(s, FRONTAL_MAX)) || Math.abs(s.yaw - base.yaw) > STILL_YAW) return 'angle';
  if (Math.hypot(s.cx - base.cx, s.cy - base.cy) > STILL_SHIFT || Math.abs(s.h / base.h - 1) > STILL_SCALE) return 'moved';
  return null;
}
export function createPreparation() {
  let samples = [], lastAt = -Infinity, current = null, baseline = null, badSince = null, blipSince = null, strict = false, placed = false;
  return {
    reset() { samples = []; baseline = null; badSince = null; blipSince = null; lastAt = -Infinity; current = null; strict = false; placed = false; },
    tick(sample, now) {
      if (now - lastAt > STALE_MS) { samples = []; blipSince = null; }
      lastAt = now; current = sample;
      const facingOk = placed ? facing(sample, HOLD_FRONTAL_MAX) : frontal(sample);
      if (!facingOk || samples.some(x => !near(sample, x.sample))) {
        blipSince ??= now;
        if (now - blipSince < BLIP_MS) return false;
        samples = [];
        if (!facingOk) return false;
      }
      blipSince = null;
      samples.push({ sample, now });
      // Retain the sample just before the readiness boundary.
      while (samples.length > 1 && now - samples[1].now >= READY_MS) samples.shift();
      if (now - samples[0].now >= READY_MS) placed = true;
      return now - samples[0].now >= READY_MS;
    },
    begin(now) {
      const fresh = now - lastAt <= STALE_MS;
      baseline = fresh && samples.length ? middle(samples.map(x => x.sample)) : fresh && facing(current, HOLD_FRONTAL_MAX) ? { ...current } : null;
      badSince = null;
    },
    requireFrontal(on) { strict = on === true; },
    // What disturbed() would report once DISTURB_MS runs out. For the ?debug=1 readout only.
    stray() { return baseline ? strayOf(current, baseline, strict) : null; },
    disturbed(now) {
      if (now - lastAt > HOLD_STALE_MS) return 'lost';
      // No start place yet (the face was out of sight or too far round as recording began):
      // take the first usable reading instead of restarting at once.
      if (!baseline && facing(current, HOLD_FRONTAL_MAX)) baseline = { ...current };
      const stray = baseline ? strayOf(current, baseline, strict) : facing(current, Infinity) ? 'angle' : 'lost';
      if (!stray) { badSince = null; return null; }
      badSince ??= now;
      return now - badSince >= (stray === 'lost' ? LOST_MS : DISTURB_MS) ? stray : null;
    },
  };
}

// Turn meter for the single-turn screen. It picks the line shown while the person turns and
// drives the meter under the oval. It is advice only. It doesn't cancel the scan, change the
// SDK's phase or get sent, and the engine judges the turn from its own landmarks.
//
// Yaw uses the engine's measure (face-guide.js yawLogRatio, after pose.py yaw_log_ratio), so the
// numbers below are in engine units. The baseline is the median yaw during the hold, like the
// engine's, and delta is (yaw - baseline) times the asked side's sign (cues.js TURN_SIGN).
export const TURN_WRONG = 0.15;             // this far the other way shows "Other way"
export const GREEN_FROM = 0.9 * SINGLE_TURN_ADVISED_TURN;
export const GREEN_TO = SINGLE_TURN_TOO_FAR; // past this the engine starts losing the face
export const TRACK_SPAN = GREEN_TO + 0.5;
export const PACE_BEHIND_MS = 500;
export const HOPELESS_TURN_MAX = 0.5;
export const HOPELESS_MIN_TICKS = 15;
export const ZONE_TICKS = 3; // a new zone must repeat ~200 ms (15 Hz) before it is shown
// Hold stillness is judged the way liveness.py judges the settle window: one reading per
// 700 ms (the SDK's single-turn frame cadence), the one furthest from the median dropped from
// four up, then max - min against YAW_SETTLE_CEILING. Each reading here is the interquartile
// mean of the guide's ticks in one finished 700 ms window, and the spread is reduced by what the
// webcam's own keypoint jitter (HOLD_NOISE_SE standard errors, measured inside the windows) could
// explain. With a clean signal this is the engine's rule, and a noisy webcam can't make it stricter.
export const HOLD_SPREAD_MAX = 0.10;
export const HOLD_BUCKET_MS = 700;
export const HOLD_BUCKET_MIN = 3; // ticks a 700 ms window needs before it counts
export const HOLD_OUTLIER_MIN = 4;
export const HOLD_NOISE_SE = 2;
export { TURN_HOLD_MS };

/** One face guide tick as the meter needs it: the face count and engine-style yaw. */
export function turnReading(g, dets, frame) {
  if (g.cue === 'multi' || g.cue === 'hidden') return { faces: 2, yaw: null, crossed: 0 };
  const seen = visible(dets, frame);
  if (seen.length !== 1) return { faces: seen.length, yaw: null, crossed: 0 };
  const r = yawLogRatio(seen[0], frame);
  return { faces: 1, yaw: r ? r.yaw : null, crossed: r ? r.crossed : 0 };
}

/** @param {{sign?: number}} challenge  side sign */
export function createTurnMeter({ sign = 1 } = {}) {
  return {
    sign: sign < 0 ? -1 : 1, reach: GREEN_FROM, settle: [], settleAt: [], baseline: null,
    zone: null, fill: 0, pending: null, count: 0, holdSince: null, out: 0, held: false,
    delta: null, peak: -Infinity, ticks: 0, unread: 0, notOne: false,
  };
}
const median = (xs) => { const s = [...xs].sort((a, b) => a - b), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
const interquartileMean = (xs) => {
  const s = [...xs].sort((a, b) => a - b), k = Math.floor(s.length / 4), mid = s.slice(k, s.length - k);
  return mid.reduce((a, b) => a + b, 0) / mid.length;
};

/** @param times ms per yaw; without them the yaws are taken as 15 Hz ticks */
export function holdSpread(yaws, times = yaws.map((_, i) => i * 1000 / 15)) {
  if (!yaws.length) return null;
  const span = times[times.length - 1] - times[0];
  const windows = [];
  yaws.forEach((y, i) => {
    const k = Math.floor((times[i] - times[0]) / HOLD_BUCKET_MS);
    if ((k + 1) * HOLD_BUCKET_MS <= span) (windows[k] ??= []).push(y);
  });
  const full = windows.filter(w => w && w.length >= HOLD_BUCKET_MIN);
  if (full.length < 2) return null;
  const values = full.map(interquartileMean);
  if (values.length >= HOLD_OUTLIER_MIN) {
    const centre = median(values);
    const worst = values.reduce((w, v, i) => (Math.abs(v - centre) > Math.abs(values[w] - centre) ? i : w), 0);
    values.splice(worst, 1);
  }
  // Jitter as a standard deviation, from each tick's distance to its window's median.
  const jitter = 1.4826 * median(full.flatMap((w) => { const c = median(w); return w.map(y => Math.abs(y - c)); }));
  const ticks = full.reduce((n, w) => n + w.length, 0) / full.length;
  return Math.max(0, Math.max(...values) - Math.min(...values) - HOLD_NOISE_SE * jitter / Math.sqrt(ticks));
}
export const holdMoved = (M) => (holdSpread(M.settle, M.settleAt) ?? 0) > HOLD_SPREAD_MAX;

// Zone for this tick alone, or null when there's no usable yaw and the line should stay.
function rawZone(M, r) {
  if (!r || r.faces > 1) return 'one';
  if (r.faces === 0) return 'lost';
  if (r.crossed) return r.crossed * M.sign > 0 ? 'far' : 'wrong';
  if (!Number.isFinite(r.yaw)) return null;
  M.baseline ??= M.settle.length ? median(M.settle) : r.yaw;
  const delta = (r.yaw - M.baseline) * M.sign;
  M.delta = delta;
  M.peak = Math.max(M.peak, delta);
  if (delta > GREEN_TO) return 'over';
  if (delta < -TURN_WRONG) return 'wrong';
  return delta >= M.reach ? 'reached' : 'more';
}

/**
 * @param phase 'hold' only feeds the baseline, 'move' reads the turn
 * @returns {{zone: null|'more'|'hold'|'held'|'far'|'wrong'|'lost'|'one', fill: number}}
 *   'hold' means the turn is far enough and TURN_HOLD_MS is running. 'held' means it ran out,
 *   and stays unless the face goes. `fill` is 0-3 quarters for 'more'.
 */
export function turnStep(M, reading, phase, now) {
  if (phase !== 'move') {
    if (reading && reading.faces === 1 && Number.isFinite(reading.yaw)) { M.settle.push(reading.yaw); M.settleAt.push(now); }
    return { zone: M.zone, fill: M.fill };
  }
  M.ticks++;
  if (!reading || reading.faces !== 1) M.notOne = true;
  else if (!Number.isFinite(reading.yaw)) M.unread++;
  const raw = rawZone(M, reading);
  // The hold timer gets the same ~200 ms grace as the line, so one noisy tick doesn't restart it.
  if (raw === 'reached' || raw === 'over') { M.out = 0; M.holdSince ??= now; }
  else if (raw !== null && M.holdSince !== null && ++M.out >= ZONE_TICKS) { M.holdSince = null; M.out = 0; }
  if (M.holdSince !== null && now - M.holdSince >= TURN_HOLD_MS) M.held = true;

  const want = raw === 'one' || raw === 'lost' ? raw
    : M.held ? 'held' : raw === 'over' ? 'far' : M.holdSince !== null ? 'hold' : raw === null ? M.zone : raw;
  if (want === 'more' && Number.isFinite(M.delta)) M.fill = Math.max(0, Math.min(3, Math.floor(4 * M.delta / M.reach)));
  // 'hold' and 'held' show straight away because their timing matters. Other changes wait ZONE_TICKS.
  if (M.zone === null || want === 'hold' || want === 'held' || want === M.zone) {
    M.zone = want; M.pending = null; M.count = 0;
  } else if (want !== M.pending) { M.pending = want; M.count = 1; }
  else if (++M.count >= ZONE_TICKS) { M.zone = want; M.pending = null; M.count = 0; }
  return { zone: M.zone, fill: M.zone === 'more' ? M.fill : 0 };
}

export function hopelessTurn(M, { guideOff = false } = {}) {
  if (guideOff || !M || !M.settle.length) return false;
  return M.ticks >= HOPELESS_MIN_TICKS && !M.notOne && M.unread === 0 && M.peak < HOPELESS_TURN_MAX;
}

export const dotDelta = (ms) => SINGLE_TURN_ADVISED_TURN * Math.max(0, Math.min(1, ms / TURN_PACE_MS));
export const trackAt = (delta) => (Number.isFinite(delta) ? Math.max(0, Math.min(1, delta / TRACK_SPAN)) : 0);

export function createPace() { return { behindSince: null, faster: false }; }

/**
 * @param ms time since the SDK's move phase
 * @param delta the meter's latest delta, or null without a reading
 * @returns {{count: number, faster: boolean, done: boolean}}
 */
export function paceStep(S, ms, delta, now) {
  const behind = Number.isFinite(delta) && dotDelta(ms) - delta > TRACK_SPAN / 4;
  if (!behind) { S.behindSince = null; S.faster = false; }
  else { S.behindSince ??= now; if (now - S.behindSince >= PACE_BEHIND_MS) S.faster = true; }
  const done = ms >= TURN_PACE_MS;
  return { count: done ? 0 : Math.min(3, Math.ceil(3 * (TURN_PACE_MS - ms) / TURN_PACE_MS)), faster: S.faster, done };
}

export function createCaptureWatch(preparation) {
  return { preparation, meter: null, started: false, moving: false };
}
export function watchInstruction(W, sign) {
  W.meter = createTurnMeter({ sign });
}
export function watchCaptureStart(W, now) {
  if (W.started) return;
  W.started = true;
  W.preparation.begin(now);
}
export function watchMove(W) { W.moving = true; }
export const watchingStill = (W) => W.started && !W.moving;

/** @returns {{restart: string|null, turn: {zone: string|null, fill: number}|null}} */
export function watchTick(W, hold, reading, now) {
  let restart = null, turn = null;
  if (!W.moving) {
    W.preparation.tick(hold, now);
    if (W.started) restart = W.preparation.disturbed(now);
  }
  if (W.meter && (W.started || W.moving)) {
    const r = turnStep(W.meter, reading, W.moving ? 'move' : 'hold', now);
    if (W.moving) turn = r;
    else if (!restart && holdMoved(W.meter)) restart = 'stillness';
  }
  return { restart, turn };
}
