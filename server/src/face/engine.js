// The face engine client (facetec gateway/src/facetec.cpp): four calls over mutual TLS 1.3 with
// ML-KEM-768 the only group, the server's ML-DSA-44 client certificate from the pki service.
//   GET  /health                               {mode, model}
//   GET  /challenge?operation=enroll|verify    the engine's challenge for one scan
//   POST /template?operation=&challenge=       the FaceScan bytes in, {template, liveness, model} out
//   POST /match {a, b}                         {score} in [0, 1]
// An engine that says it is the test stub (facetec-stub, mode "stub") is refused unless allowStub,
// which only the test stack sets (ALLOW_FACE_STUB=1).
import fs from 'fs'
import path from 'path'
import https from 'https'
import { EnvelopeError, b64, isChallengeNonce, unb64 } from './envelope-server.js'

export class FaceRefusal extends EnvelopeError {
  constructor(status, message, code = '', hint = '', retryAfter = 0) {
    super(status, message)
    Object.assign(this, { code, hint, retryAfter })
  }
}

// Refusals that say nothing about who is at the camera do not count towards the lockout
export const countsAgainstLockout = (code) => !['NO_FACE', 'LOW_QUALITY', 'MALFORMED_SCAN'].includes(code)

const MAX_TEMPLATE = 4096 // the stub returns 32 B; real templates are a few KB
const MAX_CHALLENGE = 4096
const MAX_CHALLENGES_IN_FLIGHT = 8

const identifier = (j, key, upper) => {
  const s = j?.[key]
  return typeof s === 'string' && (upper ? /^[A-Z_]{1,32}$/ : /^[a-z_]{1,32}$/).test(s) ? s : ''
}
const modelId = (j) => (typeof j?.model === 'string' && /^[0-9a-z_-]{1,64}$/.test(j.model) ? j.model : '')
const retryAfterS = (h) => (/^\d{1,4}$/.test(h ?? '') ? Math.min(Number(h), 60) : 0)
const parse = (buf) => {
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch {
    return null
  }
}
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/** Only the challenge fields the face SDK reads, each checked; null when one is malformed. */
function filteredChallenge(j) {
  if (!isObject(j) || !isChallengeNonce(j.nonce)) return null
  if (typeof j.action !== 'string' || !/^[A-Z_]{1,32}$/.test(j.action)) return null
  const out = { nonce: j.nonce, action: j.action }
  if (j.params != null) {
    if (!isObject(j.params)) return null
    for (const [k, v] of Object.entries(j.params)) {
      if (k === 'glow') {
        // a colour schedule the face SDK validates and echoes back
        if (!isObject(v)) return null
      } else if (typeof v !== 'number' || !Number.isFinite(v)) return null
    }
    out.params = j.params
  }
  for (const k of ['issued_ms', 'expires_ms']) {
    if (!(k in j)) continue
    if (!Number.isInteger(j[k])) return null
    out[k] = j[k]
  }
  if ('mode' in j) {
    if (typeof j.mode !== 'string' || j.mode.length > 16) return null
    out.mode = j.mode
  }
  return out
}

export function createEngine({ url, tlsName, tlsDir, allowStub }) {
  let agent = null
  const getAgent = () =>
    (agent ??= new https.Agent({
      keepAlive: true,
      maxSockets: 32,
      ca: fs.readFileSync(path.join(tlsDir, 'ca.crt')),
      cert: fs.readFileSync(path.join(tlsDir, 'client.crt')),
      key: fs.readFileSync(path.join(tlsDir, 'client.key')),
      minVersion: 'TLSv1.3',
      ecdhCurve: 'MLKEM768',
      ciphers: 'TLS_AES_256_GCM_SHA384',
    }))

  /** One call; the reply body capped at maxBytes. Rejects when the engine cannot be reached. */
  function call(method, pathname, { body, headers = {}, timeoutMs, maxBytes }) {
    if (!url) return Promise.reject(new EnvelopeError(503, 'face service unavailable'))
    return new Promise((resolve, reject) => {
      const req = https.request(
        new URL(pathname, url),
        { method, agent: getAgent(), servername: tlsName, timeout: timeoutMs, headers: body ? { ...headers, 'Content-Length': body.length } : headers },
        (res) => {
          const chunks = []
          let size = 0
          res.on('data', (c) => {
            size += c.length
            if (size > maxBytes) req.destroy(new Error('face engine reply too large'))
            else chunks.push(c)
          })
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
          res.on('error', reject)
        },
      )
      req.on('timeout', () => req.destroy(new Error('face engine timed out')))
      req.on('error', reject)
      req.end(body)
    })
  }

  const model = { id: '', askedAt: 0 }
  let challengesInFlight = 0
  let stubLogged = false

  async function getHealth() {
    try {
      const r = await call('GET', '/health', { timeoutMs: 2000, maxBytes: 1024 })
      const j = r.status === 200 ? parse(r.body) : null
      return isObject(j) ? j : null
    } catch {
      return null
    }
  }

  return {
    /** The engine's mode ("engine", "stub"), "stub-refused", or '' when it cannot be reached. */
    async health() {
      const j = await getHealth()
      if (!j || ('mode' in j && typeof j.mode !== 'string')) return ''
      if (!allowStub && j.mode === 'stub') return 'stub-refused'
      Object.assign(model, { id: modelId(j), askedAt: Date.now() })
      return j.mode ?? 'unknown'
    },

    /** The engine's model id, asked at most once a minute. */
    async currentModel() {
      if (model.askedAt && Date.now() - model.askedAt < 60_000) return model.id
      model.askedAt = Date.now()
      const j = await getHealth()
      if (j) model.id = modelId(j)
      return model.id
    },

    async challenge(op) {
      if (challengesInFlight >= MAX_CHALLENGES_IN_FLIGHT) throw new EnvelopeError(503, 'busy, try again')
      challengesInFlight++
      try {
        let r
        try {
          r = await call('GET', `/challenge?operation=${op}`, { timeoutMs: 5000, maxBytes: MAX_CHALLENGE })
        } catch (e) {
          if (e instanceof EnvelopeError) throw e
          throw new EnvelopeError(502, 'challenge unavailable')
        }
        if (r.status === 503) throw new EnvelopeError(503, 'busy, try again')
        if (r.status !== 200) throw new EnvelopeError(502, 'challenge unavailable')
        const raw = parse(r.body)
        // The test stub says so in its challenge. Outside the test stack it is refused here, at the
        // start of every face check, so no scan is ever sent to it.
        if (!allowStub && isObject(raw) && raw.mode === 'stub') {
          if (!stubLogged) console.error('face: the engine at FACE_ENGINE_URL is the test stub; refused (ALLOW_FACE_STUB is not 1)')
          stubLogged = true
          throw new EnvelopeError(503, 'face service unavailable')
        }
        const out = filteredChallenge(raw)
        if (!out) throw new EnvelopeError(502, 'challenge unavailable')
        return out
      } finally {
        challengesInFlight--
      }
    },

    /** The template and liveness for a FaceScan. op, challengeNonce and precheck are checked already. */
    async makeTemplate(facescan, op, challengeNonce, precheck) {
      const headers = { 'Content-Type': 'application/octet-stream' }
      if (precheck) headers['X-Facetech-Precheck'] = precheck
      const r = await call('POST', `/template?operation=${op}&challenge=${challengeNonce}`, {
        body: facescan,
        headers,
        timeoutMs: 15000,
        maxBytes: 16384,
      })
      if ([422, 400, 429, 503].includes(r.status)) {
        const j = parse(r.body)
        const refused = r.status === 422 || r.status === 400
        throw new FaceRefusal(
          refused ? 422 : r.status,
          refused ? 'the face engine rejected the FaceScan' : 'the face engine is busy',
          identifier(j, 'error', true),
          identifier(j, 'hint', false),
          refused ? 0 : retryAfterS(r.headers['retry-after']),
        )
      }
      if (r.status !== 200) throw new Error(`face engine: status ${r.status}`)
      const j = parse(r.body)
      const bytes = unb64(j?.template)
      if (bytes.length === 0 || bytes.length > MAX_TEMPLATE) throw new Error('face engine: template has an unexpected length')
      const liveness = typeof j.liveness === 'string' ? j.liveness : 'unknown'
      if (liveness !== 'pass') throw new EnvelopeError(422, 'liveness failed')
      return { bytes, liveness, model: modelId(j) }
    },

    async match(a, b) {
      const body = Buffer.from(JSON.stringify({ a: b64(a), b: b64(b) }))
      const r = await call('POST', '/match', { body, headers: { 'Content-Type': 'application/json' }, timeoutMs: 10000, maxBytes: 1024 })
      if (r.status !== 200) throw new Error(`face engine: match status ${r.status}`)
      const s = parse(r.body)?.score
      if (!(typeof s === 'number' && s >= 0 && s <= 1)) throw new Error('face engine: score out of range')
      return s
    },
  }
}
