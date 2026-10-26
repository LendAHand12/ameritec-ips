import api from '@/lib/api'

export const checkAccountInfo = (data) => api.post('/auth/register/check', data)

export const setupTwoFactor = (email) => api.post('/auth/register/2fa/setup', { email })

export const verifyTwoFactorSetup = (setupToken, code) => api.post('/auth/register/2fa/verify', { setupToken, code })

export function register({ account, identity, twoFactor }) {
  const form = new FormData()
  for (const [key, value] of Object.entries(account)) {
    if (value) form.append(key, value)
  }
  form.append('documentType', identity.documentType)
  form.append('documentFront', identity.front)
  form.append('documentBack', identity.back)
  form.append('supportingDocument', identity.supporting)
  // Optional at sign-up: two-factor can be switched on later (the face is saved right after the email code)
  if (twoFactor?.twoFactorToken) form.append('twoFactorToken', twoFactor.twoFactorToken)
  return api.post('/auth/register', form)
}

/** Resolves to { redirect: '/app' } (on to save the face) or an application summary. */
export const verifyEmail = (email, code) => api.post('/auth/verify-email', { email, code })

export const resendVerification = (email) => api.post('/auth/resend-verification', { email })

/** Email or phone only. Resolves to { redirect: '/app' } (the face check) or { requiresEmailCode: true }. */
export const login = (data) => api.post('/auth/login', data)

/** The emailed code for an account with no saved face yet. Resolves to { redirect: '/app' }. */
export const loginEmailCode = (data) => api.post('/auth/login/email-code', data)

/** { twoFactor: true } when this browser is at the 2FA step, after its face check. */
export const loginState = () => api.get('/auth/login/state')

export const loginTwoFactor = (code) => api.post('/auth/login/2fa', { code })

export const logout = () => api.post('/auth/logout')

export const getMe = () => api.get('/auth/me')
