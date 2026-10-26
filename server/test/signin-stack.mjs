// Sign-up and sign-in with the face instead of a password, on the running test stack, the way the IPS
// pages and the face page call them; refusals included. Email codes come from the test mail server.
//   docker compose ... run --rm --no-deps -v ./server/test:/app/server/test:ro server node test/signin-stack.mjs
import { randomBytes, randomInt } from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import mongoose from 'mongoose'
import * as OTPAuth from 'otpauth'
import env from '../src/config/env.js'
import { TOKEN_PURPOSE, signToken } from '../src/utils/tokens.js'
import { loadKeys } from '../src/face/keys.js'
import { initAtRest, sealField } from '../src/utils/atRest.js'
import { BASE, Browser, checker, expect, faceCheck, keygen, now, randomFace } from './lib.mjs'

const { check, failed } = checker()
await mongoose.connect(env.mongodbUri)
// The server's keys (the shared keys volume), to store a 2FA secret the way the server stores one
initAtRest((await loadKeys(env.face.keyDir)).storageKey)
const users = mongoose.connection.collection('users')
const tag = randomBytes(3).toString('hex')
const email = (who) => `${who}-${tag}@test.invalid`
const REFERRER = `REF${tag.toUpperCase()}`
// Accounts made here directly, as a sign-up would leave them: each with its own referral code
const code = () => `U${randomBytes(4).toString("hex").toUpperCase()}`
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

const signer = await keygen.sig()
const face = randomFace()
const person = new Browser()
let personId

await check('sign-up without a password: account made, email code sent', async () => {
  const form = new FormData()
  const fields = { fullName: 'Face Person', email: email('person'), phoneCountry: 'GB', phoneNumber: '7400123456', referralCode: REFERRER, documentType: 'passport', acceptTerms: 'true' }
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  for (const f of ['documentFront', 'documentBack', 'supportingDocument']) form.append(f, new Blob([PNG], { type: 'image/png' }), `${f}.png`)
  const r = await person.call('POST', '/api/auth/register', { form })
  expect(r.status === 201 && r.body.emailSent === true, `${r.status} ${JSON.stringify(r.body)}`)
  const saved = await users.findOne({ email: email('person') })
  expect(saved && !('password' in saved), 'a password was stored')
  return '201, no password stored, code emailed'
})

await check('email code: on to the face page to save the face, not yet signed in', async () => {
  const r = await person.call('POST', '/api/auth/verify-email', { body: { email: email('person'), code: await mailCode(email('person')) } })
  expect(r.status === 200 && r.body.redirect === '/app', `${r.status} ${JSON.stringify(r.body)}`)
  const s = await session(person)
  expect(s.status === 200 && s.body.verify_only === false && s.body.face_passed === false, `session ${JSON.stringify(s.body)}`)
  personId = s.body.subject_id
  expect((await me(person)).status === 401, 'the face step could use the app')
  return 'redirect /app; /auth/session at the face step; /api/auth/me 401'
})

await check('saving the face signs in and approves the face step', async () => {
  const r = await faceCheck(person, 'enroll', signer, face, personId)
  expect(r.status === 200 && r.body.enrolled === true, `enrol ${r.status} ${JSON.stringify(r.body)}`)
  const p = await facePass(person)
  expect(p.status === 200 && p.body.ok === true, `face pass ${p.status} ${JSON.stringify(p.body)}`)
  const m = await me(person)
  const a = await person.call('GET', '/api/account')
  expect(m.status === 200 && a.body.identity.faceVerified === true && a.body.identity.face.status === 'approved', `me ${m.status}, account ${JSON.stringify(a.body?.identity)}`)
  return '/api/auth/me 200, face approved'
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

const returning = new Browser()
await check('login: email only, then the face page (pending, verify only)', async () => {
  const r = await returning.call('POST', '/api/auth/login', { body: { method: 'email', email: email('person') } })
  expect(r.status === 200 && r.body.redirect === '/app', `${r.status} ${JSON.stringify(r.body)}`)
  const s = await session(returning)
  expect(s.body.verify_only === true && s.body.subject_id === personId, `session ${JSON.stringify(s.body)}`)
  expect((await me(returning)).status === 401, 'a pending sign-in could use the app')
  return 'redirect /app, verify only, /api/auth/me 401'
})

await check('pending sign-in: saving a face 403, another face no pass', async () => {
  const enrol = await faceCheck(returning, 'enroll', signer, randomFace(), personId)
  expect(enrol.status === 403 && enrol.body.error === 'FACE_CHECK_FIRST', `enrol ${enrol.status} ${JSON.stringify(enrol.body)}`)
  const wrong = await faceCheck(returning, 'verify', signer, randomFace(), personId)
  expect(wrong.status === 200 && wrong.body.match === false, `verify ${wrong.status}`)
  const p = await facePass(returning)
  expect(p.status === 403, `face pass ${p.status}`)
  return '403 FACE_CHECK_FIRST; no match, face pass 403'
})

await check('pending sign-in, the right face: signed in', async () => {
  const r = await faceCheck(returning, 'verify', signer, face, personId)
  expect(r.status === 200 && r.body.match === true, `verify ${r.status} ${JSON.stringify(r.body)}`)
  const p = await facePass(returning)
  expect(p.status === 200 && (await me(returning)).status === 200, `face pass ${p.status}`)
  return 'match, /api/auth/me 200'
})

await check('unknown email: the same reply, no session, any code refused', async () => {
  const stranger = new Browser()
  const r = await stranger.call('POST', '/api/auth/login', { body: { method: 'email', email: email('nobody') } })
  expect(r.status === 200 && r.body.requiresEmailCode === true && stranger.jar.size === 0, `${r.status} ${JSON.stringify(r.body)}`)
  const c = await stranger.call('POST', '/api/auth/login/email-code', { body: { method: 'email', email: email('nobody'), code: '123456' } })
  expect(c.status === 400 && c.body.code === 'CODE_INVALID', `${c.status} ${JSON.stringify(c.body)}`)
  return 'requiresEmailCode, no cookie; code 400'
})

await check('account from before, no face yet: email code, then it saves one', async () => {
  await users.insertOne({ fullName: 'Old User', email: email('old'), phone: `+44740088${tag.slice(0, 4)}`, emailVerified: true, referralCode: code() })
  const old = new Browser()
  const r = await old.call('POST', '/api/auth/login', { body: { method: 'email', email: email('old') } })
  expect(r.body?.requiresEmailCode === true, `login ${JSON.stringify(r.body)}`)
  const wrong = await old.call('POST', '/api/auth/login/email-code', { body: { method: 'email', email: email('old'), code: '000000' } })
  expect(wrong.status === 400, `wrong code ${wrong.status}`)
  const c = await old.call('POST', '/api/auth/login/email-code', { body: { method: 'email', email: email('old'), code: await mailCode(email('old')) } })
  expect(c.status === 200 && c.body.redirect === '/app', `code ${c.status} ${JSON.stringify(c.body)}`)
  const id = (await session(old)).body.subject_id
  const e = await faceCheck(old, 'enroll', await keygen.sig(), randomFace(), id)
  const p = await facePass(old)
  expect(e.status === 200 && p.status === 200 && (await me(old)).status === 200, `enrol ${e.status}, face pass ${p.status}`)
  return 'wrong code 400; right code, face saved, signed in'
})

await check('2FA on: after the face, the authenticator code, then signed in', async () => {
  const secret = new OTPAuth.Secret({ size: 20 })
  const totpUser = new mongoose.Types.ObjectId()
  await users.insertOne({ _id: totpUser, fullName: 'Two Factor', email: email('totp'), phone: `+44740077${tag.slice(0, 4)}`, emailVerified: true, referralCode: code(), twoFactor: { enabled: true, secret: sealField(secret.base32, totpUser) } })
  const b = new Browser()
  await b.call('POST', '/api/auth/login', { body: { method: 'email', email: email('totp') } })
  await b.call('POST', '/api/auth/login/email-code', { body: { method: 'email', email: email('totp'), code: await mailCode(email('totp')) } })
  const id = (await session(b)).body.subject_id
  await faceCheck(b, 'enroll', await keygen.sig(), randomFace(), id)
  const p = await facePass(b)
  expect(p.status === 200 && p.body.twoFactor === true && (await me(b)).status === 401, `face pass ${p.status} ${JSON.stringify(p.body)}`)
  const state = await b.call('GET', '/api/auth/login/state')
  expect(state.body.twoFactor === true, `state ${JSON.stringify(state.body)}`)
  const totp = new OTPAuth.TOTP({ secret, algorithm: 'SHA1', digits: 6, period: 30 }).generate()
  const t = await b.call('POST', '/api/auth/login/2fa', { body: { code: totp } })
  expect(t.status === 200 && (await me(b)).status === 200, `2fa ${t.status} ${JSON.stringify(t.body)}`)
  return 'face pass → 2FA step, code → /api/auth/me 200'
})

await check('locked account: told only after the face check', async () => {
  await users.insertOne({ fullName: 'Locked', email: email('locked'), phone: `+44740066${tag.slice(0, 4)}`, emailVerified: true, referralCode: code(), accountStatus: 'locked' })
  const b = new Browser()
  const r = await b.call('POST', '/api/auth/login', { body: { method: 'email', email: email('locked') } })
  expect(r.body?.requiresEmailCode === true, `login said more: ${JSON.stringify(r.body)}`)
  await b.call('POST', '/api/auth/login/email-code', { body: { method: 'email', email: email('locked'), code: await mailCode(email('locked')) } })
  const id = (await session(b)).body.subject_id
  await faceCheck(b, 'enroll', await keygen.sig(), randomFace(), id)
  const p = await facePass(b)
  expect(p.status === 403 && p.body.error === 'ACCOUNT_LOCKED' && (await me(b)).status === 401, `face pass ${p.status} ${JSON.stringify(p.body)}`)
  return 'login reply as any other; 403 ACCOUNT_LOCKED after the face'
})

await check('sensitive action: needs a face check from the last 10 minutes', async () => {
  const stale = new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: personId, fa: now() - 3600, fid: 'old' }, '1h') })
  const wallet = { address: `0x${'ab'.repeat(20)}` }
  const refused = await stale.call('PUT', '/api/referrals/wallet', { body: wallet })
  expect(refused.status === 403 && refused.body.code === 'FACE_CHECK_REQUIRED', `old check: ${refused.status} ${JSON.stringify(refused.body)}`)
  const r = await faceCheck(stale, 'verify', signer, face, personId)
  const p = await facePass(stale)
  expect(r.body?.match === true && p.status === 200, `face check ${r.status}, face pass ${p.status}`)
  const saved = await stale.call('PUT', '/api/referrals/wallet', { body: wallet })
  expect(saved.status === 200 && saved.body.address === wallet.address, `fresh check: ${saved.status} ${JSON.stringify(saved.body)}`)
  return '403 FACE_CHECK_REQUIRED, face check, then 200 saved'
})

await check('with a fresh face check, the saved face can be replaced', async () => {
  const r = await faceCheck(returning, 'enroll', signer, randomFace(), personId)
  expect(r.status === 200 && r.body.enrolled === true, `${r.status} ${JSON.stringify(r.body)}`)
  return '200 enrolled'
})

await check('the face page signs out with its CSRF token', async () => {
  const s = await session(returning)
  const noToken = await returning.call('POST', '/auth/logout')
  const r = await returning.call('POST', '/auth/logout', { headers: { 'X-CSRF-Token': s.body.csrf_token } })
  expect(noToken.status === 403 && r.status === 200 && (await me(returning)).status === 401, `no token ${noToken.status}, with ${r.status}`)
  return '403 without the token; 200, then /api/auth/me 401'
})

// An account with no saved face, sent its email code by a login: the target of code guessing
async function noFaceAccount(who, extra = {}) {
  await users.insertOne({ fullName: 'No Face', email: email(who), phone: `+4474${randomInt(10_000_000, 99_999_999)}`, emailVerified: true, referralCode: code(), ...extra })
  const b = new Browser()
  await b.call('POST', '/api/auth/login', { body: { method: 'email', email: email(who) } })
  return b
}
const guess = (b, who, c) => b.call('POST', '/api/auth/login/email-code', { body: { method: 'email', email: email(who), code: c } })
const wrongFor = (right) => (right === '000000' ? '111111' : '000000')
// The resend wait moved back, instead of waiting a minute for the next code
const pastResendWait = (who) => users.updateOne({ email: email(who) }, { $set: { 'emailVerification.lastSentAt': new Date(Date.now() - 120_000) } })

await check('email code: wrong guesses count across new codes, 10 a day per account', async () => {
  const b = await noFaceAccount('guessed')
  const first = await mailCode(email('guessed'))
  const round1 = []
  for (let i = 0; i < 6; i++) round1.push((await guess(b, 'guessed', wrongFor(first))).body?.code)
  expect(round1.slice(0, 5).every((c) => c === 'CODE_INVALID') && round1[5] === 'CODE_LOCKED', `first code: ${round1}`)
  await pastResendWait('guessed')
  await b.call('POST', '/api/auth/login', { body: { method: 'email', email: email('guessed') } })
  const second = await mailCode(email('guessed'))
  const round2 = []
  for (let i = 0; i < 5; i++) round2.push((await guess(b, 'guessed', wrongFor(second))).body?.code)
  const right = await guess(b, 'guessed', second)
  expect(round2.every((c) => c === 'CODE_INVALID') && right.status === 429 && right.body?.code === 'TOO_MANY_ATTEMPTS', `second code: ${round2}; the right code ${right.status} ${right.body?.code}`)
  await pastResendWait('guessed')
  const third = await b.call('POST', '/api/auth/login', { body: { method: 'email', email: email('guessed') } })
  const sentAgain = (await users.findOne({ email: email('guessed') })).emailVerification?.attempts === 0
  expect(third.body?.requiresEmailCode === true && !sentAgain, `third login ${JSON.stringify(third.body)}, new code issued: ${sentAgain}`)
  return '5 wrong then CODE_LOCKED; a new code, 5 wrong; the right code 429 TOO_MANY_ATTEMPTS; no third code'
})

await check('email code: 10 guesses at once, 5 compared and 5 refused', async () => {
  const b = await noFaceAccount('parallel')
  const right = await mailCode(email('parallel'))
  const codes = (await Promise.all(Array.from({ length: 10 }, () => guess(b, 'parallel', wrongFor(right))))).map((r) => r.body?.code)
  const after = await guess(b, 'parallel', right)
  expect(codes.filter((c) => c === 'CODE_INVALID').length === 5 && codes.filter((c) => c === 'CODE_LOCKED').length === 5 && after.body?.code === 'CODE_LOCKED', `${codes}; then the right code ${after.body?.code}`)
  return '5 CODE_INVALID, 5 CODE_LOCKED; then the right code CODE_LOCKED'
})

await check('phone sign-in: before the face check, the email shows masked', async () => {
  const b = new Browser()
  const r = await b.call('POST', '/api/auth/login', { body: { method: 'phone', phoneCountry: 'GB', phoneNumber: '7400123456' } })
  const shown = (await session(b)).body?.email
  const [name, domain] = email('person').split('@')
  expect(r.body?.redirect === '/app' && shown === `${name[0]}•••${name.at(-1)}@${domain}`, `login ${JSON.stringify(r.body)}, email ${shown}`)
  return `the session shows ${shown}`
})

await check('a rejected account: a new face approves nothing', async () => {
  const b = await noFaceAccount('rejected', { face: { status: 'rejected' } })
  const c = await guess(b, 'rejected', await mailCode(email('rejected')))
  const id = (await session(b)).body?.subject_id
  const e = await faceCheck(b, 'enroll', await keygen.sig(), randomFace(), id)
  const saved = await users.findOne({ email: email('rejected') })
  expect(c.body?.redirect === '/app' && e.status === 200 && saved.face?.status === 'rejected' && saved.faceVerified !== true, `code ${c.status}, enrol ${e.status}, face ${saved.face?.status}, faceVerified ${saved.faceVerified}`)
  return 'face saved; status still rejected, faceVerified not set'
})

/** A sign-up through the sealed call, its photos padded to padMB each. */
function signUp(b, who, padMB = 0) {
  const form = new FormData()
  const fields = { fullName: 'Sign Up', email: email(who), phoneCountry: 'GB', phoneNumber: `74001${randomInt(10_000, 99_999)}`, referralCode: REFERRER, documentType: 'passport', acceptTerms: 'true' }
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  const image = Buffer.concat([PNG, Buffer.alloc(padMB * 1024 * 1024)])
  for (const f of ['documentFront', 'documentBack', 'supportingDocument']) form.append(f, new Blob([image], { type: 'image/png' }), `${f}.png`)
  return b.call('POST', '/api/auth/register', { form })
}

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
  const replies = await Promise.all(Array.from({ length: 6 }, (_, i) => signUp(new Browser(), `busy${i}`, 3)))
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
