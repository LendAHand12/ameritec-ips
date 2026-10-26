import api from '@/lib/api'

export const getAccount = () => api.get('/account')
export const getSession = () => api.get('/account/session')
export const updatePhone = (data) => api.patch('/account/phone', data)
// Both need a face check from the last 10 minutes (the face page, /app?check=1)
export const setupTwoFactor = () => api.post('/account/2fa/setup')
export const enableTwoFactor = (setupToken, code) => api.post('/account/2fa/enable', { setupToken, code })
export const disableTwoFactor = (code) => api.post('/account/2fa/disable', { code })
// side: 'front' | 'back' | 'selfie' (the person holding the document)
export const uploadIdentityPhoto = (side, file) => {
  const form = new FormData()
  form.append('photo', file)
  return api.post(`/account/identity-photo/${side}`, form)
}
export const identityImageUrl = (side, version = 0) => `${import.meta.env.VITE_API_URL ?? ''}/api/account/identity-image/${side}?v=${version}`
export const signOutOtherSessions = () => api.post('/account/sessions/revoke-others')
