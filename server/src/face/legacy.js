// One-off, at start (server.js, after initFace): the face step of KYC counts only through this face
// check. Faces from the old FaceTec flow (approved, pending or rejected, with its fields and photos)
// are cleared, so those accounts save their face again from Account & Security. Until they do, they
// cannot withdraw, and commission their purchases earn their referrers stays pending
// (commission.service.js). Commission already released stays as it is; withdrawals already
// requested are left to the admins.
import fs from 'fs/promises'
import path from 'path'
import mongoose from 'mongoose'
import env from '../config/env.js'
import User, { FACE_STATUS } from '../models/User.js'
import { withSavedFace } from './routes.js'

const MIGRATION = 'reset-facetec-faces'
const LEGACY_FIELDS = ['faceTecTid', 'ageEstimate', 'faceScanSession', 'face.image']

/** Clears every face not saved with this face check. Returns the accounts reset. */
export async function resetLegacyFaces() {
  const users = await User.collection
    .find({
      $or: [
        { faceVerified: true },
        { 'face.status': { $in: [FACE_STATUS.PENDING, FACE_STATUS.APPROVED, FACE_STATUS.REJECTED] } },
        ...LEGACY_FIELDS.map((f) => ({ [f]: { $exists: true } })),
      ],
    })
    .project({ _id: 1, face: 1 })
    .toArray()
  if (!users.length) return 0
  // A face saved with this face check stays as it is
  const kept = await withSavedFace(users.map((u) => u._id))
  const reset = users.filter((u) => !kept.has(String(u._id)))
  // The old flow's face photos go from every account
  for (const u of users) {
    if (u.face?.image) await fs.rm(path.join(env.kyc.dir, path.basename(u.face.image)), { force: true })
  }
  if (reset.length) {
    await User.collection.updateMany(
      { _id: { $in: reset.map((u) => u._id) } },
      { $set: { faceVerified: false, face: { status: FACE_STATUS.NONE } }, $unset: Object.fromEntries(LEGACY_FIELDS.filter((f) => f !== 'face.image').map((f) => [f, 1])) },
    )
  }
  // The old fields go from the kept accounts too
  await User.collection.updateMany({ $or: LEGACY_FIELDS.map((f) => ({ [f]: { $exists: true } })) }, { $unset: Object.fromEntries(LEGACY_FIELDS.map((f) => [f, 1])) })
  return reset.length
}

/** resetLegacyFaces, once per database. */
export async function migrateLegacyFaces() {
  const done = mongoose.connection.collection('migrations')
  if (await done.findOne({ _id: MIGRATION })) return
  const count = await resetLegacyFaces()
  await done.insertOne({ _id: MIGRATION, at: new Date(), count })
  if (count) console.log(`face: ${count} account(s) with a face from before this face check must save it again`)
}
