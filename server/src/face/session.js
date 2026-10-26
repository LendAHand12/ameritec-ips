// The face page's session calls (facetec's web app auth/session, auth/face-pass, auth/logout), on IPS
// sessions:
//   GET  /auth/session    who is signed in, in the shape the face page reads
//   POST /auth/face-pass  spends the face pass the face check left (CSRF token required): a sign-in
//                         finishes, or goes to its 2FA step; a signed-in session is marked face-checked now
//   POST /auth/logout     ends the session (CSRF token required)
import express from 'express'
import env from '../config/env.js'
import { setSessionCookie } from '../controllers/auth.controller.js'
import { LOGIN_2FA_COOKIE, SESSION_COOKIE } from '../middlewares/auth.js'
import { ACCOUNT_STATUS, USER_STATUS } from '../models/User.js'
import { TOKEN_PURPOSE, signToken } from '../utils/tokens.js'
import { FACE_COOKIE, checkFacePass, isFresh } from './facePass.js'
import { csrfFor, faceSession, sameCsrf } from './routes.js'

const passKey = Buffer.from(env.face.passKey, 'hex')
const cookieOptions = { httpOnly: true, secure: env.isProd, sameSite: 'lax' }
// The face pass cookie, cleared with the attributes it was set with
const clearFacePass = (res) => res.clearCookie(FACE_COOKIE, { path: '/', secure: true, httpOnly: true, sameSite: 'strict' })
// A "remember me" login lasts 30 days (account.controller.js reissueSession)
const remembered = (s) => s.exp - s.iat >= 29 * 24 * 60 * 60

const router = express.Router()

// a•••7\@gmail.com: the first and last character before the @, and the domain
const masked = (email) => email?.replace(/^(.)(.*?)(.?)@/, (_, first, middle, last) => `${first}•••${last}@`) ?? null

router.get('/auth/session', async (req, res) => {
  const s = await faceSession(req, res)
  res.set('Cache-Control', 'no-store')
  if (!s) return res.status(401).json({ error: 'SIGNED_OUT' })
  const signedIn = s.purpose === TOKEN_PURPOSE.SESSION
  res.json({
    subject_id: String(s.user._id),
    // Before the face check the session belongs to whoever typed the email or phone: the email shows masked
    email: s.purpose === TOKEN_PURPOSE.FACE_PENDING ? masked(s.user.email) : (s.user.email ?? null),
    csrf_token: csrfFor(req.cookies[SESSION_COOKIE]),
    expires_at: s.exp,
    face_passed: signedIn && Boolean(s.fa),
    face_fresh: signedIn && isFresh(s.fa),
    admin: false,
    verify_only: s.purpose === TOKEN_PURPOSE.FACE_PENDING,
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

  const { user } = s
  if (s.purpose !== TOKEN_PURPOSE.SESSION) {
    // The face showed who this is, so the account's state can be told now
    if (user.accountStatus === ACCOUNT_STATUS.LOCKED) return res.status(403).json({ error: 'ACCOUNT_LOCKED' })
    if (user.status === USER_STATUS.REJECTED) return res.status(403).json({ error: 'ACCOUNT_REJECTED' })
    if (user.twoFactor?.enabled) {
      res.clearCookie(SESSION_COOKIE)
      res.cookie(LOGIN_2FA_COOKIE, signToken(TOKEN_PURPOSE.LOGIN_2FA, { sub: user.id, remember: s.remember, fa: now, fid: pass.id }, '5m'), cookieOptions)
      return res.json({ ok: true, twoFactor: true })
    }
  }
  const remember = s.purpose === TOKEN_PURPOSE.SESSION ? remembered(s) : Boolean(s.remember)
  setSessionCookie(res, user, { remember, face: { at: now, id: pass.id } })
  res.json({ ok: true })
})

router.post('/auth/logout', async (req, res) => {
  const s = await faceSession(req, res)
  if (!s) return res.status(401).json({ error: 'SIGNED_OUT' })
  if (!sameCsrf(req)) return res.status(403).json({ error: 'CSRF' })
  res.clearCookie(SESSION_COOKIE)
  res.clearCookie(LOGIN_2FA_COOKIE)
  res.json({ redirect: '/login' })
})

export default router
