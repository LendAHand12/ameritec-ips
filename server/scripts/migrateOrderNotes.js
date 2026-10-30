// One-off: moves Order.manual.note into Order.internalNote so notes live in a single field.
import mongoose from 'mongoose'
import { connectDB } from '../src/config/db.js'
import Order from '../src/models/Order.js'

await connectDB()

// Raw collection access: manual.note is being dropped from the schema, so Mongoose would ignore it
const result = await Order.collection.updateMany(
  { 'manual.note': { $exists: true } },
  [
    {
      $set: {
        internalNote: { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ['$internalNote', ''] } }, 0] }, '$internalNote', '$manual.note'] },
      },
    },
    { $unset: 'manual.note' },
  ],
)
console.log(`Migrated ${result.modifiedCount} order note(s) (matched ${result.matchedCount})`)

await mongoose.disconnect()
