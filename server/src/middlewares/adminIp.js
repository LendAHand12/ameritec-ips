import env from '../config/env.js'
import ApiError from '../utils/ApiError.js'

// "::ffff:1.2.3.4" (IPv4-mapped IPv6) is the same client as "1.2.3.4"
const normalizeIp = (ip = '') => ip.trim().replace(/^::ffff:/i, '')

/**
 * Admin sign-in is only allowed from the IPs in ADMIN_IP_WHITELIST (comma-separated).
 * An empty list turns the check off, and so does NODE_ENV=development.
 */
export function adminIpGuard(req, res, next) {
  const { adminIpWhitelist, nodeEnv } = env
  if (!adminIpWhitelist.length || nodeEnv === 'development') return next()
  if (adminIpWhitelist.includes(normalizeIp(req.ip))) return next()
  next(new ApiError(403, 'Admin sign-in is not allowed from this IP address', undefined, 'IP_NOT_ALLOWED'))
}
