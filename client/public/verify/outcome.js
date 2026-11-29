// Turns what the server said into one page outcome.
//
// Neither HTTP 200 nor the SDK's `ok` is enough for success on its own. A reply that
// contradicts itself is shown as a server problem. A well-formed 200 that doesn't
// authenticate is 'declined', because asking again would return the same decision.

import { replyVerdict } from '/sdk/index.js';
import { knownHint } from '../shared/messages.js';

const isRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const MAX_LOCK_S = 3600;

/**
 * @param {'enroll'|'verify'} op
 * @param {{status:number, body:unknown, retryAfterMs?:number|null}|null} reply  the raw reply, or null if none arrived
 * @returns {{outcome:string, recording:string|null, requestId:string|null, scores:object|null}}
 *   `scores` is `{ hint, reason }` advice for a refused scan. The server sends no numbers.
 */
export function classifyReply(op, reply) {
  if (!reply) return out('uncertain');
  const { status, body } = reply;
  const b = isRecord(body) ? body : {};
  const requestId = typeof b.request_id === 'string' ? b.request_id : null;

  if (status !== 200) {
    const r = out(errorOutcome(b.error, status), null, requestId, advice(b.hint));
    // Seconds from the 429/503 Retry-After header, which the SDK caps.
    if (reply.retryAfterMs) r.retryAfter = Math.ceil(reply.retryAfterMs / 1000);
    if (r.outcome === 'locked' && Number.isInteger(b.retry_after) && b.retry_after > 0 && b.retry_after <= MAX_LOCK_S) r.retryAfter = b.retry_after;
    return r;
  }

  // Same success predicate as the SDK.
  const v = replyVerdict(op, body);
  if (!v) return out('server', null, requestId);

  if (!v.accepted) {
    // Read the engine's code raw rather than as refusedCode, so an unknown or malformed
    // string still counts and maps to 'server'.
    const d = isRecord(b.decision) ? b.decision : {};
    if (typeof d.error === 'string') return out(errorOutcome(d.error, 200), null, requestId, advice(d.hint));
    // A verify no-match without a code. Gateways normally send LIVENESS_FAIL for this.
    if (op === 'verify' && v.match === false) return out('nomatch', null, requestId);
    return out('declined', null, requestId);
  }

  if (!v.authenticated) return out('declined', null, requestId);
  return out('success', recordingStatus(b.recording), requestId);
}

function out(outcome, recording = null, requestId = null, scores = null) {
  return { outcome, recording, requestId, scores };
}

// Maps the server's hint to a key of view.js REASON_LINE, shown for liveness and quality
// outcomes. The comments give the refusal the gateway pairs it with (facetech_auth/inference.py).
const HINT_REASON = {
  turn_further: 'turn',       // CHALLENGE_FAIL, no still hold followed by a held turn
  turn_smaller: 'tracking',   // CHALLENGE_FAIL, turned too far to follow the face
  hold_still: 'steady',       // LOW_QUALITY
  more_light: 'light',        // LOW_QUALITY from PAD
  face_in_frame: 'frame',     // NO_FACE
  one_face_only: 'oneface',   // MULTI_FACE
  device_camera: 'camera',
  try_again: null,            // also a verify no-match, so the generic copy stands alone
};
function advice(raw) {
  const hint = knownHint(raw);
  return hint ? { hint, reason: HINT_REASON[hint] ?? null } : null;
}

// Copy for the 429 TOO_MANY_ATTEMPTS lockout, used as view.js OUTCOMES.locked.
export const LOCKED_COPY = Object.freeze([
  'Too many attempts<br><em>for now.</em>',
  'For your security, face checks on this account are paused after several unsuccessful attempts. Please wait, then try again.',
  'Try again',
]);

// Recording is separate from the face check and can't change its outcome. Statuses come from
// facetech_auth/privacy.py: stored | skipped | pending | failed.
function recordingStatus(r) {
  if (!isRecord(r)) return 'off';
  if (r.status === 'stored') return 'saved';
  if (r.status === 'skipped') return 'off';
  if (r.status === 'pending') return 'pending';
  return 'failed';
}

const BY_CODE = {
  AUTHENTICATION_REQUIRED: 'expired',
  CSRF_REQUIRED: 'expired',
  SESSION_EXPIRED: 'expired',
  SUBJECT_MISMATCH: 'changed',
  FACE_CHECK_REQUIRED: 'verifyfirst',
  // One person, one account: this face is saved on another account (IPS server, face/routes.js)
  FACE_IN_USE: 'inuse',
  RECENT_LOGIN_REQUIRED: 'reauth',
  CONSENT_REQUIRED: 'consent',
  CONSENT_CHANGED: 'consent',
  CONSENT_VERSION_REQUIRED: 'consent',
  NO_FACE: 'quality',
  MULTI_FACE: 'quality',
  LOW_QUALITY: 'quality',
  LIVENESS_FAIL: 'liveness',
  CHALLENGE_FAIL: 'liveness',
  CHALLENGE_INVALID: 'unusable',
  OPERATION_EXPIRED: 'retry',
  USER_NOT_FOUND: 'notenrolled',
  TEMPLATE_EXPIRED: 'notenrolled',
  VERIFY_REQUIRED: 'verifyfirst',
  BUSY: 'busy',
  TOO_MANY_ATTEMPTS: 'locked',
  DEPENDENCY_UNAVAILABLE: 'busy',
  // The engine ran but didn't finish, usually by hitting its scan deadline.
  MODEL_UNAVAILABLE: 'slow',
  OPERATION_IN_PROGRESS: 'pending',
  OPERATION_INTERRUPTED: 'unusable',
  ROUND_CLOSED: 'closed',
  ROUND_UNCONFIGURED: 'closed',
};

export function errorOutcome(code, status) {
  if (code === 'OPERATION_EXPIRED' && status === 409) return 'unusable';
  if (typeof code === 'string' && BY_CODE[code]) return BY_CODE[code];
  if (status === 401) return 'expired';
  if (status === 429 || status === 503) return 'busy';
  return 'server';
}

/** SDK-side failures that didn't reach a server decision. */
export function sdkFailureOutcome(code) {
  switch (code) {
    case 'CAMERA_DENIED': return 'denied';
    case 'CAMERA_UNAVAILABLE': return 'nocamera';
    case 'CAMERA_ENDED': return 'cameralost';
    case 'CANCELLED': return 'cancelled';
    case 'FACE_LOST': return 'quality';
    case 'SCAN_TOO_LARGE': return 'quality';
    case 'CHALLENGE_EXPIRED': return 'retry';
    case 'UNSUPPORTED': return 'nocamera';
    case 'INTERNAL': return 'server';
    default: return null; // network and response errors depend on whether the scan was sent
  }
}

/**
 * Turns a finished attempt into a page outcome.
 * @param {'enroll'|'verify'} op
 * @param {{ok:boolean, sent:boolean, reply:object|null, code?:string, engineCode?:string|null, httpStatus?:number|null}} sdkResult
 */
export function decide(op, sdkResult) {
  if (sdkResult.sent) {
    const reply = sdkResult.reply ?? null;
    const c = classifyReply(op, reply);
    // The gateway stopped waiting but the engine may still commit, so recheck instead of redoing.
    const gaveUp = reply?.status === 503 && reply.body?.error === 'DEPENDENCY_UNAVAILABLE';
    // A 200 is the saved decision for this scan's key and a recheck can't change it.
    const final = reply?.status === 200 || (reply?.status >= 400 && reply.status < 500);
    const unknown = gaveUp || (c.outcome === 'server' && !final);
    return unknown ? { ...c, outcome: 'uncertain' } : c;
  }
  // Nothing was submitted, so this can't be a success.
  const outcome = sdkFailureOutcome(sdkResult.code)
    ?? (sdkResult.engineCode || sdkResult.httpStatus ? errorOutcome(sdkResult.engineCode, sdkResult.httpStatus) : 'offline');
  const r = { outcome: outcome === 'success' ? 'server' : outcome, recording: null, requestId: null };
  if (sdkResult.retryAfterMs > 0) r.retryAfter = Math.ceil(sdkResult.retryAfterMs / 1000);
  if (sdkResult.code === 'FACE_LOST') r.faceLost = true;
  return r;
}
