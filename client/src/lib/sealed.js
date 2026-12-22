// The sensitive API calls go sealed, as the face page's calls do (server/src/face/sealed.js): to the
// server's pinned ML-KEM-768 key, AES-256-GCM, signed with ML-DSA-44 over a manifest that names the
// route, the payload's content type and a one-time nonce; the reply comes back sealed to this call's
// own key. The envelope is facetec's envelope.mjs, served at /crypto/envelope.js.

// The routes server/src/routes seal with sealed(), as axios sees them (method, path under /api)
const SEALED = [
  ['post', /^\/auth\/(register|register\/check|register\/2fa\/setup|register\/2fa\/verify|verify-email|resend-verification|forgot-password|reset-password|login|login\/2fa)$/],
  ['post', /^\/account\/(identity-photo\/[a-z]+|password|2fa\/setup|2fa\/enable|2fa\/disable)$/],
  ['patch', /^\/account\/phone$/],
  ['post', /^\/trade\/orders(\/[^/]+\/(start-payment|payer|pay|cancel))?$/],
  ['put', /^\/referrals\/wallet$/],
  ['post', /^\/referrals\/withdrawals$/],
  ['post', /^\/admin\/(auth\/login|auth\/login\/2fa|me\/2fa\/(setup|enable|disable)|users\/[^/]+\/(manual-order|balance-adjustment)|orders\/[^/]+\/certificate)$/],
  ['delete', /^\/admin\/users\/[^/]+\/face$/],
  ['patch', /^\/admin\/(users\/[^/]+\/(approve|reject|identity\/approve|identity\/reject)|orders\/[^/]+\/(approve|reject)|referrals\/withdrawals\/[^/]+\/(paid|reject))$/],
]
const API = import.meta.env.VITE_API_URL ?? ''
const now = () => Math.floor(Date.now() / 1000)
const text = (bytes) => new TextDecoder().decode(bytes)

export const isSealedCall = (config) => SEALED.some(([method, path]) => config.method === method && path.test(config.url.split('?')[0]))

// Served next to the site (public/crypto, the same file the face page loads), not bundled. A full
// URL: the dev server adds ?import to a dynamic import of a path starting with "/", and then refuses
// it as a file of public/ imported from source.
const ENVELOPE = '/crypto/envelope.js'
let envelope
let serverKeys
let signer
const lib = () =>
  (envelope ??= import(/* @vite-ignore */ new URL(ENVELOPE, location.origin).href).catch((err) => ((envelope = null), Promise.reject(err))))
const pinned = async () =>
  (serverKeys ??= (async () => {
    const e = await lib()
    const res = await fetch(`${API}/gateway-keys`, { cache: 'no-store', credentials: 'omit' })
    if (!res.ok) throw new Error('The server keys could not be loaded')
    const k = await res.json()
    return { kem: e.unb64(k.kem_pk), sig: e.unb64(k.sig_pk) }
  })().catch((err) => ((serverKeys = null), Promise.reject(err))))
// One ML-DSA-44 key per page load: each nonce is bound to it
const signingKeys = async () => (signer ??= (await lib()).keygen.sig())

/** A one-time nonce for the next sealed call, from /api/sealed/session (sealed both ways). */
async function newNonce(e, gw, keys) {
  const kem = await e.keygen.kem()
  const nonce = e.b64(crypto.getRandomValues(new Uint8Array(32)))
  const manifest = { nonce, op: 'session', ts: now(), client_kem_pk: e.b64(kem.publicKey) }
  const res = await fetch(`${API}/api/sealed/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(await e.seal(new Uint8Array(0), gw.kem, manifest, keys.secretKey, keys.publicKey)),
  })
  if (!res.ok) throw new Error('A secure session could not be started. Please try again.')
  const { payload } = await e.open(await res.json(), kem.secretKey, gw.sig, { nonce, op: 'session' })
  return JSON.parse(text(payload)).nonce
}

/** Seals the request body in place; the reply is opened by openReply. */
export async function sealRequest(config) {
  const [e, gw, keys] = await Promise.all([lib(), pinned(), signingKeys()])
  const nonce = await newNonce(e, gw, keys)
  const kem = await e.keygen.kem()
  let payload
  let contentType = 'application/json'
  if (config.data instanceof FormData) {
    // The browser writes the multipart body and its boundary, as it would have sent it
    const res = new Response(config.data)
    payload = new Uint8Array(await res.arrayBuffer())
    contentType = res.headers.get('content-type')
  } else {
    payload = new TextEncoder().encode(JSON.stringify(config.data ?? {}))
  }
  const manifest = {
    nonce,
    op: 'api',
    ts: now(),
    client_kem_pk: e.b64(kem.publicKey),
    route: `${config.method.toUpperCase()} /api${config.url.split('?')[0]}`,
    content_type: contentType,
  }
  config.data = await e.sealWire(payload, gw.kem, manifest, keys.secretKey, keys.publicKey)
  config.headers.set('Content-Type', e.WIRE_TYPE)
  config.transformRequest = [(data) => data]
  config.sealed = { kemSecret: kem.secretKey, nonce, sig: gw.sig }
  return config
}

/** The opened reply of a sealed call. Only a refusal (from before the envelope opened) may come back plain. */
export async function openReply(config, data, refusal = false) {
  if (!config?.sealed) return data
  if (!data?.kem_ct) {
    if (refusal) return data
    throw new Error('The server reply was not sealed')
  }
  const e = await lib()
  const { payload } = await e.open(data, config.sealed.kemSecret, config.sealed.sig, { nonce: config.sealed.nonce, op: 'api' })
  return JSON.parse(text(payload))
}
