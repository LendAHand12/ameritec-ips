// One-off: stores every user's fullName without accents and in UPPERCASE ("Nguyễn Văn Đức" → "NGUYEN VAN DUC").
// Dry run by default (prints what would change); pass --apply to write.
//   node scripts/formatUserNames.js           # preview
//   node scripts/formatUserNames.js --apply   # update the database
import mongoose from 'mongoose'
import { connectDB } from '../src/config/db.js'
import User from '../src/models/User.js'
import { formatFullName } from '../src/utils/normalize.js'

const apply = process.argv.includes('--apply')

await connectDB()

// Raw collection access: skips validation/hooks and also covers soft-deleted users
const users = await User.collection.find({}, { projection: { fullName: 1 } }).toArray()
const changes = users
  .filter((u) => typeof u.fullName === 'string' && formatFullName(u.fullName) !== u.fullName)
  .map((u) => ({ _id: u._id, from: u.fullName, to: formatFullName(u.fullName) }))

for (const c of changes) console.log(`${c.from}  →  ${c.to}`)

if (apply && changes.length) {
  const result = await User.collection.bulkWrite(changes.map((c) => ({ updateOne: { filter: { _id: c._id }, update: { $set: { fullName: c.to } } } })))
  console.log(`\nUpdated ${result.modifiedCount} user(s) (of ${users.length})`)
} else {
  console.log(`\n${changes.length} of ${users.length} user(s) need formatting.${changes.length ? ' Run again with --apply to update them.' : ''}`)
}

await mongoose.disconnect()
