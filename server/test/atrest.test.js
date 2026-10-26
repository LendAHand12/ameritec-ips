// Data at rest (src/utils/atRest.js): files and fields open only unchanged, under their own name or
// owner, and nothing unsealed passes for sealed. Runs in the server image: node --test test/atrest.test.js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { initAtRest, isSealedField, isSealedFile, openField, openFile, sealField, sealFile } from '../src/utils/atRest.js'

initAtRest(randomBytes(32))

test('file: round trip; another name, a changed byte or an unsealed file refused', () => {
  const photo = randomBytes(5000)
  const sealed = sealFile(photo, '/data/kyc/a.png')
  assert.ok(isSealedFile(sealed) && !sealed.includes(photo.subarray(0, 64)))
  assert.deepEqual(openFile(sealed, 'a.png'), photo)
  assert.throws(() => openFile(sealed, 'b.png'))
  const changed = Buffer.from(sealed)
  changed[changed.length - 20] ^= 1
  assert.throws(() => openFile(changed, 'a.png'))
  assert.throws(() => openFile(photo, 'a.png'), /not sealed/)
})

test('field: round trip; another owner or a changed value refused; plain text is not taken as sealed', () => {
  const sealed = sealField('JBSWY3DPEHPK3PXP', 'user-1')
  assert.ok(isSealedField(sealed) && !sealed.includes('JBSWY3DPEHPK3PXP'))
  assert.equal(openField(sealed, 'user-1'), 'JBSWY3DPEHPK3PXP')
  assert.throws(() => openField(sealed, 'user-2'))
  const raw = Buffer.from(sealed.slice(3), 'base64')
  raw[raw.length - 1] ^= 1
  assert.throws(() => openField(`v1:${raw.toString('base64')}`, 'user-1'))
  assert.throws(() => openField('JBSWY3DPEHPK3PXP', 'user-1'), /not sealed/)
})

test('each seal uses a fresh IV, and another storage key cannot open it', () => {
  const a = sealFile(Buffer.from('same'), 'x.png')
  const b = sealFile(Buffer.from('same'), 'x.png')
  assert.notDeepEqual(a, b)
  initAtRest(randomBytes(32))
  assert.throws(() => openFile(a, 'x.png'))
})
