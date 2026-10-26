// The face routes on the running test stack, called the way the face page calls them (facetec's
// envelope.mjs), refusals included. Runs in a server container on the stack's network:
//   docker compose ... run --rm --no-deps -v ./server/test:/app/server/test:ro server node test/face-stack.mjs
import { createHmac, randomBytes, randomInt } from 'node:crypto'
import mongoose from 'mongoose'
import env from '../src/config/env.js'
import * as client from '../src/face/envelope.js'
import { createEngine } from '../src/face/engine.js'
import { loadKeys } from '../src/face/keys.js'
import { FaceAttempt } from '../src/models/Face.js'
import { csrfFor } from '../src/face/routes.js'
import { TOKEN_PURPOSE, signToken } from '../src/utils/tokens.js'
import { Browser, checker, device, expect, gatewayKeys, keygen, now, openSession, openSigned, randomFace, sealScan, sendScan, signedHeaders } from './lib.mjs'

const { check, failed } = checker()

// A signed-in user, as the IPS login leaves one: a verified email and a session cookie
await mongoose.connect(env.mongodbUri)
const { insertedId } = await mongoose.connection.collection('users').insertOne({ email: `face-${randomBytes(4).toString("hex")}@test.invalid`, emailVerified: true, referralCode: `F${randomBytes(4).toString("hex").toUpperCase()}` })
const userId = String(insertedId)
const token = signToken(TOKEN_PURPOSE.SESSION, { sub: userId }, '1h')
const me = new Browser({ token })
const anonymous = new Browser()

const mine = await keygen.sig()
const stranger = await keygen.sig()
const faceA = randomFace()
const faceB = randomFace()
const scan = (op, s, signer, bytes, opts = {}) => sealScan(me, op, s, signer, bytes, { subject: userId, ...opts })
const send = (built, wire) => sendScan(me, built, wire)
let resultId

await check('server keys for the page', async () => {
  const gw = await gatewayKeys(me)
  expect(gw.kem.length === 1184 && gw.sig.length === 1312, `kem ${gw.kem.length} B, sig ${gw.sig.length} B`)
  return 'ML-KEM-768 1184 B, ML-DSA-44 1312 B'
})

await check('health, signed headers in, sealed reply out', async () => {
  const s = await signedHeaders('health', mine)
  const r = await anonymous.call('GET', '/v1/health', { headers: s.headers })
  const h = await openSigned(me, r, s, 'health')
  // Anyone can sign a health call: status only, no engine, database or match threshold
  expect(r.status === 200 && h.status === 'ok' && !('threshold' in h) && !('facetec' in h) && !('db' in h), `${r.status} ${JSON.stringify(h)}`)
  return `${r.status} ${JSON.stringify(h)}`
})

await check('no session: 401', async () => {
  const r = await openSession(anonymous, 'enroll', mine)
  expect(r.status === 401 && r.body?.error === 'SESSION_EXPIRED', `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.error}`
})

let enrolWire
await check('enrol: sealed scan saved, face pass set', async () => {
  const s = await openSession(me, 'enroll', mine)
  expect(s.status === 200 && s.challenge?.mode === 'stub', `session ${s.status}`)
  enrolWire = await scan('enroll', s, mine, faceA)
  const r = await send(enrolWire)
  expect(r.status === 200 && r.body.enrolled === true, `${r.status} ${JSON.stringify(r.body)}`)
  const pass = r.headers.get('set-cookie') ?? ''
  expect(pass.startsWith(`__Host-amfatec-face=v1.${userId}.${r.body.template_id}.`), `face pass: ${pass}`)
  return `200 enrolled, template ${r.body.template_id}, face pass cookie`
})

await check('replay of the same sealed scan: 409', async () => {
  const r = await send(enrolWire)
  expect(r.status === 409, `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.error}`
})

await check('account: the saved face', async () => {
  const s = await signedHeaders('account', mine)
  const r = await me.call('GET', '/v1/account', { headers: s.headers })
  const a = await openSigned(me, r, s, 'account')
  expect(r.status === 200 && a.enrolled === true && Number.isInteger(a.enrolled_at), `${r.status} ${JSON.stringify(a)}`)
  return `200 enrolled, expires ${new Date(a.expires_at * 1000).toISOString().slice(0, 10)}`
})

await check('verify, the same face: match, face pass set', async () => {
  const s = await openSession(me, 'verify', mine)
  const r = await send(await scan('verify', s, mine, faceA))
  expect(r.status === 200 && r.body.match === true && !('score' in r.body), `${r.status} ${JSON.stringify(r.body)}`)
  expect((r.headers.get('set-cookie') ?? '').includes(r.body.result_id), 'no face pass for the match')
  resultId = r.body.result_id
  return `200 match, result ${resultId}`
})

await check('verify, another face: no match', async () => {
  const s = await openSession(me, 'verify', mine)
  const r = await send(await scan('verify', s, mine, faceB))
  expect(r.status === 200 && r.body.match === false && !r.headers.get('set-cookie'), `${r.status} ${JSON.stringify(r.body)}`)
  return '200 no match, no face pass'
})

await check('stored result: readable with the key that made it, 404 with another', async () => {
  const forMe = await openSession(me, null, mine)
  const s = await signedHeaders('result', mine, { nonce: forMe.nonce, subject: userId, device, resultId })
  const r = await me.call('GET', `/v1/result/${resultId}`, { headers: s.headers })
  const body = await openSigned(me, r, s, 'result')
  expect(r.status === 200 && body.match === true && !('device' in body) && !('score' in body), `${r.status} ${JSON.stringify(body)}`)
  const forThem = await openSession(me, null, stranger)
  const t = await signedHeaders('result', stranger, { nonce: forThem.nonce, subject: userId, device, resultId })
  const r2 = await me.call('GET', `/v1/result/${resultId}`, { headers: t.headers })
  expect(r2.status === 404, `other key: ${r2.status}`)
  return '200 match for its key, 404 for another'
})

await check('nonce issued for verify, sent to enrol: 400', async () => {
  const s = await openSession(me, 'verify', mine)
  const r = await send(await scan('enroll', s, mine, faceA))
  expect(r.status === 400, `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.error}`
})

await check('nonce issued to another key: 401', async () => {
  const s = await openSession(me, 'verify', mine)
  const r = await send(await scan('verify', s, stranger, faceA))
  expect(r.status === 401, `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.error}`
})

await check('a byte changed in the sealed scan: 401', async () => {
  const s = await openSession(me, 'verify', mine)
  const built = await scan('verify', s, mine, faceA)
  const wire = built.wire.slice()
  wire[wire.length - 1] ^= 1
  const r = await send(built, wire)
  expect(r.status === 401, `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.error}`
})

await check('manifest time outside the window: 410', async () => {
  const s = await openSession(me, 'verify', mine)
  const r = await send(await scan('verify', s, mine, faceA, { ts: now() - 1000 }))
  expect(r.status === 410, `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.error}`
})

await check('body above MAX_PAYLOAD_BYTES: 413', async () => {
  const s = await openSession(me, 'verify', mine)
  const r = await send(await scan('verify', s, mine, new Uint8Array(env.face.maxPayloadBytes + 1)))
  expect(r.status === 413, `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.error}`
})

await check("another account's face: 403", async () => {
  const s = await openSession(me, 'verify', mine)
  const r = await send(await scan('verify', s, mine, faceA, { subject: 'someone-else' }))
  expect(r.status === 403 && r.body.error === 'SUBJECT_MISMATCH', `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.error}`
})

await check('replacing a saved face without a fresh face check: 403', async () => {
  const s = await openSession(me, 'enroll', mine)
  const r = await send(await scan('enroll', s, mine, faceB))
  expect(r.status === 403 && r.body.error === 'FACE_CHECK_REQUIRED', `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.error}`
})

await check('lockout: 5 misses since the last match, then 429 with Retry-After', async () => {
  // one miss is already counted (another face, above)
  for (let i = 0; i < 4; i++) {
    const s = await openSession(me, 'verify', mine)
    const r = await send(await scan('verify', s, mine, randomFace()))
    expect(r.status === 200 && r.body.match === false, `miss ${i + 2}: ${r.status}`)
  }
  const s = await openSession(me, 'verify', mine)
  const r = await send(await scan('verify', s, mine, faceA))
  expect(r.status === 429 && r.body.error === 'TOO_MANY_ATTEMPTS' && Number(r.headers.get('retry-after')) > 0, `${r.status} ${JSON.stringify(r.body)}`)
  return `${r.status} ${r.body.error}, Retry-After ${r.headers.get('retry-after')} s`
})

await check('face delete: no CSRF token 403; with it, still a fresh face check 403', async () => {
  const s = await signedHeaders('forget_face', mine)
  const r = await me.call('DELETE', '/v1/account/face', { headers: s.headers })
  expect(r.status === 403 && r.body?.error === 'CSRF', `no token: ${r.status} ${JSON.stringify(r.body)}`)
  const s2 = await signedHeaders('forget_face', mine)
  const r2 = await me.call('DELETE', '/v1/account/face', { headers: { ...s2.headers, 'X-CSRF-Token': csrfFor(token) } })
  expect(r2.status === 403 && r2.body?.error === 'FACE_CHECK_REQUIRED', `with token: ${r2.status} ${JSON.stringify(r2.body)}`)
  return '403 CSRF, then 403 FACE_CHECK_REQUIRED'
})

await check(`past MAX_IN_FLIGHT (${env.face.maxInFlight}): 503 BUSY with Retry-After at once`, async () => {
  // Sealed first, then sent together, so they arrive at the same moment
  const gw = await gatewayKeys(me)
  const signer = await keygen.sig()
  const bodies = await Promise.all(
    Array.from({ length: 20 }, async () => {
      const kem = await keygen.kem()
      const manifest = client.requestManifest({ nonce: client.b64(randomBytes(32)), op: 'session', clientKemPk: kem.publicKey, opens: 'verify' })
      return client.seal(new Uint8Array(0), gw.kem, manifest, signer.secretKey, signer.publicKey)
    }),
  )
  const replies = await Promise.all(bodies.map((body) => me.call('POST', '/v1/session', { body })))
  const busy = replies.filter((r) => r.status === 503 && r.body?.error === 'BUSY')
  const ok = replies.filter((r) => r.status === 200)
  expect(busy.length > 0 && ok.length + busy.length === replies.length, `${ok.length} ok, ${busy.length} busy, statuses ${replies.map((r) => r.status)}`)
  return `20 at once: ${ok.length} answered, ${busy.length} refused BUSY`
})

await check('the test stub is refused unless ALLOW_FACE_STUB=1', async () => {
  const strict = createEngine({ url: env.face.engineUrl, tlsDir: env.face.tlsDir, allowStub: false })
  const allowed = createEngine({ url: env.face.engineUrl, tlsDir: env.face.tlsDir, allowStub: true })
  const [h1, h2] = [await strict.health(), await allowed.health()]
  expect(h1 === 'stub-refused' && h2 === 'stub', `health ${h1} / ${h2}`)
  const refused = await strict.challenge('enroll').then(
    () => null,
    (e) => e,
  )
  expect(refused?.status === 503, `challenge: ${refused?.status ?? 'answered'}`)
  return `without it: ${h1}, challenge ${refused.status}; with it: ${h2}`
})

// A new signed-in account of its own, for the checks below
async function newAccount() {
  const { insertedId: id } = await mongoose.connection.collection('users').insertOne({ email: `face-${randomBytes(4).toString('hex')}@test.invalid`, phone: `+4475${randomInt(10_000_000, 99_999_999)}`, emailVerified: true, referralCode: `F${randomBytes(4).toString('hex').toUpperCase()}` })
  return { id: String(id), b: new Browser({ token: signToken(TOKEN_PURPOSE.SESSION, { sub: String(id) }, '1h') }) }
}

await check('one scan at a time per account: scans sent together, all but one 429 SCAN_IN_PROGRESS', async () => {
  const { id, b } = await newAccount()
  // Sealed first, then sent together, so they arrive at the same moment
  const built = await Promise.all(Array.from({ length: 4 }, async () => sealScan(b, 'verify', await openSession(b, 'verify', mine), mine, randomFace(), { subject: id })))
  const replies = await Promise.all(built.map((x) => sendScan(b, x)))
  const running = replies.filter((r) => r.status === 429 && r.body?.error === 'SCAN_IN_PROGRESS')
  const answered = replies.filter((r) => r.status === 200)
  expect(running.length > 0 && answered.length > 0 && running.length + answered.length === replies.length, replies.map((r) => `${r.status} ${r.body?.error ?? ''}`).join(', '))
  return `4 at once: ${answered.length} scanned, ${running.length} SCAN_IN_PROGRESS`
})

await check('misses from other addresses count too: 20 on the account, then 429 for a new address', async () => {
  const { id, b } = await newAccount()
  // 20 misses recorded from 20 other callers, as the server records them
  const { storageKey } = await loadKeys(env.face.keyDir)
  const subjectKey = createHmac('sha256', storageKey).update(`amfatec/subject/v1:${id}`).digest()
  await FaceAttempt.insertMany(Array.from({ length: 20 }, () => ({ subjectKey, client: randomBytes(32), outcome: 'nomatch' })))
  const r = await sendScan(b, await sealScan(b, 'verify', await openSession(b, 'verify', mine), mine, faceA, { subject: id }))
  expect(r.status === 429 && r.body.error === 'TOO_MANY_ATTEMPTS' && Number(r.headers.get('retry-after')) > 0, `${r.status} ${JSON.stringify(r.body)}`)
  return `no misses from this address, still ${r.status} ${r.body.error}`
})

await mongoose.disconnect()
console.log(failed() ? `FACE CHECKS FAILED: ${failed()}` : 'ALL FACE CHECKS PASS')
process.exit(failed() ? 1 : 0)
