// Seals the private files stored before data at rest was encrypted (ID photos, certificates,
// Zelle QR, support screenshots). What is already sealed is left as it is, so it may run again at
// any time. 2FA secrets are not touched here: the server encrypts them itself at start
// (utils/secretBox.migrate.js).
//   node scripts/encryptExisting.js
import fs from 'fs'
import path from 'path'
import env from '../src/config/env.js'
import { loadKeys } from '../src/face/keys.js'
import { initAtRest, isSealedFile, writeSealedFile } from '../src/utils/atRest.js'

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

console.log(`sealed ${files} files`)
