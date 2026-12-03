// Lists the accounts that share one face: every pair whose saved faces match at the match threshold
// (MATCH_THRESHOLD). New faces are refused when they match another account's (face/routes.js); this
// finds the pairs saved before that. An admin then rejects the face that should not be there, from
// the user's review in the admin panel. Reads only.
//   npm run faces:duplicates
import mongoose from 'mongoose'
import env from '../src/config/env.js'
import User from '../src/models/User.js'
import { findDuplicateFaces, initFace } from '../src/face/routes.js'

await mongoose.connect(env.mongodbUri)
await initFace()
const pairs = await findDuplicateFaces()
const users = new Map(
  (await User.find({ _id: { $in: pairs.flatMap((p) => [p.a, p.b]) } }).select('fullName email faceVerified face.status createdAt')).map((u) => [String(u._id), u]),
)
const show = (id) => {
  const u = users.get(id)
  return u ? `${u.fullName} <${u.email}> (${id}, face ${u.faceVerified ? 'approved' : (u.face?.status ?? 'none')}, joined ${u.createdAt?.toISOString().slice(0, 10)})` : `${id} (account gone)`
}
for (const p of pairs.sort((x, y) => y.score - x.score)) console.log(`${p.score.toFixed(3)}  ${show(p.a)}\n       ${show(p.b)}`)
console.log(pairs.length ? `${pairs.length} pair(s) of accounts share a face` : 'No two accounts share a face')
await mongoose.disconnect()
process.exit(0)
