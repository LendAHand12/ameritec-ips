export const CAMERA_ERRORS = new Set(['denied', 'nocamera', 'cameralost']);

export function initial() {
  return {
    view: 'loading',      // loading | signin | unsupported | unavailable | intro | demo | ready | camera | capture | processing | result
    noFace: false,
    verifyOnly: false,
    signedIn: false,
    demoSeen: false,      // the automatic demo runs once per visit
    mode: null,           // 'enroll' | 'verify'
    name: null,
    replace: false,
    renewal: null,
    busy: null,           // 'consent' | 'camera' | 'scan' | 'recheck' | 'leaving'
    cameraLive: false,
    cameraError: null,    // 'denied' | 'nocamera' | 'cameralost'
    preparing: false,
    framing: null,        // framing.js line while the camera waits: find | one | closer | back | centre | hold | good
    guideOff: false,      // the face guide couldn't load or run, so the fixed oval is used
    guideLoading: false,  // camera on, guide not running yet
    notice: null,         // why the scan last restarted in place: 'moved' | 'unsteady' | 'away'
    restartStreak: 0,     // restarts in a row since the camera opened or a scan was sent
    paused: false,        // RESTART_CAP restarts in a row: wait for Try again instead of restarting
    lenient: false,       // sign-up, Try again after a pause: the next scan is not restarted by the page
    getReady: false,      // single turn: the side is named before recording starts (main.js GET_READY_MS)
    previewPose: 'left',  // demo: the side the clay head turns to ('left' | 'right')
    demoStep: 0,          // demo: index into cues.js DEMO_STEPS
    cue: null,            // { pose, text, count } from SDK events only
    frame: null,          // { index, total } from SDK events only
    challenge: null,      // single turn only: { pose, settleMs, target } from the SDK's instruction event
    phase: null,          // single turn only: 'hold' | 'move' from the SDK's phase events
    turn: null,           // single turn only: the meter's zone (framing.js turnStep)
    turnFill: 0,          // single turn only: 0-3 quarters towards the asked turn (zone 'more')
    turnFar: false,
    paceCount: 0,
    paceFaster: false,
    paceDone: false,
    glowNote: false,      // glow capture: the one-time colour note is showing
    outcome: null,
    scores: null,         // numbers the server sent with its decision, shown on the result
    recording: null,
    requestId: null,
    retryAfter: null,     // seconds the server asked us to wait before trying again (busy)
    rechecked: false,     // this result came from a recheck
  };
}

const same = (state) => ({ state, effect: null });
const to = (state, patch, effect = null) => ({ state: { ...state, ...patch }, effect });
// Everything one capture showed. Cleared whenever a capture starts or ends.
const FRESH = { cue: null, frame: null, challenge: null, phase: null, turn: null, turnFill: 0, turnFar: false, paceCount: 0, paceFaster: false, paceDone: false, glowNote: false, getReady: false };
const TOO_FAR = Object.freeze({ hint: 'turn_smaller', reason: 'tracking' });
// framing.js turnStep's zones. They only pick the advice line.
const TURN_ZONES = new Set(['more', 'hold', 'held', 'far', 'wrong', 'lost', 'one']);
const SIDES = new Set(['left', 'right']);
const DEMO_START = { view: 'demo', demoSeen: true, demoStep: 0, previewPose: 'left' };
// The line shown after an automatic restart, by main.js's reason for it.
const NOTICE_OF = { stillness: 'unsteady', angle: 'unsteady', moved: 'moved', lost: 'away', hopeless: 'further' };
// After this many restarts in a row the page stops and waits for Try again. Nothing is sent,
// so a person who can't settle doesn't use up attempts on the server.
export const RESTART_CAP = 3;

function result(state, e) {
  if (e.outcome === 'notenrolled' && state.verifyOnly) {
    return to(state, { view: 'signin', registration: true, noFace: true, busy: null, cameraLive: false, cameraError: null, ...FRESH, outcome: null });
  }
  if (CAMERA_ERRORS.has(e.outcome)) {
    return to(state, { view: 'ready', busy: null, cameraLive: false, cameraError: e.outcome, ...FRESH });
  }
  const retryAfter = Number.isInteger(e.retryAfter) && e.retryAfter > 0 ? e.retryAfter : null;
  return to(state, {
    view: 'result', busy: null, cameraLive: false, ...FRESH,
    outcome: e.outcome, scores: e.scores ?? (e.faceLost && state.turnFar ? TOO_FAR : null), recording: e.recording ?? null, requestId: e.requestId ?? null, retryAfter,
    rechecked: e.type === 'RECHECKED',
  }, retryAfter ? 'waitRetry' : null);
}

export function step(state, e) {
  // Handled in every view.
  if (e.type === 'CAMERA_STOPPED') return to(state, { cameraLive: false });
  // Coming back from Keycloak or another page, the browser may restore this page with
  // 'leaving' still set, which keeps every button disabled.
  if (e.type === 'RESUME') return state.busy === 'leaving' ? to(state, { busy: null }) : same(state);
  if (e.type === 'GUIDE_OFF') return state.guideOff ? same(state) : to(state, { guideOff: true, guideLoading: false, preparing: false });
  if (e.type === 'SESSION_EXPIRED' && !['capture', 'processing'].includes(state.view)) {
    // A timeout warning mustn't replace a confirmed pass or a sent scan still being decided.
    if (state.view === 'result' && ['success', 'uncertain', 'pending'].includes(state.outcome)) return same(state);
    const r = result(state, { outcome: e.early ? 'expiring' : 'expired' });
    return state.cameraLive || state.busy === 'camera' ? { state: r.state, effect: 'stopCamera' } : r;
  }

  switch (state.view) {
    case 'loading':
      if (e.type === 'LOADED') {
        return to(state, {
          view: e.mode === 'enroll' ? 'intro' : 'ready', mode: e.mode, name: e.name ?? null,
          replace: e.replace === true, renewal: e.renewal ?? null, verifyOnly: e.verifyOnly === true,
        });
      }
      if (e.type === 'SIGNED_OUT') return to(state, { view: 'signin', registration: e.registration === true });
      if (e.type === 'NO_FACE') return to(state, { view: 'signin', registration: true, noFace: true });
      if (e.type === 'UNSUPPORTED') return to(state, { view: 'unsupported', signedIn: e.signedIn === true });
      if (e.type === 'LOAD_FAILED') return to(state, { view: 'unavailable' });
      return same(state);

    case 'signin':
      if (e.type === 'REGISTER' && state.registration && !state.busy) return to(state, { busy: 'leaving' }, 'goRegister');
      if (e.type === 'PRIMARY' && !state.busy) return to(state, { busy: 'leaving' }, 'goSignin');
      return same(state);

    case 'unavailable':
      if (e.type === 'PRIMARY') return to(initial(), {}, 'load');
      return same(state);

    case 'intro':
      if (e.type === 'PRIMARY' && !state.busy) return to(state, { busy: 'consent' }, 'grantConsent');
      if (e.type === 'CONSENT_OK') return state.demoSeen ? to(state, { view: 'ready', busy: null }) : to(state, { ...DEMO_START, busy: null }, 'playDemo');
      if (e.type === 'CONSENT_FAILED') return result(state, e);
      return same(state);

    case 'demo': // the camera stays off here and on the way out
      // Practice buttons jump to the turn step, since the hold before it was just shown.
      if (e.type === 'PREVIEW' && SIDES.has(e.pose)) return to(state, { previewPose: e.pose, demoStep: Number.isInteger(e.step) ? e.step : state.demoStep }, 'playDemo');
      if (e.type === 'DEMO_STEP' && Number.isInteger(e.step) && e.step >= 0 && SIDES.has(e.side)) return to(state, { demoStep: e.step, previewPose: e.side }, 'playDemo');
      if (e.type === 'PRIMARY' || e.type === 'SKIP') return to(state, { view: 'ready' });
      return same(state);

    case 'ready':
      if ((e.type === 'STOP' || e.type === 'HIDDEN') && state.busy === 'camera') return to(state, { busy: null, preparing: false, cameraLive: false }, 'stopCamera');
      if (e.type === 'DEMO' && !state.busy) return to(state, DEMO_START, 'playDemo');
      if (e.type === 'PRIMARY' && !state.busy) return to(state, { busy: 'camera', cameraError: null }, 'openCamera');
      if (e.type === 'CAMERA_OK') return to(state, { view: 'camera', busy: null, cameraLive: true, cameraError: null, framing: 'find', guideLoading: !state.guideOff, notice: null, restartStreak: 0, paused: false, lenient: false }, 'startGuide');
      if (e.type === 'CAMERA_FAILED') return to(state, { busy: null, cameraLive: false, cameraError: e.error });
      return same(state);

    case 'camera':
      if (e.type === 'GUIDE') {
        // "You moved" stays while the face is well placed. A real problem replaces it.
        const notice = ['hold', 'good'].includes(e.line) ? state.notice : null;
        // Once every pre-check passes, preparation arms itself. The ring fills while the face
        // stays still, then PREPARED starts the scan.
        if (e.line === 'good' && !state.preparing && !state.paused && !state.busy && state.cameraLive && !state.guideOff) {
          return to(state, { framing: e.line, guideLoading: false, notice, preparing: true }, 'prepare');
        }
        return e.line === state.framing && !state.guideLoading && notice === state.notice ? same(state) : to(state, { framing: e.line, guideLoading: false, notice });
      }
      if (e.type === 'PRIMARY' && !state.busy && state.cameraLive && !state.preparing) {
        // Without the guide the page can't measure stillness, so Start begins the scan.
        // The server's settle window still judges the capture.
        if (state.guideOff) return to(state, { view: 'capture', busy: 'scan', paused: false, ...FRESH }, 'startScan');
        // With the guide this is Try again after a pause, which starts a fresh run of restarts. On
        // sign-up the page then stops restarting and lets the engine judge the hold: a refused
        // sign-up scan is not a counted attempt, and the person is not stuck in a loop. Sign-in keeps
        // the page's restarts, because there a refused scan counts toward the lockout.
        return to(state, { preparing: true, paused: false, restartStreak: 0, notice: null, lenient: state.lenient || (state.paused && state.mode === 'enroll') }, 'prepare');
      }
      if (e.type === 'PREPARED' && state.preparing && state.cameraLive && !state.guideOff) {
        return to(state, { view: 'capture', preparing: false, busy: 'scan', ...FRESH, notice: null }, 'startScan');
      }
      if (e.type === 'CAMERA_ENDED') return to(state, { view: 'ready', cameraLive: false, cameraError: 'cameralost' });
      if (e.type === 'STOP' || e.type === 'HIDDEN') return to(state, { view: 'ready', cameraLive: false, preparing: false }, 'stopCamera');
      return same(state);

    case 'capture':
      if (e.type === 'PREPARATION_RETRY') {
        // The person moved before the first turn. Keep the stage and camera, say so, and let the
        // guide arm a fresh preparation. main.js only sends this when nothing was uploaded.
        if (state.guideOff) return to(state, { view: 'camera', cameraLive: true, busy: null, preparing: false, ...FRESH });
        const restartStreak = state.restartStreak + 1;
        const paused = restartStreak >= RESTART_CAP;
        return to(state, {
          view: 'camera', cameraLive: true, busy: null, preparing: !paused, paused, restartStreak,
          notice: NOTICE_OF[e.reason] ?? 'moved', ...FRESH,
        }, 'restartScan');
      }
      if (e.type === 'SDK_CUE') {
        const count = state.cue && state.cue.pose === e.pose ? state.cue.count : (state.cue?.count ?? 0) + 1;
        return to(state, { cue: { pose: e.pose, text: e.text, count } });
      }
      if (e.type === 'SDK_FRAME') return to(state, { frame: { index: e.index, total: e.total } });
      if (e.type === 'GLOW_NOTE') return !!e.show === state.glowNote ? same(state) : to(state, { glowNote: !!e.show });
      if (e.type === 'GET_READY') return !!e.show === state.getReady ? same(state) : to(state, { getReady: !!e.show });
      // On a single turn the engine's action picks the screen, and only the SDK's phase events
      // move it from hold to turn. The meter just picks the advice line.
      if (e.type === 'SDK_INSTRUCTION') {
        const target = Number.isFinite(e.target) && e.target > 0 ? e.target : null;
        return to(state, { challenge: { pose: e.pose, settleMs: e.settleMs, target }, phase: 'hold', turn: null, turnFill: 0 });
      }
      if (e.type === 'SDK_PHASE' && state.challenge && (e.phase === 'hold' || e.phase === 'move')) {
        return e.phase === state.phase ? same(state) : to(state, { phase: e.phase });
      }
      if (e.type === 'TURN_SAMPLE' && state.challenge && state.phase === 'move' && TURN_ZONES.has(e.zone)) {
        // Quarters, so ~15 samples a second only repaint when the meter moves.
        const turnFill = e.zone === 'more' && Number.isInteger(e.fill) ? Math.max(0, Math.min(3, e.fill)) : 0;
        const turnFar = state.turnFar || e.zone === 'far';
        return e.zone === state.turn && turnFill === state.turnFill ? same(state) : to(state, { turn: e.zone, turnFill, turnFar });
      }
      if (e.type === 'PACE' && state.challenge && state.phase === 'move') {
        const pace = { paceCount: Math.max(0, Math.min(3, e.count | 0)), paceFaster: e.faster === true, paceDone: e.done === true };
        return pace.paceCount === state.paceCount && pace.paceFaster === state.paceFaster && pace.paceDone === state.paceDone ? same(state) : to(state, pace);
      }
      if (e.type === 'SDK_UPLOADING') return to(state, { view: 'processing', restartStreak: 0, lenient: false });
      if (e.type === 'STOP' || e.type === 'HIDDEN') return { state, effect: 'cancelScan' };
      if (e.type === 'RESULT') return result(state, e);
      return same(state); // PREVIEW and PRIMARY are ignored during capture

    case 'processing':
      // Sent. Only the server's answer moves on from here, so there's no cancel, resend or HIDDEN.
      if (e.type === 'RESULT') return result(state, e);
      return same(state);

    case 'result': {
      if (e.type === 'RECHECKED') return result(state, e);
      if (e.type === 'RETRY_TICK') return state.retryAfter && state.retryAfter !== e.seconds ? to(state, { retryAfter: e.seconds > 0 ? e.seconds : null }) : same(state);
      const stuck = state.rechecked && (state.outcome === 'uncertain' || state.outcome === 'pending');
      const fresh = () => to(state, { view: 'ready', outcome: null, cameraError: null, rechecked: false }, 'forgetScan');
      if (e.type === 'NEW_CHECK' && (stuck || state.outcome === 'pending') && !state.busy) return fresh();
      if (e.type === 'RECHECK' && stuck && !state.busy) return to(state, { busy: 'recheck' }, 'recheck');
      if (e.type !== 'PRIMARY' || state.busy || state.retryAfter) return same(state);
      const o = state.outcome;
      if (stuck) return fresh();
      if (o === 'success' && state.replace && state.mode === 'verify') return to(state, { view: 'intro', mode: 'enroll', outcome: null });
      if (o === 'success') return to(state, { busy: 'leaving' }, 'goWorkspace');
      if (o === 'expired' || o === 'expiring' || o === 'reauth' || o === 'changed') return to(state, { busy: 'leaving' }, 'goSignin');
      if (o === 'uncertain' || o === 'pending') return to(state, { busy: 'recheck' }, 'recheck');
      if (o === 'consent') return to(state, { view: 'intro', outcome: null });
      if (o === 'notenrolled') return to(state, { view: 'intro', mode: 'enroll', outcome: null });
      if (o === 'verifyfirst') return to(state, { view: 'ready', mode: 'verify', replace: true, outcome: null, cameraError: null }, 'forgetScan');
      if (o === 'closed' || o === 'inuse') return to(state, { busy: 'leaving' }, 'goWorkspace');
      return to(state, { view: 'ready', outcome: null, cameraError: null }, 'forgetScan');
    }

    default:
      return same(state);
  }
}
