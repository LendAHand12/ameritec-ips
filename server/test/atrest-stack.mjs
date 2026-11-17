// Data at rest on the running test stack: what reaches the disk and the database is sealed, the
// server still serves and uses it, a changed file is refused, and the conversion script seals what
// was stored before. Runs in a server container, with the server's data and keys volumes:
//   docker compose ... run --rm --no-deps -v ./server/test:/app/server/test:ro server node test/atrest-stack.mjs
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import mongoose from 'mongoose'
import * as OTPAuth from 'otpauth'
import env from '../src/config/env.js'
import { TOKEN_PURPOSE, signToken } from '../src/utils/tokens.js'
import { BASE, Browser, checker, expect, now } from './lib.mjs'

const { check, failed } = checker()
await mongoose.connect(env.mongodbUri)
const users = mongoose.connection.collection('users')
const tag = randomBytes(3).toString('hex')
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c6360000000000200015e2c38a40000000049454e44ae426082', 'hex')
const referrer = `REF${tag.toUpperCase()}`
await users.insertOne({ fullName: 'Referrer', email: `ref-${tag}@test.invalid`, phone: `+44740055${tag.slice(0, 4)}`, referralCode: referrer, emailVerified: true })

// A sign-up with its three ID photos, then a session
const form = new FormData()
const email = `files-${tag}@test.invalid`
for (const [k, v] of Object.entries({ fullName: 'File Owner', email, phoneCountry: 'GB', phoneNumber: '7400123457', referralCode: referrer, password: 'At-rest-test-1', confirmPassword: 'At-rest-test-1', documentType: 'passport', acceptTerms: 'true' })) form.append(k, v)
for (const f of ['documentFront', 'documentBack', 'supportingDocument']) form.append(f, new Blob([PNG], { type: 'image/png' }), `${f}.png`)
const signup = await new Browser().call('POST', '/api/auth/register', { form })
const owner = await users.findOne({ email })
await users.updateOne({ _id: owner._id }, { $set: { emailVerified: true } })
const b = new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: String(owner._id), fa: now(), fid: 'check' }, '1h') })
const frontPath = path.join(env.kyc.dir, owner.identity.frontImage)

await check('ID photos: sealed on disk, served as the original', async () => {
  expect(signup.status === 201, `sign-up ${signup.status} ${JSON.stringify(signup.body)}`)
  const onDisk = fs.readFileSync(frontPath)
  expect(onDisk.subarray(0, 4).toString() === 'IPS1' && !onDisk.includes(PNG.subarray(0, 8)), 'the file on disk is not sealed')
  const res = await fetch(`${BASE}/api/account/identity-image/front`, { headers: { Cookie: `token=${b.jar.get('token')}` } })
  const served = Buffer.from(await res.arrayBuffer())
  expect(res.status === 200 && served.equals(PNG) && res.headers.get('content-type') === 'image/png', `${res.status} ${res.headers.get('content-type')}, ${served.length} B`)
  return `disk: IPS1 + ${onDisk.length - 4} B sealed; served: the ${PNG.length}-byte PNG`
})

await check('a changed byte in a sealed file: refused, not served', async () => {
  const sealed = fs.readFileSync(frontPath)
  sealed[sealed.length - 20] ^= 1
  fs.writeFileSync(frontPath, sealed)
  const r = await b.call('GET', '/api/account/identity-image/front')
  expect(r.status === 404, `${r.status}`)
  return '404'
})

let secret
await check('2FA secret: sealed in the database, still checks codes', async () => {
  const setup = await b.call('POST', '/api/account/2fa/setup', { body: { password: 'At-rest-test-1' } })
  expect(setup.status === 200, `setup ${setup.status} ${JSON.stringify(setup.body)}`)
  secret = setup.body.secret
  const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), algorithm: 'SHA1', digits: 6, period: 30 })
  const on = await b.call('POST', '/api/account/2fa/enable', { body: { setupToken: setup.body.setupToken, code: totp.generate() } })
  expect(on.status === 200, `enable ${on.status} ${JSON.stringify(on.body)}`)
  const stored = (await users.findOne({ _id: owner._id })).twoFactor.secret
  expect(stored.startsWith('v1:') && !stored.includes(secret), `stored: ${stored.slice(0, 12)}…`)
  // The next time step, so the code is not the one just used
  const next = totp.generate({ timestamp: Date.now() + 30_000 })
  const saved = await b.call('PUT', '/api/referrals/wallet', { body: { address: `0x${'cd'.repeat(20)}`, code: next } })
  const wrong = await b.call('PUT', '/api/referrals/wallet', { body: { address: `0x${'cd'.repeat(20)}`, code: '000000' } })
  expect(saved.status === 200 && wrong.status === 400, `right code ${saved.status} ${JSON.stringify(saved.body)}, wrong code ${wrong.status}`)
  return 'stored as v1:…, right code 200, wrong code 400'
})

await check('conversion script: seals files and secrets stored before, then has nothing left to do', async () => {
  const plainFile = path.join(env.supportDir, `${Date.now()}-old.png`)
  fs.mkdirSync(env.supportDir, { recursive: true })
  fs.writeFileSync(plainFile, PNG)
  const { insertedId } = await users.insertOne({ fullName: 'Old 2FA', email: `old2fa-${tag}@test.invalid`, phone: `+44740044${tag.slice(0, 4)}`, referralCode: `U${tag.toUpperCase()}`, twoFactor: { enabled: true, secret: 'JBSWY3DPEHPK3PXP' } })
  const run = () => execFileSync('node', ['scripts/encryptExisting.js'], { encoding: 'utf8' }).trim()
  const first = run()
  const fileNow = fs.readFileSync(plainFile)
  const secretNow = (await users.findOne({ _id: insertedId })).twoFactor.secret
  expect(fileNow.subarray(0, 4).toString() === 'IPS1' && secretNow.startsWith('v1:'), `file ${fileNow.subarray(0, 4)}, secret ${secretNow.slice(0, 6)}`)
  const second = run()
  expect(/sealed 0 files and 0 2FA secrets/.test(second), `second run: ${second}`)
  return `first: "${first}"; second: "${second}"`
})

await mongoose.disconnect()
console.log(failed() ? `AT-REST CHECKS FAILED: ${failed()}` : 'ALL AT-REST CHECKS PASS')
process.exit(failed() ? 1 : 0)
