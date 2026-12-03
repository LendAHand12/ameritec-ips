// Connects flow.js to the signed-in account, the gateway, the camera and the capture SDK.
// Every effect flow.js names runs here.
import { createFaceSession } from '/sdk/index.js';
import { meanLuma, probeOf } from '/shared/face-guide.js';
import {
  expiryDelayMs, facePassed, nextPage, readAccount, readSession, recordConsent, showIdentity, signOut,
} from './account.js';
import { createCameraOwner } from './camera.js';
import {
  DEMO_STEPS, DEMO_TURN_STEP, demoPose, nextDemoStep, poseOf, poseOfAction, PRACTICE_SIDES, TURN_SIGN,
} from './cues.js';
import { initial, step } from './flow.js';
import { createFraming, framingStep, precheckReading } from './framing.js';
import { createPreparation, holdSampleOf, sampleOf, yawOf } from './framing.js';
import { holdSpread, HOLD_SPREAD_MAX, hopelessTurn, turnReading } from './framing.js';
import {
  createCaptureWatch, createPace, paceStep, watchCaptureStart, watchingStill, watchInstruction, watchMove, watchTick,
} from './framing.js';
import { createGlowView, glowNoteSeen, rememberGlowNote } from './glow.js';
import { createHeadGuide } from './head-guide.js';
import { decide } from './outcome.js';
import { icon, render, renderMotion, renderTrackHead } from './view.js';

// Version of the agreement text on this page. If the server expects another one it refuses
// the grant (CONSENT_VERSION_REQUIRED) rather than record the wrong text.
const CONSENT_TEXT_VERSION = 'template-authentication-v1';
const WORKSPACE = nextPage();
const SIGN_IN = '/login';
const REGISTER = '/register';

const $ = (id) => document.getElementById(id);
const video = $('preview');
const guide = createHeadGuide($('face'));
// In a glow challenge the screen around the oval shows the engine's colour schedule during
// capture. The page only displays it.
const glow = createGlowView($('stage-ui'));
// The neutral colour has to reach the face before frame 0, allowing for display and camera
// latency, so the pre-capture hook waits this long.
const GLOW_LEAD_MS = 350;
const GLOW_NOTE_MS = 2600; // one-time note before a person's first colour capture
// A single turn names its side this long before recording starts. The SDK waits for it before
// frame 0 (at most its READY_TIMEOUT_MS, 3 s), and the challenge's own time isn't affected.
const GET_READY_MS = 2500;
// After an automatic restart its reason stays on screen at least this long before the next try.
const RESTART_NOTICE_MS = 2500;
let storage = null;
try { storage = window.localStorage; } catch { /* storage blocked, so the note shows every time */ }

let state = initial();
let account = null;
// The latest scan's SDK session. It outlives the scan so recheck() can resend the same bytes,
// and is disposed when the next scan starts or the page moves on.
let session = null;
let scanOp = null, scanSent = false;
const preparation = createPreparation();
let watch = createCaptureWatch(preparation);
let pace = createPace(), paceTimer = 0, moveAt = 0;
let audio = null;
let watchingSettle = false, retryPreparation = false, settleWatch = 0, cameraOpenSeq = 0;
let restarts = 0, restartLog = [], restartShownAt = -Infinity;
function restartPreparation(why = 'guide') {
  if (!watchingSettle || state.view !== 'capture' || scanSent) return;
  watchingSettle = false;
  retryPreparation = true;
  restarts++;
  restartLog.push(why);
  debug?.note('restart ' + why);
  session?.cancel('preparation-moved');
}
// During capture the face guide keeps feeding faceProbe, the stillness watch before the turn,
// and the single-turn meter.
const watchingCapture = () => state.view === 'capture' && !state.guideOff;
// Single-turn meter (framing.js turnStep), created on the SDK's instruction. It only advises.
let meter = null;
// After RESTART_CAP restarts in a row the page pauses. Nothing reached the engine, so say why to
// the server log (/auth/page-log). Best effort: a failure here changes nothing on screen.
function reportPause() {
  try {
    const spread = meter ? holdSpread(meter.settle, meter.settleAt) : null;
    const body = {
      mode: state.mode, restarts, reasons: restartLog.slice(-12), spread: Number.isFinite(spread) ? spread : null,
      stray: preparation.stray() ?? null, guideOff: state.guideOff === true,
    };
    fetch('/auth/page-log', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', keepalive: true,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).catch(() => {});
  } catch { /* logging only */ }
}
function stopSettleWatch() { watchingSettle = false; clearInterval(settleWatch); settleWatch = 0; }
function stopPace() { clearInterval(paceTimer); paceTimer = 0; }
function restartTurn() {
  if (state.view !== 'capture' || scanSent) return;
  retryPreparation = true;
  restarts++;
  restartLog.push('hopeless');
  debug?.note('restart hopeless');
  session?.cancel('turn-too-small');
}
function openAudio() {
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    audio.resume?.()?.catch?.(() => {});
  } catch {
    audio = null;
  }
}
function arrowCue() {
  try {
    if (audio) {
      const osc = audio.createOscillator(), gain = audio.createGain(), t = audio.currentTime;
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.08, t);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.15);
      osc.connect(gain).connect(audio.destination);
      osc.start(t);
      osc.stop(t + 0.16);
    }
  } catch { /* no sound */ }
  try { navigator.vibrate?.(80); } catch { /* no vibration */ }
}
function startPace() {
  stopPace();
  pace = createPace();
  moveAt = performance.now();
  const tickPace = () => {
    if (state.view !== 'capture' || state.phase !== 'move') return stopPace();
    const now = performance.now();
    const fresh = !state.guideOff && now - lastGuideTick <= PROBE_FRESH_MS;
    const r = paceStep(pace, now - moveAt, fresh ? meter?.delta ?? null : null, now);
    dispatch({ type: 'PACE', count: r.count, faster: r.faster, done: r.done });
  };
  tickPace();
  paceTimer = setInterval(tickPace, 100);
}

// ?debug=1 shows the page's own face guide numbers on screen, for checking a device. "Copy
// trace" copies the last DEBUG_KEEP_MS of them as JSON. Nothing from the server, no picture, no account.
const DEBUG_KEEP_MS = 15000;
const debug = new URLSearchParams(location.search).get('debug') === '1' ? createDebugPanel() : null;
function createDebugPanel() {
  const box = Object.assign(document.createElement('div'), { className: 'debug-panel' });
  const out = document.createElement('pre');
  const copy = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Copy trace' });
  box.append(out, copy);
  document.body.append(box);
  const rows = [];
  let last = null, size = null;
  const r3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);
  const keep = (row) => { rows.push(row); while (row.t - rows[0].t > DEBUG_KEEP_MS) rows.shift(); };
  copy.addEventListener('click', () => {
    const trace = JSON.stringify({ size, cores: navigator.hardwareConcurrency ?? null, touch: matchMedia('(pointer: coarse)').matches, rows });
    navigator.clipboard.writeText(trace).then(() => { copy.textContent = `Copied ${rows.length} rows`; }, () => {
      const area = Object.assign(document.createElement('textarea'), { value: trace, readOnly: true });
      box.append(area);
      area.select();
    });
  });
  return {
    note(what) { keep({ t: Math.round(performance.now()), note: what }); },
    tick(g, dets, frame, now) {
      size = `${frame.videoW}x${frame.videoH} in ${Math.round(frame.viewW)}x${Math.round(frame.viewH)}`;
      const row = {
        t: Math.round(now), gap: last === null ? null : Math.round(now - last), view: state.view, cue: g.cue,
        h: r3(g.face?.h), cx: r3(g.face?.cx), cy: r3(g.face?.cy), yaw: r3(yawOf(dets, frame)), eyaw: r3(turnReading(g, dets, frame).yaw),
        stray: watchingSettle ? preparation.stray() : null, spread: meter ? r3(holdSpread(meter.settle, meter.settleAt)) : null,
      };
      last = now;
      keep(row);
      out.textContent = [
        `video ${size}`, `${row.view}  cue ${row.cue}  gap ${row.gap} ms`, `h ${row.h}  cx ${row.cx}  cy ${row.cy}`,
        `yaw ${row.yaw}  engine yaw ${row.eyaw}`, `stray ${row.stray}  spread ${row.spread} / ${HOLD_SPREAD_MAX}`,
        `restarts ${restarts}  ${restartLog.join(',')}`,
      ].join('\n');
    },
  };
}

// Warns that the sign-in is about to end. It is re-armed whenever the page learns a new expiry,
// and flow.js won't let it replace a final result. expires_at is on the server's clock, and
// skewMs (account.js) shifts it to this device's so a phone with a wrong clock is warned on time.
const EXPIRY_WARNING_S = 30;
let expiryTimer = 0;
function armExpiry(expiresAt, skewMs = 0) {
  clearTimeout(expiryTimer);
  expiryTimer = 0;
  const ms = expiryDelayMs(expiresAt, EXPIRY_WARNING_S, skewMs, Date.now());
  // Delays past ~24.8 days overflow setTimeout and fire straight away.
  if (ms === null || ms > 0x7fffffff) return;
  expiryTimer = setTimeout(() => { expiryTimer = 0; dispatch({ type: 'SESSION_EXPIRED', early: true }); }, ms);
}
function clearExpiry() { armExpiry(null); }
// Activity moves the gateway's idle window, so fetch the new expiry.
function refreshExpiry() {
  readSession().then((me) => { if (me.state === 'signed-in') armExpiry(me.expiresAt, me.skewMs); }).catch(() => { /* keep the old timer */ });
}

// Readings are only passed on while the detector is ticking, so a stale "no face" from before
// a pause doesn't count as a lost face.
const PROBE_FRESH_MS = 500;
let lastGuideTick = -Infinity;
// Once the turn is asked for, a face sliding off-centre is the turn itself. Only the
// cues in face-guide.js TURN_LOSS_CUES end the capture then.
function faceProbe() {
  if (!detector || state.guideOff || performance.now() - lastGuideTick > PROBE_FRESH_MS) return null;
  const turning = state.view === 'capture' && (state.challenge ? state.phase === 'move' : ['left', 'right'].includes(state.cue?.pose));
  return probeOf(detector.guide, turning);
}

const camera = createCameraOwner({
  mediaDevices: navigator.mediaDevices, video,
  onEnded: () => dispatch({ type: 'CAMERA_ENDED' }),
});

// The face guide (/shared/face-detector.js) picks the line on screen and when Start wakes up.
// If it can't load or run, GUIDE_OFF falls back to the fixed oval. It has no part in decisions.
const GUIDE_WAIT_MS = 15000; // the detector is ~10 MB on a first visit
let detector = null, framing = null, guideTimer = 0;
const loadGuide = () => import('/shared/face-detector.js');
// Mean brightness of the whole picture, for the backlight pre-check (framing.js precheck).
let lumaCtx = null;
let lastPrecheck = null; // the reading at auto-start, sent with the capture for the trace
function frameLuma() {
  try {
    if (!video.videoWidth) return null;
    lumaCtx ??= Object.assign(document.createElement('canvas'), { width: 32, height: 24 }).getContext('2d', { willReadFrequently: true });
    lumaCtx.drawImage(video, 0, 0, 32, 24);
    return meanLuma(lumaCtx.getImageData(0, 0, 32, 24).data, 32, 24, null);
  } catch {
    return null;
  }
}
function stopGuide() { clearTimeout(guideTimer); detector?.stop(); }
function guideOff() { restartPreparation(); stopGuide(); dispatch({ type: 'GUIDE_OFF' }); }

function dispatch(event) {
  if (event.type === 'STOP' || event.type === 'HIDDEN') retryPreparation = false;
  const before = state;
  const r = step(state, event);
  state = r.state;
  if (state.view !== 'demo') stopDemo();
  if (state.view !== 'capture') meter = null;
  if (state.view !== 'camera' && !watchingCapture()) stopGuide();
  if (state.view !== 'capture' && glow.active) glow.stop();
  if (state.view !== 'capture') hideStopConfirm(); // a sent scan can't be stopped
  if (state.view === 'result' && state.outcome === 'success') clearExpiry(); // a success is final
  if (state !== before) paint(before);
  if (r.effect) effects[r.effect]();
}

function paint(before) {
  const focused = document.activeElement?.id;
  const moved = before.view !== state.view || before.outcome !== state.outcome || before.cameraError !== state.cameraError;
  render(state, { guide, focus: moved });
  if (state.cameraError && state.cameraError !== before.cameraError) $('primary')?.focus({ preventScroll: true });
  if (!moved && focused && $(focused)) $(focused).focus({ preventScroll: true });
  // view.js keeps an unchanged screen's buttons. Adding the same handler again is a no-op,
  // so a click still dispatches once.
  for (const [id, handler] of BUTTONS) $(id)?.addEventListener('click', handler);
}
// Busy buttons use aria-disabled (view.js) instead of disabled so they keep focus.
// This wrapper is what makes them ignore clicks and key presses.
const ariaDisabled = (el) => el.getAttribute('aria-disabled') === 'true';
const unlessDisabled = (fn) => (e) => { if (!ariaDisabled(e.currentTarget)) fn(); };
const BUTTONS = [
  ['primary', () => { if (state.view === 'ready') openAudio(); dispatch({ type: 'PRIMARY' }); }], ['register', () => dispatch({ type: 'REGISTER' })],
  ['demo', () => dispatch({ type: 'DEMO' })], ['skip', () => dispatch({ type: 'SKIP' })],
  ['cancel-camera', () => dispatch({ type: 'STOP' })], ['privacy', () => $('privacy-dialog').showModal()],
  ['new-check', () => dispatch({ type: 'NEW_CHECK' })], ['result-signout', () => leave($('result-signout'))],
  ['recheck', () => dispatch({ type: 'RECHECK' })],
].map(([id, fn]) => [id, unlessDisabled(fn)]);

// Demo clock. Each step shows for its DEMO_STEPS ms, then DEMO_STEP advances flow.js, whose
// 'playDemo' effect comes back here. When paused or under reduced motion the head holds the
// step's pose and the clock stops. The practice buttons and step list still cover each side.
let demoTimer = 0;
function stopDemo() { clearTimeout(demoTimer); demoTimer = 0; }
function playDemo() {
  stopDemo();
  if (state.view !== 'demo') return;
  const at = DEMO_STEPS[state.demoStep] ?? DEMO_STEPS[0];
  guide.setYaw(demoPose(state.demoStep, state.previewPose), at.turnMs);
  if (guide.paused || guide.reducedMotion || document.hidden) return;
  demoTimer = setTimeout(() => dispatch({ type: 'DEMO_STEP', ...nextDemoStep(state.demoStep, state.previewPose) }), at.ms);
}

const effects = {
  async load() {
    clearExpiry(); // "Try again" reruns load(), so don't stack a second timer
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      const me = await readSession().catch(() => null);
      if (me?.state === 'signed-in') {
        account = { subjectId: me.subjectId, csrf: me.csrf, email: me.email };
        $('signout').hidden = false;
      }
      return dispatch({ type: 'UNSUPPORTED', signedIn: me?.state === 'signed-in' });
    }
    try {
      const me = await readSession();
      if (me.state === 'signed-out') return dispatch({ type: 'SIGNED_OUT', registration: true });
      if (me.state !== 'signed-in') return dispatch({ type: 'LOAD_FAILED' });
      const { subjectId, csrf, email } = me;
      const face = await readAccount(me);
      if (face.state === 'signed-out') return dispatch({ type: 'SIGNED_OUT', registration: true });
      if (face.state === 'noface') {
        account = { subjectId, csrf, email };
        $('signout').hidden = false;
        showIdentity(email, false);
        return dispatch({ type: 'NO_FACE' });
      }
      if (face.state !== 'ready') return dispatch({ type: 'LOAD_FAILED' });
      account = { subjectId, csrf, email };
      $('signout').hidden = false; // so a shared phone can be handed over from here too
      showIdentity(email, me.facePassed);
      dispatch({ type: 'LOADED', mode: face.mode, replace: face.replace, renewal: face.renewal, verifyOnly: me.verifyOnly === true });
      // Warn 30 s before the gateway's expiry, before the person starts a capture. flow.js
      // ignores the warning during capture and processing, and a later 401 still shows 'expired'.
      armExpiry(me.expiresAt, me.skewMs);
      // Start fetching the face guide while the person reads. Failures here are ignored because
      // startGuide loads it again when the camera opens (loadDetector forgets a failed load),
      // and only that attempt may turn the guide off.
      loadGuide().then((m) => m.loadDetector()).catch(() => { /* startGuide retries */ });
    } catch {
      dispatch({ type: 'LOAD_FAILED' });
    }
  },

  grantConsent() {
    // AmFatec: the agreement is kept in this page and signed into the enroll manifest
    // (account.js). The gateway stores it with the template.
    recordConsent(CONSENT_TEXT_VERSION);
    dispatch({ type: 'CONSENT_OK' });
  },

  async openCamera() {
    const seq = ++cameraOpenSeq;
    try {
      await camera.open();
      if (seq !== cameraOpenSeq) return;
      if (document.hidden) { camera.stop(); return; }
      dispatch({ type: 'CAMERA_OK' });
    } catch (e) {
      if (seq === cameraOpenSeq) dispatch({ type: 'CAMERA_FAILED', error: e.cameraError ?? 'nocamera' });
    }
  },

  async startGuide() {
    if (state.guideOff) return;
    preparation.reset();
    restarts = 0;
    restartLog = [];
    guideTimer = setTimeout(guideOff, GUIDE_WAIT_MS);
    try {
      const { createFaceDetector } = await loadGuide();
      if (state.view !== 'camera' || state.guideOff) return;
      framing = createFraming();
      detector ??= createFaceDetector({
        video, view: video, onUnavailable: guideOff,
        onTick(g, dets, frame) {
          if ((state.view !== 'camera' && !watchingCapture()) || state.guideOff) return stopGuide();
          clearTimeout(guideTimer);
          const now = performance.now();
          lastGuideTick = now;
          debug?.tick(g, dets, frame, now);
          if (state.view === 'capture') {
            // TURN_SAMPLE only changes state when the advice line or the meter's quarter
            // changes, so most frames don't re-render.
            const r = watchTick(watch, holdSampleOf(g, dets, frame), turnReading(g, dets, frame), now);
            if (r.restart && watchingSettle) restartPreparation(r.restart);
            if (r.turn && state.challenge) {
              dispatch({ type: 'TURN_SAMPLE', zone: r.turn.zone, fill: r.turn.fill });
              renderTrackHead(meter?.delta ?? null);
            }
            return;
          }
          const ready = preparation.tick(sampleOf(g, dets, frame), now);
          const extra = { yaw: yawOf(dets, frame), frameLuma: frameLuma() };
          const line = framingStep(framing, g, now, extra);
          lastPrecheck = precheckReading(g, extra, framing);
          dispatch({ type: 'GUIDE', line: state.preparing && line === 'good' ? 'hold' : line });
          if (state.preparing && ready && !document.hidden && now - restartShownAt >= RESTART_NOTICE_MS) {
            debug?.note('prepared');
            dispatch({ type: 'PREPARED' });
          }
        },
      });
      detector.reset();
      await detector.start(); // a failed load reports itself through onUnavailable
    } catch {
      guideOff();
    }
  },

  prepare() { preparation.reset(); detector?.reset(); },
  // After an automatic restart the guide is still running on the page's stream, so re-arm it.
  restartScan() { preparation.reset(); detector?.reset(); detector?.start(); },
  stopCamera() { cameraOpenSeq++; stopSettleWatch(); camera.stop(); },

  async startScan() {
    const op = state.mode;
    retryPreparation = false;
    meter = null;
    stopPace();
    watch = createCaptureWatch(preparation);
    watchingSettle = false;
    if (!state.guideOff) detector?.start();
    session?.dispose();
    scanOp = op;
    scanSent = false;
    session = createFaceSession({
      videoElement: video,
      csrfToken: account.csrf,
      cancelOnHide: false, // flow.js cancels before the upload, not after
      env: { getUserMedia: () => camera.handoff() },
      faceProbe,
      // Runs after the 'instruction' event and before frame 0. A glow capture shows its neutral
      // colour first, plus a once-per-browser note that the screen will change colour.
      onInstruction: (instruction) => {
        if (state.view !== 'capture') return;
        if (!glow.active) {
          if (!poseOfAction(instruction?.action)) return;
          dispatch({ type: 'GET_READY', show: true });
          return new Promise((resolve) => setTimeout(resolve, GET_READY_MS));
        }
        let wait = GLOW_LEAD_MS;
        if (!glowNoteSeen(storage)) {
          rememberGlowNote(storage);
          dispatch({ type: 'GLOW_NOTE', show: true });
          wait = GLOW_NOTE_MS;
        }
        return new Promise((resolve) => setTimeout(resolve, wait));
      },
      onEvent(e) {
        if (e.type === 'instruction') {
          preparation.requireFrontal(e.instruction?.action === 'HEAD_SEQUENCE');
          // On a single turn the engine's action picks the screen. HEAD_SEQUENCE maps to null
          // and uses the sentence cues below.
          const pose = poseOfAction(e.instruction?.action);
          if (pose) {
            watchInstruction(watch, TURN_SIGN[pose]);
            meter = watch.meter;
            dispatch({ type: 'SDK_INSTRUCTION', pose, settleMs: e.instruction.settleMs, target: e.instruction.target });
            if (state.view === 'capture') glow.show(e.instruction.glow);
          }
        } else if (e.type === 'capture-start') {
          glow.start(e.frame0Ts);
          debug?.note('capture-start');
          if (!state.guideOff && !watch.moving && !state.lenient) {
            watchCaptureStart(watch, performance.now());
            watchingSettle = true;
            settleWatch = setInterval(() => {
              const why = watchingSettle && watchingStill(watch) && preparation.disturbed(performance.now());
              if (why) restartPreparation(why);
            }, 100);
          }
          if (state.getReady) dispatch({ type: 'GET_READY', show: false });
        } else if (e.type === 'phase') {
          if (e.phase === 'landing') {
            glow.stop(); // last frame is in
            stopPace();
            const fresh = performance.now() - lastGuideTick <= PROBE_FRESH_MS;
            if (state.challenge && fresh && !state.lenient && hopelessTurn(meter, { guideOff: state.guideOff })) restartTurn();
          }
          if (e.phase === 'move' && state.challenge) { watchMove(watch); stopSettleWatch(); debug?.note('arrow'); } // movement is expected from here
          const turnStarts = e.phase === 'move' && state.challenge && state.phase !== 'move';
          dispatch({ type: 'SDK_PHASE', phase: e.phase });
          if (turnStarts && state.phase === 'move') { arrowCue(); startPace(); }
        } else if (e.type === 'action') {
          const pose = poseOf(e);
          if (pose === 'left' || pose === 'right') stopSettleWatch(); // the guide stays on for faceProbe
          if (pose) dispatch({ type: 'SDK_CUE', pose, text: e.text });
        } else if (e.type === 'frame') {
          dispatch({ type: 'SDK_FRAME', index: e.index, total: e.total });
        }
        else if (e.type === 'uploading') { scanSent = true; debug?.note('sent'); dispatch({ type: 'SDK_UPLOADING' }); }
        else if (e.type === 'camera' && e.state === 'stopped') dispatch({ type: 'CAMERA_STOPPED' });
      },
    });
    let result;
    try {
      result = await session[op](account.subjectId, { precheck: lastPrecheck && { ...lastPrecheck, restarts, restart: restartLog.slice(-3).join(',') || null } });
    } catch {
      result = { ok: false, code: 'BAD_RESPONSE', sent: scanSent, reply: null };
    }
    stopSettleWatch();
    stopPace();
    if (retryPreparation && !result.sent && !document.hidden && result.code === 'CANCELLED' && camera.live) {
      try {
        await camera.reattach(); // restore playback before showing and rearming the preview
        if (retryPreparation && !document.hidden && camera.live && state.view === 'capture') {
          retryPreparation = false;
          restartShownAt = performance.now();
          dispatch({ type: 'PREPARATION_RETRY', reason: restartLog.at(-1) });
          if (state.paused) reportPause();
          return;
        }
      } catch {
        result = { ok: false, code: 'CAMERA_UNAVAILABLE' };
      }
    }
    retryPreparation = false;
    camera.stop();
    dispatch({ type: 'RESULT', ...(await confirmed(decide(op, result))) });
    if (result.sent && state.outcome !== 'success') refreshExpiry(); // the scan counted as activity
  },

  cancelScan() { retryPreparation = false; stopSettleWatch(); stopPace(); session?.cancel('user-stop'); },

  async recheck() {
    // Same bytes and Idempotency-Key, so the server returns its saved decision (or
    // OPERATION_IN_PROGRESS) without running the scan again.
    const again = await session?.recheck().catch(() => null);
    dispatch({ type: 'RECHECKED', ...(await confirmed(decide(scanOp, again ?? { ok: false, sent: true, reply: null }))) });
    if (state.outcome !== 'success') refreshExpiry();
  },

  forgetScan() { session?.forget(); },
  playDemo,
  waitRetry() {
    const deadline = Date.now() + state.retryAfter * 1000;
    const timer = setInterval(() => {
      const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      if (state.view !== 'result' || !state.retryAfter) return clearInterval(timer);
      dispatch({ type: 'RETRY_TICK', seconds });
      if (!seconds) clearInterval(timer);
    }, 250);
  },
  goWorkspace() { session?.dispose(); location.assign(WORKSPACE); },
  goSignin() { location.assign(SIGN_IN); },
  goRegister() { location.assign(REGISTER); },
};

async function confirmed(r) {
  if (r.outcome !== 'success') return r;
  const status = await facePassed(account.csrf);
  if (status === 200) {
    showIdentity(account.email, true);
    return r;
  }
  return { ...r, outcome: status === 401 ? 'expired' : 'server' };
}

async function leave(button) {
  if (!button || ariaDisabled(button)) return;
  button.setAttribute('aria-disabled', 'true');
  clearExpiry();
  if (await signOut(account?.csrf)) return;
  button.removeAttribute('aria-disabled');
  refreshExpiry();
  button.textContent = 'Sign out didn’t finish. Try again';
  $('announcement').textContent = 'Sign out didn’t finish. Try again.';
}

// "Try left" and "Try right" jump to that side's turn and the demo continues from there.
[...$('pose-track').children].forEach((button, i) => {
  button.addEventListener('click', () => dispatch({ type: 'PREVIEW', pose: PRACTICE_SIDES[i], step: DEMO_TURN_STEP }));
});
// The help dialog reuses the demo's steps.
$('help-steps').replaceChildren(...DEMO_STEPS.map((s) => Object.assign(document.createElement('li'), { textContent: s.list })));
// The camera's ✕ is built once, so a tap can't land on a button that is being replaced.
$('stop').innerHTML = icon('close');
// During capture a mis-tap would throw away the whole sequence, so ✕ asks first. The question
// lives in the page because a native confirm() would freeze the capture's timers. Capture
// carries on underneath, and dispatch hides the question if the scan is sent meanwhile.
function showStopConfirm() {
  $('stop-confirm').hidden = false;
  $('stop-no').focus({ preventScroll: true });
}
function hideStopConfirm() {
  const box = $('stop-confirm');
  if (box.hidden) return;
  const hadFocus = box.contains(document.activeElement);
  box.hidden = true;
  if (hadFocus && !$('stop').hidden) $('stop').focus({ preventScroll: true });
}
$('stop').addEventListener('click', () => {
  if (state.view === 'capture') return showStopConfirm();
  dispatch({ type: 'STOP' });
});
$('stop-no').addEventListener('click', hideStopConfirm);
$('stop-yes').addEventListener('click', () => {
  hideStopConfirm();
  if (state.view === 'capture') dispatch({ type: 'STOP' });
});
$('stop-confirm').addEventListener('keydown', (e) => { if (e.key === 'Escape') hideStopConfirm(); });
$('motion').addEventListener('click', () => { guide.setPaused(!guide.paused); renderMotion(guide); playDemo(); });
$('help').addEventListener('click', () => $('help-dialog').showModal());
$('signout').addEventListener('click', () => leave($('signout')));
document.querySelectorAll('[data-close]').forEach((el) => {
  if (el.classList.contains('close')) el.innerHTML = icon('close');
  el.addEventListener('click', () => el.closest('dialog').close());
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { glow.stop(); dispatch({ type: 'HIDDEN' }); } else playDemo(); // the demo waits while hidden
});
// A page restored from the back/forward cache still has busy:'leaving', a dead guide and no
// camera. Show the loading screen and reload so load() reads the real session state.
window.addEventListener('pageshow', (e) => {
  if (!e.persisted) return dispatch({ type: 'RESUME' });
  const before = state;
  state = initial();
  paint(before);
  location.reload();
});
// Leaving the page: release everything. A scan already sent finishes on the server by itself.
window.addEventListener('pagehide', () => {
  retryPreparation = false; stopSettleWatch(); stopPace(); stopGuide(); stopDemo(); glow.stop(); clearExpiry();
  if (state.view === 'capture') session?.cancel('pagehide');
  if (state.view !== 'processing') session?.dispose();
  camera.stop();
  guide.destroy();
});

renderMotion(guide);
paint({});
effects.load();
