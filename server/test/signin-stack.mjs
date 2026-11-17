// Sign-up and sign-in with a password (and the authenticator code when 2FA is on), the face added
// later from the account and checked before a commission withdrawal, on the running test stack, the
// way the IPS pages and the face page call them; refusals included. Email codes come from the test
// mail server.
//   docker compose ... run --rm --no-deps -v ./server/test:/app/server/test:ro server node test/signin-stack.mjs
import { randomBytes, randomInt } from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import bcrypt from 'bcryptjs'
import mongoose from 'mongoose'
import * as OTPAuth from 'otpauth'
import env from '../src/config/env.js'
import { TOKEN_PURPOSE, signToken } from '../src/utils/tokens.js'
import { initFace } from '../src/face/routes.js'
import { resetLegacyFaces } from '../src/face/legacy.js'
import { sealField } from '../src/utils/atRest.js'
import { BASE, Browser, checker, expect, faceCheck, keygen, now, randomFace } from './lib.mjs'

const { check, failed } = checker()
await mongoose.connect(env.mongodbUri)
// The server's keys (the shared keys volume): a 2FA secret stored the way the server stores one, and
// the saved faces found the way the server finds them
await initFace()
const users = mongoose.connection.collection('users')
const tag = randomBytes(3).toString('hex')
const email = (who) => `${who}-${tag}@test.invalid`
const REFERRER = `REF${tag.toUpperCase()}`
const PASSWORD = 'Sign-in-test-1'
const NEW_PASSWORD = 'Sign-in-test-2'
// Accounts made here directly: each with its own referral code, the password and the 3 identity
// photos (names only), approved by an admin
const code = () => `U${randomBytes(4).toString('hex').toUpperCase()}`
const hashed = bcrypt.hashSync(PASSWORD, 4)
const PHOTOS = { documentType: 'passport', frontImage: 'front.png', backImage: 'back.png', supportingImage: 'holding.png', status: 'approved' }
const insertUser = (who, extra = {}) =>
  users.insertOne({ fullName: who, email: email(who), phone: `+4474${randomInt(10_000_000, 99_999_999)}`, password: hashed, emailVerified: true, referralCode: code(), identity: PHOTOS, ...extra })
await users.insertOne({ fullName: 'Referrer', email: email('referrer'), phone: `+44740099${tag.slice(0, 4)}`, referralCode: REFERRER, emailVerified: true })
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c6360000000000200015e2c38a40000000049454e44ae426082', 'hex')

async function mailCode(to) {
  const r = await fetch(`http://mail:8025/last?to=${encodeURIComponent(to)}`)
  return (await r.text()).match(/(\d{6}) is your/)?.[1] ?? null
}
const session = (b) => b.call('GET', '/auth/session')
/** The face page's last call: spend the face pass with the session's CSRF token. */
async function facePass(b) {
  const s = await session(b)
  return b.call('POST', '/auth/face-pass', { headers: { 'X-CSRF-Token': s.body?.csrf_token ?? '' } })
}
const me = (b) => b.call('GET', '/api/auth/me')
const login = (b, who, password = PASSWORD) => b.call('POST', '/api/auth/login', { body: { method: 'email', email: email(who), password } })

/** A sign-up through the sealed call, its photos padded to padMB each. */
function signUp(b, who, { padMB = 0, phoneNumber = `74001${randomInt(10_000, 99_999)}` } = {}) {
  const form = new FormData()
  const fields = { fullName: 'Sign Up', email: email(who), phoneCountry: 'GB', phoneNumber, referralCode: REFERRER, password: PASSWORD, confirmPassword: PASSWORD, documentType: 'passport', acceptTerms: 'true' }
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  const image = Buffer.concat([PNG, Buffer.alloc(padMB * 1024 * 1024)])
  for (const f of ['documentFront', 'documentBack', 'supportingDocument']) form.append(f, new Blob([image], { type: 'image/png' }), `${f}.png`)
  return b.call('POST', '/api/auth/register', { form })
}

const signer = await keygen.sig()
const face = randomFace()
const person = new Browser()
let personId

await check('sign-up with a password: account made, password stored hashed, email code sent', async () => {
  const r = await signUp(person, 'person', { phoneNumber: '7400123456' })
  expect(r.status === 201 && r.body.emailSent === true, `${r.status} ${JSON.stringify(r.body)}`)
  const saved = await users.findOne({ email: email('person') })
  expect(saved?.password?.startsWith('$2') && saved.password !== PASSWORD, 'the password was not hashed')
  expect(saved.identity?.status === 'pending', `identity photos ${saved.identity?.status}`)
  return '201, bcrypt hash stored, the 3 photos waiting for review, code emailed'
})

await check('email code: signed in straight away, no face needed', async () => {
  const r = await person.call('POST', '/api/auth/verify-email', { body: { email: email('person'), code: await mailCode(email('person')) } })
  expect(r.status === 200 && r.body.user?.email === email('person'), `${r.status} ${JSON.stringify(r.body)}`)
  const m = await me(person)
  const a = await person.call('GET', '/api/account')
  personId = m.body?.user?._id
  expect(m.status === 200 && a.body.identity.face.status === 'none', `me ${m.status}, face ${a.body?.identity?.face?.status}`)
  return '/api/auth/me 200, face not added'
})

await check('login: a wrong password and an unknown email get the same 401', async () => {
  const wrong = await login(new Browser(), 'person', 'Not-the-password-1')
  const unknown = await login(new Browser(), 'nobody')
  expect([wrong, unknown].every((r) => r.status === 401 && r.body.code === 'INVALID_CREDENTIALS'), `wrong ${wrong.status} ${wrong.body?.code}, unknown ${unknown.status} ${unknown.body?.code}`)
  return '401 INVALID_CREDENTIALS for both'
})

await check('login: the right password signs in, by email and by phone', async () => {
  const byEmail = new Browser()
  const r = await login(byEmail, 'person')
  const byPhone = new Browser()
  const p = await byPhone.call('POST', '/api/auth/login', { body: { method: 'phone', phoneCountry: 'GB', phoneNumber: '7400123456', password: PASSWORD } })
  expect(r.status === 200 && p.status === 200 && (await me(byEmail)).status === 200 && (await me(byPhone)).status === 200, `email ${r.status}, phone ${p.status}`)
  return '200, /api/auth/me 200 both ways'
})

await check('2FA on: the password, then the authenticator code', async () => {
  const secret = new OTPAuth.Secret({ size: 20 })
  const id = new mongoose.Types.ObjectId()
  await insertUser('totp', { _id: id, twoFactor: { enabled: true, secret: sealField(secret.base32, id) } })
  const b = new Browser()
  const r = await login(b, 'totp')
  expect(r.status === 200 && r.body.requiresTwoFactor === true && r.body.loginToken && (await me(b)).status === 401, `login ${r.status} ${JSON.stringify(r.body)}`)
  const wrong = await b.call('POST', '/api/auth/login/2fa', { body: { loginToken: r.body.loginToken, code: '000000' } })
  const totp = new OTPAuth.TOTP({ secret, algorithm: 'SHA1', digits: 6, period: 30 }).generate()
  const t = await b.call('POST', '/api/auth/login/2fa', { body: { loginToken: r.body.loginToken, code: totp } })
  expect(wrong.status === 400 && t.status === 200 && (await me(b)).status === 200, `wrong ${wrong.status}, right ${t.status} ${JSON.stringify(t.body)}`)
  return 'requiresTwoFactor, no session; wrong code 400; right code → /api/auth/me 200'
})

await check('locked and rejected accounts: told only with the right password', async () => {
  await insertUser('locked', { accountStatus: 'locked' })
  await insertUser('rejected', { status: 'rejected' })
  const locked = await login(new Browser(), 'locked')
  const rejected = await login(new Browser(), 'rejected')
  const guessed = await login(new Browser(), 'locked', 'Not-the-password-1')
  expect(locked.status === 403 && locked.body.code === 'ACCOUNT_LOCKED' && rejected.status === 403 && rejected.body.code === 'ACCOUNT_REJECTED' && guessed.body.code === 'INVALID_CREDENTIALS', `locked ${locked.body?.code}, rejected ${rejected.body?.code}, wrong password ${guessed.body?.code}`)
  return '403 ACCOUNT_LOCKED, 403 ACCOUNT_REJECTED; a wrong password says only INVALID_CREDENTIALS'
})

await check('adding the face from the account: saved and approved, the session face-checked', async () => {
  const r = await faceCheck(person, 'enroll', signer, face, personId)
  expect(r.status === 200 && r.body.enrolled === true, `enrol ${r.status} ${JSON.stringify(r.body)}`)
  const p = await facePass(person)
  const s = await session(person)
  const a = await person.call('GET', '/api/account')
  expect(p.status === 200 && s.body.face_fresh === true && a.body.identity.faceVerified === true && a.body.identity.face.status === 'approved', `face pass ${p.status}, session ${JSON.stringify(s.body)}, face ${a.body?.identity?.face?.status}`)
  return 'enrolled, face approved, face_fresh'
})

await check('the same face on a second account: refused, nothing saved or approved', async () => {
  const id = new mongoose.Types.ObjectId()
  await insertUser('twin', { _id: id })
  const b = new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: String(id) }, '1h') })
  const r = await faceCheck(b, 'enroll', await keygen.sig(), face, String(id))
  const twin = await users.findOne({ _id: id })
  const other = await faceCheck(b, 'enroll', await keygen.sig(), randomFace(), String(id))
  expect(r.status === 409 && r.body?.error === 'FACE_IN_USE' && twin.faceVerified !== true && other.status === 200, `same face ${r.status} ${JSON.stringify(r.body)}, faceVerified ${twin.faceVerified}; its own face ${other.status}`)
  return '409 FACE_IN_USE, not approved; a face of its own then saves'
})

await check('the same face pass a second time: 403', async () => {
  const replay = new Browser(Object.fromEntries(person.jar))
  const r = await faceCheck(replay, 'verify', signer, face, personId)
  expect(r.status === 200 && r.body.match === true, `verify ${r.status}`)
  const pass = replay.jar.get('__Host-amfatec-face')
  expect((await facePass(replay)).status === 200, 'first spend refused')
  replay.jar.set('__Host-amfatec-face', pass)
  const again = await facePass(replay)
  expect(again.status === 403 && again.body.error === 'FACE_PASS_INVALID', `${again.status} ${JSON.stringify(again.body)}`)
  return '200 once, then 403 FACE_PASS_INVALID'
})

await check('the face page: only for a signed-in session', async () => {
  const s = await session(new Browser())
  const r = await faceCheck(new Browser(), 'verify', signer, face, personId)
  expect(s.status === 401 && r.status === 401, `session ${s.status}, scan ${r.status}`)
  return `/auth/session ${s.status}, a scan ${r.status}`
})

await check('withdrawing: an account without a saved face is told to add one', async () => {
  const id = new mongoose.Types.ObjectId()
  await insertUser('noface', { _id: id })
  const b = new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: String(id) }, '1h') })
  const r = await b.call('POST', '/api/referrals/withdrawals', { body: { amount: 10 } })
  expect(r.status === 403 && r.body.code === 'FACE_SCAN_REQUIRED', `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.code}`
})

await check('withdrawing: needs a face check from the last 10 minutes, nothing else', async () => {
  // Its identity photos, from the sign-up, approved as an admin would
  await users.updateOne({ email: email('person') }, { $set: { 'identity.status': 'approved' } })
  const stale = new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: personId, fa: now() - 3600, fid: 'old' }, '1h') })
  const refused = await stale.call('POST', '/api/referrals/withdrawals', { body: { amount: 10 } })
  expect(refused.status === 403 && refused.body.code === 'FACE_CHECK_REQUIRED', `old check: ${refused.status} ${JSON.stringify(refused.body)}`)
  const r = await faceCheck(stale, 'verify', signer, face, personId)
  const p = await facePass(stale)
  expect(r.body?.match === true && p.status === 200, `face check ${r.status}, face pass ${p.status}`)
  // Past the face check, on to the next rule: this account has no wallet yet
  const next = await stale.call('POST', '/api/referrals/withdrawals', { body: { amount: 10 } })
  expect(next.body?.code === 'NO_WALLET', `fresh check: ${next.status} ${JSON.stringify(next.body)}`)
  return '403 FACE_CHECK_REQUIRED; after the face check, no code or password asked (NO_WALLET next)'
})

await check('saving the wallet: the password without 2FA, no face check', async () => {
  const b = new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: personId }, '1h') })
  const wallet = { address: `0x${'ab'.repeat(20)}` }
  const none = await b.call('PUT', '/api/referrals/wallet', { body: wallet })
  const wrong = await b.call('PUT', '/api/referrals/wallet', { body: { ...wallet, password: 'Not-the-password-1' } })
  const saved = await b.call('PUT', '/api/referrals/wallet', { body: { ...wallet, password: PASSWORD } })
  expect(none.body?.code === 'PASSWORD_INVALID' && wrong.body?.code === 'PASSWORD_INVALID' && saved.status === 200 && saved.body.address === wallet.address, `none ${none.body?.code}, wrong ${wrong.body?.code}, right ${saved.status}`)
  return 'none and wrong 400 PASSWORD_INVALID; right 200 saved'
})

await check('replacing the saved face: needs a fresh face check', async () => {
  const stale = new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: personId }, '1h') })
  const refused = await faceCheck(stale, 'enroll', signer, randomFace(), personId)
  const r = await faceCheck(person, 'enroll', signer, randomFace(), personId)
  expect(refused.status === 403 && refused.body.error === 'FACE_CHECK_REQUIRED' && r.status === 200 && r.body.enrolled === true, `without ${refused.status} ${refused.body?.error}, with ${r.status}`)
  return '403 FACE_CHECK_REQUIRED without; 200 enrolled with'
})

await check('a face rejected under the old review: a new one is approved at once', async () => {
  const id = new mongoose.Types.ObjectId()
  await insertUser('facerejected', { _id: id, face: { status: 'rejected' } })
  const b = new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: String(id) }, '1h') })
  const e = await faceCheck(b, 'enroll', await keygen.sig(), randomFace(), String(id))
  const saved = await users.findOne({ _id: id })
  expect(e.status === 200 && saved.face?.status === 'approved' && saved.faceVerified === true, `enrol ${e.status}, face ${saved.face?.status}, faceVerified ${saved.faceVerified}`)
  return 'face saved and approved'
})

// A super admin's session
const adminId = new mongoose.Types.ObjectId()
await mongoose.connection.collection('admins').insertOne({ _id: adminId, fullName: 'Reviewer', email: email('admin'), password: hashed, role: 'super_admin', isActive: true })
const admin = new Browser({ admin_token: signToken(TOKEN_PURPOSE.ADMIN_SESSION, { sub: String(adminId) }, '1h') })

await check('no face review: the admin routes are gone', async () => {
  const [approve, reject] = await Promise.all(['approve', 'reject'].map((a) => admin.call('PATCH', `/api/admin/users/${personId}/face/${a}`, { body: { reason: 'x' } })))
  expect(approve.status === 404 && reject.status === 404, `approve ${approve.status}, reject ${reject.status}`)
  return 'face/approve and face/reject 404'
})

await check('admin deletes a Face ID: KYC incomplete again, the face free for its rightful account', async () => {
  const [a, b] = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()]
  await insertUser('facewrong', { _id: a })
  await insertUser('faceright', { _id: b })
  const shared = randomFace()
  const session = (id) => new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: String(id) }, '1h') })
  const first = await faceCheck(session(a), 'enroll', await keygen.sig(), shared, String(a))
  const blocked = await faceCheck(session(b), 'enroll', await keygen.sig(), shared, String(b))
  const del = await admin.call('DELETE', `/api/admin/users/${a}/face`, { body: { reason: 'Saved on the wrong account' } })
  const again = await admin.call('DELETE', `/api/admin/users/${a}/face`, { body: {} })
  const wrong = await users.findOne({ _id: a })
  const moved = await faceCheck(session(b), 'enroll', await keygen.sig(), shared, String(b))
  const audit = await mongoose.connection.collection('auditlogs').findOne({ action: 'user.face_delete' }, { sort: { _id: -1 } })
  expect(
    first.status === 200 && blocked.body?.error === 'FACE_IN_USE' && del.status === 200 && del.body.data?.kycStatus === 'pending' && wrong.faceVerified === false && again.status === 409 && moved.status === 200 && !!audit,
    `first ${first.status}, second account ${blocked.body?.error}, delete ${del.status} ${del.body?.data?.kycStatus}, again ${again.status}, faceVerified ${wrong.faceVerified}, then ${moved.status}, audit ${!!audit}`,
  )
  return 'FACE_IN_USE; delete 200, KYC pending, audited; again 409; the other account then saves it'
})

await check('KYC = the identity photos approved by an admin and the face: commission held until both', async () => {
  const wallet = mongoose.connection.collection('wallettransactions')
  const upline = new mongoose.Types.ObjectId()
  const buyer = new mongoose.Types.ObjectId()
  await insertUser('kycupline', { _id: upline })
  // All 3 photos in, waiting for review
  await insertUser('kycbuyer', { _id: buyer, referredBy: upline, identity: { ...PHOTOS, status: 'pending' } })
  const { insertedId: held } = await wallet.insertOne({ user: upline, type: 'referral_commission', amountCents: 1000, order: new mongoose.Types.ObjectId(), fromUser: buyer, status: 'pending' })
  const b = new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: String(buyer) }, '1h') })
  const e = await faceCheck(b, 'enroll', await keygen.sig(), randomFace(), String(buyer))
  const afterFace = { kyc: (await me(b)).body?.user?.kycStatus, held: (await wallet.findOne({ _id: held })).status }
  const w = await new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: String(buyer), fa: now() }, '1h') }).call('POST', '/api/referrals/withdrawals', { body: { amount: 10 } })
  expect(e.status === 200 && afterFace.kyc === 'pending' && afterFace.held === 'pending' && w.body?.code === 'ID_PHOTOS_REQUIRED', `face ${e.status}, then ${JSON.stringify(afterFace)}, withdraw ${w.body?.code}`)
  const ok = await admin.call('PATCH', `/api/admin/users/${buyer}/identity/approve`)
  const after = { kyc: (await me(b)).body?.user?.kycStatus, held: (await wallet.findOne({ _id: held })).status }
  expect(ok.status === 200 && after.kyc === 'approved' && after.held === 'available', `approve ${ok.status} ${JSON.stringify(ok.body).slice(0, 80)}, then ${JSON.stringify(after)}`)
  return 'face only: KYC pending, commission held, withdrawing ID_PHOTOS_REQUIRED; photos approved: KYC approved, commission released'
})

await check('identity photos rejected: removed, the user uploads 3 new ones, which go to review again', async () => {
  const id = new mongoose.Types.ObjectId()
  await insertUser('idrejected', { _id: id, identity: { ...PHOTOS, status: 'pending' } })
  const noReason = await admin.call('PATCH', `/api/admin/users/${id}/identity/reject`, { body: {} })
  const r = await admin.call('PATCH', `/api/admin/users/${id}/identity/reject`, { body: { reason: 'The photos are blurry' } })
  const rejected = (await users.findOne({ _id: id })).identity
  expect(noReason.status === 400 && r.status === 200 && rejected.status === 'rejected' && !rejected.frontImage && !rejected.supportingImage && rejected.rejectionReason === 'The photos are blurry', `no reason ${noReason.status}, reject ${r.status}, ${JSON.stringify(rejected)}`)
  const b = new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: String(id) }, '1h') })
  const seen = (await b.call('GET', '/api/account')).body?.identity?.photos
  const upload = (side) => {
    const form = new FormData()
    form.append('photo', new Blob([PNG], { type: 'image/png' }), `${side}.png`)
    return b.call('POST', `/api/account/identity-photo/${side}`, { form })
  }
  const statuses = []
  for (const side of ['front', 'back', 'selfie']) statuses.push((await upload(side)).body?.photos?.status)
  const locked = await upload('front')
  expect(seen?.status === 'rejected' && seen.rejectionReason === 'The photos are blurry' && !seen.locked && statuses.join() === 'rejected,rejected,pending' && locked.status === 409, `account ${JSON.stringify(seen)}, uploads ${statuses}, then ${locked.status}`)
  return 'reject needs a reason; photos removed, reason shown; 3 new photos → pending, then locked (409)'
})

await check('FaceTec faces reset: the face to save again, the commission held until then', async () => {
  const wallet = mongoose.connection.collection('wallettransactions')
  const upline = new mongoose.Types.ObjectId()
  const buyer = new mongoose.Types.ObjectId()
  await insertUser('upline', { _id: upline })
  await insertUser('facetecbuyer', { _id: buyer, referredBy: upline, faceVerified: true, faceTecTid: `tid2-${tag}`, ageEstimate: 30, face: { status: 'approved', image: 'old-face.jpg' } })
  const commission = (status) => ({ user: upline, type: 'referral_commission', amountCents: 1000, order: new mongoose.Types.ObjectId(), fromUser: buyer, status })
  const { insertedId: released } = await wallet.insertOne(commission('available'))
  const { insertedId: held } = await wallet.insertOne(commission('pending'))
  const count = await resetLegacyFaces()
  const [b, kept] = await Promise.all([users.findOne({ _id: buyer }), users.findOne({ email: email('person') })])
  expect(b.faceVerified === false && b.face?.status === 'none' && !('faceTecTid' in b) && !('ageEstimate' in b) && kept.faceVerified === true, `buyer ${JSON.stringify({ v: b.faceVerified, face: b.face, tid: b.faceTecTid })}, a face saved here kept: ${kept.faceVerified}`)
  const blocked = await new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: String(buyer), fa: now() }, '1h') }).call('POST', '/api/referrals/withdrawals', { body: { amount: 10 } })
  expect(blocked.body?.code === 'FACE_SCAN_REQUIRED', `withdraw ${blocked.status} ${blocked.body?.code}`)
  const stillHeld = (await wallet.findOne({ _id: held })).status
  const e = await faceCheck(new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: String(buyer) }, '1h') }), 'enroll', await keygen.sig(), randomFace(), String(buyer))
  const [h, r] = await Promise.all([wallet.findOne({ _id: held }), wallet.findOne({ _id: released })])
  expect(stillHeld === 'pending' && e.status === 200 && h.status === 'available' && r.status === 'available', `held before ${stillHeld}, enrol ${e.status}, held after ${h.status}, released ${r.status}`)
  return `${count} reset; withdrawing FACE_SCAN_REQUIRED; held commission pending until the new face, then available; released commission kept`
})

await check('the face page signs out with its CSRF token', async () => {
  const b = new Browser()
  await login(b, 'person')
  const s = await session(b)
  const noToken = await b.call('POST', '/auth/logout')
  const r = await b.call('POST', '/auth/logout', { headers: { 'X-CSRF-Token': s.body.csrf_token } })
  expect(noToken.status === 403 && r.status === 200 && (await me(b)).status === 401, `no token ${noToken.status}, with ${r.status}`)
  return '403 without the token; 200, then /api/auth/me 401'
})

const reset = (b, who, c, password = NEW_PASSWORD) => b.call('POST', '/api/auth/reset-password', { body: { email: email(who), code: c, password, confirmPassword: password } })
// The resend wait moved back, instead of waiting a minute for the next code
const pastWait = (who, field) => users.updateOne({ email: email(who) }, { $set: { [`${field}.lastSentAt`]: new Date(Date.now() - 120_000) } })

await check('forgot password: a code by email, the new password signs in, older sessions end', async () => {
  const before = new Browser()
  await login(before, 'person')
  const unknown = await new Browser().call('POST', '/api/auth/forgot-password', { body: { email: email('nobody') } })
  const b = new Browser()
  const r = await b.call('POST', '/api/auth/forgot-password', { body: { email: email('person') } })
  expect(r.status === 200 && unknown.status === 200 && r.body.resendAfter === unknown.body.resendAfter, `known ${r.status}, unknown ${unknown.status}`)
  const wrong = await reset(b, 'person', '000000')
  // Sessions are stamped to the second: the reset must come in a later one than the sign-in
  await new Promise((resolve) => setTimeout(resolve, 1100))
  const done = await reset(b, 'person', await mailCode(email('person')))
  const old = await login(new Browser(), 'person')
  const fresh = await login(new Browser(), 'person', NEW_PASSWORD)
  expect(wrong.status === 400 && done.status === 200 && old.status === 401 && fresh.status === 200 && (await me(before)).status === 401, `wrong ${wrong.status}, reset ${done.status}, old password ${old.status}, new ${fresh.status}`)
  return 'same reply for an unknown email; wrong code 400; reset 200; old password 401, new 200; the earlier session 401'
})

await check('reset code: 10 guesses at once, 5 compared and 5 refused', async () => {
  await insertUser('parallel')
  const b = new Browser()
  await b.call('POST', '/api/auth/forgot-password', { body: { email: email('parallel') } })
  const right = await mailCode(email('parallel'))
  const wrongFor = right === '000000' ? '111111' : '000000'
  const codes = (await Promise.all(Array.from({ length: 10 }, () => reset(b, 'parallel', wrongFor)))).map((r) => r.body?.code)
  const after = await reset(b, 'parallel', right)
  expect(codes.filter((c) => c === 'CODE_INVALID').length === 5 && codes.filter((c) => c === 'CODE_LOCKED').length === 5 && after.body?.code === 'CODE_LOCKED', `${codes}; then the right code ${after.body?.code}`)
  return '5 CODE_INVALID, 5 CODE_LOCKED; then the right code CODE_LOCKED'
})

// A sign-up whose email is not confirmed yet: the target of verification code guessing
async function unconfirmed(who) {
  await insertUser(who, { emailVerified: false })
  const b = new Browser()
  await b.call('POST', '/api/auth/resend-verification', { body: { email: email(who) } })
  return b
}
const guess = (b, who, c) => b.call('POST', '/api/auth/verify-email', { body: { email: email(who), code: c } })
const wrongFor = (right) => (right === '000000' ? '111111' : '000000')

await check('email code: wrong guesses count across new codes, 10 a day per account', async () => {
  const b = await unconfirmed('guessed')
  const first = await mailCode(email('guessed'))
  const round1 = []
  for (let i = 0; i < 6; i++) round1.push((await guess(b, 'guessed', wrongFor(first))).body?.code)
  expect(round1.slice(0, 5).every((c) => c === 'CODE_INVALID') && round1[5] === 'CODE_LOCKED', `first code: ${round1}`)
  await pastWait('guessed', 'emailVerification')
  await b.call('POST', '/api/auth/resend-verification', { body: { email: email('guessed') } })
  const second = await mailCode(email('guessed'))
  const round2 = []
  for (let i = 0; i < 5; i++) round2.push((await guess(b, 'guessed', wrongFor(second))).body?.code)
  const right = await guess(b, 'guessed', second)
  expect(round2.every((c) => c === 'CODE_INVALID') && right.status === 429 && right.body?.code === 'TOO_MANY_ATTEMPTS', `second code: ${round2}; the right code ${right.status} ${right.body?.code}`)
  await pastWait('guessed', 'emailVerification')
  const third = await b.call('POST', '/api/auth/resend-verification', { body: { email: email('guessed') } })
  const sentAgain = (await users.findOne({ email: email('guessed') })).emailVerification?.attempts === 0
  expect(third.status === 429 && !sentAgain, `third resend ${third.status} ${JSON.stringify(third.body)}, new code issued: ${sentAgain}`)
  return '5 wrong then CODE_LOCKED; a new code, 5 wrong; the right code 429 TOO_MANY_ATTEMPTS; no third code'
})

await check('email code: 10 guesses at once, 5 compared and 5 refused', async () => {
  const b = await unconfirmed('emailparallel')
  const right = await mailCode(email('emailparallel'))
  const codes = (await Promise.all(Array.from({ length: 10 }, () => guess(b, 'emailparallel', wrongFor(right))))).map((r) => r.body?.code)
  const after = await guess(b, 'emailparallel', right)
  expect(codes.filter((c) => c === 'CODE_INVALID').length === 5 && codes.filter((c) => c === 'CODE_LOCKED').length === 5 && after.body?.code === 'CODE_LOCKED', `${codes}; then the right code ${after.body?.code}`)
  return '5 CODE_INVALID, 5 CODE_LOCKED; then the right code CODE_LOCKED'
})

await check('sign-ups never confirmed: ID photos deleted after 7 days, the others kept', async () => {
  const { sweepUnverifiedUploads } = await import('../src/services/emailVerification.service.js')
  const files = (u) => ['frontImage', 'backImage', 'supportingImage'].map((f) => u?.identity?.[f]).filter(Boolean).map((n) => path.join(env.kyc.dir, n))
  expect((await signUp(new Browser(), 'stale')).status === 201 && (await signUp(new Browser(), 'recent')).status === 201, 'sign-up failed')
  await users.updateOne({ email: email('stale') }, { $set: { createdAt: new Date(Date.now() - 8 * 86_400_000) } })
  const [stale, recent, verified] = await Promise.all(['stale', 'recent', 'person'].map((w) => users.findOne({ email: email(w) })))
  const before = [stale, recent, verified].every((u) => files(u).length === 3 && files(u).every((f) => fs.existsSync(f)))
  const swept = await sweepUnverifiedUploads()
  const after = await users.findOne({ email: email('stale') })
  expect(
    before && files(stale).every((f) => !fs.existsSync(f)) && files(after).length === 0 && [recent, verified].every((u) => files(u).every((f) => fs.existsSync(f))),
    `files there before: ${before}, swept ${swept}, left on the old sign-up: ${files(after).length}`,
  )
  return `old unconfirmed sign-up: 3 photos deleted (${swept} swept); a recent one and a confirmed one kept`
})

await check('uploads: 2 at a time, the rest asked to retry (503 BUSY)', async () => {
  const replies = await Promise.all(Array.from({ length: 6 }, (_, i) => signUp(new Browser(), `busy${i}`, { padMB: 3 })))
  const busy = replies.filter((r) => r.status === 503 && r.body?.code === 'BUSY')
  expect(busy.length > 0 && replies.every((r) => r.status === 201 || (r.status === 503 && r.body?.code === 'BUSY')), replies.map((r) => `${r.status} ${r.body?.code ?? ''}`).join(', '))
  return `6 sign-ups of 9 MB at once: ${replies.length - busy.length} made, ${busy.length} BUSY`
})

await check('a sign-up body over 32 MB: refused at the proxy (413)', async () => {
  const size = 33 * 1024 * 1024
  const said = await new Promise((resolve) => {
    let done = false
    const req = https.request(`${BASE}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/vnd.amfatec.envelope', 'Content-Length': size } }, (res) => {
      done = true
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', (e) => done || resolve(`error ${e.code}`))
    req.end(Buffer.alloc(size))
  })
  expect(said === 413, String(said))
  return '413'
})

await mongoose.disconnect()
console.log(failed() ? `SIGN-IN CHECKS FAILED: ${failed()}` : 'ALL SIGN-IN CHECKS PASS')
process.exit(failed() ? 1 : 0)
