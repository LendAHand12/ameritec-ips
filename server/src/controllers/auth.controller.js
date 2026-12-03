import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'
import env from '../config/env.js'
import User, { ACCOUNT_STATUS, FACE_STATUS, ID_REVIEW, USER_STATUS } from '../models/User.js'
import ApiError from '../utils/ApiError.js'
import { normalizePhone } from '../utils/normalize.js'
import { applicationSummary, nextApplicationId } from '../utils/applicationId.js'
import { TOKEN_PURPOSE, signToken, verifyToken } from '../utils/tokens.js'
import { SESSION_COOKIE } from '../middlewares/auth.js'
import { generateTwoFactorSecret, verifyTwoFactorCode } from '../services/twoFactor.service.js'
import { confirmVerificationCode, issueVerificationCode } from '../services/emailVerification.service.js'
import { assertNotLocked, clearFailures, recordFailure } from '../services/loginGuard.service.js'
import { removeUnverifiedAccounts } from '../services/accountCleanup.service.js'
import { RESEND_COOLDOWN_SECONDS, issuePasswordResetCode, resetPasswordWithCode } from '../services/passwordReset.service.js'
import { readTwoFactorSecret } from '../utils/atRest.js'

// Compared against when the account doesn't exist so response time doesn't reveal it
const DUMMY_HASH = bcrypt.hashSync('dummy-password', 12)

/** Checks phone validity, email/phone uniqueness and the referral code. Throws with per-field details. */
async function assertAccountInfoAvailable({ email, phoneCountry, phoneNumber, referralCode }) {
  const details = {}

  const phone = normalizePhone(phoneNumber, phoneCountry)
  if (!phone) details.phoneNumber = 'Invalid phone number'

  const [emailTaken, phoneTaken, referrer] = await Promise.all([
    // Only confirmed accounts block a sign-up: someone can't squat an email or number by registering it without owning it
    User.exists({ email, emailVerified: true }),
    phone ? User.exists({ phone, emailVerified: true }) : null,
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
  // An earlier sign-up with this email / number that was never confirmed makes way for this one
  await removeUnverifiedAccounts({ $or: [{ email: data.email }, { phone }] })

  const user = new User({
    fullName: data.fullName,
    email: data.email,
    phone,
    phoneCountry: data.phoneCountry,
    password: data.password,
    referredBy: referrer?._id ?? null,
    identity: {
      documentType: data.documentType,
      frontImage: front.filename,
      backImage: back.filename,
      supportingImage: supporting?.filename,
      // All 3 are required here, so the set waits for an admin review from the start
      status: ID_REVIEW.PENDING,
      submittedAt: new Date(),
    },
    twoFactor: twoFactor ? { enabled: true, secret: twoFactor.secret } : { enabled: false },
    // The face is added later from Account & Security; it is needed only to withdraw commission
    face: { status: FACE_STATUS.NONE },
    // Accounts work as soon as the email is verified
    status: USER_STATUS.APPROVED,
    termsAcceptedAt: new Date(),
    applicationId: await nextApplicationId(),
  })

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
  // Signed in straight away; the face can be added later from Account & Security
  startSession(res, user)
}

export async function resendVerification(req, res) {
  const { email } = req.body
  const user = await User.findOne({ email }).select('+emailVerification')
  // Same response whether the account exists or not
  if (!user || user.emailVerified) return res.json({ resendAfter: 60 })

  const result = await issueVerificationCode(user)
  res.json(result)
}

// ---- Password reset ----

export async function forgotPassword(req, res) {
  const user = await User.findOne({ email: req.body.email, deletedAt: null }).select('+passwordReset')
  await issuePasswordResetCode(user)
  // Same answer whether or not the account exists
  res.json({ resendAfter: RESEND_COOLDOWN_SECONDS })
}

export async function resetPassword(req, res) {
  const { email, code, password } = req.body
  const user = await User.findOne({ email, deletedAt: null }).select('+passwordReset +password')
  await resetPasswordWithCode(user, code, password)
  res.json({ message: 'Password updated' })
}

// ---- Login: email or phone and the password, then the authenticator code when 2FA is on ----

export async function login(req, res) {
  const { password, remember } = req.body
  const user = await User.findOne(accountQuery(req.body)).select('+password +loginAttempts')
  if (user) assertNotLocked(user)
  const passwordOk = user ? await user.comparePassword(password) : await bcrypt.compare(password, DUMMY_HASH).then(() => false)
  if (!user || !passwordOk) {
    if (user) await recordFailure(User, user._id)
    throw new ApiError(401, 'Incorrect email/phone number or password', undefined, 'INVALID_CREDENTIALS')
  }

  if (user.accountStatus === ACCOUNT_STATUS.LOCKED) {
    throw new ApiError(403, 'Your account has been locked. Please contact support.', undefined, 'ACCOUNT_LOCKED')
  }
  if (!user.emailVerified) {
    throw new ApiError(403, 'Please verify your email address', { email: user.email }, 'EMAIL_NOT_VERIFIED')
  }
  // Password was correct, so it's safe to tell the applicant where their application stands
  if (user.status === USER_STATUS.REJECTED) {
    throw new ApiError(403, 'Your account application was not approved', await applicationSummary(user), 'ACCOUNT_REJECTED')
  }

  if (user.twoFactor?.enabled) {
    const loginToken = signToken(TOKEN_PURPOSE.LOGIN_2FA, { sub: user.id, remember }, '5m')
    return res.json({ requiresTwoFactor: true, loginToken })
  }

  await clearFailures(User, user)
  startSession(res, user, { remember })
}

export async function loginTwoFactor(req, res) {
  const { loginToken, code } = req.body
  const { sub, remember } = verifyToken(loginToken, TOKEN_PURPOSE.LOGIN_2FA, {
    code: 'LOGIN_EXPIRED',
    message: 'Login session expired, please sign in again',
  })

  const user = await User.findById(sub).select('+twoFactor.secret +twoFactor.lastUsedStep +loginAttempts')
  if (user) assertNotLocked(user)
  if (!user || user.deletedAt || user.status === USER_STATUS.REJECTED || user.accountStatus === ACCOUNT_STATUS.LOCKED) {
    throw new ApiError(401, 'Login session expired, please sign in again', undefined, 'LOGIN_EXPIRED')
  }

  const step = verifyTwoFactorCode(readTwoFactorSecret(user.twoFactor.secret, user._id), code, user.twoFactor.lastUsedStep)
  if (step === null) {
    await recordFailure(User, user._id)
    throw new ApiError(400, 'Incorrect code', { code: 'Incorrect code' }, 'CODE_INVALID')
  }

  user.twoFactor.lastUsedStep = step
  await user.save()
  await clearFailures(User, user)

  startSession(res, user, { remember })
}

export function logout(req, res) {
  res.clearCookie(SESSION_COOKIE)
  res.json({ message: 'Logged out' })
}

export function me(req, res) {
  res.json({ user: req.user })
}
