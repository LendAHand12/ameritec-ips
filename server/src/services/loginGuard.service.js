import ApiError from '../utils/ApiError.js'

// Per-account throttle on top of the per-IP rate limit: guessing a password or 2FA code from many IPs still gets stopped
export const MAX_FAILED_ATTEMPTS = 5
export const LOCK_MINUTES = 15

/** Throws while the account is in its cool-down. `doc` must be loaded with +loginAttempts. */
export function assertNotLocked(doc) {
  const until = doc?.loginAttempts?.lockedUntil
  if (until && until > new Date()) {
    const minutes = Math.ceil((until - Date.now()) / 60_000)
    throw new ApiError(429, `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`, { retryAfterMinutes: minutes }, 'ACCOUNT_TEMP_LOCKED')
  }
}

/** Counts a wrong password / code (atomically); the 5th in a row starts the cool-down. */
export async function recordFailure(Model, id) {
  const updated = await Model.findOneAndUpdate({ _id: id }, { $inc: { 'loginAttempts.count': 1 } }, { new: true }).select('+loginAttempts')
  if (updated?.loginAttempts?.count >= MAX_FAILED_ATTEMPTS) {
    await Model.updateOne({ _id: id }, { $set: { 'loginAttempts.count': 0, 'loginAttempts.lockedUntil': new Date(Date.now() + LOCK_MINUTES * 60_000) } })
  }
}

export async function clearFailures(Model, doc) {
  if (doc?.loginAttempts?.count || doc?.loginAttempts?.lockedUntil) {
    await Model.updateOne({ _id: doc._id }, { $unset: { loginAttempts: 1 } })
  }
}
