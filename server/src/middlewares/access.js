import { getSettings } from '../models/Setting.js'
import ApiError from '../utils/ApiError.js'

/** Blocks sign-up (every registration step) while an admin has registration closed. */
export async function requireRegistrationOpen(req, res, next) {
  const { access } = await getSettings()
  if (!access.registrationOpen) {
    throw new ApiError(403, 'Registration is closed right now. Please check back later.', undefined, 'REGISTRATION_CLOSED')
  }
  next()
}

/** Blocks starting new purchases/payments while an admin has purchases closed. */
export async function requirePurchasesOpen(req, res, next) {
  const { access } = await getSettings()
  if (!access.purchasesOpen) {
    throw new ApiError(403, 'Share purchases are closed right now. Please check back later.', undefined, 'PURCHASES_CLOSED')
  }
  next()
}
