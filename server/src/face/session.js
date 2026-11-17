// The face page's session calls (facetec's web app auth/session, auth/face-pass, auth/logout), on IPS
// sessions:
//   GET  /auth/session    who is signed in, in the shape the face page reads
//   POST /auth/face-pass  spends the face pass the face check left (CSRF token required): the session is
//                         marked face-checked now (withdrawing commission needs one from the last 10 minutes)
//   POST /auth/logout     ends the session (CSRF token required)
import express from 'express'
import env from '../config/env.js'
import { setSessionCookie } from '../controllers/auth.controller.js'
import { SESSION_COOKIE } from '../middlewares/auth.js'
import { FACE_COOKIE, checkFacePass, isFresh } from './facePass.js'
import { csrfFor, faceSession, sameCsrf } from './routes.js'

const passKey = Buffer.from(env.face.passKey, 'hex')
// The face pass cookie, cleared with the attributes it was set with
const clearFacePass = (res) => res.clearCookie(FACE_COOKIE, { path: '/', secure: true, httpOnly: true, sameSite: 'strict' })
// A "remember me" login lasts 30 days (account.controller.js reissueSession)
const remembered = (s) => s.exp - s.iat >= 29 * 24 * 60 * 60

const router = express.Router()

router.get('/auth/session', async (req, res) => {
  const s = await faceSession(req, res)
  res.set('Cache-Control', 'no-store')
  if (!s) return res.status(401).json({ error: 'SIGNED_OUT' })
  res.json({
    subject_id: String(s.user._id),
    email: s.user.email ?? null,
    csrf_token: csrfFor(req.cookies[SESSION_COOKIE]),
    expires_at: s.exp,
    face_passed: Boolean(s.fa),
    face_fresh: isFresh(s.fa),
    admin: false,
    verify_only: false,
  })
})

router.post('/auth/face-pass', async (req, res) => {
  const s = await faceSession(req, res)
  clearFacePass(res)
  if (!s) return res.status(401).json({ error: 'SIGNED_OUT' })
  const now = Math.floor(Date.now() / 1000)
  const subjectId = String(s.user._id)
  const pass = sameCsrf(req) ? checkFacePass(req.cookies?.[FACE_COOKIE], { key: passKey, subjectId, lastId: s.fid ?? '', now }) : null
  if (!pass?.ok) return res.status(403).json({ error: 'FACE_PASS_INVALID' })

  setSessionCookie(res, s.user, { remember: remembered(s), face: { at: now, id: pass.id } })
  res.json({ ok: true })
})

router.post('/auth/logout', async (req, res) => {
  const s = await faceSession(req, res)
  if (!s) return res.status(401).json({ error: 'SIGNED_OUT' })
  if (!sameCsrf(req)) return res.status(403).json({ error: 'CSRF' })
  res.clearCookie(SESSION_COOKIE)
  res.json({ redirect: '/login' })
})

export default router
