import crypto from 'crypto'
import env from '../config/env.js'

// AES-256-GCM for small secrets stored in the database (2FA seeds). A leaked database dump alone can't use them.
const PREFIX = 'enc:v1:'
const key = env.dataKey
  ? crypto.createHash('sha256').update(env.dataKey).digest()
  : Buffer.from(crypto.hkdfSync('sha256', env.jwt.secret, '', 'ameritec-data-encryption', 32))

export const isEncrypted = (value) => typeof value === 'string' && value.startsWith(PREFIX)

export function encryptSecret(plain) {
  if (plain == null || plain === '' || isEncrypted(plain)) return plain
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()])
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}

/** Values saved before encryption was added (no prefix) are returned as they are. */
export function decryptSecret(stored) {
  if (!isEncrypted(stored)) return stored
  const buf = Buffer.from(stored.slice(PREFIX.length), 'base64')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12))
  decipher.setAuthTag(buf.subarray(12, 28))
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8')
}
