import rateLimit from 'express-rate-limit'
import env from '../config/env.js'

const limiter = (windowMinutes, limit) =>
  rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { message: 'Too many requests, please try again later', code: 'RATE_LIMITED' },
  })

export const authLimiter = limiter(15, env.rateLimit.auth)
export const otpLimiter = limiter(15, env.rateLimit.otp)
// One-time nonces for sealed calls (face/sealed.js): one per sensitive call
export const sealedLimiter = limiter(15, env.rateLimit.sealed)
