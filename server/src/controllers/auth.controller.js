import jwt from 'jsonwebtoken'
import env from '../config/env.js'
import User, { ACCOUNT_STATUS, FACE_STATUS, USER_STATUS } from '../models/User.js'
import ApiError from '../utils/ApiError.js'
import { normalizePhone } from '../utils/normalize.js'
import { applicationSummary, nextApplicationId } from '../utils/applicationId.js'
import { TOKEN_PURPOSE, signToken, verifyToken } from '../utils/tokens.js'
import { LOGIN_2FA_COOKIE, SESSION_COOKIE } from '../middlewares/auth.js'
import { generateTwoFactorSecret, verifyTwoFactorCode } from '../services/twoFactor.service.js'
import { confirmVerificationCode, issueVerificationCode } from '../services/emailVerification.service.js'
import { hasFace } from '../face/routes.js'
import { openField, sealField } from '../utils/atRest.js'

/** Checks phone validity, email/phone uniqueness and the referral code. Throws with per-field details. */
async function assertAccountInfoAvailable({ email, phoneCountry, phoneNumber, referralCode }) {
  const details = {}

  const phone = normalizePhone(phoneNumber, phoneCountry)
  if (!phone) details.phoneNumber = 'Invalid phone number'

  const [emailTaken, phoneTaken, referrer] = await Promise.all([
    User.exists({ email }),
    phone ? User.exists({ phone }) : null,
    referralCode ? User.findOne({ referralCode, deletedAt: null }).select('_id fullName') : null,
  ])

  if (emailTaken) details.email = 'Email is already registered'
  if (phoneTaken) details.phoneNumber = 'Phone number is already registered'
  if (!referralCode) details.referralCode = 'Referral code is required'
  else if (!referrer) details.referralCode = 'Referral code does not exist'

  if (Object.keys(details).length) {
    throw new ApiError(409, Object.values(details)[0], details, 'ACCOUNT_INFO_INVALID')
  }
  return { phone, referrer }
}

const REMEMBER_ME_EXPIRES_IN = '30d'

/**
 * "Remember me" → persistent cookie for 30 days.
 * Otherwise a browser-session cookie (cleared when the browser closes), token still capped by JWT_EXPIRES_IN.
 * face: the face check this session was opened with ({ at, id } of its face pass).
 */
export function setSessionCookie(res, user, { remember = false, face } = {}) {
  const claims = { sub: user.id, ...(face && { fa: face.at, fid: face.id }) }
  const token = signToken(TOKEN_PURPOSE.SESSION, claims, remember ? REMEMBER_ME_EXPIRES_IN : env.jwt.expiresIn)
  const { exp } = jwt.decode(token)
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: env.isProd,
    sameSite: 'lax',
    ...(remember && { maxAge: exp * 1000 - Date.now() }),
  })
}

function startSession(res, user, options) {
  setSessionCookie(res, user, options)
  res.json({ user })
}

/**
 * A sign-in's face step: a 10-minute cookie that only the face page's calls accept (face/routes.js),
 * then the face page (/app). FACE_PENDING verifies a saved face; FACE_ENROL may save the first one.
 */
function startFaceStep(res, user, purpose, remember = false) {
  res.cookie(SESSION_COOKIE, signToken(purpose, { sub: user.id, remember }, '10m'), {
    httpOnly: true,
    secure: env.isProd,
    sameSite: 'lax',
  })
  res.json({ redirect: '/app' })
}

const accountQuery = (body) =>
  body.method === 'email'
    ? { email: body.email, deletedAt: null }
    : { phone: normalizePhone(body.phoneNumber, body.phoneCountry) ?? '__invalid__', deletedAt: null }

// ---- Registration ----

export async function checkAccountInfo(req, res) {
  const { referrer } = await assertAccountInfoAvailable(req.body)
  res.json({ valid: true, referrer: referrer ? { fullName: referrer.fullName } : null })
}

export async function setupTwoFactor(req, res) {
  const { email } = req.body
  const { secret, qrCode, otpauthUrl } = await generateTwoFactorSecret(email)
  const setupToken = signToken(TOKEN_PURPOSE.TWO_FACTOR_SETUP, { email, secret }, '30m')
  res.json({ secret, qrCode, otpauthUrl, setupToken })
}

export async function verifyTwoFactorSetup(req, res) {
  const { setupToken, code } = req.body
  const { email, secret } = verifyToken(setupToken, TOKEN_PURPOSE.TWO_FACTOR_SETUP, {
    code: 'TWO_FACTOR_SETUP_EXPIRED',
    message: 'Two-factor setup expired, please start again',
  })

  if (verifyTwoFactorCode(secret, code) === null) {
    throw new ApiError(400, 'Incorrect code', { code: 'Incorrect code' }, 'CODE_INVALID')
  }

  const twoFactorToken = signToken(TOKEN_PURPOSE.TWO_FACTOR_VERIFIED, { email, secret }, '2h')
  res.json({ twoFactorToken })
}

export async function register(req, res) {
  const data = req.body
  const front = req.files?.documentFront?.[0]
  const back = req.files?.documentBack?.[0]
  const supporting = req.files?.supportingDocument?.[0]
  if (!front || !back || !supporting) {
    const details = {}
    if (!front) details.documentFront = 'Front image is required'
    if (!back) details.documentBack = 'Back image is required'
    if (!supporting) details.supportingDocument = 'A photo of you holding your document is required'
    throw new ApiError(400, Object.values(details)[0], details, 'VALIDATION_ERROR')
  }

  // Two-factor is optional: only enabled when the person finished the setup step
  let twoFactor = null
  if (data.twoFactorToken) {
    twoFactor = verifyToken(data.twoFactorToken, TOKEN_PURPOSE.TWO_FACTOR_VERIFIED, {
      code: 'TWO_FACTOR_SETUP_EXPIRED',
      message: 'Two-factor setup expired, please set it up again',
    })
    if (twoFactor.email !== data.email) {
      throw new ApiError(400, 'Two-factor setup does not match this email, please set it up again', undefined, 'TWO_FACTOR_SETUP_EXPIRED')
    }
  }

  const { phone, referrer } = await assertAccountInfoAvailable(data)

  const user = new User({
    fullName: data.fullName,
    email: data.email,
    phone,
    phoneCountry: data.phoneCountry,
    referredBy: referrer?._id ?? null,
    identity: {
      documentType: data.documentType,
      frontImage: front.filename,
      backImage: back.filename,
      supportingImage: supporting?.filename,
    },
    twoFactor: twoFactor ? { enabled: true, secret: twoFactor.secret } : { enabled: false },
    // The face is saved on the face page right after the email code
    face: { status: FACE_STATUS.NONE },
    // Accounts work as soon as the email is verified and the face is saved
    status: USER_STATUS.APPROVED,
    termsAcceptedAt: new Date(),
    applicationId: await nextApplicationId(),
  })

  if (twoFactor) user.twoFactor.secret = sealField(twoFactor.secret, user._id)
  await user.save()

  let emailSent = true
  try {
    await issueVerificationCode(user, { enforceCooldown: false })
  } catch (err) {
    if (err.code !== 'EMAIL_SEND_FAILED') throw err
    emailSent = false
  }

  res.status(201).json({ email: user.email, emailSent })
}

// ---- Email verification ----

export async function verifyEmail(req, res) {
  const { email, code } = req.body
  const user = await User.findOne({ email }).select('+emailVerification')
  if (!user) throw new ApiError(400, 'Incorrect code', { code: 'Incorrect code' }, 'CODE_INVALID')
  if (user.emailVerified) throw new ApiError(400, 'Email is already verified', undefined, 'ALREADY_VERIFIED')

  await confirmVerificationCode(user, code)
  if (user.status === USER_STATUS.REJECTED || user.accountStatus === ACCOUNT_STATUS.LOCKED || user.deletedAt) return res.json(await applicationSummary(user))
  // Straight on to the face page to save the face, which signs the person in
  startFaceStep(res, user, TOKEN_PURPOSE.FACE_ENROL)
}

export async function resendVerification(req, res) {
  const { email } = req.body
  const user = await User.findOne({ email }).select('+emailVerification')
  // Same response whether the account exists or not
  if (!user || user.emailVerified) return res.json({ resendAfter: 60 })

  const result = await issueVerificationCode(user)
  res.json(result)
}

// ---- Login: email or phone, then the face check (no password) ----

/**
 * An account with a saved face goes to the face page to verify it. No account, or no saved face yet:
 * an email code first, and the reply is the same either way. The account's state (locked, rejected)
 * is told only after the face check (face/session.js).
 */
export async function login(req, res) {
  const user = await User.findOne(accountQuery(req.body)).select('+emailVerification')
  if (user && (await hasFace(user.id))) return startFaceStep(res, user, TOKEN_PURPOSE.FACE_PENDING, req.body.remember)
  if (user) {
    await issueVerificationCode(user).catch((err) => console.warn(`Login code not sent: ${err.code ?? err.message}`))
  }
  res.json({ requiresEmailCode: true })
}

/** The email code for an account with no saved face yet: then the face page saves one. */
export async function loginEmailCode(req, res) {
  const user = await User.findOne(accountQuery(req.body)).select('+emailVerification')
  if (!user) throw new ApiError(400, 'Incorrect code', { code: 'Incorrect code' }, 'CODE_INVALID')
  await confirmVerificationCode(user, req.body.code)
  startFaceStep(res, user, TOKEN_PURPOSE.FACE_ENROL, req.body.remember)
}

/** Whether this browser is at the 2FA step of a sign-in (after its face check). */
export function loginState(req, res) {
  let twoFactor = true
  try {
    verifyToken(req.cookies?.[LOGIN_2FA_COOKIE] ?? '', TOKEN_PURPOSE.LOGIN_2FA)
  } catch {
    twoFactor = false
  }
  res.json({ twoFactor })
}

/** The authenticator code, after the face check: the face pass set the 2FA step cookie. */
export async function loginTwoFactor(req, res) {
  const { code } = req.body
  const { sub, remember, fa, fid } = verifyToken(req.cookies?.[LOGIN_2FA_COOKIE] ?? '', TOKEN_PURPOSE.LOGIN_2FA, {
    code: 'LOGIN_EXPIRED',
    message: 'Login session expired, please sign in again',
  })

  const user = await User.findById(sub).select('+twoFactor.secret +twoFactor.lastUsedStep')
  if (!user || user.deletedAt || user.status === USER_STATUS.REJECTED || user.accountStatus === ACCOUNT_STATUS.LOCKED) {
    throw new ApiError(401, 'Login session expired, please sign in again', undefined, 'LOGIN_EXPIRED')
  }

  const step = verifyTwoFactorCode(openField(user.twoFactor.secret, user._id), code, user.twoFactor.lastUsedStep)
  if (step === null) throw new ApiError(400, 'Incorrect code', { code: 'Incorrect code' }, 'CODE_INVALID')

  user.twoFactor.lastUsedStep = step
  await user.save()

  res.clearCookie(LOGIN_2FA_COOKIE)
  startSession(res, user, { remember, face: { at: fa, id: fid } })
}

export function logout(req, res) {
  res.clearCookie(SESSION_COOKIE)
  res.clearCookie(LOGIN_2FA_COOKIE)
  res.json({ message: 'Logged out' })
}

export function me(req, res) {
  res.json({ user: req.user })
}
