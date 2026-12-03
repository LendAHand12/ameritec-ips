// The face pass (facetec gateway main.cpp face_pass, web lib/face-pass.ts): after a saved or matched
// face, a 60-second cookie v1.<subject>.<id>.<exp>.<HMAC-SHA-256>, which /auth/face-pass spends once
// to mark the session's face check.
import { createHmac, timingSafeEqual } from 'crypto'

export const FACE_COOKIE = '__Host-amfatec-face'
// A face check counts as fresh for sensitive actions for 10 minutes (facetec FACE_FRESH_S)
export const FACE_FRESH_S = 600
export const isFresh = (faceAt, now = Math.floor(Date.now() / 1000)) => faceAt > 0 && now - faceAt <= FACE_FRESH_S
const PART = /^[A-Za-z0-9_-]{1,128}$/
const EXP = /^[0-9]{1,12}$/
const MAC = /^[0-9a-f]{64}$/

const mac = (key, subject, id, exp) => createHmac('sha256', key).update(`amfatec/face-pass/v1|${subject}|${id}|${exp}`, 'utf8').digest('hex')

/** The Set-Cookie value for a face pass, or null when subject or id cannot go in a cookie. */
export function facePassCookie(key, subject, id, now = Math.floor(Date.now() / 1000)) {
  if (!PART.test(subject) || !PART.test(id)) return null
  const exp = now + 60
  return `${FACE_COOKIE}=v1.${subject}.${id}.${exp}.${mac(key, subject, id, exp)}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=60`
}

/** { ok: true, id } for a valid, unexpired pass for this subject not spent before (lastId); else the reason. */
export function checkFacePass(value, { key, subjectId, lastId, now }) {
  const parts = (value ?? '').split('.')
  if (parts.length !== 5) return { ok: false, reason: 'format' }
  const [v, subject, id, exp, m] = parts
  if (v !== 'v1' || !PART.test(subject) || !PART.test(id) || !EXP.test(exp) || !MAC.test(m)) return { ok: false, reason: 'format' }
  if (!timingSafeEqual(Buffer.from(mac(key, subject, id, exp), 'hex'), Buffer.from(m, 'hex'))) return { ok: false, reason: 'mac' }
  if (Number(exp) <= now) return { ok: false, reason: 'expired' }
  if (subject !== subjectId) return { ok: false, reason: 'subject' }
  if (id === lastId) return { ok: false, reason: 'reused' }
  return { ok: true, id }
}
