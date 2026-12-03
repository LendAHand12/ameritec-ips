// Draws the page from flow state. All strings below are static. Nothing from the network goes
// into innerHTML except the server's Retry-After, and only as a number.
import { DEMO_STEPS, PRACTICE_SIDES, SETTLE_MS_MAX, TURN_HOLD_MS } from './cues.js';
import { GREEN_FROM, GREEN_TO, trackAt } from './framing.js';
import { GLOW_NOTE } from './glow.js';
import { LOCKED_COPY } from './outcome.js';

const $ = (id) => document.getElementById(id);
let shownScreen = null; // the screen last written into #screen (render)

const icons = {
  arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>', clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  camera: '<path d="M8 6 10 3h4l2 3h4v14H4V6z"/><circle cx="12" cy="13" r="4"/>',
  face: '<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M9 9v2m6-2v2m-6 4q3 3 6 0"/>',
  shield: '<path d="m12 3 8 3v5c0 5-8 10-8 10S4 16 4 11V6z"/><path d="m8 12 3 3 5-6"/>',
  light: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1"/>',
  close:'<path d="m6 6 12 12M6 18 18 6"/>',
  pause: '<path d="M9 5v14m6-14v14"/>', play: '<path d="m8 5 11 7-11 7z"/>',
};
export const icon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name] || icons.arrow}</svg>`;
// Busy or waiting buttons use aria-disabled rather than disabled so a re-render doesn't drop
// keyboard focus to <body>. main.js ignores their clicks.
const primary = (label, busy, waiting = false) => `<button class="primary" id="primary"${busy ? ' aria-disabled="true" aria-busy="true"' : waiting ? ' aria-disabled="true"' : ''}>${label}${icon('arrow')}</button>`;

// Screen-reader lines for a HEAD_SEQUENCE capture. The demo and the single turn use
// DEMO_STEPS and STAGE_CUE instead.
const CUE_SAY = {
  forward: 'Checking has started. Hold still and look straight.',
  left: 'Turn your head to your left. Then hold.',
  right: 'Turn your head to your right. Then hold.',
};

// The full-screen camera shows the face and a single bold line, so these stay short.
const STAGE_CUE = {
  framing: 'Place your face<br> in the oval.',
  loading: 'Loading the<br> face guide…',
  // The face guide's lines (framing.js). 'framing' above is for when the guide is off.
  find: 'Place your face<br> in the oval.',
  one: 'Only one face<br> in view.',
  closer: 'Move closer.',
  back: 'Move back<br> a little.',
  centre: 'Centre your face<br> in the oval.',
  // Pre-checks before the automatic start (framing.js precheck), one at a time.
  frontal: 'Face the camera.',
  light: 'Find more light<br> on your face.',
  steady: 'Keep your camera<br> steady.',
  hold: 'Hold still<br> and look straight.',
  good: 'Hold still.',
  // main.js restarted the scan in place before the arrow. One line per reason (flow.js notice).
  moved: 'Stay in the oval,<br> then wait for the arrow.',
  unsteady: 'Keep your head still<br> until the arrow.',
  away: 'Keep your face<br> in view.',
  further: 'Turn further next time,<br> into the green.',
  // Single turn, before recording starts (flow.js getReady): the side, and not to turn yet.
  readyleft: 'Get ready to turn<br> left.',
  readyright: 'Get ready to turn<br> right.',
  // Several restarts in a row (flow.js RESTART_CAP). Nothing was sent.
  paused: 'Camera at eye level.<br> Then tap Try again.',
  starting: 'Hold still.',
  tap: 'Tap Start<br> when you are ready.', // fallback without the face guide
  forward: 'Hold still.',
  left: 'Turn left.',
  right: 'Turn right.',
  // After sending, the picture is hidden and nothing more is asked of the person.
  checking: 'Done — you can relax,<br> we’re checking.',
  // LOOK_LEFT and LOOK_RIGHT. The direction is always spelled out.
  still: 'Look straight<br> and hold still.',
  turnleft: 'Gently turn left.<br> Stop in the green.',
  turnright: 'Gently turn right.<br> Stop in the green.',
  // Without the face guide there is no marker, so the green box isn't mentioned.
  plainleft: 'Gently turn<br> your head left.',
  plainright: 'Gently turn<br> your head right.',
};

// A line per turn meter zone (framing.js turnStep), split by side where the line names it.
// This is advice. The engine judges the turn from its own landmarks.
const TURN_LINE = {
  more: { left: 'Keep turning<br> left.', right: 'Keep turning<br> right.' },
  hold: 'Hold there.',
  held: '✓ Got it.<br> Stay there a moment.',
  far: 'Not so far —<br> ease back.',
  wrong: { left: 'Other way —<br> turn left.', right: 'Other way —<br> turn right.' },
  lost: 'Bring your face<br> back into view.',
  one: 'Only one face<br> in view.',
};
const turnLine = (zone, side) => { const l = TURN_LINE[zone]; return typeof l === 'string' ? l : l?.[side] ?? null; };

// Everything behind the full-screen camera. Inert while it is up, so focus stays on it.
const BEHIND = '.skip,.sidebar,.topbar,.page-heading,.experience-top,#screen,#steps,.under-card,.footer';

const CAMERA_NOTICE = {
  denied: 'Camera access is off. Open this site’s permissions in your browser and allow Camera, then try again. Also check your device’s camera permission for this browser. No check has started.',
  nocamera: 'We could not open a camera. Close other apps or tabs that may be using it, check that one is connected, then try again.',
  cameralost: 'The camera stopped before the check was sent. Nothing was submitted. Enable it again when you are ready.',
};

// [title, lead, button] per outcome.
const OUTCOMES = {
  quality: ['We need a clearer view.', 'Face the light, keep both eyes visible and stay in the frame. Nothing was saved from this attempt.', 'Try again'],
  // Kept generic because a verify no-match also arrives as LIVENESS_FAIL.
  liveness: ['We couldn’t verify you.', 'Please try again. Hold still at the start, then gently turn your head into the green.', 'Try again'],
  nomatch: ['No match this time.', 'This didn’t match the face saved to your account. Try again, or sign out if this isn’t your account.', 'Try again'],
  locked: LOCKED_COPY,
  busy: ['A short pause.<br><em>We’re busy.</em>', 'The service is busy right now. Please wait a moment before trying again.', 'Try again'],
  slow: ['That took<br><em>too long.</em>', 'The check did not finish in time, so this attempt does not count. Please try again.', 'Try again'],
  retry: ['That took<br><em>a little too long.</em>', 'The check timed out before it could be decided. Nothing was saved. Start a fresh one when you are ready.', 'Try again'],
  unusable: ['Let’s start<br><em>a new check.</em>', 'That check could not be used. Start a new one.', 'Start a new check'],
  server: ['Something went wrong<br><em>on our side.</em>', 'We could not get a clear answer from the service, so this attempt does not count. Please try again.', 'Try again'],
  offline: ['We couldn’t<br><em>reach the service.</em>', 'Check your connection. Nothing was sent, so nothing was saved.', 'Try again'],
  expired: ['Let’s get you<br><em>signed in again.</em>', 'Your sign-in timed out. Sign in again with your email to continue.', 'Sign in again'],
  expiring: ['Let’s get you<br><em>signed in again.</em>', 'Your sign-in is about to time out. Please sign in again before starting a check.', 'Sign in again'],
  reauth: ['One more<br><em>sign-in, please.</em>', 'For your security, saving a face needs a sign-in from the last few minutes. Sign in again, then start the face check again.', 'Sign in again'],
  changed: ['Let’s get you<br><em>signed in again.</em>', 'Your sign-in changed while this page was open, perhaps in another tab. Sign in again to continue. Nothing was saved.', 'Sign in again'],
  uncertain: ['Let’s check<br><em>where we left off.</em>', 'We haven’t received a confirmed result for your submitted check. It may have finished. Check it before starting a new one.', 'Check existing result'],
  // The server answered and did not confirm the check. Asking again would return the same answer.
  declined: ['This check<br><em>didn’t pass.</em>', 'The service finished your check but could not confirm it. Start a new check when you are ready.', 'Start a new check'],
  pending: ['Still<br><em>checking.</em>', 'Your check was received and is still being decided. No new check has started.', 'Check again'],
  cancelled: ['Stopped.<br><em>Take your time.</em>', 'Nothing was submitted. Start again whenever you are ready.', 'Start again'],
  consent: ['One thing<br><em>before we go on.</em>', 'We need your agreement to use a face template for your account before a check can run.', 'Review and agree'],
  notenrolled: ['Let’s set up<br><em>your face check.</em>', 'There is no saved face on your account yet, so there is nothing to compare with. Set it up first.', 'Set up now'],
  verifyfirst: ['First, a quick<br><em>face check.</em>', 'Your account already has a saved face. To replace it, confirm it’s you first, then save the new one within 10 minutes. Nothing was changed.', 'Check my face'],
  inuse: ['This face is<br><em>already in use.</em>', 'It is saved on another account, and each person can have only one. Nothing was saved. If you think this is a mistake, contact support.', 'Go to your account'],
  closed: ['Not available<br><em>right now.</em>', 'Face checks are not open for your account at the moment. Please try again later.', 'Go to your account'],
};

// 'uncertain' again after a recheck, so a new check is offered too.
const RECHECKED = { lead: 'We still couldn’t get a confirmed result for your submitted check. Start a new check, or check again.', button: 'Start a new check', again: 'Check again' };

const PENDING_NEW = 'Start over';

const EYE_LEVEL = 'Keep the camera at eye level.';

const UNSUPPORTED_APP = 'Opened this link inside another app, such as Instagram, Facebook or WhatsApp? Open this page in Safari or Chrome.';

const SUCCESS = {
  enroll: ['You’re all set.', 'Your face is saved to your account.', 'Go to your account'],
  verify: ['You’re verified.', 'Your face check is complete.', 'Go to your account'],
  replace: ['You’re verified.', 'Now save your new face.', 'Continue'],
};

const KEEP = 'We keep it for 90 days after your last face check, then ask you to scan again.';
const INTRO = {
  new: `We’ll save an encrypted face template to your account. It’s a set of numbers, not a photo. ${KEEP}`,
  expired: `Your saved face was not used for 90 days, so we need a new scan. It’s saved as an encrypted set of numbers, not a photo. ${KEEP}`,
  model_changed: `We’ve updated our face check, so we need a new scan. It’s saved as an encrypted set of numbers, not a photo. ${KEEP}`,
  replace: `Your new scan takes the place of the face saved to your account. It’s an encrypted set of numbers, not a photo. ${KEEP}`,
};

// The demo's title and lead. Its steps are cues.js DEMO_STEPS.
const DEMO = {
  title: 'One turn.',
  lead: 'Hold still, then gently turn the way the arrow shows, stop in the green and hold until the tick. Keep both eyes visible.',
};

// The server's capture hint (outcome.js reason) for a liveness or quality refusal, phrased as
// an instruction rather than a verdict on the person. The hint doesn't name the check that
// refused, so the page doesn't either.
const REASON_LINE = {
  // turn_further: no still hold followed by a large enough, held turn.
  turn: 'We didn’t see a clear, held turn. Hold still until the arrow shows, then gently turn into the green and keep still until the tick.',
  // turn_smaller: the face could not be followed through the turn.
  tracking: 'That turn went too far. Stop in the green, and keep both eyes on the screen.',
  steady: 'The picture wasn’t steady enough. Rest your device, keep still, then try again.',
  light: 'We couldn’t see your face clearly. Find even light in front of you and face the camera directly.',
  frame: 'We lost your face. Keep your whole face inside the oval the whole time.',
  oneface: 'Only one face should be in view. Make sure nobody else is in the picture, then try again.',
  camera: 'This check needs your device’s own camera. Turn off any virtual camera or phone-as-webcam app, choose the built-in camera, then try again.',
};

// Pinned by tests/apps/copy.test.mjs so the participant wording only changes on purpose.
export const COPY = Object.freeze({ OUTCOMES, CAMERA_NOTICE, STAGE_CUE, TURN_LINE, SUCCESS, DEMO, REASON_LINE, RECHECKED, INTRO, PENDING_NEW, UNSUPPORTED_APP, EYE_LEVEL });

// The server decided against these; every other non-success outcome means no decision was made.
const REFUSED = ['quality', 'liveness', 'nomatch', 'declined'];

// Spoken progress through the capture's frames: at the start, halfway and the end only,
// so a screen reader is not told about every frame.
export function progressSay(frame) {
  if (!frame || !(frame.index > 0) || !(frame.total > 0)) return '';
  if (frame.index >= frame.total) return 'All pictures taken.';
  if (frame.index >= Math.ceil(frame.total / 2)) return 'Halfway there.';
  return 'Taking pictures.';
}

export function waitLine(seconds) {
  const s = Math.max(0, Math.ceil(+seconds) || 0);
  if (s >= 120) return `Try again in about ${Math.ceil(s / 60)} minutes.`;
  return `Try again in ${s} ${s === 1 ? 'second' : 'seconds'}.`;
}
const waitSaid = (seconds) => (+seconds >= 120 ? waitLine(seconds) : 'Please wait a moment before trying again.');

// The capture stage's line and sub-line, from flow state only. The SDK's cue picks the line
// and its frame events drive the count. `html` holds the meter's TURN_LINE advice, else null.
export function stageText(state, reducedMotion = false) {
  if (state.view !== 'capture') return { line: state.view === 'processing' ? 'checking' : null, sub: '', html: null };
  if (state.challenge) return singleTurnText(state, reducedMotion);
  return { line: state.cue?.pose ?? 'starting', sub: reducedMotion ? 'Check in progress' : '', html: null };
}

// The server's direction stays the headline until the meter has something to add. The meter
// is debounced (framing.js ZONE_TICKS) so a noisy estimate can't make the line flicker, and
// its advice keeps the asked side ("Other way" still names it).
function singleTurnText(state, reducedMotion) {
  const sub = reducedMotion ? 'Check in progress' : '';
  const side = state.challenge.pose;
  if (state.getReady) return { line: 'ready' + side, sub: sub || 'Hold still until the arrow.', html: null };
  // The hold keeps naming the side, so nobody has to guess it when the arrow comes.
  if (state.phase !== 'move') return { line: 'still', sub: state.glowNote ? GLOW_NOTE : sub || `Then gently turn ${side}, into the green.`, html: null };
  if (state.guideOff) return state.paceDone ? { line: 'turn-hold', sub, html: TURN_LINE.hold } : { line: 'plain' + side, sub, html: null };
  // Until the meter shows progress, show the instruction itself.
  const ask = 'turn' + side;
  const started = state.turn && !(state.turn === 'more' && !state.turnFill);
  const advice = started ? turnLine(state.turn, side) : null;
  return { line: advice ? 'turn-' + state.turn : ask, sub, html: advice };
}

export function render(state, { guide, focus }) {
  const v = state.view, capture = v === 'capture', processing = v === 'processing', result = v === 'result';
  const success = result && state.outcome === 'success';
  const refused = result && REFUSED.includes(state.outcome);
  const verdict = success ? (state.mode === 'enroll' ? 'Face saved' : 'Verified')
    : refused ? (state.mode === 'enroll' ? 'Not saved' : 'Not verified') : result ? 'No result' : '';
  const busy = !!state.busy;
  let eyebrow = '', title = '', lead = '', body = '', action = '', note = '';

  if (v === 'loading') {
    eyebrow = 'Your account'; title = 'One<br><em>moment.</em>';
  } else if (v === 'signin' && state.noFace) {
    eyebrow = 'Face check'; title = 'No face saved<br><em>for this email.</em>';
    lead = 'Check the email and try again. New here? Create an account, which saves your face as its last step. If your saved face ran out, ask the Ameritec team to reset your account.';
    const off = busy ? ' aria-disabled="true"' : '';
    action = primary('Use another email', busy) + `<button class="account-create" id="register"${off}>Create account</button>`;
  } else if (v === 'signin') {
    eyebrow = 'Face check'; title = 'Welcome to Ameritec IPS.';
    lead = state.registration
      ? 'New here? Create an account with your email. Been here before? Sign in with your email, then a quick face check confirms it’s you.'
      : 'Sign in with your email, then a quick face check confirms it’s you.';
    const off = busy ? ' aria-disabled="true"' : '';
    action = state.registration
      ? primary('Sign in', busy) + `<button class="account-create" id="register"${off}>Create account</button>`
      : primary('Sign in', busy);
  } else if (v === 'unsupported') {
    eyebrow = 'Your browser'; title = 'This browser<br><em>can’t run the check.</em>';
    lead = 'A face check needs a camera and a current browser on a secure connection. Try the latest Chrome, Safari, Edge or Firefox on a phone or laptop with a camera.';
    body = `<p class="notice">${UNSUPPORTED_APP}</p>`;
    if (state.signedIn) action = `<button class="account-create" id="result-signout"${busy ? ' aria-disabled="true"' : ''}>Sign out</button>`;
  } else if (v === 'unavailable') {
    eyebrow = 'Your account'; title = 'We couldn’t<br><em>load your account.</em>'; lead = 'Check your connection and try again. Nothing has started.';
    action = primary('Try again', busy);
  } else if (v === 'intro') {
    eyebrow = state.replace ? 'Replace your face' : 'Your agreement';
    title = state.replace ? 'Replace your<br><em>saved face?</em>' : 'Before we start.';
    lead = INTRO[state.replace ? 'replace' : state.renewal] ?? INTRO.new;
    body = '<p class="privacy-line">By continuing, you agree to save this template and use it for your face checks. You can delete it any time from your account page.</p><button class="privacy-link" id="privacy">Privacy details</button>';
    action = primary(state.replace ? 'Agree & replace' : 'Agree & continue', busy); note = 'Your camera stays off until you enable it.';
  } else if (v === 'demo') {
    eyebrow = 'How it works'; title = DEMO.title; lead = DEMO.lead;
    body = `<ol class="demo-steps">${DEMO_STEPS.map((s) => `<li>${s.list}</li>`).join('')}</ol>`;
    action = primary('Continue', busy) + '<button class="privacy-link" id="skip">Skip</button>';
    note = 'Practice only. Your camera is off.';
  } else if (v === 'ready') {
    eyebrow = 'Before you begin';
    title = 'Ready for your face check?';
    lead = 'The check starts automatically when your face is in the oval.';
    if (state.replace && state.mode === 'verify') lead = 'First, confirm it’s you. Then you can save your new face. ' + lead;
    body = (state.cameraError ? `<p class="notice" role="alert">${CAMERA_NOTICE[state.cameraError]}</p>` : '')
      + `<ul class="briefing"><li>${icon('light')}Face the light</li><li>${icon('camera')}Keep your device steady, at eye level</li></ul>`
      + '<button class="privacy-link" id="demo">Watch the demo</button><button class="privacy-link" id="privacy">Privacy details</button>';
    action = primary(state.busy === 'camera' ? 'Opening camera…' : state.cameraError ? 'Try camera again' : 'Enable camera', busy);
    if (state.busy === 'camera') action += '<button class="privacy-link" id="cancel-camera">Cancel</button>';
    note = state.busy === 'camera' ? 'Allow camera access in your browser, or cancel.' : 'You can stop before submission.';
  } else if (success) {
    eyebrow = 'Complete';
    const [t, l, label] = SUCCESS[state.mode === 'enroll' ? 'enroll' : state.replace ? 'replace' : 'verify'];
    title = t; lead = l;
    if (['saved', 'failed', 'pending'].includes(state.recording)) body = `<div class="result-detail"><strong>Recording</strong>${{ saved: 'Saved separately, as you chose.', failed: 'Not saved. This does not affect your face check.', pending: 'Still being saved.' }[state.recording]}</div>`;
    action = primary(label, busy);
  } else if (result) {
    const [t, l, label] = OUTCOMES[state.outcome] ?? OUTCOMES.server;
    eyebrow = refused ? verdict : 'Face check';
    title = t;
    const againUnknown = ['uncertain', 'pending'].includes(state.outcome) && state.rechecked;
    lead = (['liveness', 'quality'].includes(state.outcome) && REASON_LINE[state.scores?.reason]) || (againUnknown ? RECHECKED.lead : l);
    if (state.retryAfter) body += `<p class="notice">${waitLine(state.retryAfter)}</p>`;
    action = primary(againUnknown ? RECHECKED.button : label, busy, !!state.retryAfter); // inactive until the Retry-After countdown ends
    const off = busy ? ' aria-disabled="true"' : '';
    if (againUnknown) action += `<button class="privacy-link" id="recheck"${off}>${RECHECKED.again}</button>`;
    else if (state.outcome === 'pending') action += `<button class="privacy-link" id="new-check"${off}>${PENDING_NEW}</button>`;
    if (state.outcome === 'nomatch') action += `<button class="account-create" id="result-signout"${off}>Sign out</button>`;
    if (state.busy === 'recheck') body += '<p class="notice" role="status">Checking your existing result. No new check has started.</p>';
    note = '';
  }

  // Without an account there is no visual panel, step strip, clock or "linked to" line.
  const noAccount = ['loading', 'signin', 'unsupported', 'unavailable'].includes(v);
  document.body.dataset.view = v;
  $('visual').parentElement.hidden = noAccount;
  $('steps').hidden = noAccount && v !== 'loading';
  $('time-note').hidden = noAccount;
  $('linked-note').hidden = noAccount;
  $('experience-body').classList.toggle('solo', noAccount);
  $('experience-body').classList.toggle('demo-mode', v === 'demo');
  $('page-title').textContent = state.mode === 'enroll' ? 'Set up your face check' : state.mode === 'verify' ? 'Confirm it’s you' : 'Face check';
  if (v === 'signin' && !state.noFace) $('account-line').textContent = 'Not signed in';
  else if (v === 'unavailable') $('account-line').textContent = 'Couldn’t check';

  // With the camera on, the full-screen camera (drawn below) takes over.
  const stage = v === 'camera' || capture || processing;
  const screen = stage ? '' : `<div class="screen-enter"><div class="eyebrow${success ? ' pass' : ''}">${eyebrow}</div><h2 tabindex="-1">${title}</h2><p class="lead">${lead}</p>${body}</div><div class="action-group">${action}${note ? `<p class="action-note">${note}</p>` : ''}</div>`;
  // Rebuilt only when its words change, so an unchanged screen keeps its entrance animation,
  // focus and buttons. The loading screen in index.html counts as already shown.
  const key = screen + '|' + (result ? state.requestId ?? '' : '');
  if (shownScreen === null && v === 'loading' && $('screen').innerHTML === screen) shownScreen = key;
  if (key !== shownScreen) {
    $('screen').innerHTML = screen;
    shownScreen = key;
    if (result && state.requestId) {
      const ref = document.createElement('p'); ref.className = 'action-note'; ref.textContent = 'Reference ' + state.requestId;
      $('screen').querySelector('.action-group').append(ref);
    }
  }
  // The demo's current step, marked in its list without rebuilding the screen.
  $('screen').querySelectorAll('.demo-steps li').forEach((li, i) => {
    const on = v === 'demo' && i === state.demoStep;
    li.classList.toggle('current', on);
    if (on) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
  });

  const failedEarly = result && ['busy', 'expired', 'expiring', 'reauth', 'changed', 'closed', 'consent', 'notenrolled', 'verifyfirst'].includes(state.outcome);
  const progress = failedEarly ? 0 : capture || processing || (result && state.outcome === 'cancelled') ? 1 : result ? 2 : 0;
  $('steps').innerHTML = [['Prepare', 'Your camera & choices'], ['Face check', 'Follow the guide'], ['Result', 'Your next step']]
    .map(([label, desc], i) => `<li class="${i === progress ? 'current' : i < progress ? 'done' : ''}" ${i === progress ? 'aria-current="step"' : ''}><span class="step-number">${i < progress ? '✓' : `0${i + 1}`}</span><span>${label}<small>${desc}</small></span></li>`).join('');

  // The card's panel shows the framing diagram, or the head during the demo, when main.js
  // turns it in step with the captions.
  const demo = v === 'demo';
  const single = capture && !!state.challenge;
  const step = demo ? DEMO_STEPS[state.demoStep] ?? DEMO_STEPS[0] : null;
  const pose = single ? (state.phase === 'move' ? state.challenge.pose : 'forward') : capture ? state.cue?.pose ?? 'forward' : 'forward';
  if (!demo) guide.setPose(pose);
  // A tick only for a server-confirmed pass, a cross for a server refusal.
  const marked = success || refused;
  $('visual').classList.toggle('preparation-mode', !demo && !stage && !marked);
  $('visual').classList.toggle('success', marked);
  $('visual').classList.toggle('refused', refused);
  $('completion-mark').hidden = !marked;
  $('completion-mark').querySelector('path').setAttribute('d', refused ? 'm15 15 18 18m0-18-18 18' : 'm12 25 8 8 17-18');
  $('experience-body').classList.toggle('visual-first', demo || marked);
  $('visual-label').textContent = demo ? 'MOVEMENT DEMO' : result ? 'RESULT' : 'BEFORE YOU BEGIN';
  $('visual-state').parentElement.hidden = result;
  $('time-note').innerHTML = icon('clock') + (result ? 'Result' : 'Under 20 sec capture');
  $('visual-cue').textContent = demo ? step.say(state.previewPose) : result ? '' : 'A little space. A clear view.';
  $('visual-note').textContent = demo ? `Step ${state.demoStep + 1} of ${DEMO_STEPS.length}. The check picks left or right each time.` : result ? '' : 'Sit comfortably, with light in front of you.';
  $('pose-track').hidden = !demo;
  [...$('pose-track').children].forEach((el, i) => {
    const active = demo && PRACTICE_SIDES[i] === state.previewPose;
    el.classList.toggle('active', active);
    el.setAttribute('aria-pressed', String(active));
  });
  $('motion').hidden = !demo || !guide.available;

  // Full-screen camera.
  $('visual').classList.toggle('stage', stage);
  // Once sent, the picture goes so "you can relax" holds on screen too. The SDK stops its copy
  // of the camera when the reply arrives, and main.js stops the page's after the result.
  $('preview').hidden = !(stage && !processing && state.cameraLive);
  $('stage-ui').hidden = !stage;
  $('stage-ui').classList.toggle('checking', processing);
  const guided = v === 'camera' && !state.guideOff;
  const placed = !guided || state.framing === 'good';
  $('stage-ui').classList.toggle('placed', guided && placed);
  const loading = guided && state.guideLoading;
  const preparing = v === 'camera' && state.preparing;
  const waitingLine = loading ? 'loading' : state.paused ? 'paused' : STAGE_CUE[state.notice] ? state.notice : preparing && placed ? 'starting' : guided ? state.framing ?? 'find' : v === 'camera' && state.cameraLive ? 'tap' : 'framing';
  const text = stageText(state, guide.reducedMotion);
  // Before the check starts the page says where to hold the camera: a face seen from below is
  // hard to follow.
  const placing = v === 'camera' && !loading ? EYE_LEVEL : '';
  const under = text.sub || placing;
  $('stage-cue').innerHTML = (text.html ?? STAGE_CUE[text.line ?? waitingLine]) + (under ? `<small>${under}</small>` : '');
  // One ring segment per SDK frame.
  $('stage-ring').setAttribute('pathLength', state.frame?.total ?? 12);
  $('stage-ring').setAttribute('stroke-dasharray', state.frame ? Array(state.frame.index).fill('.82 .18').join(' ') + ' 0 ' + state.frame.total : '0 12');
  $('visual').classList.toggle('capture', capture);
  $('stage-ui').classList.toggle('preparing', preparing);
  $('stage-ui').classList.toggle('settling', capture && (single ? state.phase !== 'move' && !state.getReady : state.cue?.pose === 'forward'));
  $('stage-ui').classList.toggle('wrongway', single && state.phase === 'move' && state.turn === 'wrong');
  // The hold bar lasts as long as the engine's hold (settle_ms).
  $('stage-ui').style.setProperty('--settle-ms', `${single && Number.isFinite(state.challenge.settleMs) ? +state.challenge.settleMs : SETTLE_MS_MAX}ms`);
  // The arrow ("Wait for the arrow") shows on the asked side from the moment the turn is asked
  // until it is held. For HEAD_SEQUENCE it shows while the sentence asks for a turn.
  const side = single ? state.challenge.pose : state.cue?.pose;
  const turning = capture && (single ? state.phase === 'move' : side === 'left' || side === 'right');
  $('stage-arrow').toggleAttribute('hidden', !turning || state.turn === 'held');
  $('stage-arrow').classList.toggle('right', turning && side === 'right');
  // The single-turn meter shows progress towards the asked side, then the hold filling over
  // TURN_HOLD_MS. It's decorative since the line says the same in words.
  const metered = single && state.phase === 'move';
  const track = $('turn-track');
  track.hidden = !metered || state.guideOff; // no marker without the face guide, so no bar
  track.dataset.zone = metered ? state.turn ?? 'more' : '';
  track.classList.toggle('left', metered && side === 'left');
  track.classList.toggle('guided', metered && !state.guideOff);
  if (!metered) renderTrackHead(null);
  track.style.setProperty('--zone-from', `${trackAt(GREEN_FROM) * 100}%`);
  track.style.setProperty('--zone-to', `${trackAt(GREEN_TO) * 100}%`);
  $('stage-ui').style.setProperty('--hold-ms', `${TURN_HOLD_MS}ms`);
  // With the face guide the check starts itself. Start is the fallback when the guide can't run.
  $('stage-actions').innerHTML = v === 'camera' && !state.preparing
    ? (guided && state.paused ? primary('Try again', busy) : guided ? '<p class="stage-note">Starts automatically when you’re ready</p>' : primary('Start', busy)) : '';
  $('stop').hidden = processing;
  $('stop').setAttribute('aria-label', capture ? 'Stop face check' : 'Close camera');
  document.body.classList.toggle('stage-on', stage);
  document.querySelectorAll(BEHIND).forEach((el) => { el.inert = stage; });

  const spoken = (html) => html.replaceAll('<br>', '');
  const framesSaid = capture ? progressSay(state.frame) : '';
  const cueSaid = single ? spoken(text.html ?? STAGE_CUE[text.line]) + (state.glowNote ? ' ' + GLOW_NOTE : '')
    : capture ? (state.cue ? CUE_SAY[state.cue.pose] : '') : '';
  const said = capture ? [cueSaid, framesSaid].filter(Boolean).join(' ') : processing ? 'Done. You can relax, we’re checking your result.'
    : v === 'camera' ? spoken(STAGE_CUE[waitingLine]) + (placing ? ' ' + placing : '')
    : result ? verdict + '.' + (state.retryAfter ? ' ' + waitSaid(state.retryAfter) : '') : state.busy === 'camera' ? 'Opening camera. Allow access in your browser’s prompt, or choose Cancel.' : '';
  // Some screen readers repeat the same words if they're written again.
  if ($('announcement').textContent !== said) $('announcement').textContent = said;
  if (focus) (stage ? $('stage-cue') : $('screen').querySelector('h2')).focus({ preventScroll: stage });
}

export function renderTrackHead(delta) {
  $('turn-track')?.style.setProperty('--head', String(trackAt(delta)));
}

export function renderMotion(guide) {
  const b = $('motion');
  b.innerHTML = icon(guide.paused ? 'play' : 'pause');
  const label = guide.reducedMotion ? 'Reduced motion enabled' : guide.paused ? 'Play illustration' : 'Pause illustration';
  b.disabled = guide.reducedMotion || !guide.available;
  b.setAttribute('aria-label', label); b.title = label;
}
