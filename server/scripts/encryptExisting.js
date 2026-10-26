// Seals what was stored before data at rest was encrypted: the private files (ID photos,
// certificates, Zelle QR, support screenshots) and the users' and admins' 2FA secrets. What is
// already sealed is left as it is, so it may run again at any time.
//   node scripts/encryptExisting.js
import fs from 'fs'
import path from 'path'
import mongoose from 'mongoose'
import env from '../src/config/env.js'
import { loadKeys } from '../src/face/keys.js'
import { initAtRest, isSealedField, isSealedFile, sealField, writeSealedFile } from '../src/utils/atRest.js'

initAtRest((await loadKeys(env.face.keyDir)).storageKey)

let files = 0
for (const dir of [env.kyc.dir, env.certificates.dir, env.settingsDir, env.supportDir]) {
  if (!fs.existsSync(dir)) continue
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name)
    if (name === '.gitkeep' || name.endsWith('.tmp') || !fs.statSync(file).isFile()) continue
    const data = fs.readFileSync(file)
    if (isSealedFile(data)) continue
    writeSealedFile(file, data)
    data.fill(0)
    files++
  }
}

await mongoose.connect(env.mongodbUri)
let secrets = 0
for (const name of ['users', 'admins']) {
  const collection = mongoose.connection.collection(name)
  for await (const doc of collection.find({ 'twoFactor.secret': { $type: 'string' } }, { projection: { 'twoFactor.secret': 1 } })) {
    const secret = doc.twoFactor.secret
    if (isSealedField(secret)) continue
    // Only if it is still the plain secret read here
    const r = await collection.updateOne({ _id: doc._id, 'twoFactor.secret': secret }, { $set: { 'twoFactor.secret': sealField(secret, doc._id) } })
    secrets += r.modifiedCount
  }
}
await mongoose.disconnect()
console.log(`sealed ${files} files and ${secrets} 2FA secrets`)
