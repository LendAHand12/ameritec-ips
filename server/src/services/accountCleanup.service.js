import fs from 'fs'
import path from 'path'
import env from '../config/env.js'
import User from '../models/User.js'

const DAY = 24 * 60 * 60 * 1000

const removeKycFiles = (user) =>
  Promise.all(
    Object.values(user.identity?.toObject?.() ?? user.identity ?? {})
      .filter((v) => typeof v === 'string' && /\.(jpg|png|webp)$/.test(v))
      .map((name) => fs.promises.unlink(path.join(path.resolve(env.kyc.dir), path.basename(name))).catch(() => {})),
  )

/**
 * Deletes sign-ups that never confirmed their email, together with their ID photos.
 * Accounts that already referred someone are kept so the referral tree stays intact.
 */
export async function removeUnverifiedAccounts(filter = {}) {
  const users = await User.find({ emailVerified: false, deletedAt: null, ...filter }).select('identity')
  let removed = 0
  for (const user of users) {
    if (await User.exists({ referredBy: user._id })) continue
    await removeKycFiles(user)
    await User.deleteOne({ _id: user._id, emailVerified: false })
    removed++
  }
  return removed
}

/** Background job: abandoned sign-ups would otherwise pile up (and keep their ID photos on disk) forever. */
export function startUnverifiedCleanup(intervalMs = 60 * 60 * 1000) {
  const tick = () =>
    removeUnverifiedAccounts({ createdAt: { $lt: new Date(Date.now() - env.unverifiedAccountDays * DAY) } })
      .then((n) => n && console.log(`Removed ${n} unverified sign-up(s)`))
      .catch((err) => console.error('Unverified sign-up cleanup failed:', err.message))
  tick()
  return setInterval(tick, intervalMs)
}
