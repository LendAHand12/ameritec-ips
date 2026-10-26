// The face check's routes, ported from facetec's gateway (gateway/src/main.cpp):
//   POST   /v1/session       sealed request signed by the client key, sealed {nonce, expires_at} out:
//                            the nonce is bound to that key; with opens ("enroll" or "verify") also
//                            the engine's challenge, and the nonce opens only that op with it
//   POST   /v1/enroll        sealed FaceScan and consent in, sealed {subject, enrolled, liveness, template_id} out
//   POST   /v1/verify        sealed FaceScan in, sealed {subject, match, liveness, result_id} out
//   GET    /v1/result/:id    signed headers in, the stored result sealed out, only to the key that made it
//   GET    /v1/account       signed headers in, sealed {enrolled, enrolled_at, expires_at, reason} out
//   DELETE /v1/account/face  signed headers and the CSRF token in, sealed {deleted} out
//   GET    /v1/health        signed headers in, sealed {status, kem, sig, facetec, db, threshold} out
//   GET    /gateway-keys     the server's two public keys, which the pages pin
// The caller is an IPS session, or a sign-in at its face step: FACE_PENDING may only verify the saved
// face, FACE_ENROL may also save the first one. Past MAX_IN_FLIGHT requests (health aside) the next
// one gets 503 BUSY with Retry-After at once. Stored templates are signed with the server's ML-DSA-44
// key and encrypted with the storage key; subjects are stored as HMAC(storage key, subject).
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto'
import express from 'express'
import jwt from 'jsonwebtoken'
import mongoose from 'mongoose'
import env from '../config/env.js'
import { SESSION_COOKIE, protect } from '../middlewares/auth.js'
import { FaceAttempt, FaceEvent, FaceNonce, FaceResult, FaceTemplate } from '../models/Face.js'
import User, { ACCOUNT_STATUS, FACE_STATUS, USER_STATUS } from '../models/User.js'
import { releasePendingCommissions } from '../services/commission.service.js'
import { TOKEN_PURPOSE } from '../utils/tokens.js'
import { FaceRefusal, countsAgainstLockout, createEngine } from './engine.js'
import { facePassCookie, isFresh } from './facePass.js'
import { loadKeys } from './keys.js'
import { initAtRest } from '../utils/atRest.js'
import {
  EnvelopeError,
  WIRE_TYPE,
  b64,
  checkManifest,
  field,
  gcmOpen,
  gcmSeal,
  openRequest,
  openSignedHeaders,
  parseWire,
  sealResponse,
  sha256,
  templateFromRecord,
  templateRecord,
} from './envelope-server.js'

const LOCKOUT_FAILURES = 5
const LOCKOUT_WINDOW_S = 15 * 60
// Misses on one account from every caller together: rotating addresses does not reset these
const ACCOUNT_LOCKOUT_FAILURES = 20
// The accounts with a scan running. ponytail: this process's memory; a shared store if the server runs as several processes
const scanning = new Set()
// Results are padded to one size before encryption, so the ciphertext length says nothing about the outcome
const RESULT_RECORD_BYTES = 1024
const now = () => Math.floor(Date.now() / 1000)
const buf = (v) => (Buffer.isBuffer(v) ? v : Buffer.from(v.buffer ?? v))

let keys, engine, passKey

/** Loads the keys (made on first start) and sets up the engine client. Runs before the server listens. */
export async function initFace() {
  keys = await loadKeys(env.face.keyDir)
  initAtRest(keys.storageKey)
  passKey = Buffer.from(env.face.passKey, 'hex')
  engine = createEngine({ url: env.face.engineUrl, tlsDir: env.face.tlsDir, allowStub: env.face.allowStub })
  console.log(`face: keys loaded, engine ${(await engine.health()) || 'unreachable'}`)
}

const keyed = (label, value) => createHmac('sha256', keys.storageKey).update(label + value).digest()
const subjectKey = (subject) => keyed('amfatec/subject/v1:', subject)
// The caller's address, keyed like a subject so no address is stored
const clientKey = (req) => keyed('amfatec/client/v1:', String(req.ip ?? '').slice(0, 64))

// At rest: AES-256-GCM under the storage key, the row key as AAD so a row cannot move to another subject
function encryptAtRest(aad, pt) {
  const iv = randomBytes(12)
  const { ct, tag } = gcmSeal(keys.storageKey, iv, pt, aad)
  return { iv, ciphertext: ct, tag }
}
const decryptAtRest = (aad, row) => gcmOpen(keys.storageKey, buf(row.iv), buf(row.ciphertext), buf(row.tag), aad)

/** The CSRF token of a session: HMAC of its cookie, so it needs no storage. */
export const csrfFor = (sessionCookie) => createHmac('sha256', env.jwt.secret).update(`ips/csrf/v1|${sessionCookie}`).digest('hex')
export function sameCsrf(req) {
  const want = Buffer.from(csrfFor(req.cookies?.[SESSION_COOKIE] ?? ''))
  const got = Buffer.from(String(req.get('X-CSRF-Token') ?? ''))
  return got.length === want.length && timingSafeEqual(got, want)
}

const FACE_STEPS = [TOKEN_PURPOSE.SESSION, TOKEN_PURPOSE.FACE_PENDING, TOKEN_PURPOSE.FACE_ENROL]

/**
 * The session cookie's claims and its user: an IPS session (with every check protect makes) or a
 * sign-in at its face step. null when there is none.
 */
export async function faceSession(req, res) {
  let claims
  try {
    claims = jwt.verify(req.cookies?.[SESSION_COOKIE] ?? '', env.jwt.secret)
  } catch {
    return null
  }
  if (!FACE_STEPS.includes(claims.purpose)) return null
  if (claims.purpose === TOKEN_PURPOSE.SESSION) {
    try {
      await protect(req, res, () => {})
    } catch {
      return null
    }
    return { ...claims, user: req.user }
  }
  const user = await User.findById(claims.sub)
  return user && !user.deletedAt ? { ...claims, user } : null
}

// What a sign-in at its face step may call; an IPS session may call every route
const STEP_ROUTES = {
  [TOKEN_PURPOSE.FACE_PENDING]: new Set(['session', 'verify', 'account']),
  [TOKEN_PURPOSE.FACE_ENROL]: new Set(['session', 'enroll', 'verify', 'account']),
}

/** The caller of a face route; 401 SESSION_EXPIRED without a session, 403 for a route its step may not call. */
async function caller(req, res, route) {
  const s = await faceSession(req, res)
  if (!s) throw new EnvelopeError(401, 'SESSION_EXPIRED')
  if (STEP_ROUTES[s.purpose] && !STEP_ROUTES[s.purpose].has(route)) throw new EnvelopeError(403, 'FACE_CHECK_FIRST')
  return {
    subject: String(s.user._id),
    admin: false,
    faceFresh: s.purpose === TOKEN_PURPOSE.SESSION && isFresh(s.fa),
    pending: s.purpose === TOKEN_PURPOSE.FACE_PENDING,
  }
}

/** Why a saved face no longer counts, or null. */
function stale(t, model) {
  if (t.renewedAt.getTime() / 1000 + env.face.templateTtlDays * 86400 <= now()) return 'expired'
  if (model && t.modelVersion && model !== t.modelVersion) return 'model_changed'
  return null
}

/** Whether this account has a saved face that still counts (sign-in: verify it, or save one first). */
export async function hasFace(subject) {
  const t = await FaceTemplate.findOne({ subjectKey: subjectKey(subject) }).select('renewedAt modelVersion')
  return Boolean(t) && !stale(t, await engine.currentModel())
}

/** The server's keys, loaded by initFace. */
export const serverKeys = () => keys

let lastPurge = 0
export async function issueNonce(sigPk, op, challenge) {
  // Saved faces past their time go once a minute; nonces, results and attempts go by their TTL indexes
  if (Date.now() - lastPurge >= 60_000) {
    lastPurge = Date.now()
    FaceTemplate.deleteMany({ renewedAt: { $lt: new Date(Date.now() - env.face.templateTtlDays * 86_400_000) } }).catch(
      (e) => console.error(`face: purge failed: ${e.message}`),
    )
  }
  const nonce = randomBytes(32)
  const expiresAt = new Date(Date.now() + env.face.nonceTtlSeconds * 1000)
  await FaceNonce.create({ nonce, sigPk, op: op || null, challenge, expiresAt })
  return { nonce, expiresAt: Math.floor(expiresAt.getTime() / 1000) }
}

const NONCE_REFUSALS = {
  unknown: [400, 'unknown nonce'],
  key_mismatch: [401, 'nonce was issued to a different key'],
  op_mismatch: [400, 'nonce was issued for another operation'],
  challenge_mismatch: [400, 'challenge_nonce is not the one this session handed out'],
  consumed: [409, 'nonce already consumed'],
  expired: [410, 'nonce expired'],
}
const sameBytes = (a, b) => (a == null || b == null ? a == b : buf(a).equals(b))

/** Spends the manifest's nonce, which must have been issued to this key, for this op, with this challenge. */
export async function consume(m, sigPk) {
  const nonce = field(m, 'nonce', 32)
  const op = m.op === 'result' ? null : m.op
  const challenge = op === 'enroll' || op === 'verify' ? sha256(Buffer.from(m.challenge_nonce)) : null
  const at = new Date()
  const spent = await FaceNonce.findOneAndUpdate(
    { nonce, sigPk, op, challenge, consumedAt: null, expiresAt: { $gt: at } },
    { $set: { consumedAt: at } },
  )
  if (spent) return
  // Nothing matched: find out why, so the client gets the right status
  const row = await FaceNonce.findOne({ nonce })
  const why = !row
    ? 'unknown'
    : !buf(row.sigPk).equals(sigPk)
      ? 'key_mismatch'
      : (row.op ?? null) !== op
        ? 'op_mismatch'
        : !sameBytes(row.challenge, challenge)
          ? 'challenge_mismatch'
          : row.consumedAt
            ? 'consumed'
            : 'expired'
  throw new EnvelopeError(...NONCE_REFUSALS[why])
}

const recordAttempt = (subjectKey, client, outcome) => FaceAttempt.create({ subjectKey, client, outcome })

/** Misses on this subject since its last match, within the window, and the wait left: by this caller, or by every caller (client null). */
async function failures(subjectKey, client) {
  const who = client ? { subjectKey, client } : { subjectKey }
  const lastMatch = await FaceAttempt.findOne({ ...who, outcome: 'match' }).sort({ at: -1 }).select('at')
  const since = Math.max(Date.now() - LOCKOUT_WINDOW_S * 1000, lastMatch?.at.getTime() ?? 0)
  const misses = await FaceAttempt.find({ ...who, outcome: { $ne: 'match' }, at: { $gt: new Date(since) } })
    .sort({ at: 1 })
    .select('at')
  const wait = misses.length ? Math.ceil((misses[0].at.getTime() + LOCKOUT_WINDOW_S * 1000 - Date.now()) / 1000) : 0
  return { count: misses.length, wait }
}

function padRecord(j) {
  const s = JSON.stringify(j)
  const n = Buffer.byteLength(s)
  if (n > RESULT_RECORD_BYTES) throw new Error('result record too large')
  return Buffer.from(s + ' '.repeat(RESULT_RECORD_BYTES - n)) // JSON parsers ignore trailing whitespace
}

/** Seals body to the request's client_kem_pk, signed by the server; the reply manifest names the request's nonce and op. */
async function sealReply(res, status, m, op, body) {
  const clientPk = field(m, 'client_kem_pk', 1184)
  const sealed = await sealResponse(Buffer.from(JSON.stringify(body)), { nonce: m.nonce, op, ts: now() }, clientPk, keys.sigPriv)
  res.status(status).json(sealed)
}

/** A request envelope: JSON with every field in base64, or the binary form with the ciphertext raw. */
function envelopeOf(req) {
  if (req.is(WIRE_TYPE) && Buffer.isBuffer(req.body)) {
    const { header, ciphertext } = parseWire(req.body)
    return { envelope: header, ciphertext }
  }
  if (req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && !Array.isArray(req.body)) {
    return { envelope: req.body, ciphertext: null }
  }
  throw new EnvelopeError(400, 'body is not an envelope')
}

let inFlight = 0
function admission(req, res, next) {
  if (inFlight >= env.face.maxInFlight) {
    res.set('Retry-After', '1')
    return res.status(503).json({ error: 'BUSY' })
  }
  inFlight++
  let left = false
  const leave = () => {
    if (!left) inFlight--
    left = true
  }
  res.on('finish', leave)
  res.on('close', leave)
  next()
}

/** Logs the request to the activity log once answered, off the request's path. */
const activity = (route) => (req, res, next) => {
  const start = Date.now()
  req.act = {}
  res.on('finish', () => {
    const { outcome, actor, subject, modelMs } = req.act
    FaceEvent.create({
      route,
      status: res.statusCode,
      outcome,
      error: res.locals.faceError,
      actor: actor?.toString('hex'),
      subject: subject?.toString('hex'),
      ms: Date.now() - start,
      modelMs,
      at: new Date(start),
    }).catch((e) => console.error(`face: activity not logged: ${e.message}`))
  })
  next()
}

const bodies = [
  express.raw({ type: WIRE_TYPE, limit: env.face.maxPayloadBytes }),
  express.json({ limit: env.face.maxPayloadBytes }),
]

const router = express.Router()

router.get('/gateway-keys', (req, res) => {
  res.set('Cache-Control', 'no-store').json({ kem_pk: b64(keys.kemPub), sig_pk: b64(keys.sigPub) })
})

// The challenge is fetched before the nonce, so a failure costs no row
router.post('/v1/session', admission, ...bodies, async (req, res) => {
  await caller(req, res, 'session')
  const { envelope, ciphertext } = envelopeOf(req)
  const o = await openRequest(envelope, keys.kemPriv, (m) => checkManifest(m, 'session', now(), env.face.nonceTtlSeconds), ciphertext)
  const m = o.manifestJson
  const op = m.opens ?? ''
  const challenge = op ? await engine.challenge(op) : null
  const { nonce, expiresAt } = await issueNonce(o.sigPk, op, challenge ? sha256(Buffer.from(challenge.nonce)) : null)
  await sealReply(res, 200, m, 'session', { nonce: b64(nonce), expires_at: expiresAt, ...(challenge && { challenge }) })
})

/** POST /v1/enroll and /v1/verify share everything up to the matcher. */
const sealed = (op) => async (req, res) => {
  const act = req.act
  const who = await caller(req, res, op)
  act.actor = subjectKey(who.subject)
  const { envelope, ciphertext } = envelopeOf(req)
  const o = await openRequest(
    envelope,
    keys.kemPriv,
    async (m, sigPk) => {
      await checkManifest(m, op, now(), env.face.nonceTtlSeconds)
      act.subject = subjectKey(m.subject)
      await consume(m, sigPk)
    },
    ciphertext,
  )
  let held = null
  try {
    const m = o.manifestJson
    const subject = m.subject
    if (!who.admin && who.subject !== subject) throw new EnvelopeError(403, 'SUBJECT_MISMATCH')
    const skey = subjectKey(subject)
    // One scan at a time per account: parallel scans cannot all pass the lockout check
    const sk = skey.toString('hex')
    if (scanning.has(sk)) throw new FaceRefusal(429, 'a face check is already running', 'SCAN_IN_PROGRESS', '', 1)
    scanning.add(sk)
    held = sk
    // Misses lock a subject for the caller who made them, not for its owner elsewhere
    const client = clientKey(req)
    if (op === 'enroll') {
      const current = await FaceTemplate.findOne({ subjectKey: skey }).select('renewedAt modelVersion')
      if (!who.admin && !who.faceFresh && current && !stale(current, await engine.currentModel())) {
        throw new EnvelopeError(403, 'FACE_CHECK_REQUIRED')
      }
    } else {
      const mine = await failures(skey, client)
      const all = await failures(skey, null)
      const lock = mine.count >= LOCKOUT_FAILURES ? mine : all.count >= ACCOUNT_LOCKOUT_FAILURES ? all : null
      if (lock) throw new FaceRefusal(429, 'too many attempts', 'TOO_MANY_ATTEMPTS', '', Math.max(lock.wait, 1))
    }

    // The engine turns the scan into a template and reports liveness
    let ft
    const modelStart = Date.now()
    try {
      ft = await engine.makeTemplate(o.payload, op, m.challenge_nonce, m.precheck ?? '')
    } catch (e) {
      if (op === 'verify' && e.status === 422 && (!(e instanceof FaceRefusal) || countsAgainstLockout(e.code))) {
        await recordAttempt(skey, client, 'refused')
      }
      throw e
    } finally {
      act.modelMs = Date.now() - modelStart
    }
    const tpl = ft.bytes
    const model = ft.model || (await engine.currentModel())

    let body
    let passId = null
    if (op === 'enroll') {
      // The consent the manifest carried is stored with the template it authorises
      const templateId = randomBytes(16).toString('hex')
      const rec = await templateRecord(subject, tpl, templateId, m.consent, keys.sigPriv)
      const sealedRec = encryptAtRest(skey, rec)
      rec.fill(0)
      const at = new Date()
      await FaceTemplate.updateOne(
        { subjectKey: skey },
        { $set: { lastEnrolledBy: o.sigPk, ...sealedRec, modelVersion: model, enrolledAt: at, renewedAt: at } },
        { upsert: true },
      )
      body = { subject, enrolled: true, liveness: ft.liveness, template_id: templateId }
      passId = templateId
      act.outcome = 'enrolled'
      // The face step of KYC: a face saved with its liveness check passed approves it (no image is kept)
      // A locked or rejected account keeps its status: a new face approves nothing and releases nothing there
      if (who.subject === subject) {
        const r = await User.updateOne(
          { _id: subject, accountStatus: { $ne: ACCOUNT_STATUS.LOCKED }, status: { $ne: USER_STATUS.REJECTED }, 'face.status': { $ne: FACE_STATUS.REJECTED } },
          { $set: { faceVerified: true, face: { status: FACE_STATUS.APPROVED, submittedAt: at, reviewedAt: at } } },
        )
        if (r.modifiedCount) await releasePendingCommissions(subject)
      }
    } else {
      let match = false
      let score = 0
      const stored = await FaceTemplate.findOne({ subjectKey: skey })
      if (stored && !stale(stored, model)) {
        const rec = decryptAtRest(skey, stored)
        const storedTpl = await templateFromRecord(rec, subject, keys.sigPub)
        rec.fill(0)
        const matchStart = Date.now()
        score = await engine.match(storedTpl, tpl)
        act.modelMs += Date.now() - matchStart
        storedTpl.fill(0)
        match = score >= env.face.matchThreshold
      }
      await recordAttempt(skey, client, match ? 'match' : 'nomatch')
      if (match) await FaceTemplate.updateOne({ subjectKey: skey }, { $set: { renewedAt: new Date() } })
      const result = { subject, match, score, liveness: ft.liveness, threshold: env.face.matchThreshold, device: m.device, ts: now() }
      const id = randomUUID()
      await FaceResult.create({ _id: id, subjectKey: skey, sigPk: o.sigPk, ...encryptAtRest(skey, padRecord(result)) })
      body = { subject, match, liveness: ft.liveness, result_id: id }
      if (who.admin) Object.assign(body, { score, threshold: env.face.matchThreshold })
      if (match) passId = id
      act.outcome = match ? 'match' : 'nomatch'
    }
    tpl.fill(0)
    // A face pass only for the caller's own face
    if (passId && who.subject === subject) {
      const cookie = facePassCookie(passKey, subject, passId)
      if (cookie) res.append('Set-Cookie', cookie)
    }
    await sealReply(res, 200, m, op, body)
  } finally {
    o.payload.fill(0)
    if (held) scanning.delete(held)
  }
}
router.post('/v1/enroll', admission, activity('enroll'), ...bodies, sealed('enroll'))
router.post('/v1/verify', admission, activity('verify'), ...bodies, sealed('verify'))

router.get('/v1/result/:id', admission, async (req, res) => {
  const who = await caller(req, res, 'result')
  const { manifest: m, sigPk } = await openSignedHeaders(req.headers, 'result', now(), env.face.nonceTtlSeconds)
  if (m.result_id !== req.params.id) throw new EnvelopeError(400, 'manifest: result_id does not match the path')
  await consume(m, sigPk)
  const r = await FaceResult.findOne({ _id: req.params.id, sigPk })
  if (!r || (!who.admin && !buf(r.subjectKey).equals(subjectKey(who.subject)))) {
    throw new EnvelopeError(404, 'no such result for this key')
  }
  const pt = decryptAtRest(buf(r.subjectKey), r)
  const body = JSON.parse(pt.toString('utf8'))
  pt.fill(0)
  delete body.device
  if (!who.admin) {
    delete body.score
    delete body.threshold
  }
  body.result_id = req.params.id
  await sealReply(res, 200, m, 'result', body)
})

router.get('/v1/account', admission, async (req, res) => {
  const who = await caller(req, res, 'account')
  const { manifest: m } = await openSignedHeaders(req.headers, 'account', now(), env.face.nonceTtlSeconds)
  const out = { enrolled: false, enrolled_at: null, expires_at: null, reason: null }
  const t = await FaceTemplate.findOne({ subjectKey: subjectKey(who.subject) }).select('enrolledAt renewedAt modelVersion')
  if (t) {
    const why = stale(t, await engine.currentModel())
    out.enrolled = why === null
    // A pending sign-in reads only whether a face is saved, without its dates
    if (!who.pending) {
      out.enrolled_at = Math.floor(t.enrolledAt.getTime() / 1000)
      out.expires_at = Math.floor(t.renewedAt.getTime() / 1000) + env.face.templateTtlDays * 86400
      if (why) out.reason = why
    }
  }
  res.set('Cache-Control', 'no-store')
  await sealReply(res, 200, m, 'account', out)
})

// Sent again it deletes nothing more
router.delete('/v1/account/face', admission, activity('forget_face'), async (req, res) => {
  const who = await caller(req, res, 'forget_face')
  if (!sameCsrf(req)) throw new EnvelopeError(403, 'CSRF')
  const skey = subjectKey(who.subject)
  req.act.actor = req.act.subject = skey
  const { manifest: m } = await openSignedHeaders(req.headers, 'forget_face', now(), env.face.nonceTtlSeconds)
  const t = await FaceTemplate.findOne({ subjectKey: skey }).select('renewedAt modelVersion')
  if (!who.admin && !who.faceFresh && t && !stale(t, await engine.currentModel())) {
    throw new EnvelopeError(403, 'FACE_CHECK_REQUIRED')
  }
  const deleted = (await FaceTemplate.deleteOne({ subjectKey: skey })).deletedCount > 0
  await Promise.all([FaceResult.deleteMany({ subjectKey: skey }), FaceAttempt.deleteMany({ subjectKey: skey })])
  req.act.outcome = deleted ? 'deleted' : 'none'
  res.set('Cache-Control', 'no-store')
  await sealReply(res, 200, m, 'forget_face', { deleted })
})

// One probe of the database and the engine serves every health call for 2 seconds
const probe = { at: 0, dbOk: false, facetec: '' }
router.get('/v1/health', async (req, res) => {
  const { manifest: m } = await openSignedHeaders(req.headers, 'health', now(), env.face.nonceTtlSeconds)
  if (Date.now() - probe.at >= 2000) {
    probe.at = Date.now()
    probe.dbOk = await Promise.resolve()
      .then(() => mongoose.connection.db.admin().ping())
      .then(
        () => true,
        () => false,
      )
    probe.facetec = await engine.health()
  }
  const ok = probe.dbOk && probe.facetec !== '' && probe.facetec !== 'stub-refused'
  // Status only: anyone can sign a health call, so the engine, database and match threshold stay out
  await sealReply(res, ok ? 200 : 503, m, 'health', { status: ok ? 'ok' : 'degraded', kem: 'ML-KEM-768', sig: 'ML-DSA-44' })
})

// Every refusal as {error} with its status, in the shape the face page reads
router.use((err, req, res, next) => {
  if (res.headersSent) return next(err)
  let status = 500
  let body = { error: 'internal error' }
  if (err instanceof FaceRefusal) {
    status = err.status
    body = { error: err.code || err.message }
    if (err.hint) body.hint = err.hint
    if (err.retryAfter > 0) res.set('Retry-After', String(err.retryAfter))
  } else if (err instanceof EnvelopeError) {
    status = err.status
    body = { error: err.message }
  } else if (err.type === 'entity.too.large') {
    status = 413
    body = { error: 'body above MAX_PAYLOAD_BYTES' }
  } else if (err.type === 'entity.parse.failed') {
    status = 400
    body = { error: 'body is not JSON' }
  } else if (err instanceof mongoose.Error || err.name?.startsWith('Mongo')) {
    status = 503
    body = { error: 'UNAVAILABLE' }
    res.set('Retry-After', '1')
    console.error(`face ${req.method} ${req.path}: ${err.message}`)
  } else {
    console.error(`face ${req.method} ${req.path}: ${err.message}`)
  }
  res.locals.faceError = body.error
  res.status(status).json(body)
})

export default router
