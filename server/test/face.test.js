// The face check's crypto, against facetec's own client half (src/face/envelope.js, its envelope.mjs
// unchanged): what the browser seals opens here and what this server seals opens there, and every
// tampering is refused. Runs in the server image: node --test test/face.test.js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as client from '../src/face/envelope.js'
import * as server from '../src/face/envelope-server.js'
import { loadKeys } from '../src/face/keys.js'
import { checkFacePass, facePassCookie } from '../src/face/facePass.js'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'face-'))
const keys = await loadKeys(path.join(tmp(), 'keys'))
const now = () => Math.floor(Date.now() / 1000)
const status = (s) => (e) => e instanceof server.EnvelopeError && e.status === s
const noop = async () => {}
const flip = (s) => {
  const b = Buffer.from(s, 'base64')
  b[0] ^= 1
  return b.toString('base64')
}
const scanFields = { subject: 'user1', device: { frames: 12, focal: null, virtual_camera: null }, challengeNonce: 'a'.repeat(32) }

async function request(op, extra = {}) {
  const sig = await client.keygen.sig()
  const kem = await client.keygen.kem()
  const nonce = client.b64(randomBytes(32))
  return { sig, kem, nonce, manifest: client.requestManifest({ nonce, op, clientKemPk: kem.publicKey, ...extra }) }
}

test('a request sealed by facetec envelope.mjs opens here, as JSON and as a binary body', async () => {
  const r = await request('verify', scanFields)
  const payload = new Uint8Array(randomBytes(4000))
  let seen
  const json = await client.seal(payload, keys.kemPub, r.manifest, r.sig.secretKey, r.sig.publicKey)
  const o = await server.openRequest(json, keys.kemPriv, async (m, pk) => (seen = { m, pk }))
  assert.deepEqual(new Uint8Array(o.payload), payload)
  assert.equal(seen.m.op, 'verify')
  assert.ok(Buffer.from(r.sig.publicKey).equals(seen.pk))
  const wire = await client.sealWire(payload, keys.kemPub, r.manifest, r.sig.secretKey, r.sig.publicKey)
  const { header, ciphertext } = server.parseWire(Buffer.from(wire))
  const o2 = await server.openRequest(header, keys.kemPriv, noop, ciphertext)
  assert.deepEqual(new Uint8Array(o2.payload), payload)
})

test('a reply sealed here opens in facetec envelope.mjs, bound to its nonce and op', async () => {
  const r = await request('session')
  const body = Buffer.from(JSON.stringify({ hello: 'world' }))
  const sealed = await server.sealResponse(body, { nonce: r.nonce, op: 'session', ts: now() }, Buffer.from(r.kem.publicKey), keys.sigPriv)
  assert.equal(sealed.sig_pk, undefined)
  const { payload } = await client.open(sealed, r.kem.secretKey, keys.sigPub, { nonce: r.nonce, op: 'session' })
  assert.deepEqual(JSON.parse(Buffer.from(payload).toString()), { hello: 'world' })
  await assert.rejects(client.open(sealed, r.kem.secretKey, keys.sigPub, { nonce: client.b64(randomBytes(32)), op: 'session' }), /nonce/)
  await assert.rejects(client.open(sealed, r.kem.secretKey, keys.sigPub, { nonce: r.nonce, op: 'verify' }), /op/)
})

test('tampering is refused: ciphertext 401, manifest 401, another signing key 401, tag 400', async () => {
  const r = await request('verify', scanFields)
  const env = await client.seal(new Uint8Array(64), keys.kemPub, r.manifest, r.sig.secretKey, r.sig.publicKey)
  const other = await client.keygen.sig()
  await assert.rejects(server.openRequest({ ...env, ciphertext: flip(env.ciphertext) }, keys.kemPriv, noop), status(401))
  await assert.rejects(server.openRequest({ ...env, manifest: flip(env.manifest) }, keys.kemPriv, noop), status(401))
  await assert.rejects(server.openRequest({ ...env, sig_pk: client.b64(other.publicKey) }, keys.kemPriv, noop), status(401))
  await assert.rejects(server.openRequest({ ...env, tag: flip(env.tag) }, keys.kemPriv, noop), status(400))
})

test('sizes and framing: big manifest 413, bad base64 400, big wire header 413, broken framing 400', async () => {
  await assert.rejects(server.openRequest({ manifest: 'A'.repeat(6000) }, keys.kemPriv, noop), status(413))
  await assert.rejects(server.openRequest({ manifest: 'not base64!' }, keys.kemPriv, noop), status(400))
  const big = Buffer.alloc(8)
  big.writeUInt32BE(1_000_000, 0)
  assert.throws(() => server.parseWire(big), status(413))
  assert.throws(() => server.parseWire(Buffer.from([0, 0])), status(400))
  const head = Buffer.from(JSON.stringify({ ciphertext: 'x' }))
  const withCt = Buffer.concat([Buffer.alloc(4), head])
  withCt.writeUInt32BE(head.length, 0)
  assert.throws(() => server.parseWire(withCt), status(400))
  assert.deepEqual(server.unb64('QQ=='), Buffer.from('A'))
  assert.throws(() => server.unb64('QR=='), /dirty/)
})

test('manifest rules: wrong op 400, stale 410, extra device field 400, no consent 400, bad client key 400', async () => {
  const r = await request('verify', scanFields)
  await assert.doesNotReject(server.checkManifest(r.manifest, 'verify', now(), 120))
  await assert.rejects(server.checkManifest(r.manifest, 'enroll', now(), 120), status(400))
  await assert.rejects(server.checkManifest({ ...r.manifest, ts: now() - 1000 }, 'verify', now(), 120), status(410))
  await assert.rejects(server.checkManifest({ ...r.manifest, device: { ...r.manifest.device, extra: 1 } }, 'verify', now(), 120), status(400))
  await assert.rejects(server.checkManifest({ ...r.manifest, challenge_nonce: 'A'.repeat(32) }, 'verify', now(), 120), status(400))
  const e = await request('enroll', { ...scanFields, consent: { text_version: 'v1', ts: now() } })
  await assert.doesNotReject(server.checkManifest(e.manifest, 'enroll', now(), 120))
  const { consent, ...noConsent } = e.manifest
  assert.ok(consent)
  await assert.rejects(server.checkManifest(noConsent, 'enroll', now(), 120), status(400))
  const badKey = { ...r.manifest, client_kem_pk: Buffer.alloc(1184, 0xff).toString('base64') }
  await assert.rejects(server.checkManifest(badKey, 'verify', now(), 120), status(400))
})

test('signed headers open; a manifest swapped under the signature 401', async () => {
  const r = await request('account')
  const h = Object.fromEntries(
    Object.entries(await client.signedHeaders(r.manifest, r.sig.secretKey, r.sig.publicKey)).map(([k, v]) => [k.toLowerCase(), v]),
  )
  const { manifest } = await server.openSignedHeaders(h, 'account', now(), 120)
  assert.equal(manifest.op, 'account')
  const other = await request('account')
  const swapped = { ...h, 'x-amfatec-manifest': client.b64(Buffer.from(JSON.stringify(other.manifest))) }
  await assert.rejects(server.openSignedHeaders(swapped, 'account', now(), 120), status(401))
})

test('template record: round trip; another subject, a changed body or a signature without the context refused', async () => {
  const tpl = Buffer.from('template-bytes')
  const rec = await server.templateRecord('s1', tpl, 'id1', { text_version: 'v1', ts: 1, extra: 'dropped' }, keys.sigPriv)
  assert.deepEqual(await server.templateFromRecord(rec, 's1', keys.sigPub), tpl)
  const { body } = JSON.parse(rec)
  assert.equal(JSON.parse(body).consent.extra, undefined)
  await assert.rejects(server.templateFromRecord(rec, 's2', keys.sigPub), /subject/)
  const changed = JSON.stringify({ ...JSON.parse(rec), body: body.replace('"s1"', '"s2"') })
  await assert.rejects(server.templateFromRecord(Buffer.from(changed), 's2', keys.sigPub), /signature/)
  const plain = await crypto.subtle.sign({ name: 'ML-DSA-44' }, keys.sigPriv, Buffer.from(body))
  const noContext = JSON.stringify({ body, sig: Buffer.from(plain).toString('base64') })
  await assert.rejects(server.templateFromRecord(Buffer.from(noContext), 's1', keys.sigPub), /signature/)
})

test('at rest: AES-256-GCM opens only with the same row key as associated data', () => {
  const key = randomBytes(32)
  const iv = randomBytes(12)
  const { ct, tag } = server.gcmSeal(key, iv, Buffer.from('secret'), Buffer.from('row-a'))
  assert.equal(server.gcmOpen(key, iv, ct, tag, Buffer.from('row-a')).toString(), 'secret')
  assert.throws(() => server.gcmOpen(key, iv, ct, tag, Buffer.from('row-b')))
})

test('keys: made once, owner-only, reloaded the same; an incomplete or mismatched set stops the start', async () => {
  const dir = path.join(tmp(), 'k')
  const a = await loadKeys(dir)
  const b = await loadKeys(dir)
  assert.ok(a.kemPub.equals(b.kemPub) && a.sigPub.equals(b.sigPub) && a.storageKey.equals(b.storageKey))
  for (const f of ['mlkem768.seed', 'mldsa44.seed', 'storage.key']) assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600)
  const partial = path.join(tmp(), 'p')
  await loadKeys(partial)
  fs.rmSync(path.join(partial, 'mldsa44.seed'))
  await assert.rejects(loadKeys(partial), /incomplete/)
  const mixed = path.join(tmp(), 'm')
  await loadKeys(mixed)
  fs.copyFileSync(path.join(dir, 'mlkem768.pub'), path.join(mixed, 'mlkem768.pub'))
  await assert.rejects(loadKeys(mixed), /mismatch/)
})

test('face pass: valid once for its subject; expired, another subject, reused or forged refused', () => {
  const key = randomBytes(32)
  const t = 1_000_000
  const value = facePassCookie(key, 'sub1', 'id1', t).split(';')[0].split('=')[1]
  assert.deepEqual(checkFacePass(value, { key, subjectId: 'sub1', lastId: '', now: t + 1 }), { ok: true, id: 'id1' })
  assert.equal(checkFacePass(value, { key, subjectId: 'sub1', lastId: '', now: t + 61 }).reason, 'expired')
  assert.equal(checkFacePass(value, { key, subjectId: 'sub2', lastId: '', now: t + 1 }).reason, 'subject')
  assert.equal(checkFacePass(value, { key, subjectId: 'sub1', lastId: 'id1', now: t + 1 }).reason, 'reused')
  assert.equal(checkFacePass(value, { key: randomBytes(32), subjectId: 'sub1', lastId: '', now: t + 1 }).reason, 'mac')
  assert.equal(facePassCookie(key, 'bad.subject', 'id1', t), null)
})
