import { Router } from 'express'
import { z } from 'zod'
import * as account from '../controllers/account.controller.js'
import { protect } from '../middlewares/auth.js'
import { authLimiter, otpLimiter } from '../middlewares/rateLimit.js'
import { kycUpload } from '../middlewares/upload.js'
import { validate } from '../middlewares/validate.js'
import { sealed } from '../face/sealed.js'

const code = z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code')
// Two-factor users give a code; everyone else needs a fresh face check (checked in the service)
const optionalCode = code.optional()

const updatePhoneSchema = z.object({
  phoneCountry: z.string().trim().toUpperCase().min(2, 'Select a country code').max(2),
  phoneNumber: z.string().trim().min(1, 'Phone number is required'),
  code: optionalCode,
})

const enableTwoFactorSchema = z.object({ setupToken: z.string().min(1), code })
const disableTwoFactorSchema = z.object({ code })

const router = Router()

router.use(protect)

router.get('/', account.getAccount)
router.get('/identity-image/:side', account.getIdentityImage)
router.post('/identity-photo/:side', authLimiter, sealed({ upload: kycUpload.single('photo'), limit: '15mb' }), account.uploadIdentityPhoto)
router.patch('/phone', otpLimiter, sealed(), validate(updatePhoneSchema), account.updatePhone)
router.post('/2fa/setup', otpLimiter, sealed(), account.setupTwoFactor)
router.post('/2fa/enable', otpLimiter, sealed(), validate(enableTwoFactorSchema), account.enableTwoFactor)
router.post('/2fa/disable', otpLimiter, sealed(), validate(disableTwoFactorSchema), account.disableTwoFactor)
router.get('/session', account.getSession)
router.post('/sessions/revoke-others', authLimiter, account.signOutOtherSessions)

export default router
