import fs from 'fs'
import path from 'path'
import jwt from 'jsonwebtoken'
import env from '../config/env.js'
import User, { FACE_STATUS, ID_REVIEW, idPhotosStatus, kycStatusOf } from '../models/User.js'
import ApiError from '../utils/ApiError.js'
import { ensureApplicationId } from '../utils/applicationId.js'
import { normalizePhone } from '../utils/normalize.js'
import { SESSION_COOKIE } from '../middlewares/auth.js'
import { TOKEN_PURPOSE, signToken, verifyToken } from '../utils/tokens.js'
import { generateTwoFactorSecret, verifyTwoFactorCode } from '../services/twoFactor.service.js'
import { assertSensitiveAuth, assertTwoFactor } from '../services/withdrawal.service.js'
import { submitIfComplete } from '../services/identity.service.js'
import { sealField, sendPrivateFile } from '../utils/atRest.js'

const REMEMBER_ME_EXPIRES_IN = '30d'

/**
 * Gives this device a brand-new session cookie. Used after something invalidated older sessions
 * (password change, "sign out everywhere"), so the person doing it isn't thrown out too. Its face check carries over.
 */
function reissueSession(req, res, user) {
  const old = jwt.decode(req.cookies?.[SESSION_COOKIE] ?? '')
  // A "remember me" login lasts 30 days: keep that promise
  const remember = !!old && old.exp - old.iat >= 29 * 24 * 60 * 60
  const face = old?.fa ? { fa: old.fa, fid: old.fid } : {}
  const token = signToken(TOKEN_PURPOSE.SESSION, { sub: user.id, ...face }, remember ? REMEMBER_ME_EXPIRES_IN : env.jwt.expiresIn)
  const { exp } = jwt.decode(token)
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: env.isProd,
    sameSite: 'lax',
    ...(remember && { maxAge: exp * 1000 - Date.now() }),
  })
}

/** Profile + security facts for the Account & Security page (the person's own details, shown in full). */
export async function getAccount(req, res) {
  const user = req.user
  await ensureApplicationId(user)
  res.json({
    profile: {
      fullName: user.fullName,
      email: user.email,
      phone: user.phone,
      phoneCountry: user.phoneCountry ?? null,
      applicationId: user.applicationId,
      referralCode: user.referralCode,
      createdAt: user.createdAt,
      status: user.status,
      // Complete with the 3 identity photos and the face (User.js)
      kycStatus: kycStatusOf(user),
      accountStatus: user.accountStatus,
      emailVerified: !!user.emailVerified,
    },
    identity: {
      documentType: user.identity?.documentType ?? null,
      submittedAt: user.emailVerifiedAt ?? user.createdAt,
      reviewedAt: user.reviewedAt ?? null,
      faceVerified: !!user.faceVerified,
      // KYC needs both: the 3 photos (document front, back, and the person holding it), approved by an admin, and the face
      photos: identityPhotos(user),
      // Added from here; approved once saved with its liveness check passed
      face: {
        status: user.faceVerified ? FACE_STATUS.APPROVED : FACE_STATUS.NONE,
        submittedAt: user.faceVerified ? (user.face?.submittedAt ?? null) : null,
      },
    },
    security: {
      twoFactorEnabled: !!user.twoFactor?.enabled,
      passwordChangedAt: user.passwordChangedAt ?? null,
    },
  })
}

const PHOTO_FIELDS = { front: 'frontImage', back: 'backImage', selfie: 'supportingImage' }

// The 3 photos and their admin review (services/identity.service.js): locked while they wait for it
// or once approved; a rejected set was removed, and 3 new photos go to review again
const identityPhotos = (user) => {
  const photos = { front: !!user.identity?.frontImage, back: !!user.identity?.backImage, selfie: !!user.identity?.supportingImage }
  const status = idPhotosStatus(user)
  return {
    ...photos,
    complete: photos.front && photos.back && photos.selfie,
    status,
    locked: status === ID_REVIEW.PENDING || status === ID_REVIEW.APPROVED,
    rejectionReason: status === ID_REVIEW.REJECTED ? (user.identity?.rejectionReason ?? null) : null,
  }
}

/**
 * Adds a missing photo, or replaces one while the set is incomplete. The last of the 3 sends the set to
 * an admin review, and it can't be changed here while it waits or once approved.
 */
export async function uploadIdentityPhoto(req, res) {
  const field = PHOTO_FIELDS[req.params.side]
  if (!field) throw new ApiError(404, 'Unknown photo')
  const discard = () => (req.file ? fs.promises.unlink(req.file.path).catch(() => {}) : undefined)
  if (!req.file) throw new ApiError(400, 'Choose a photo', { photo: 'Choose a photo' }, 'VALIDATION_ERROR')

  const user = await User.findById(req.user._id)
  if (identityPhotos(user).locked) {
    await discard()
    throw new ApiError(409, 'Your 3 photos are submitted and can no longer be changed. Contact support if something is wrong.', undefined, 'IDENTITY_PHOTOS_LOCKED')
  }
  const previous = user.identity?.[field]
  user.identity[field] = req.file.filename
  submitIfComplete(user)
  await user.save()
  if (previous) await fs.promises.unlink(path.join(path.resolve(env.kyc.dir), path.basename(previous))).catch(() => {})
  res.status(201).json({ photos: identityPhotos(user) })
}

/** One of the signed-in user's own identity photos. */
export async function getIdentityImage(req, res) {
  const field = PHOTO_FIELDS[req.params.side]
  const filename = field && req.user.identity?.[field]
  if (!filename) throw new ApiError(404, 'Image not found')
  await sendPrivateFile(res, env.kyc.dir, filename)
}

/** Changes the phone number used for sign-in. Needs a fresh authenticator code, or the password without 2FA. */
export async function updatePhone(req, res) {
  const { phoneCountry, phoneNumber } = req.body
  const phone = normalizePhone(phoneNumber, phoneCountry)
  if (!phone) throw new ApiError(400, 'Invalid phone number', { phoneNumber: 'Invalid phone number' })
  if (phone === req.user.phone) throw new ApiError(400, 'That is already your phone number', { phoneNumber: 'Same as your current number' })
  if (await User.exists({ phone, _id: { $ne: req.user._id } })) {
    throw new ApiError(409, 'Phone number is already registered', { phoneNumber: 'Phone number is already registered' })
  }

  await assertSensitiveAuth(req.user._id, req.body)
  const user = await User.findById(req.user._id)
  user.phone = phone
  user.phoneCountry = phoneCountry
  await user.save()
  res.json({ phone: user.phone })
}

/** Needs the current password and an authenticator code; every other device is signed out. */
export async function changePassword(req, res) {
  const { currentPassword, newPassword, code } = req.body
  const user = await User.findById(req.user._id).select('+password')
  if (!(await user.comparePassword(currentPassword))) {
    throw new ApiError(400, 'Incorrect current password', { currentPassword: 'Incorrect password' }, 'WRONG_PASSWORD')
  }
  if (await user.comparePassword(newPassword)) {
    throw new ApiError(400, 'Choose a password you haven’t used just now', { newPassword: 'Same as your current password' })
  }

  // The current password was just checked, so users without two-factor have nothing more to prove
  await assertSensitiveAuth(user._id, { code, password: currentPassword })
  const fresh = await User.findById(user._id).select('+password')
  fresh.password = newPassword
  fresh.passwordChangedAt = new Date()
  await fresh.save()
  reissueSession(req, res, fresh)
  res.json({ passwordChangedAt: fresh.passwordChangedAt })
}

/** The session this request belongs to (we don't keep a device list: sessions are signed tokens). */
export function getSession(req, res) {
  const payload = jwt.decode(req.cookies?.[SESSION_COOKIE] ?? '')
  res.json({
    current: {
      signedInAt: payload?.iat ? new Date(payload.iat * 1000) : null,
      expiresAt: payload?.exp ? new Date(payload.exp * 1000) : null,
      ip: req.ip,
      userAgent: req.get('user-agent') ?? null,
    },
  })
}

/** Signs out every other device, keeping this one. */
export async function signOutOtherSessions(req, res) {
  const user = await User.findById(req.user._id)
  user.sessionsRevokedAt = new Date()
  await user.save()
  reissueSession(req, res, user)
  res.json({ revokedAt: user.sessionsRevokedAt })
}

// ---- Two-factor authentication (optional: switch it on or off from here) ----

const wrongPassword = () => new ApiError(400, 'Incorrect password', { password: 'Incorrect password' }, 'PASSWORD_INVALID')

/** Step 1: confirm the password, get a QR code + secret. Nothing is saved until the code is verified. */
export async function setupTwoFactor(req, res) {
  const user = await User.findById(req.user._id).select('+password')
  if (user.twoFactor?.enabled) throw new ApiError(409, 'Two-factor authentication is already on')
  if (!(await user.comparePassword(req.body.password))) throw wrongPassword()
  const { secret, qrCode } = await generateTwoFactorSecret(user.email)
  const setupToken = signToken(TOKEN_PURPOSE.TWO_FACTOR_SETUP, { sub: user.id, secret }, '15m')
  res.json({ secret, qrCode, setupToken })
}

/** Step 2: a valid code from the authenticator app turns it on. */
export async function enableTwoFactor(req, res) {
  const { sub, secret } = verifyToken(req.body.setupToken, TOKEN_PURPOSE.TWO_FACTOR_SETUP, {
    code: 'TWO_FACTOR_SETUP_EXPIRED',
    message: 'Setup expired, please start again',
  })
  if (sub !== req.user.id) throw new ApiError(400, 'Setup expired, please start again', undefined, 'TWO_FACTOR_SETUP_EXPIRED')
  const step = verifyTwoFactorCode(secret, req.body.code)
  if (step === null) throw new ApiError(400, 'Incorrect code', { code: 'Incorrect code' }, 'CODE_INVALID')

  const user = await User.findById(req.user._id)
  user.twoFactor = { enabled: true, secret: sealField(secret, user._id), lastUsedStep: step }
  await user.save()
  res.json({ twoFactorEnabled: true })
}

/** Turning it off needs the password and a current code, so a stolen session can't weaken the account. */
export async function disableTwoFactor(req, res) {
  const user = await User.findById(req.user._id).select('+password')
  if (!user.twoFactor?.enabled) throw new ApiError(409, 'Two-factor authentication is already off')
  if (!(await user.comparePassword(req.body.password))) throw wrongPassword()
  await assertTwoFactor(user._id, req.body.code)
  const fresh = await User.findById(user._id)
  fresh.twoFactor = { enabled: false }
  await fresh.save()
  res.json({ twoFactorEnabled: false })
}
