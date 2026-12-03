import api from '@/lib/api'
import { isoDayVn } from '@/lib/format'

export const getReferralSummary = () => api.get('/referrals/summary')
export const getReferralNetwork = () => api.get('/referrals/network')
export const listCommissions = (params) => api.get('/referrals/commissions', { params })
export const getWallet = () => api.get('/referrals/wallet')
// `auth` is { code } (two-factor users) or { password } (everyone else)
export const saveWallet = (address, auth) => api.put('/referrals/wallet', { address, ...auth })
// Needs a face check from the last 10 minutes on this session (the face page, /app?check=1)
export const createWithdrawal = (amount) => api.post('/referrals/withdrawals', { amount })
export const listWithdrawals = (params) => api.get('/referrals/withdrawals', { params })
export const getCommissionChart = (range) => api.get('/referrals/commissions/chart', { params: { range } })

export async function exportCommissions(params) {
  const blob = await api.get('/referrals/commissions/export', { params, responseType: 'blob' })
  const url = URL.createObjectURL(blob)
  const a = Object.assign(document.createElement('a'), { href: url, download: `hoa-hong-${isoDayVn()}.xlsx` })
  a.click()
  URL.revokeObjectURL(url)
}
