// AmFatec's transport between the face SDK and the gateway, shared by the face check
// at /app (account.js), the account page and the console. The SDK's two requests never reach the
// network as sent.
// Every request to the gateway is post-quantum: signed with ML-DSA-44 and sealed with ML-KEM-768
// (client/lib/crypto/envelope.mjs) to the gateway's public keys, which this site serves next to
// the page (/gateway-keys) and no reply ever carries. The challenge GET becomes a sealed POST
// /v1/session for that op. The scan POST is sealed with that session's nonce, its challenge
// nonce and the SDK's pre-check in its signed manifest, sent to /v1/enroll or /v1/verify, and
// the sealed reply is opened here and handed back in the shape the SDK reads.
//
// The console also watches every exchange with the gateway, asks for the gateway's health,
// opens sessions of its own, sends a sealed request again or with a byte flipped, and reads and
// deletes saved faces and the activity log as an admin. /app uses none of that.

import {
  WIRE_TYPE, b64, keygen, open, requestManifest, seal, sealWire, signedHeaders, unb64, wire, wireCiphertext, wireHeader,
} from '/crypto/envelope.js';
import { FRAME_COUNT } from '/sdk/index.js';

let consent = null;
/** The person agreed. Goes into the next enroll manifest; the gateway stores it with the template. */
export function recordConsent(textVersion) {
  consent = { text_version: textVersion, ts: Math.floor(Date.now() / 1000) };
}

// The console's view of each exchange: { kind, op, reply } for a session, plus { subject,
// envelope, sealMs, opened, openMs, error } for a sealed request. reply is { status, body, ms },
// or null when the gateway could not be reached; ms is the round trip measured in this browser.
let watcher = null;
export function watch(fn) {
  watcher = fn;
}
function tell(exchange) {
  try { watcher?.(exchange); } catch { /* a faulty watcher can't break a scan */ }
}

// The face SDK calls the page's global fetch (face-sdk workflow/session.ts,
// resolveEnvironment), so /app sets window.fetch to this and the console hands it to the SDK
// as env.fetch. The SDK's challenge and scan requests are answered here. Any other /v2
// request, on any origin, is the face-auth gateway's API, which could carry raw face frames
// unsealed: it is refused, never sent. Every other request passes through.
const network = window.fetch.bind(window);
const SDK_CALL = /^\/v2\/subjects\/([A-Za-z0-9_-]{1,128})\/(challenge|enroll|verify)$/;

export async function sdkFetch(input, init = {}) {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  const call = url.origin === location.origin ? SDK_CALL.exec(url.pathname) : null;
  if (!call && url.pathname.startsWith('/v2/')) throw new TypeError('Failed to fetch: not a request this page seals');
  if (!call) return network(input, init);
  const [, subject, what] = call;
  const headers = new Headers(init.headers);
  const answer = what === 'challenge'
    ? challenge(subject, url.searchParams.get('operation'))
    : scan(subject, what, init.body, headers.get('Idempotency-Key'), headers.get('X-Facetech-Precheck'));
  return abortable(answer, init.signal).then(toResponse);
}

// The SDK aborts on its own timeouts and on cancel. Only its wait stops: a scan already posted
// runs to the end so a recheck can read its reply.
function abortable(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(new DOMException('The request was aborted.', 'AbortError'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

// null means the gateway could not be reached, which the SDK must see as a network failure.
function toResponse(answer) {
  if (!answer) throw new TypeError('Failed to fetch');
  const headers = { 'Content-Type': 'application/json' };
  if (answer.retryAfter) headers['Retry-After'] = answer.retryAfter;
  return new Response(JSON.stringify(answer.body), { status: answer.status, headers });
}

// One ML-DSA-44 key per page load: the gateway ties an enrolment to the key that made it.
let signer = null;
const signingKeys = () => (signer ??= keygen.sig().catch((e) => { signer = null; throw e; }));
// The gateway's ML-KEM-768 and ML-DSA-44 public keys, pinned for this page load.
let pinned = null;
const gatewayKeys = () => (pinned ??= network('/gateway-keys', { cache: 'no-store', credentials: 'omit', redirect: 'error' })
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`gateway keys: ${r.status}`))))
  .then((k) => ({ kem: unb64(k.kem_pk), sig: unb64(k.sig_pk) }))
  .catch((e) => { pinned = null; throw e; }));
const freshNonce = () => b64(crypto.getRandomValues(new Uint8Array(32)));
const decode = (payload) => JSON.parse(new TextDecoder().decode(payload));

// POST /v1/session for op, sealed to the pinned gateway key and signed by this page's key; the
// reply is sealed to a fresh key of this request's and bound to its own fresh nonce. opened is
// the gateway's { nonce, expires_at, challenge } on 200, null otherwise.
async function newSession(op) {
  const [keys, gw, kem] = await Promise.all([signingKeys(), gatewayKeys(), keygen.kem()]);
  const nonce = freshNonce();
  const manifest = requestManifest({ nonce, op: 'session', clientKemPk: kem.publicKey, opens: op });
  const reply = await gateway('/v1/session', await seal(new Uint8Array(0), gw.kem, manifest, keys.secretKey, keys.publicKey));
  if (!reply || reply.status !== 200) return { reply, opened: null };
  const { payload, manifest: back } = await open(reply.body, kem.secretKey, gw.sig, { nonce, op: 'session' });
  return { reply, opened: decode(payload), sealedAt: back.ts };
}
// The console is shown the opened session reply and when the gateway sealed it; on the wire it was sealed.
const shown = (reply, opened, sealedAt) => (opened ? { ...reply, body: { ...opened, sealed_at: sealedAt } } : reply);
// The /v1/session the next scan is sealed under. A nonce is single use. Only the newest challenge
// call may set it: a slow reply to an older call must not replace a newer session.
let session = null;
let asked = 0;
// The last scan's answer, by Idempotency-Key. The SDK's recheck resends the same bytes and key; it gets
// this saved answer, so a spent nonce is never sent again.
let last = null;
// A scan the gateway was too busy to take (503 BUSY) was refused before it was read, so its nonce
// is unspent: the same sealed bytes go again after the wait the gateway asks for, and the person
// keeps the capture. At most BUSY_RESENDS times, and only for a short wait.
const BUSY_RESENDS = 3;
const busy = (r) => r?.status === 503 && r.body?.error === 'BUSY' && Number(r.retryAfter) <= 5;

async function challenge(subject, op) {
  const mine = ++asked;
  try {
    if (op !== 'enroll' && op !== 'verify') return { status: 400, body: {} };
    const keys = await signingKeys();
    const { reply: r, opened, sealedAt } = await newSession(op);
    tell({ kind: 'session', op, reply: shown(r, opened, sealedAt) });
    if (!r || r.status !== 200) return r && refusal(r);
    if (mine !== asked) return { status: 500, body: {} };  // a newer challenge call took over
    session = { subject, op, keys, nonce: opened.nonce, challengeNonce: opened.challenge?.nonce };
    // The FaceTec service's challenge, as the SDK expects it from its challenge call.
    return { status: 200, body: opened.challenge ?? null };
  } catch {
    return { status: 500, body: {} };
  }
}

function scan(subject, op, bytes, key, precheck) {
  if (key && last?.key === key) return last.answer;
  const s = session;
  session = null;
  last = { key, answer: sealAndSend(s, subject, op, bytes, precheck) };
  return last.answer;
}

async function sealAndSend(s, subject, op, bytes, precheck) {
  let seen = null;
  try {
    if (!s || s.subject !== subject || s.op !== op) return { status: 500, body: {} };
    seen = { kind: 'sealed', op, subject, envelope: null, reply: null };
    const start = performance.now();
    const [gw, kem] = await Promise.all([gatewayKeys(), keygen.kem()]);
    const manifest = requestManifest({
      // The session was opened for this op, and the challenge it handed out is signed in with
      // the scan that answers it.
      nonce: s.nonce, op, subject, clientKemPk: kem.publicKey, challengeNonce: s.challengeNonce,
      // Every FaceScan the SDK sends has FRAME_COUNT frames (face-sdk encoding/scan.ts). A browser
      // cannot know the focal length or whether the camera is virtual, so those are null.
      device: { frames: FRAME_COUNT, focal: null, virtual_camera: null },
      // The SDK's pre-check (the camera label the engine's virtual-camera check reads), signed in
      // with the scan. One that face-auth (http.py) would ignore is left out.
      precheck: /^[\x20-\x7e]{1,256}$/.test(precheck ?? '') ? precheck : null,
      ...(op === 'enroll' ? { consent } : {}),
    });
    // The scan goes as a binary body: the ciphertext raw, not in base64.
    seen.wire = await sealWire(bytes, gw.kem, manifest, s.keys.secretKey, s.keys.publicKey);
    seen.sealMs = performance.now() - start;
    // Only the console watches; /app never pays for this.
    if (watcher) seen.frames = await framesOf(bytes).catch(() => null);
    let r = await gateway(`/v1/${op}`, seen.wire);
    for (let i = 0; i < BUSY_RESENDS && busy(r); i++) {
      await new Promise((go) => setTimeout(go, Number(r.retryAfter) * 1000));
      r = await gateway(`/v1/${op}`, seen.wire);
    }
    seen.reply = r;
    if (!r || r.status !== 200) return r && refusal(r, op);
    const opening = performance.now();
    const { payload } = await open(r.body, kem.secretKey, gw.sig, { nonce: s.nonce, op });
    seen.opened = JSON.parse(new TextDecoder().decode(payload));
    seen.openMs = performance.now() - opening;
    return { status: 200, body: sdkReply(op, seen.opened) };
  } catch (e) {
    if (seen) seen.error = e instanceof Error ? e.message : String(e);
    return { status: 500, body: {} };
  } finally {
    if (seen?.wire) seen.envelope = envelopeOf(seen.wire);
    if (seen) tell(seen);
  }
}

// The JSON form of a binary body, every field in base64, as the console shows it.
function envelopeOf(body) {
  return { ...wireHeader(body), ciphertext: b64(wireCiphertext(body)) };
}

// POST to the gateway, same origin (Next.js proxies /v1). null when it cannot be reached.
async function gateway(path, body) {
  let res, start;
  try {
    const raw = body instanceof Uint8Array;
    const sent = raw ? body : JSON.stringify(body);
    start = performance.now();
    res = await network(path, {
      method: 'POST', headers: { 'Content-Type': raw ? WIRE_TYPE : 'application/json', Accept: 'application/json' },
      body: sent, cache: 'no-store', credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
    });
  } catch {
    return null;
  }
  const data = await res.json().catch(() => null);
  // The gateway answers everything with a JSON object. Anything else is the web server's own
  // error page, which is what it sends when the gateway is down.
  if (!data || typeof data !== 'object') return null;
  const reply = { status: res.status, body: data, ms: performance.now() - start };
  const retryAfter = res.headers.get('Retry-After');
  if (retryAfter && /^\d{1,4}$/.test(retryAfter)) reply.retryAfter = retryAfter;
  return reply;
}

const SERVICE_CODE = /^[A-Z_]{1,32}$/;
const SERVICE_HINT = /^[a-z_]{1,32}$/;

export function refusal({ status, body, retryAfter }) {
  const wait = retryAfter ? { retryAfter } : {};
  if (status === 401) return { status, body: { error: 'SESSION_EXPIRED' } };
  if (typeof body?.error === 'string' && SERVICE_CODE.test(body.error)) {
    const hint = typeof body.hint === 'string' && SERVICE_HINT.test(body.hint) ? { hint: body.hint } : {};
    const lock = status === 429 && retryAfter ? { retry_after: Number(retryAfter) } : {};
    return { status, body: { error: body.error, ...hint, ...lock }, ...wait };
  }
  if (status === 409 || status === 410) return { status, body: { error: 'OPERATION_EXPIRED' } };
  if (status === 422) return { status, body: { error: 'LIVENESS_FAIL' } };
  return { status, body: {}, ...wait };
}

// The 200 body the SDK reads (face-sdk workflow/verdict.ts). The gateway gives one liveness
// verdict, the face service's, and the SDK reads liveness and presentation-attack detection as
// two fields, so both come from that one verdict.
function sdkReply(op, reply) {
  const live = reply.liveness === 'pass';
  const decision = { liveness: { live, enforced: true }, pad: { outcome: live ? 'live' : 'spoof' } };
  if (op === 'enroll') {
    return { operation: op, operation_id: reply.template_id, accepted: reply.enrolled === true, decision, template_id: reply.template_id };
  }
  return { operation: op, operation_id: reply.result_id, accepted: reply.match === true, decision: { ...decision, match: reply.match === true } };
}

// ------------------------------------------------------------- the account ----

/**
 * GET /v1/account for the signed-in person, signed with this page's key, the reply sealed to a
 * fresh key of this request's. { status, body }: the opened { enrolled, enrolled_at, expires_at,
 * reason } on 200, the refusal's own JSON otherwise; null when the gateway cannot be reached.
 */
export const account = () => signedCall('GET', '/v1/account', 'account');

/** DELETE /v1/account/face the same way, with the session's CSRF token: { deleted } on 200. */
export const forgetFace = (csrf) => signedCall('DELETE', '/v1/account/face', 'forget_face', { 'X-CSRF-Token': csrf });

async function signedCall(method, path, op, extra = {}, fields = {}) {
  try {
    const [keys, gw, kem] = await Promise.all([signingKeys(), gatewayKeys(), keygen.kem()]);
    const nonce = freshNonce();
    const signed = await signedHeaders(requestManifest({ nonce, op, clientKemPk: kem.publicKey, ...fields }), keys.secretKey, keys.publicKey);
    const res = await network(path, {
      method, headers: { ...signed, ...extra, Accept: 'application/json' },
      cache: 'no-store', credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
    });
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') return null;
    if (res.status !== 200) return { status: res.status, body: data };
    const { payload } = await open(data, kem.secretKey, gw.sig, { nonce, op });
    return { status: 200, body: decode(payload) };
  } catch {
    return null;
  }
}

// ------------------------------------------------------------- the console ----

/** A session of the console's own, with this page's key. No scan uses it. */
export async function openSession(op) {
  const { reply, opened, sealedAt } = await newSession(op).catch(() => ({ reply: null, opened: null }));
  tell({ kind: 'session', op, reply: shown(reply, opened, sealedAt) });
}

/**
 * GET /v1/health, signed with this page's key, the reply sealed to a fresh key of this request's.
 * The gateway's { status, kem, sig, facetec, db, threshold }, or null when the gateway cannot be
 * reached or its reply does not open.
 */
export async function health() {
  try {
    const [keys, gw, kem] = await Promise.all([signingKeys(), gatewayKeys(), keygen.kem()]);
    const nonce = freshNonce();
    const headers = await signedHeaders(requestManifest({ nonce, op: 'health', clientKemPk: kem.publicKey }), keys.secretKey, keys.publicKey);
    const res = await network('/v1/health', { headers, cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
    const { payload } = await open(await res.json(), kem.secretKey, gw.sig, { nonce, op: 'health' });
    return decode(payload);
  } catch {
    return null;
  }
}

/** A sealed request sent again as it was, or with the first byte of its signature flipped. */
export async function resend({ op, subject, envelope, wire: body }, flip) {
  if (body) {
    const header = wireHeader(body);
    const sent = flip ? wire({ ...header, sig: flipFirstByte(header.sig) }, wireCiphertext(body)) : body;
    tell({ kind: flip ? 'flipped' : 'replay', op, subject, wire: sent, envelope: envelopeOf(sent), reply: await gateway(`/v1/${op}`, sent) });
    return;
  }
  const sent = flip ? { ...envelope, sig: flipFirstByte(envelope.sig) } : envelope;
  tell({ kind: flip ? 'flipped' : 'replay', op, subject, envelope: sent, reply: await gateway(`/v1/${op}`, sent) });
}

/**
 * A new verify for subject on a session of its own, 64 random bytes sealed, one byte of its
 * AES-256-GCM tag flipped. The signature covers the manifest and the ciphertext, not the tag, so
 * the request passes the signature and the nonce and is refused where it is decrypted.
 */
export async function tamperedTag(subject) {
  const { reply: r, opened, sealedAt } = await newSession('verify').catch(() => ({ reply: null, opened: null }));
  tell({ kind: 'session', op: 'verify', reply: shown(r, opened, sealedAt) });
  if (!opened) return;
  const [keys, gw, kem] = await Promise.all([signingKeys(), gatewayKeys(), keygen.kem()]);
  const manifest = requestManifest({
    nonce: opened.nonce, op: 'verify', subject, clientKemPk: kem.publicKey, challengeNonce: opened.challenge?.nonce,
    device: { frames: FRAME_COUNT, focal: null, virtual_camera: null },
  });
  const body = await sealWire(crypto.getRandomValues(new Uint8Array(64)), gw.kem, manifest, keys.secretKey, keys.publicKey);
  const header = wireHeader(body);
  const sent = wire({ ...header, tag: flipFirstByte(header.tag) }, wireCiphertext(body));
  tell({ kind: 'tampered', op: 'verify', subject, wire: sent, envelope: envelopeOf(sent), reply: await gateway('/v1/verify', sent) });
}

function flipFirstByte(sig) {
  const bytes = unb64(sig);
  bytes[0] ^= 1;
  return b64(bytes);
}

/** GET /v1/admin/subjects: every saved face, for an admin. { status, body } as signedCall gives. */
export const adminSubjects = () => signedCall('GET', '/v1/admin/subjects', 'admin_subjects');
/** GET /v1/admin/activity: the activity log's newest page, or the one below event id before. */
export const adminActivity = (before) => signedCall('GET', '/v1/admin/activity', 'admin_activity', {}, before ? { before } : {});
/** DELETE /v1/admin/subject: forgets subject's face, with the session's CSRF token. { deleted } on 200. */
export const adminDelete = (subject, csrf) => signedCall('DELETE', '/v1/admin/subject', 'admin_forget', { 'X-CSRF-Token': csrf }, { subject });

// The FaceScan the SDK hands over is msgpack (face-sdk encoding/scan.ts, frames: [{ jpeg_bytes,
// ts_ms }]). The console is shown each frame's size, SHA-256 and time, from the bytes sealed.
async function framesOf(scan) {
  const frames = unpack(scan instanceof Uint8Array ? scan : new Uint8Array(scan))?.frames;
  if (!Array.isArray(frames)) return null;
  return Promise.all(frames.map(async (f, i) => ({
    index: i,
    bytes: f.jpeg_bytes.length,
    sha256: [...new Uint8Array(await crypto.subtle.digest('SHA-256', f.jpeg_bytes))].map((b) => b.toString(16).padStart(2, '0')).join(''),
    ts_ms: f.ts_ms,
  })));
}

// Enough msgpack to read the scan the SDK built in this page: maps, arrays, strings, binary,
// integers, floats, nil and booleans.
function unpack(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = 0;
  const take = (n) => { const at = p; p += n; return at; };
  const str = (n) => new TextDecoder().decode(buf.subarray(take(n), p));
  const bin = (n) => buf.subarray(take(n), p);
  const list = (n) => Array.from({ length: n }, read);
  const map = (n) => {
    const o = {};
    for (let i = 0; i < n; i++) o[read()] = read();
    return o;
  };
  function read() {
    const t = buf[take(1)];
    if (t <= 0x7f) return t;
    if (t >= 0xe0) return t - 0x100;
    if ((t & 0xf0) === 0x80) return map(t & 0x0f);
    if ((t & 0xf0) === 0x90) return list(t & 0x0f);
    if ((t & 0xe0) === 0xa0) return str(t & 0x1f);
    switch (t) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: return bin(view.getUint8(take(1)));
      case 0xc5: return bin(view.getUint16(take(2)));
      case 0xc6: return bin(view.getUint32(take(4)));
      case 0xca: return view.getFloat32(take(4));
      case 0xcb: return view.getFloat64(take(8));
      case 0xcc: return view.getUint8(take(1));
      case 0xcd: return view.getUint16(take(2));
      case 0xce: return view.getUint32(take(4));
      case 0xcf: return Number(view.getBigUint64(take(8)));
      case 0xd0: return view.getInt8(take(1));
      case 0xd1: return view.getInt16(take(2));
      case 0xd2: return view.getInt32(take(4));
      case 0xd3: return Number(view.getBigInt64(take(8)));
      case 0xd9: return str(view.getUint8(take(1)));
      case 0xda: return str(view.getUint16(take(2)));
      case 0xdb: return str(view.getUint32(take(4)));
      case 0xdc: return list(view.getUint16(take(2)));
      case 0xdd: return list(view.getUint32(take(4)));
      case 0xde: return map(view.getUint16(take(2)));
      case 0xdf: return map(view.getUint32(take(4)));
    }
    throw new TypeError(`msgpack: type 0x${t.toString(16)} at ${p - 1}`);
  }
  return read();
}
