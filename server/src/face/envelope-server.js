// The server half of facetec's sealed envelope (facetec gateway/src/envelope.cpp), on node:crypto
// and WebCrypto, both OpenSSL 3.5. Requests: ML-KEM-768 to the server's key, AES-256-GCM with the
// manifest as associated data, ML-DSA-44 over manifest || SHA-256(ciphertext). Replies: sealed to
// the client's ML-KEM-768 key from its manifest and signed with the server's ML-DSA-44 key.
// The client half is envelope.js, facetec's envelope.mjs unchanged.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto'

const subtle = globalThis.crypto.subtle
export const KEM = { name: 'ML-KEM-768' }
export const SIG = { name: 'ML-DSA-44' }
export const SIZES = { kemPk: 1184, kemCt: 1088, sigPk: 1312, sig: 2420, iv: 12, tag: 16 }
export const MAX_MANIFEST = 4096 // a real manifest is under 2 KB
const MAX_MANIFEST_B64 = Math.floor(MAX_MANIFEST / 3) * 4
const MAX_WIRE_HEADER = MAX_MANIFEST_B64 + 8192
export const WIRE_TYPE = 'application/vnd.amfatec.envelope'
export const CTX_TEMPLATE = 'amfatec/template/v2'

/** A refusal, with the HTTP status it maps to. */
export class EnvelopeError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export const b64 = (b) => Buffer.from(b).toString('base64')
export const sha256 = (b) => createHash('sha256').update(b).digest()
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

const B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
/** Strict RFC 4648: one wire string can only ever mean one byte sequence. Throws otherwise. */
export function unb64(s) {
  if (typeof s !== 'string' || !B64.test(s)) throw new Error('not base64')
  const b = Buffer.from(s, 'base64')
  if (b.toString('base64') !== s) throw new Error('base64 with dirty trailing bits')
  return b
}

/** A base64 field of obj, exactly len bytes when len is set. 400 otherwise. */
export function field(obj, name, len = 0) {
  if (typeof obj?.[name] !== 'string') throw new EnvelopeError(400, `envelope: missing ${name}`)
  let b
  try {
    b = unb64(obj[name])
  } catch {
    throw new EnvelopeError(400, `envelope: ${name} is not base64`)
  }
  if (len && b.length !== len) throw new EnvelopeError(400, `envelope: ${name} is ${b.length} bytes, expected ${len}`)
  return b
}

export function gcmSeal(key, iv, pt, aad) {
  const c = createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(aad)
  const ct = Buffer.concat([c.update(pt), c.final()])
  return { ct, tag: c.getAuthTag() }
}

/** Throws when the tag does not authenticate ciphertext and aad. */
export function gcmOpen(key, iv, ct, tag, aad) {
  const d = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: SIZES.tag })
  d.setAAD(aad)
  d.setAuthTag(tag)
  return Buffer.concat([d.update(ct), d.final()])
}

const signedMessage = (manifest, ciphertext) => Buffer.concat([manifest, sha256(ciphertext)])

/** ML-DSA-44 verify; a key that does not import, or the wrong lengths, is just "no". */
export async function verifySig(pk, msg, sig, context) {
  if (pk.length !== SIZES.sigPk || sig.length !== SIZES.sig) return false
  try {
    const key = await subtle.importKey('raw-public', pk, SIG, false, ['verify'])
    return await subtle.verify(context ? { ...SIG, context: Buffer.from(context) } : SIG, key, sig, msg)
  } catch {
    return false
  }
}

function parseObject(bytes, what) {
  let v
  try {
    v = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new EnvelopeError(400, `${what} is not JSON`)
  }
  if (!isObject(v)) throw new EnvelopeError(400, `${what} is not an object`)
  return v
}

/**
 * A binary request body (WIRE_TYPE): a 4-byte big-endian length, that much JSON header holding
 * every envelope field but the ciphertext, then the raw ciphertext.
 */
export function parseWire(body) {
  if (body.length < 4) throw new EnvelopeError(400, 'body: shorter than its header length')
  const n = body.readUInt32BE(0)
  if (n > MAX_WIRE_HEADER) throw new EnvelopeError(413, 'body: header too large')
  if (body.length - 4 < n) throw new EnvelopeError(400, 'body: header runs past the end')
  const header = (() => {
    try {
      return JSON.parse(body.subarray(4, 4 + n).toString('utf8'))
    } catch {
      throw new EnvelopeError(400, 'body: header is not JSON')
    }
  })()
  if (!isObject(header) || 'ciphertext' in header) {
    throw new EnvelopeError(400, 'body: header must be an object without ciphertext')
  }
  return { header, ciphertext: body.subarray(4 + n) }
}

/**
 * Opens a request envelope: field lengths, the ML-DSA-44 signature, the manifest parsed, then
 * afterVerify(manifest, sigPk) (the manifest checks and the nonce, which must have been issued to
 * sigPk), then decapsulation and decryption. rawCiphertext is the ciphertext of a binary body.
 */
export async function openRequest(e, kemPriv, afterVerify, rawCiphertext = null) {
  if (typeof e?.manifest === 'string' && e.manifest.length > MAX_MANIFEST_B64) {
    throw new EnvelopeError(413, 'manifest too large')
  }
  const manifest = field(e, 'manifest')
  if (manifest.length > MAX_MANIFEST) throw new EnvelopeError(413, 'manifest too large')
  const kemCt = field(e, 'kem_ct', SIZES.kemCt)
  const iv = field(e, 'iv', SIZES.iv)
  const ct = rawCiphertext ?? field(e, 'ciphertext')
  const tag = field(e, 'tag', SIZES.tag)
  const sigPk = field(e, 'sig_pk', SIZES.sigPk)
  const sig = field(e, 'sig', SIZES.sig)

  // 1. The signature, before the manifest is parsed. The key comes from the envelope; binding it
  //    to the nonce is afterVerify's job.
  if (!(await verifySig(sigPk, signedMessage(manifest, ct), sig))) {
    throw new EnvelopeError(401, 'ML-DSA-44 signature verification failed')
  }
  const manifestJson = parseObject(manifest, 'manifest')

  // 2. Manifest checks, the key binding and the nonce.
  await afterVerify(manifestJson, sigPk)

  // 3. Decapsulate and decrypt, in this process's memory only. The 32-byte shared secret is the
  //    AES-256 key, wiped on the way out.
  const ss = Buffer.from(await subtle.decapsulateBits(KEM, kemPriv, kemCt))
  try {
    return { manifest, manifestJson, sigPk, payload: gcmOpen(ss, iv, ct, tag, manifest) }
  } catch {
    throw new EnvelopeError(400, 'AES-256-GCM authentication failed')
  } finally {
    ss.fill(0)
  }
}

/**
 * A GET or DELETE has no body: the manifest and its ML-DSA-44 signature over
 * manifest || SHA-256(empty) travel in X-AmFatec-Manifest, -Sig and -Sig-Pk.
 */
export async function openSignedHeaders(headers, op, now, windowS) {
  const h = {
    manifest: headers['x-amfatec-manifest'] ?? '',
    sig: headers['x-amfatec-sig'] ?? '',
    sig_pk: headers['x-amfatec-sig-pk'] ?? '',
  }
  if (h.manifest.length > MAX_MANIFEST_B64) throw new EnvelopeError(413, 'manifest too large')
  const manifest = field(h, 'manifest')
  const sig = field(h, 'sig', SIZES.sig)
  const sigPk = field(h, 'sig_pk', SIZES.sigPk)
  if (!(await verifySig(sigPk, signedMessage(manifest, Buffer.alloc(0)), sig))) {
    throw new EnvelopeError(401, 'ML-DSA-44 signature verification failed')
  }
  const m = parseObject(manifest, 'manifest')
  await checkManifest(m, op, now, windowS)
  return { manifest: m, sigPk }
}

export const isChallengeNonce = (s) => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s)
const isTextVersion = (s) => typeof s === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(s)
const isPrecheck = (s) => typeof s === 'string' && /^[\x20-\x7e]{1,256}$/.test(s)
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k)

// The reply is sealed to client_kem_pk, so the right length is not enough: a key that does not
// import is refused before any nonce is spent.
async function checkClientKemPk(m) {
  const pk = field(m, 'client_kem_pk', SIZES.kemPk)
  try {
    await subtle.importKey('raw-public', pk, KEM, false, ['encapsulateBits'])
  } catch {
    throw new EnvelopeError(400, 'manifest: client_kem_pk is not a valid ML-KEM-768 key')
  }
}

/**
 * A request manifest, after its signature verified (facetec check_manifest). Cheap checks first.
 * 400 on shape or binding errors, 410 on a stale timestamp.
 */
export async function checkManifest(m, expectedOp, now, windowS) {
  if (typeof m.op !== 'string') throw new EnvelopeError(400, 'manifest: missing op')
  if (m.op !== expectedOp) throw new EnvelopeError(400, 'manifest: op does not match route')
  if (!Number.isInteger(m.ts)) throw new EnvelopeError(400, 'manifest: missing ts')
  if (m.ts < now - windowS || m.ts > now + windowS) throw new EnvelopeError(410, 'manifest: timestamp outside window')

  // A sealed IPS API call (face/sealed.js): the route and the payload's content type are signed in
  // with it; its nonce came from /api/sealed/session.
  if (expectedOp === 'api') {
    if (typeof m.route !== 'string' || !/^(POST|PUT|PATCH|DELETE) \/api\/[A-Za-z0-9/_.-]{1,200}$/.test(m.route)) {
      throw new EnvelopeError(400, 'manifest: route must be the method and path of the call')
    }
    if (m.content_type !== 'application/json' && !(typeof m.content_type === 'string' && /^multipart\/form-data; ?boundary=[A-Za-z0-9'()+_,./:=?-]{1,70}$/.test(m.content_type))) {
      throw new EnvelopeError(400, 'manifest: content_type must be application/json or multipart/form-data with its boundary')
    }
    field(m, 'nonce', 32)
    await checkClientKemPk(m)
    return
  }

  // A session, a health check or an account call names no device. Its nonce is the client's own,
  // fresh, and comes back in the sealed reply's manifest.
  if (['session', 'health', 'account', 'forget_face'].includes(expectedOp)) {
    if (has(m, 'opens') && (expectedOp !== 'session' || (m.opens !== 'enroll' && m.opens !== 'verify'))) {
      throw new EnvelopeError(400, 'manifest: opens must be enroll or verify, on a session only')
    }
    field(m, 'nonce', 32)
    await checkClientKemPk(m)
    return
  }

  if (typeof m.subject !== 'string' || m.subject.length === 0 || Buffer.byteLength(m.subject) > 256) {
    throw new EnvelopeError(400, 'manifest: subject must be a string of 1 to 256 bytes')
  }
  const d = m.device
  if (!isObject(d)) throw new EnvelopeError(400, 'manifest: missing device')
  if (!Number.isInteger(d.frames) || d.frames <= 0) throw new EnvelopeError(400, 'manifest: device.frames must be a positive integer')
  // A scan names the challenge its session handed out; the nonce store checks it is that session's.
  if (expectedOp === 'enroll' || expectedOp === 'verify') {
    if (!isChallengeNonce(m.challenge_nonce)) {
      throw new EnvelopeError(400, 'manifest: challenge_nonce must be 32 lowercase hex characters')
    }
    if (has(m, 'precheck') && !isPrecheck(m.precheck)) {
      throw new EnvelopeError(400, 'manifest: precheck must be 1 to 256 printable ASCII characters')
    }
  }
  // Enrolment needs the person's consent, signed together with the scan.
  if (expectedOp === 'enroll') {
    const c = m.consent
    if (!isObject(c)) throw new EnvelopeError(400, 'manifest: enroll needs consent')
    if (!isTextVersion(c.text_version)) {
      throw new EnvelopeError(400, 'manifest: consent.text_version must be 1 to 64 of A-Z a-z 0-9 . _ -')
    }
    if (!Number.isInteger(c.ts) || c.ts <= 0 || c.ts > now + windowS) {
      throw new EnvelopeError(400, 'manifest: consent.ts must be unix seconds, at most the timestamp window ahead')
    }
  }
  // null where the client cannot know: a browser reports neither.
  if (!has(d, 'focal') || !(typeof d.focal === 'number' || d.focal === null)) {
    throw new EnvelopeError(400, 'manifest: device.focal must be a number or null')
  }
  if (!has(d, 'virtual_camera') || !(typeof d.virtual_camera === 'boolean' || d.virtual_camera === null)) {
    throw new EnvelopeError(400, 'manifest: device.virtual_camera must be a boolean or null')
  }
  // The device object is stored whole in the result record, so it holds these three only.
  if (Object.keys(d).length !== 3) throw new EnvelopeError(400, 'manifest: device takes frames, focal and virtual_camera only')
  field(m, 'nonce', 32)
  await checkClientKemPk(m)
}

/** Seals payload to clientKemPk and signs it with sigPriv. No sig_pk: clients hold the server key pinned. */
export async function sealResponse(payload, manifest, clientKemPk, sigPriv) {
  if (clientKemPk.length !== SIZES.kemPk) throw new EnvelopeError(400, 'client_kem_pk has the wrong length')
  const mb = Buffer.from(JSON.stringify(manifest))
  let enc
  try {
    const pk = await subtle.importKey('raw-public', clientKemPk, KEM, false, ['encapsulateBits'])
    enc = await subtle.encapsulateBits(KEM, pk)
  } catch {
    throw new EnvelopeError(400, 'client_kem_pk is not a valid ML-KEM-768 key')
  }
  const ss = Buffer.from(enc.sharedKey)
  try {
    const iv = randomBytes(SIZES.iv)
    const { ct, tag } = gcmSeal(ss, iv, payload, mb)
    const sig = await subtle.sign(SIG, sigPriv, signedMessage(mb, ct))
    return {
      manifest: b64(mb),
      kem_ct: b64(enc.ciphertext),
      iv: b64(iv),
      ciphertext: b64(ct),
      tag: b64(tag),
      sig: b64(sig),
    }
  } finally {
    ss.fill(0)
  }
}

/**
 * The stored template record, encrypted at rest by the caller: {body, sig}. body is the exact JSON
 * {subject, template, template_id, consent}, signed under CTX_TEMPLATE, so the subject, the
 * template id and the consent are covered with the template.
 */
export async function templateRecord(subject, tpl, templateId, consent, sigPriv) {
  const body = JSON.stringify({
    subject,
    template: b64(tpl),
    template_id: templateId,
    // Only the two checked consent fields are kept, whatever else the client sent
    consent: { text_version: consent.text_version, ts: consent.ts },
  })
  const sig = await subtle.sign({ ...SIG, context: Buffer.from(CTX_TEMPLATE) }, sigPriv, Buffer.from(body))
  return Buffer.from(JSON.stringify({ body, sig: b64(sig) }))
}

async function checkedBody(record, sigPub) {
  const rec = JSON.parse(record.toString('utf8'))
  if (typeof rec.body !== 'string' || !(await verifySig(sigPub, Buffer.from(rec.body), unb64(rec.sig), CTX_TEMPLATE))) {
    throw new Error('stored template failed signature check')
  }
  return JSON.parse(rec.body)
}

/** The template, once the record's signature checks and it names this subject. Throws otherwise. */
export async function templateFromRecord(record, subject, sigPub) {
  const body = await checkedBody(record, sigPub)
  if (body.subject !== subject) throw new Error('stored template subject mismatch')
  return unb64(body.template)
}

/** A stored record's subject and template, its signature checked: for comparing with every saved face. */
export async function templateEntry(record, sigPub) {
  const body = await checkedBody(record, sigPub)
  return { subject: body.subject, template: unb64(body.template) }
}
