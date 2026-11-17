// Shared by the stack checks: a browser that keeps cookies, and the face page's calls made the way
// the page makes them (facetec's envelope.mjs, src/face/envelope.js).
import { randomBytes } from 'node:crypto'
import * as client from '../src/face/envelope.js'

// The public proxy (TLS 1.3, X25519MLKEM768), as a browser reaches the site; scripts/test.sh sets it
export const BASE = process.env.IPS_BASE ?? 'http://server:5000'
export const now = () => Math.floor(Date.now() / 1000)
export const device = { frames: 12, focal: null, virtual_camera: null }
export const randomFace = () => new Uint8Array(randomBytes(3000))
const text = (u8) => Buffer.from(u8).toString()

export function checker() {
  let failed = 0
  return {
    async check(name, fn) {
      try {
        console.log(`PASS  ${name}: ${await fn()}`)
      } catch (e) {
        failed++
        console.log(`FAIL  ${name}: ${e.message}`)
      }
    },
    failed: () => failed,
  }
}

export function expect(cond, what) {
  if (!cond) throw new Error(what)
}

// The routes the server seals (server/src/routes, sealed()), as the IPS client seals them (client/src/lib/sealed.js)
const SEALED = [
  ['POST', /^\/api\/auth\/(register|register\/check|register\/2fa\/setup|register\/2fa\/verify|verify-email|resend-verification|forgot-password|reset-password|login|login\/2fa)$/],
  ['POST', /^\/api\/account\/(identity-photo\/[a-z]+|password|2fa\/setup|2fa\/enable|2fa\/disable)$/],
  ['PATCH', /^\/api\/account\/phone$/],
  ['POST', /^\/api\/trade\/orders(\/[^/]+\/(start-payment|pay|cancel))?$/],
  ['PUT', /^\/api\/referrals\/wallet$/],
  ['POST', /^\/api\/referrals\/withdrawals$/],
  ['POST', /^\/api\/admin\/(auth\/login|auth\/login\/2fa|me\/2fa\/(setup|enable|disable)|users\/[^/]+\/(manual-order|balance-adjustment)|orders\/[^/]+\/certificate)$/],
  ['DELETE', /^\/api\/admin\/users\/[^/]+\/face$/],
  ['PATCH', /^\/api\/admin\/(users\/[^/]+\/(approve|reject|identity\/approve|identity\/reject)|orders\/[^/]+\/(approve|reject)|referrals\/withdrawals\/[^/]+\/(paid|reject))$/],
]
export const isSealedCall = (method, pathname) => SEALED.some(([m, path]) => m === method && path.test(pathname))

/** Keeps the cookies the server sets and sends them back, like a browser; seals the sensitive calls, like the IPS client. */
export class Browser {
  constructor(cookies = {}) {
    this.jar = new Map(Object.entries(cookies))
  }

  /** A call as the IPS client makes it: sealed both ways on a sealed route, unless plain is set. */
  async call(method, pathname, { body, headers = {}, form, plain = false } = {}) {
    if (!plain && isSealedCall(method, pathname)) return this.send(method, pathname, await this.seal(method, pathname, { body, form }), headers)
    return this.raw(method, pathname, { body: form ?? body, headers })
  }

  /** One HTTP exchange, as given: JSON for an object, a binary envelope for bytes, multipart for a form. */
  async raw(method, pathname, { body, headers = {} } = {}) {
    const bytes = body instanceof Uint8Array
    const form = body instanceof FormData
    const res = await fetch(BASE + pathname, {
      method,
      headers: {
        ...(body !== undefined && !form && { 'Content-Type': bytes ? client.WIRE_TYPE : 'application/json' }),
        ...(this.jar.size && { Cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') }),
        ...headers,
      },
      body: body === undefined || bytes || form ? body : JSON.stringify(body),
    })
    for (const c of res.headers.getSetCookie()) {
      const pair = c.split(';')[0]
      const name = pair.slice(0, pair.indexOf('='))
      const value = pair.slice(pair.indexOf('=') + 1)
      if (!value || /expires=thu, 01 jan 1970/i.test(c)) this.jar.delete(name)
      else this.jar.set(name, value)
    }
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers }
  }

  /** A sealed call ready to send: its one-time nonce from /api/sealed/session, the route and payload signed in. */
  async seal(method, pathname, { body, form, signer, wireSigner, ts } = {}) {
    const gw = await gatewayKeys(this)
    this.signer ??= await client.keygen.sig()
    const keys = signer ?? this.signer
    const sessionKem = await client.keygen.kem()
    const own = client.b64(randomBytes(32))
    const ask = { nonce: own, op: 'session', ts: now(), client_kem_pk: client.b64(sessionKem.publicKey) }
    const r = await this.raw('POST', '/api/sealed/session', { body: await client.seal(new Uint8Array(0), gw.kem, ask, keys.secretKey, keys.publicKey) })
    if (r.status !== 200) throw new Error(`sealed session ${r.status} ${JSON.stringify(r.body)}`)
    const { nonce } = JSON.parse(text((await client.open(r.body, sessionKem.secretKey, gw.sig, { nonce: own, op: 'session' })).payload))
    let payload = new TextEncoder().encode(JSON.stringify(body ?? {}))
    let contentType = 'application/json'
    if (form) {
      const res = new Response(form)
      payload = new Uint8Array(await res.arrayBuffer())
      contentType = res.headers.get('content-type')
    }
    const kem = await client.keygen.kem()
    const manifest = { nonce, op: 'api', ts: ts ?? now(), client_kem_pk: client.b64(kem.publicKey), route: `${method} ${pathname}`, content_type: contentType }
    const by = wireSigner ?? keys
    return { kem, manifest, wire: await client.sealWire(payload, gw.kem, manifest, by.secretKey, by.publicKey) }
  }

  /** Sends a sealed call and opens its sealed reply; sealed tells whether the reply came sealed. */
  async send(method, pathname, built, headers = {}, wire = built.wire) {
    const r = await this.raw(method, pathname, { body: wire, headers })
    if (!r.body?.kem_ct) return { ...r, sealed: false }
    const gw = await gatewayKeys(this)
    const { payload } = await client.open(r.body, built.kem.secretKey, gw.sig, { nonce: built.manifest.nonce, op: 'api' })
    return { status: r.status, body: JSON.parse(text(payload)), headers: r.headers, sealed: true }
  }
}

let pinned
/** The server's public keys, as the page pins them. */
export async function gatewayKeys(b) {
  if (!pinned) {
    const r = await b.raw('GET', '/gateway-keys')
    pinned = { kem: client.unb64(r.body.kem_pk), sig: client.unb64(r.body.sig_pk) }
  }
  return pinned
}

/** POST /v1/session; the opened {nonce, expires_at, challenge} on 200. */
export async function openSession(b, op, signer) {
  const gw = await gatewayKeys(b)
  const kem = await client.keygen.kem()
  const nonce = client.b64(randomBytes(32))
  const manifest = client.requestManifest({ nonce, op: 'session', clientKemPk: kem.publicKey, ...(op && { opens: op }) })
  const r = await b.call('POST', '/v1/session', { body: await client.seal(new Uint8Array(0), gw.kem, manifest, signer.secretKey, signer.publicKey) })
  if (r.status !== 200) return r
  const { payload } = await client.open(r.body, kem.secretKey, gw.sig, { nonce, op: 'session' })
  return { status: 200, ...JSON.parse(text(payload)) }
}

/** A sealed binary scan for op under session s, signed by signer. */
export async function sealScan(b, op, s, signer, bytes, { subject, ts } = {}) {
  const gw = await gatewayKeys(b)
  const kem = await client.keygen.kem()
  const manifest = client.requestManifest({
    nonce: s.nonce,
    op,
    subject,
    ts,
    clientKemPk: kem.publicKey,
    challengeNonce: s.challenge.nonce,
    device,
    ...(op === 'enroll' && { consent: { text_version: 'v1', ts: now() } }),
  })
  return { op, kem, manifest, wire: await client.sealWire(bytes, gw.kem, manifest, signer.secretKey, signer.publicKey) }
}

export async function sendScan(b, built, wire = built.wire) {
  const gw = await gatewayKeys(b)
  const r = await b.call('POST', `/v1/${built.op}`, { body: wire })
  if (r.status !== 200) return r
  const { payload } = await client.open(r.body, built.kem.secretKey, gw.sig, { nonce: built.manifest.nonce, op: built.op })
  return { status: 200, body: JSON.parse(text(payload)), headers: r.headers }
}

/** A whole face check as the face page makes it: session, sealed scan, sealed reply. */
export async function faceCheck(b, op, signer, bytes, subject) {
  const s = await openSession(b, op, signer)
  if (s.status !== 200) return s
  return sendScan(b, await sealScan(b, op, s, signer, bytes, { subject }))
}

/** Signed headers for a body-less call, and the key its reply is sealed to. */
export async function signedHeaders(op, signer, fields = {}) {
  const kem = await client.keygen.kem()
  const nonce = fields.nonce ?? client.b64(randomBytes(32))
  const manifest = client.requestManifest({ nonce, op, clientKemPk: kem.publicKey, ...fields })
  return { kem, nonce, headers: await client.signedHeaders(manifest, signer.secretKey, signer.publicKey) }
}

export async function openSigned(b, r, s, op) {
  const gw = await gatewayKeys(b)
  const { payload } = await client.open(r.body, s.kem.secretKey, gw.sig, { nonce: s.nonce, op })
  return JSON.parse(text(payload))
}

export const keygen = client.keygen
