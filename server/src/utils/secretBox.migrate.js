import Admin from '../models/Admin.js'
import User from '../models/User.js'
import { encryptSecret, isEncrypted } from './secretBox.js'

/** One-off, safe to repeat: 2FA seeds saved before encryption existed are encrypted in place (raw collection, so no setters run twice). */
export async function encryptStoredTwoFactorSecrets() {
  for (const Model of [User, Admin]) {
    const plain = await Model.collection.find({ 'twoFactor.secret': { $type: 'string', $not: /^enc:v1:/ } }, { projection: { 'twoFactor.secret': 1 } }).toArray()
    for (const doc of plain) {
      if (isEncrypted(doc.twoFactor.secret)) continue
      await Model.collection.updateOne({ _id: doc._id }, { $set: { 'twoFactor.secret': encryptSecret(doc.twoFactor.secret) } })
    }
    if (plain.length) console.log(`Encrypted ${plain.length} two-factor secret(s) in ${Model.collection.name}`)
  }
}
