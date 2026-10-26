import fs from 'fs'
import path from 'path'
import { randomBytes } from 'crypto'
import { KEM, SIG } from './envelope-server.js'

const subtle = globalThis.crypto.subtle

// file name and size: the private keys as FIPS 203/204 seeds, the public keys raw
const FILES = {
  kemSeed: ['mlkem768.seed', 64],
  kemPub: ['mlkem768.pub', 1184],
  sigSeed: ['mldsa44.seed', 32],
  sigPub: ['mldsa44.pub', 1312],
  storage: ['storage.key', 32],
}

/**
 * The server's face keys from dir: ML-KEM-768 and ML-DSA-44 key pairs and the 32-byte storage key.
 * Made on first start; private files are owner-only and never overwritten. A partial or
 * mismatched set stops the server.
 */
export async function loadKeys(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const present = Object.values(FILES).filter(([name]) => fs.existsSync(path.join(dir, name))).length
  if (present === 0) await makeKeys(dir)
  else if (present !== Object.keys(FILES).length) throw new Error(`face keys in ${dir} are incomplete`)

  const raw = {}
  for (const [k, [name, len]] of Object.entries(FILES)) {
    raw[k] = fs.readFileSync(path.join(dir, name))
    if (raw[k].length !== len) throw new Error(`${name} is ${raw[k].length} bytes, expected ${len}`)
  }
  const keys = {
    kemPub: raw.kemPub,
    sigPub: raw.sigPub,
    storageKey: raw.storage,
    kemPriv: await subtle.importKey('raw-seed', raw.kemSeed, KEM, false, ['decapsulateBits']),
    sigPriv: await subtle.importKey('raw-seed', raw.sigSeed, SIG, false, ['sign']),
  }
  raw.kemSeed.fill(0)
  raw.sigSeed.fill(0)

  // Pairwise check: refuse to start on a mismatched or corrupt key set
  const kemPubKey = await subtle.importKey('raw-public', keys.kemPub, KEM, false, ['encapsulateBits'])
  const enc = await subtle.encapsulateBits(KEM, kemPubKey)
  const ss = await subtle.decapsulateBits(KEM, keys.kemPriv, enc.ciphertext)
  if (!Buffer.from(ss).equals(Buffer.from(enc.sharedKey))) throw new Error('mlkem768 key pair mismatch')
  const sigPubKey = await subtle.importKey('raw-public', keys.sigPub, SIG, false, ['verify'])
  const probe = new Uint8Array([1, 2, 3])
  if (!(await subtle.verify(SIG, sigPubKey, await subtle.sign(SIG, keys.sigPriv, probe), probe))) {
    throw new Error('mldsa44 key pair mismatch')
  }
  return keys
}

async function makeKeys(dir) {
  const kem = await subtle.generateKey(KEM, true, ['encapsulateBits', 'decapsulateBits'])
  const sig = await subtle.generateKey(SIG, true, ['sign', 'verify'])
  const write = (name, data, mode) => fs.writeFileSync(path.join(dir, name), Buffer.from(data), { flag: 'wx', mode })
  write(FILES.kemSeed[0], await subtle.exportKey('raw-seed', kem.privateKey), 0o600)
  write(FILES.sigSeed[0], await subtle.exportKey('raw-seed', sig.privateKey), 0o600)
  write(FILES.storage[0], randomBytes(32), 0o600)
  write(FILES.kemPub[0], await subtle.exportKey('raw-public', kem.publicKey), 0o644)
  write(FILES.sigPub[0], await subtle.exportKey('raw-public', sig.publicKey), 0o644)
  console.log(`face: made new keys in ${dir}`)
}
