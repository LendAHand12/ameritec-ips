import { account, sdkFetch } from './pqc.js';

export { recordConsent } from './pqc.js';

const TIMEOUT_MS = 15000;
const SUBJECT_ID = /^[A-Za-z0-9_-]{1,128}$/; // the SDK's rule (face-sdk transport/gateway.ts)
const REASONS = new Set(['expired', 'model_changed']);
export const ACCOUNT_PAGE = '/dashboard';
const NEXT_PAGES = new Set([ACCOUNT_PAGE, '/account', '/referrals']);
export function nextPage() {
  const next = new URLSearchParams(location.search).get('next');
  return NEXT_PAGES.has(next) ? next : ACCOUNT_PAGE;
}

function timeoutSignal(ms) {
  if (typeof AbortSignal.timeout === 'function') return { signal: AbortSignal.timeout(ms), done() {} };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  return { signal: ac.signal, done() { clearTimeout(timer); } };
}

export async function api(method, path, { csrf = null, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (body) headers['Content-Type'] = 'application/json';
  const t = timeoutSignal(TIMEOUT_MS);
  try {
    const res = await fetch(path, {
      method, headers, body: body ? JSON.stringify(body) : undefined, signal: t.signal,
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    });
    const receivedMs = Date.now();
    let data = null;
    try { data = await res.json(); } catch { }
    const date = Date.parse(res.headers?.get?.('date') ?? '');
    return { status: res.status, body: data, serverMs: Number.isFinite(date) ? date : null, receivedMs };
  } finally {
    t.done();
  }
}

export async function readSession() {
  const me = await api('GET', '/auth/session');
  if (me.status === 401) return { state: 'signed-out' };
  const subjectId = me.body?.subject_id, csrf = me.body?.csrf_token, email = me.body?.email;
  if (me.status !== 200 || typeof subjectId !== 'string' || !SUBJECT_ID.test(subjectId) || typeof csrf !== 'string' || csrf === '') {
    return { state: 'failed' };
  }
  const expiresAt = Number.isInteger(me.body.expires_at) ? me.body.expires_at : null;
  return {
    state: 'signed-in', subjectId, csrf, email: typeof email === 'string' && email !== '' ? email : null,
    facePassed: me.body.face_passed === true, faceFresh: me.body.face_fresh === true, verifyOnly: me.body.verify_only === true,
    admin: me.body.admin === true,
    expiresAt, skewMs: skewOf(me),
  };
}

export function replacing() {
  return new URLSearchParams(location.search).get('replace') === '1';
}

export function checking() {
  return new URLSearchParams(location.search).get('check') === '1';
}

export async function readAccount(session) {
  const replace = replacing() && !session.verifyOnly;
  if (session.facePassed && !replace && !checking()) {
    location.replace(nextPage());
    return new Promise(() => {});
  }
  // Sealed both ways (pqc.js): null when the gateway cannot be reached.
  const r = (await account()) ?? { status: 0, body: null };
  if (r.status === 401) return { state: 'signed-out' };
  if (r.status !== 200 || typeof r.body?.enrolled !== 'boolean') return { state: 'failed' };
  const enrolled = r.body.enrolled;
  const renewal = !enrolled && REASONS.has(r.body.reason) ? r.body.reason : null;
  if (session.verifyOnly) return enrolled ? { state: 'ready', mode: 'verify', replace: false, renewal: null } : { state: 'noface' };
  // An admin's face is never first saved on a password alone. /auth/check refuses that enroll too.
  if (session.admin && !enrolled) return { state: 'noface', admin: true };
  if (enrolled && replace) return { state: 'ready', mode: session.faceFresh ? 'enroll' : 'verify', replace: true, renewal };
  return { state: 'ready', mode: enrolled ? 'verify' : 'enroll', replace: false, renewal };
}

export function skewOf(reply) {
  return Number.isFinite(reply?.serverMs) && Number.isFinite(reply?.receivedMs) ? reply.serverMs - reply.receivedMs : 0;
}

export function expiryDelayMs(expiresAt, warnS, skewMs, nowMs) {
  if (!Number.isInteger(expiresAt)) return null;
  return Math.max(0, (expiresAt - warnS) * 1000 - (nowMs + (Number.isFinite(skewMs) ? skewMs : 0)));
}

export function showIdentity(email, passed) {
  const identity = email !== null ? (passed ? 'Signed in as ' : 'Checking for ') + email : passed ? 'Signed in to your account' : 'Checking your account';
  document.getElementById('account-line').textContent = identity;
  document.getElementById('mobile-account').textContent = identity;
}

export async function facePassed(csrf) {
  const r = await api('POST', '/auth/face-pass', { csrf }).catch(() => ({ status: 0, body: null }));
  return r.status === 200 && r.body?.ok === true ? 200 : r.status;
}

function sameSite(url) {
  try {
    const u = new URL(url, location.href);
    return u.origin === location.origin ? u.href : null;
  } catch {
    return null;
  }
}

export async function signOut(csrf) {
  const r = await api('POST', '/auth/logout', { csrf }).catch(() => ({ status: 0, body: null }));
  if (r.status === 401) {
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    location.assign('/');
    return true;
  }
  if (r.status !== 200) return false;
  location.assign((typeof r.body?.redirect === 'string' && sameSite(r.body.redirect)) || '/');
  return true;
}

// ------------------------------------------------------ the SDK's requests ----

// The face SDK calls the page's global fetch (face-sdk workflow/session.ts, resolveEnvironment), so its
// challenge and scan requests go through the transport (pqc.js). Every other request passes through.
window.fetch = sdkFetch;
