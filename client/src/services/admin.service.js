import api from '@/lib/api'
import { isoDayVn } from '@/lib/format'

// Auth
export const adminLogin = (data) => api.post('/admin/auth/login', data)
export const adminLogout = () => api.post('/admin/auth/logout')
export const getAdminMe = () => api.get('/admin/auth/me')

// Admin accounts & permissions
export const getAdminAccountsMeta = () => api.get('/admin/admins/meta')
export const listAdminAccounts = () => api.get('/admin/admins')
export const createAdminAccount = (data) => api.post('/admin/admins', data)
export const adminLoginTwoFactor = (loginToken, code) => api.post('/admin/auth/login/2fa', { loginToken, code })
// Two-factor for the signed-in admin's own account
export const setupAdminTwoFactor = (password) => api.post('/admin/me/2fa/setup', { password })
export const enableAdminTwoFactor = (setupToken, code) => api.post('/admin/me/2fa/enable', { setupToken, code })
export const disableAdminTwoFactor = (password, code) => api.post('/admin/me/2fa/disable', { password, code })
export const listSentNotifications = () => api.get('/admin/notifications')
export const sendNotification = (data) => api.post('/admin/notifications', data)
export const searchNotificationRecipients = (q) => api.get('/admin/notifications/recipients', { params: { q } })
export const deleteAdminAccount = (id) => api.delete(`/admin/admins/${id}`)
export const listAdminRoles = () => api.get('/admin/admins/roles')
export const createAdminRole = (data) => api.post('/admin/admins/roles', data)
export const updateAdminRole = (id, data) => api.patch(`/admin/admins/roles/${id}`, data)
export const deleteAdminRole = (id) => api.delete(`/admin/admins/roles/${id}`)
export const updateAdminAccount = (id, data) => api.patch(`/admin/admins/${id}`, data)
export const resetAdminAccountPassword = (id, password) => api.patch(`/admin/admins/${id}/password`, { password })

// Referral & commission
export const getReferralSummary = (params) => api.get('/admin/referrals/summary', { params })
export const listReferralCommissions = (params) => api.get('/admin/referrals/commissions', { params })
export const listReferrers = (params) => api.get('/admin/referrals/referrers', { params })
export const listWithdrawals = (params) => api.get('/admin/referrals/withdrawals', { params })
export const markWithdrawalPaid = (id, txHash) => api.patch(`/admin/referrals/withdrawals/${id}/paid`, { txHash })
export const rejectWithdrawal = (id, reason) => api.patch(`/admin/referrals/withdrawals/${id}/reject`, { reason })

// Overview
export const getOverview = (params) => api.get('/admin/overview', { params })
export const getDailyReport = (params) => api.get('/admin/overview/daily', { params })

// Users & KYC
export const listUsers = (params) => api.get('/admin/users', { params })
// Accounts past the deadline with no shares: delete them, or keep them ("Skip") to drop them from the list
export const listNoShareUsers = (params) => api.get('/admin/users/no-share', { params })
export const deleteNoShareUser = (id, reason) => api.delete(`/admin/users/${id}/no-share`, { data: { reason } })
export const keepNoShareUser = (id) => api.patch(`/admin/users/${id}/keep-no-share`)
export const getUserStats = () => api.get('/admin/users/stats')
export const getUser = (id) => api.get(`/admin/users/${id}`)
// Deletes the user's saved face (Face ID): KYC incomplete until they add one again
export const deleteFace = (id, reason) => api.delete(`/admin/users/${id}/face`, { data: { reason: reason || undefined } })
// The admin review of the 3 identity photos; a rejection removes them for the user to upload again
export const approveIdentity = (id) => api.patch(`/admin/users/${id}/identity/approve`)
export const rejectIdentity = (id, reason) => api.patch(`/admin/users/${id}/identity/reject`, { reason })
export const approveUser = (id) => api.patch(`/admin/users/${id}/approve`)
export const rejectUser = (id, reason) => api.patch(`/admin/users/${id}/reject`, { reason })
export const lockUser = (id, reason) => api.patch(`/admin/users/${id}/lock`, { reason })
export const unlockUser = (id) => api.patch(`/admin/users/${id}/unlock`)
export const getUserNetwork = (id) => api.get(`/admin/users/${id}/network`)
export const adjustBalance = (userId, data) => api.post(`/admin/users/${userId}/balance-adjustment`, data)
export const createManualOrder = (userId, data) => api.post(`/admin/users/${userId}/manual-order`, data)
export const verifyUserEmail = (id) => api.patch(`/admin/users/${id}/verify-email`)
export const changeUserReferrer = (id, referralCode) => api.patch(`/admin/users/${id}/referrer`, { referralCode })
export const updateUser = (id, body) => api.patch(`/admin/users/${id}`, body)
export const deleteUser = (id, reason) => api.delete(`/admin/users/${id}`, { data: { reason } })
export const identityImageUrl = (id, side) => `${import.meta.env.VITE_API_URL ?? ''}/api/admin/users/${id}/identity/${side}`

/** Downloads an Excel file the server builds for the given filters. */
async function downloadExcel(path, params, name) {
  const blob = await api.get(path, { params, responseType: 'blob' })
  const url = URL.createObjectURL(blob)
  const a = Object.assign(document.createElement('a'), { href: url, download: `${name}-${isoDayVn()}.xlsx` })
  a.click()
  URL.revokeObjectURL(url)
}

/** The users list (or the selected ids) as an Excel file. */
export const exportUsers = (params) => downloadExcel('/admin/users/export', params, 'danh-sach-nguoi-dung')
/** Every transaction matching the filters, not just the current page. */
export const exportOrders = (params) => downloadExcel('/admin/orders/export', params, 'danh-sach-giao-dich')
/** Every commission matching the filters, not just the current page. */
export const exportAdminCommissions = (params) => downloadExcel('/admin/referrals/commissions/export', params, 'danh-sach-hoa-hong')

// Orders
export const listAdminOrders = (params) => api.get('/admin/orders', { params })
export const getOrderStats = () => api.get('/admin/orders/stats')
export const getAdminOrder = (id) => api.get(`/admin/orders/${id}`)
export const approveOrder = (id) => api.patch(`/admin/orders/${id}/approve`)
export const rejectOrder = (id, reason) => api.patch(`/admin/orders/${id}/reject`, { reason })
export function uploadCertificate(id, file) {
  const form = new FormData()
  form.append('certificate', file)
  return api.post(`/admin/orders/${id}/certificate`, form)
}
export const deleteOrder = (id) => api.delete(`/admin/orders/${id}`)
export const revokeCertificate = (id) => api.delete(`/admin/orders/${id}/certificate`)
export const updateOrderNote = (id, note) => api.patch(`/admin/orders/${id}/note`, { note })
export const adminCertificateUrl = (id) => `${import.meta.env.VITE_API_URL ?? ''}/api/admin/orders/${id}/certificate`

// Operational parameters
export const getSettings = () => api.get('/admin/settings')
export const updateSettings = (data) => api.put('/admin/settings', data)
export const updateAccess = (key, open) => api.patch('/admin/settings/access', { key, open })
export function uploadZelleQr(file, twoFactorCode) {
  const form = new FormData()
  form.append('twoFactorCode', twoFactorCode)
  form.append('qr', file)
  return api.post('/admin/settings/zelle-qr', form)
}
export const adminZelleQrUrl = () => `${import.meta.env.VITE_API_URL ?? ''}/api/admin/settings/zelle-qr`

// Support
export const listSupportTickets = (params) => api.get('/admin/support/tickets', { params })
export const getSupportStats = () => api.get('/admin/support/tickets/stats')
export const listSupportAgents = () => api.get('/admin/support/agents')
export const listSupportArticles = (params) => api.get('/admin/support/articles', { params })
export const createSupportArticle = (data) => api.post('/admin/support/articles', data)
export const updateSupportArticle = (id, data) => api.put(`/admin/support/articles/${id}`, data)
export const deleteSupportArticle = (id) => api.delete(`/admin/support/articles/${id}`)

// Audit logs
export const listAuditLogs = (params) => api.get('/admin/audit-logs', { params })
export const getAuditStats = (params) => api.get('/admin/audit-logs/stats', { params })
export const getAuditMeta = () => api.get('/admin/audit-logs/meta')
export const getAuditLog = (id) => api.get(`/admin/audit-logs/${id}`)
export async function exportAuditLogs(params) {
  const blob = await api.get('/admin/audit-logs/export', { params, responseType: 'blob' })
  const url = URL.createObjectURL(blob)
  const a = Object.assign(document.createElement('a'), { href: url, download: `audit-logs-${isoDayVn()}.csv` })
  a.click()
  URL.revokeObjectURL(url)
}
export const getSupportTicket = (id) => api.get(`/admin/support/tickets/${id}`)
export const updateSupportTicket = (id, data) => api.patch(`/admin/support/tickets/${id}`, data)
export const addSupportNote = (id, body) => api.post(`/admin/support/tickets/${id}/notes`, { body })
export const escalateSupportTicket = (id) => api.post(`/admin/support/tickets/${id}/escalate`)
export function replySupportTicket(id, body, files = []) {
  const form = new FormData()
  form.append('body', body)
  files.forEach((f) => form.append('attachments', f))
  return api.post(`/admin/support/tickets/${id}/messages`, form)
}
export const adminSupportAttachmentUrl = (ticketId, attachmentId) =>
  `${import.meta.env.VITE_API_URL ?? ''}/api/admin/support/tickets/${ticketId}/attachments/${attachmentId}`
