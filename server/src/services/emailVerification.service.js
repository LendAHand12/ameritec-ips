import crypto from 'crypto'
import fs from 'fs/promises'
import path from 'path'
import env from '../config/env.js'
import User, { FACE_STATUS } from '../models/User.js'
import ApiError from '../utils/ApiError.js'
import { sendVerificationCodeEmail } from './mail.service.js'

const CODE_TTL_MINUTES = 10
const RESEND_COOLDOWN_SECONDS = 60
const MAX_ATTEMPTS = 5
// Wrong codes per account in a day, across every code: asking for a new code does not reset them
const MAX_DAILY_FAILURES = 10
const DAY_MS = 24 * 60 * 60 * 1000

const hashCode = (userId, code) => crypto.createHash('sha256').update(`${userId}:${code}`).digest('hex')

const tooMany = (since) =>
  new ApiError(429, 'Too many incorrect codes. Please try again later.', { retryAfter: Math.max(1, Math.ceil((since.getTime() + DAY_MS - Date.now()) / 1000)) }, 'TOO_MANY_ATTEMPTS')

/** Generates a new code, stores its hash on the user and emails it. `user` must include +emailVerification. */
export async function issueVerificationCode(user, { enforceCooldown = true } = {}) {
  const lastSentAt = user.emailVerification?.lastSentAt
  if (enforceCooldown && lastSentAt) {
    const waitSeconds = Math.ceil(RESEND_COOLDOWN_SECONDS - (Date.now() - lastSentAt.getTime()) / 1000)
    if (waitSeconds > 0) {
      throw new ApiError(429, `Please wait ${waitSeconds}s before requesting a new code`, { retryAfter: waitSeconds }, 'RESEND_COOLDOWN')
    }
  }

  const previous = user.emailVerification
  const sameDay = previous?.failuresSince && Date.now() - previous.failuresSince.getTime() < DAY_MS
  const failures = sameDay ? (previous.failures ?? 0) : 0
  if (failures >= MAX_DAILY_FAILURES) throw tooMany(previous.failuresSince)

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')
  user.emailVerification = {
    codeHash: hashCode(user._id, code),
    expiresAt: new Date(Date.now() + CODE_TTL_MINUTES * 60 * 1000),
    attempts: 0,
    lastSentAt: new Date(),
    failures,
    failuresSince: sameDay ? previous.failuresSince : new Date(),
  }
  await user.save()

  try {
    await sendVerificationCodeEmail(user, code, CODE_TTL_MINUTES)
  } catch (err) {
    console.error('Failed to send verification email:', err.code ?? '', err.response ?? err.message)
    // Nothing was delivered: restore the previous code and don't start the resend cooldown
    user.emailVerification = previous
    await user.save()
    throw new ApiError(502, "We couldn't send the email right now. Please try again in a moment.", undefined, 'EMAIL_SEND_FAILED')
  }

  return { resendAfter: RESEND_COOLDOWN_SECONDS }
}

/** Checks the code and marks the email as verified. `user` must include +emailVerification. */
export async function confirmVerificationCode(user, code) {
  const ev = user.emailVerification
  if (!ev?.codeHash || ev.expiresAt < new Date()) {
    throw new ApiError(400, 'Code has expired, please request a new one', undefined, 'CODE_EXPIRED')
  }
  // The try is counted before the comparison, in one update: parallel guesses cannot share a count
  const counted = await user.constructor.findOneAndUpdate(
    {
      _id: user._id,
      'emailVerification.codeHash': ev.codeHash,
      'emailVerification.attempts': { $not: { $gte: MAX_ATTEMPTS } },
      'emailVerification.failures': { $not: { $gte: MAX_DAILY_FAILURES } },
    },
    { $inc: { 'emailVerification.attempts': 1, 'emailVerification.failures': 1 } },
    { projection: { _id: 1 } },
  )
  if (!counted) {
    const now = (await user.constructor.findById(user._id).select('+emailVerification'))?.emailVerification
    if ((now?.failures ?? 0) >= MAX_DAILY_FAILURES) throw tooMany(now.failuresSince ?? new Date())
    throw new ApiError(400, 'Too many incorrect attempts, please request a new code', undefined, 'CODE_LOCKED')
  }

  const expected = Buffer.from(ev.codeHash, 'hex')
  const actual = Buffer.from(hashCode(user._id, code), 'hex')
  if (!crypto.timingSafeEqual(expected, actual)) {
    throw new ApiError(400, 'Incorrect code', { code: 'Incorrect code' }, 'CODE_INVALID')
  }

  user.emailVerified = true
  user.emailVerifiedAt = new Date()
  user.emailVerification = undefined
  await user.save()
}

// Sign-ups that never confirmed their email keep their ID photos 7 days, then lose them; the account
// stays, and its owner uploads them again from the account page after signing in
const UNVERIFIED_UPLOADS_KEEP_MS = 7 * DAY_MS
const ID_FILES = ['frontImage', 'backImage', 'supportingImage']

/** Deletes the ID photos of sign-ups older than 7 days whose email was never confirmed. Returns how many accounts. */
export async function sweepUnverifiedUploads() {
  const users = await User.find({
    emailVerified: false,
    // Never saved a face (a sign-up confirms its email before its face): older accounts that did KYC are left alone
    'face.status': FACE_STATUS.NONE,
    createdAt: { $lt: new Date(Date.now() - UNVERIFIED_UPLOADS_KEEP_MS) },
    $or: ID_FILES.map((f) => ({ [`identity.${f}`]: { $type: 'string' } })),
  }).select('identity')
  for (const u of users) {
    for (const f of ID_FILES) {
      const name = u.identity?.[f]
      if (name) await fs.rm(path.join(env.kyc.dir, path.basename(name)), { force: true })
    }
    await User.updateOne({ _id: u._id }, { $unset: Object.fromEntries(ID_FILES.map((f) => [`identity.${f}`, 1])), $set: { 'identity.status': 'none' } })
  }
  return users.length
}
