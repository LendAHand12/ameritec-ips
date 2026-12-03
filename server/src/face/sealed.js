// Sealed IPS API calls. The sensitive routes (sign-up, sign-in, 2FA, KYC uploads, orders and
// payments, withdrawals, wallet changes, admin approvals) take only a sealed request and answer
// sealed, in the face check's envelope (envelope-server.js):
//   POST /api/sealed/session    a sealed request signed by the client key, sealed {nonce, expires_at}
//                               out; the nonce is bound to that key and opens one sealed call
//   sealed({ upload, limit })   the route middleware: opens the request, whose signed manifest names
//                               the route and the payload's content type, spends the nonce, hands the
//                               route its body (and files, through the route's multer upload), and
//                               seals every JSON reply to the key the request carried
import { Readable } from 'stream'
import express from 'express'
import env from '../config/env.js'
import { sealedLimiter } from '../middlewares/rateLimit.js'
import ApiError from '../utils/ApiError.js'
import { EnvelopeError, WIRE_TYPE, b64, checkManifest, field, openRequest, parseWire, sealResponse } from './envelope-server.js'
import { consume, issueNonce, serverKeys } from './routes.js'

const now = () => Math.floor(Date.now() / 1000)
// A refusal of the envelope, in the shape the IPS client reads
const refused = (err) => (err instanceof EnvelopeError ? new ApiError(err.status, err.message, undefined, 'SEALED_REFUSED') : err)
const parse = (parser, req, res) => new Promise((resolve, reject) => parser(req, res, (err) => (err ? reject(err) : resolve())))

// An upload holds about three copies of its body in memory (raw, opened, the files): a few at a time,
// the rest asked to retry. ponytail: per process, like the face check's admission
const MAX_UPLOADS_IN_FLIGHT = 2
let uploadsInFlight = 0
function takeUploadSlot(res) {
  if (uploadsInFlight >= MAX_UPLOADS_IN_FLIGHT) {
    res.set('Retry-After', '2')
    throw new ApiError(503, 'The server is busy. Please try again in a moment.', undefined, 'BUSY')
  }
  uploadsInFlight++
  let left = false
  const leave = () => {
    if (!left) uploadsInFlight--
    left = true
  }
  res.on('finish', leave)
  res.on('close', leave)
}

/** The route middleware. upload: the route's multer middleware, for a multipart payload. */
export function sealed({ upload, limit = '1mb' } = {}) {
  const raw = express.raw({ type: WIRE_TYPE, limit })
  return async (req, res, next) => {
    try {
      if (!req.is(WIRE_TYPE)) throw new ApiError(400, 'This request must be sealed', undefined, 'SEALED_REQUIRED')
      if (upload) takeUploadSlot(res)
      await parse(raw, req, res)
      const { header, ciphertext } = parseWire(req.body)
      const route = `${req.method} ${req.originalUrl.split('?')[0]}`
      const keys = serverKeys()
      const o = await openRequest(
        header,
        keys.kemPriv,
        async (m, sigPk) => {
          await checkManifest(m, 'api', now(), env.face.nonceTtlSeconds)
          if (m.route !== route) throw new EnvelopeError(400, 'manifest: route is not this call')
          await consume(m, sigPk)
        },
        ciphertext,
      )
      const m = o.manifestJson

      // Every JSON reply from here on goes back sealed, bound to this call's nonce
      const send = res.json.bind(res)
      res.json = (body) => {
        sealResponse(Buffer.from(JSON.stringify(body)), { nonce: m.nonce, op: 'api', ts: now() }, field(m, 'client_kem_pk', 1184), keys.sigPriv).then(send, (err) => {
          console.error(`sealed reply failed: ${err.message}`)
          res.status(500)
          send({ message: 'The reply could not be sealed', code: 'SEALED_REPLY_FAILED' })
        })
        return res
      }

      if (m.content_type === 'application/json') {
        try {
          req.body = o.payload.length ? JSON.parse(o.payload.toString('utf8')) : {}
        } catch {
          throw new ApiError(400, 'The sealed payload is not JSON', undefined, 'SEALED_REFUSED')
        }
      } else {
        if (!upload) throw new ApiError(400, 'This call takes no files', undefined, 'SEALED_REFUSED')
        // The opened multipart body, through the route's own upload rules (types, sizes, sealed storage)
        const body = Readable.from([o.payload])
        body.headers = { 'content-type': m.content_type, 'content-length': String(o.payload.length) }
        await parse(upload, body, res)
        req.body = body.body ?? {}
        req.file = body.file
        req.files = body.files
      }
      o.payload.fill(0)
      next()
    } catch (err) {
      next(refused(err))
    }
  }
}

export const sealedSessionRoutes = express.Router()

sealedSessionRoutes.post(
  '/api/sealed/session',
  sealedLimiter,
  express.raw({ type: WIRE_TYPE, limit: '16kb' }),
  express.json({ limit: '16kb' }),
  async (req, res, next) => {
    try {
      const wire = req.is(WIRE_TYPE) && Buffer.isBuffer(req.body) ? parseWire(req.body) : null
      if (!wire && (req.body === null || typeof req.body !== 'object' || Array.isArray(req.body))) {
        throw new ApiError(400, 'This request must be sealed', undefined, 'SEALED_REQUIRED')
      }
      const keys = serverKeys()
      const o = await openRequest(
        wire?.header ?? req.body,
        keys.kemPriv,
        async (m) => {
          await checkManifest(m, 'session', now(), env.face.nonceTtlSeconds)
          // Face check sessions are /v1/session's
          if ('opens' in m) throw new EnvelopeError(400, 'manifest: a sealed call session opens nothing')
        },
        wire?.ciphertext ?? null,
      )
      const m = o.manifestJson
      const { nonce, expiresAt } = await issueNonce(o.sigPk, 'api', null)
      const reply = Buffer.from(JSON.stringify({ nonce: b64(nonce), expires_at: expiresAt }))
      res.json(await sealResponse(reply, { nonce: m.nonce, op: 'session', ts: now() }, field(m, 'client_kem_pk', 1184), keys.sigPriv))
    } catch (err) {
      next(refused(err))
    }
  },
)
