// The admin review of the 3 identity photos (User.js ID_REVIEW): the set goes to review as soon as all 3
// are in (at sign-up, or the last one from Account & Security), and is locked while it waits or once
// approved. A rejected set is removed, and the user uploads 3 new photos, which go to review again.
import fs from 'fs/promises'
import path from 'path'
import mongoose from 'mongoose'
import env from '../config/env.js'
import User, { ID_PHOTO_FIELDS, ID_REVIEW, hasIdPhotos, idPhotosStatus } from '../models/User.js'

/** Sets a loaded user's photos waiting for review once all 3 are in (not saved here). */
export function submitIfComplete(user) {
  const status = idPhotosStatus(user)
  if (!hasIdPhotos(user) || status === ID_REVIEW.PENDING || status === ID_REVIEW.APPROVED) return false
  user.identity.status = ID_REVIEW.PENDING
  user.identity.submittedAt = new Date()
  return true
}

/** Deletes the photo files of a rejected set and clears them from a loaded user (not saved here). */
export async function removePhotos(user) {
  for (const f of ID_PHOTO_FIELDS) {
    const name = user.identity?.[f]
    if (name) await fs.rm(path.join(env.kyc.dir, path.basename(name)), { force: true })
    user.identity[f] = undefined
  }
}

const MIGRATION = 'identity-photo-review'

/**
 * One-off, at start: every account gets its photo review status. A complete set an admin reviewed
 * before (the account has reviewedBy, from when the documents were reviewed) is approved; a complete
 * set nobody reviewed waits for review; an incomplete one has none.
 */
export async function migrateIdentityReview() {
  const done = mongoose.connection.collection('migrations')
  if (await done.findOne({ _id: MIGRATION })) return
  const complete = { $and: ID_PHOTO_FIELDS.map((f) => ({ [`identity.${f}`]: { $nin: [null, ''] } })) }
  const unset = { 'identity.status': { $exists: false } }
  const at = new Date()
  await User.collection.updateMany({ identity: null }, { $set: { identity: {} } })
  const approved = await User.collection.updateMany(
    { ...unset, ...complete, reviewedBy: { $exists: true, $ne: null } },
    [{ $set: { 'identity.status': ID_REVIEW.APPROVED, 'identity.submittedAt': { $ifNull: ['$emailVerifiedAt', '$createdAt'] }, 'identity.reviewedAt': { $ifNull: ['$reviewedAt', at] }, 'identity.reviewedBy': '$reviewedBy' } }],
  )
  const pending = await User.collection.updateMany({ ...unset, ...complete }, [{ $set: { 'identity.status': ID_REVIEW.PENDING, 'identity.submittedAt': { $ifNull: ['$emailVerifiedAt', '$createdAt'] } } }])
  await User.collection.updateMany(unset, { $set: { 'identity.status': ID_REVIEW.NONE } })
  await done.insertOne({ _id: MIGRATION, at, approved: approved.modifiedCount, pending: pending.modifiedCount })
  if (pending.modifiedCount) console.log(`identity: ${pending.modifiedCount} photo set(s) waiting for an admin review`)
}
