// Data at rest: AES-256-GCM under keys derived (HKDF-SHA-256) from the server's storage key
// (face/keys.js), one key per kind of data.
//   Files (ID photos, certificates, Zelle QR, support screenshots): "IPS1", a 12-byte IV, the
//   ciphertext, the 16-byte tag; the file name is the associated data, so one file can't stand in
//   for another.
//   Fields (2FA secrets): "v1:" + base64(IV | ciphertext | tag); the owner's id is the associated data.
import fs from 'fs'
import path from 'path'
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'crypto'
import ApiError from './ApiError.js'

const MAGIC = Buffer.from('IPS1')
const IV = 12
const TAG = 16
const FIELD_PREFIX = 'v1:'
let fileKey
let fieldKey

const derive = (storageKey, label) => Buffer.from(hkdfSync('sha256', storageKey, Buffer.alloc(0), label, 32))

/** Sets the keys from the storage key; runs at start, before any file or field is read or written. */
export function initAtRest(storageKey) {
  fileKey = derive(storageKey, 'ips/at-rest/files/v1')
  fieldKey = derive(storageKey, 'ips/at-rest/fields/v1')
}

function seal(key, plaintext, aad) {
  if (!key) throw new Error('at-rest keys are not loaded')
  const iv = randomBytes(IV)
  const c = createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(Buffer.from(aad))
  const ct = Buffer.concat([c.update(plaintext), c.final()])
  return Buffer.concat([iv, ct, c.getAuthTag()])
}

/** Throws when the data was changed or sealed for another aad. */
function open(key, sealed, aad) {
  if (!key) throw new Error('at-rest keys are not loaded')
  if (sealed.length < IV + TAG) throw new Error('sealed data too short')
  const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, IV), { authTagLength: TAG })
  d.setAAD(Buffer.from(aad))
  d.setAuthTag(sealed.subarray(sealed.length - TAG))
  return Buffer.concat([d.update(sealed.subarray(IV, sealed.length - TAG)), d.final()])
}

export const isSealedFile = (buf) => buf.length >= MAGIC.length && buf.subarray(0, MAGIC.length).equals(MAGIC)
export const sealFile = (plaintext, name) => Buffer.concat([MAGIC, seal(fileKey, plaintext, path.basename(name))])
export function openFile(sealed, name) {
  if (!isSealedFile(sealed)) throw new Error('file is not sealed')
  return open(fileKey, sealed.subarray(MAGIC.length), path.basename(name))
}

/** Writes a file sealed, by rename, so a reader never sees half of it. */
export function writeSealedFile(filePath, plaintext) {
  const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, sealFile(plaintext, filePath), { mode: 0o600 })
  fs.renameSync(tmp, filePath)
}

export const isSealedField = (value) => typeof value === 'string' && value.startsWith(FIELD_PREFIX)
export const sealField = (text, owner) => FIELD_PREFIX + seal(fieldKey, Buffer.from(text, 'utf8'), String(owner)).toString('base64')
/**
 * A 2FA secret as read from the model. Its schema (models/User.js, Admin.js) already encrypts it with
 * utils/secretBox.js; a secret sealed here by an earlier build ("v1:") is opened too.
 */
export const readTwoFactorSecret = (value, owner) => (isSealedField(value) ? openField(value, owner) : value)
export function openField(value, owner) {
  if (!isSealedField(value)) throw new Error('field is not sealed')
  return open(fieldKey, Buffer.from(value.slice(FIELD_PREFIX.length), 'base64'), String(owner)).toString('utf8')
}

/**
 * Sends a private file, opened in memory; a missing, unsealed or changed file is a 404.
 * downloadAs: the name to save it under (Content-Disposition: attachment); cache: its Cache-Control.
 */
export async function sendPrivateFile(res, dir, filename, { downloadAs, cache = 'private, no-store' } = {}) {
  const name = path.basename(filename)
  let plaintext
  try {
    plaintext = openFile(await fs.promises.readFile(path.join(path.resolve(dir), name)), name)
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`private file ${name} not served: ${err.message}`)
    throw new ApiError(404, 'File not found')
  }
  res.set('Cache-Control', cache)
  if (downloadAs) res.attachment(downloadAs)
  res.type(path.extname(name)).send(plaintext)
}
