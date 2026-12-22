import { Router } from 'express'
import * as auth from '../controllers/auth.controller.js'
import { requireRegistrationOpen } from '../middlewares/access.js'
import { protect } from '../middlewares/auth.js'
import { validate } from '../middlewares/validate.js'
import { kycUpload } from '../middlewares/upload.js'
import { authLimiter, otpLimiter } from '../middlewares/rateLimit.js'
import { sealed } from '../face/sealed.js'
import {
  accountInfoSchema,
  forgotPasswordSchema,
  loginSchema,
  loginTwoFactorSchema,
  registerSchema,
  resendVerificationSchema,
  resetPasswordSchema,
  twoFactorSetupSchema,
  twoFactorVerifySetupSchema,
  verifyEmailSchema,
} from '../validators/auth.validator.js'

const router = Router()

// Registration
router.post('/register/check', requireRegistrationOpen, authLimiter, sealed(), validate(accountInfoSchema), auth.checkAccountInfo)
router.post('/register/2fa/setup', requireRegistrationOpen, authLimiter, sealed(), validate(twoFactorSetupSchema), auth.setupTwoFactor)
router.post('/register/2fa/verify', requireRegistrationOpen, otpLimiter, sealed(), validate(twoFactorVerifySetupSchema), auth.verifyTwoFactorSetup)
router.post(
  '/register',
  requireRegistrationOpen,
  authLimiter,
  // Three ID photos of up to KYC_MAX_SIZE_MB each, sealed
  sealed({
    upload: kycUpload.fields([
      { name: 'documentFront', maxCount: 1 },
      { name: 'documentBack', maxCount: 1 },
      { name: 'supportingDocument', maxCount: 1 },
    ]),
    limit: '32mb',
  }),
  validate(registerSchema),
  auth.register,
)

// Email verification
router.post('/verify-email', otpLimiter, sealed(), validate(verifyEmailSchema), auth.verifyEmail)
router.post('/resend-verification', authLimiter, sealed(), validate(resendVerificationSchema), auth.resendVerification)

// Password reset (code sent by email)
router.post('/forgot-password', otpLimiter, sealed(), validate(forgotPasswordSchema), auth.forgotPassword)
router.post('/reset-password', otpLimiter, sealed(), validate(resetPasswordSchema), auth.resetPassword)

// Login: email or phone and the password, then the authenticator code when 2FA is on
router.post('/login', authLimiter, sealed(), validate(loginSchema), auth.login)
router.post('/login/2fa', otpLimiter, sealed(), validate(loginTwoFactorSchema), auth.loginTwoFactor)
router.post('/logout', auth.logout)
router.get('/me', protect, auth.me)

export default router
