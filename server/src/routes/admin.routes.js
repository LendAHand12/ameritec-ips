import { Router } from 'express'
import * as admin from '../controllers/admin.controller.js'
import * as adminUsers from '../controllers/adminManualOrder.controller.js'
import * as adminAuth from '../controllers/adminAuth.controller.js'
import * as adminReferrals from '../controllers/adminReferrals.controller.js'
import * as adminOverview from '../controllers/adminOverview.controller.js'
import * as adminAdmins from '../controllers/adminAdmins.controller.js'
import * as adminRoles from '../controllers/adminRoles.controller.js'
import * as adminNotifications from '../controllers/adminNotification.controller.js'
import * as adminTrade from '../controllers/adminTrade.controller.js'
import * as adminSupport from '../controllers/adminSupport.controller.js'
import * as auditLog from '../controllers/auditLog.controller.js'
import { auditAction as act, auditTrail } from '../services/audit.service.js'
import { auditStatsQuerySchema, exportAuditLogsQuerySchema, listAuditLogsQuerySchema } from '../validators/auditLog.validator.js'
import { protectAdmin, requirePermission, requireSuperAdmin, requireSuperAdminFor } from '../middlewares/auth.js'
import { adminIpGuard } from '../middlewares/adminIp.js'
import { validate } from '../middlewares/validate.js'
import { authLimiter, otpLimiter } from '../middlewares/rateLimit.js'
import { sealed } from '../face/sealed.js'
import { certificateUpload, settingsUpload, supportUpload } from '../middlewares/upload.js'
import { MAX_TICKET_ATTACHMENTS } from '../models/SupportTicket.js'
import {
  adminListTicketsQuerySchema,
  adminReplySchema,
  noteSchema,
  articleSchema,
  listArticlesQuerySchema,
  updateTicketSchema,
} from '../validators/support.validator.js'
import { createAdminSchema, resetAdminPasswordSchema, roleSchema, sendNotificationSchema, updateAdminSchema } from '../validators/adminAccounts.validator.js'
import { listAdminOrdersQuerySchema, manualOrderSchema, orderNoteSchema, rejectOrderSchema, updateAccessSchema, updateSettingsSchema } from '../validators/adminTrade.validator.js'
import {
  adminLoginSchema,
  adminLoginTwoFactorSchema,
  adminSetupTwoFactorSchema,
  adminEnableTwoFactorSchema,
  adminDisableTwoFactorSchema,
  exportUsersQuerySchema,
  listUsersQuerySchema,
  adjustBalanceSchema,
  changeReferrerSchema,
  listWithdrawalsQuerySchema,
  markWithdrawalPaidSchema,
  rejectWithdrawalSchema,
  listReferralCommissionsQuerySchema,
  listReferrersQuerySchema,
  referralSummaryQuerySchema,
  deleteUserSchema,
  noShareQuerySchema,
  updateUserSchema,
  deleteFaceSchema,
  rejectIdentitySchema,
  lockUserSchema,
  dailyReportQuerySchema,
  overviewQuerySchema,
  rejectUserSchema,
} from '../validators/admin.validator.js'

const router = Router()

// Every admin request that changes something leaves an audit entry
router.use(auditTrail)

// Admin authentication (separate from customer auth)
router.post('/auth/login', adminIpGuard, act('admin.login'), authLimiter, sealed(), validate(adminLoginSchema), adminAuth.login)
router.post('/auth/login/2fa', adminIpGuard, act('admin.login'), otpLimiter, sealed(), validate(adminLoginTwoFactorSchema), adminAuth.loginTwoFactor)
router.post('/auth/logout', act('admin.logout'), adminAuth.logout)
router.get('/auth/me', protectAdmin, adminAuth.me)

// Everything below requires an admin session
router.use(protectAdmin)

// Two-factor for the signed-in admin's own account
router.post('/me/2fa/setup', otpLimiter, sealed(), validate(adminSetupTwoFactorSchema), adminAuth.setupTwoFactor)
router.post('/me/2fa/enable', otpLimiter, sealed(), act('admin.2fa_enable'), validate(adminEnableTwoFactorSchema), adminAuth.enableTwoFactor)
router.post('/me/2fa/disable', otpLimiter, sealed(), act('admin.2fa_disable'), validate(adminDisableTwoFactorSchema), adminAuth.disableTwoFactor)

// Admin accounts & permissions (super admin only)
router.get('/admins/meta', requireSuperAdmin, adminAdmins.getMeta)
router.get('/notifications', requirePermission('notifications:view'), adminNotifications.listSentNotifications)
router.get('/notifications/recipients', requirePermission('notifications:manage'), adminNotifications.searchRecipients)
router.post('/notifications', requirePermission('notifications:manage'), act('notification.send'), validate(sendNotificationSchema), adminNotifications.sendNotification)
router.get('/admins/roles', requireSuperAdmin, adminRoles.listRoles)
router.post('/admins/roles', requireSuperAdmin, act('admin.role_create'), validate(roleSchema), adminRoles.createRole)
router.patch('/admins/roles/:id', requireSuperAdmin, act('admin.role_update'), validate(roleSchema), adminRoles.updateRole)
router.delete('/admins/roles/:id', requireSuperAdmin, act('admin.role_delete'), adminRoles.deleteRole)
router.get('/admins', requireSuperAdmin, adminAdmins.listAdmins)
router.post('/admins', requireSuperAdmin, act('admin.create'), validate(createAdminSchema), adminAdmins.createAdmin)
router.patch('/admins/:id', requireSuperAdmin, act('admin.update'), validate(updateAdminSchema), adminAdmins.updateAdmin)
router.delete('/admins/:id', requireSuperAdmin, act('admin.delete'), adminAdmins.deleteAdmin)
router.patch('/admins/:id/password', requireSuperAdmin, act('admin.password_reset'), validate(resetAdminPasswordSchema), adminAdmins.resetAdminPassword)

router.get('/overview', requirePermission('overview:view'), validate(overviewQuerySchema, 'query'), adminOverview.getOverview)
router.get('/overview/daily', requirePermission('overview:view'), validate(dailyReportQuerySchema, 'query'), adminOverview.getDailyReport)

// Referral & commission (read-only)
router.post('/users/:id/balance-adjustment', requirePermission('referrals:manage'), act('wallet.adjust'), sealed(), validate(adjustBalanceSchema), adminReferrals.adjustBalance)
router.get('/referrals/summary', requirePermission('referrals:view'), validate(referralSummaryQuerySchema, 'query'), adminReferrals.getSummary)
router.get('/referrals/commissions/export', requirePermission('referrals:view'), validate(listReferralCommissionsQuerySchema, 'query'), adminReferrals.exportCommissions)
router.get('/referrals/commissions', requirePermission('referrals:view'), validate(listReferralCommissionsQuerySchema, 'query'), adminReferrals.listCommissions)
router.get('/referrals/withdrawals', requirePermission('referrals:view'), validate(listWithdrawalsQuerySchema, 'query'), adminReferrals.listWithdrawals)
router.patch('/referrals/withdrawals/:id/paid', requirePermission('referrals:manage'), act('withdrawal.paid'), sealed(), validate(markWithdrawalPaidSchema), adminReferrals.markWithdrawalPaid)
router.patch('/referrals/withdrawals/:id/reject', requirePermission('referrals:manage'), act('withdrawal.reject'), sealed(), validate(rejectWithdrawalSchema), adminReferrals.rejectWithdrawal)
router.get('/referrals/referrers', requirePermission('referrals:view'), validate(listReferrersQuerySchema, 'query'), adminReferrals.listReferrers)

router.get('/users', requirePermission('users:view'), validate(listUsersQuerySchema, 'query'), admin.listUsers)
router.get('/users/no-share', requirePermission('users:view'), validate(noShareQuerySchema, 'query'), admin.listNoShareUsers)
router.get('/users/stats', requirePermission('users:view'), admin.getUserStats)
router.get('/users/export', requirePermission('users:view'), validate(exportUsersQuerySchema, 'query'), admin.exportUsers)
router.get('/users/:id', requirePermission('users:view'), admin.getUser)
router.get('/users/:id/network', requirePermission('users:view'), admin.getUserNetwork)
router.get('/users/:id/identity/:side', requirePermission('users:view'), admin.getIdentityImage)
router.patch('/users/:id/approve', requirePermission('users:manage'), act('user.approve'), sealed(), admin.approveUser)
router.patch('/users/:id/reject', requirePermission('users:manage'), act('user.reject'), sealed(), validate(rejectUserSchema), admin.rejectUser)
router.patch('/users/:id/lock', requirePermission('users:manage'), act('user.lock'), validate(lockUserSchema), admin.lockUser)
router.patch('/users/:id/unlock', requirePermission('users:manage'), act('user.unlock'), admin.unlockUser)
router.patch('/users/:id/identity/approve', requirePermission('users:manage'), act('user.identity_approve'), sealed(), admin.approveIdentity)
router.patch('/users/:id/identity/reject', requirePermission('users:manage'), act('user.identity_reject'), sealed(), validate(rejectIdentitySchema), admin.rejectIdentity)
router.delete('/users/:id/face', requirePermission('users:manage'), act('user.face_delete'), sealed(), validate(deleteFaceSchema), admin.deleteFace)
router.post('/users/:id/manual-order', requirePermission('orders:manage'), act('order.manual'), sealed(), validate(manualOrderSchema), adminUsers.createManualOrder)
router.patch('/users/:id/verify-email', requirePermission('users:manage'), act('user.verify_email'), admin.verifyUserEmail)
router.patch('/users/:id/referrer', requirePermission('users:manage'), act('user.change_referrer'), validate(changeReferrerSchema), admin.changeReferrer)
router.patch('/users/:id', requirePermission('users:manage'), act('user.update'), validate(updateUserSchema), admin.updateUser)
router.delete('/users/:id/no-share', requirePermission('users:manage'), act('user.delete'), validate(deleteUserSchema), admin.deleteNoShareUser)
router.patch('/users/:id/keep-no-share', requirePermission('users:manage'), act('user.no_share_keep'), admin.keepNoShareUser)
router.delete('/users/:id', requirePermission('users:manage'), act('user.delete'), validate(deleteUserSchema), admin.deleteUser)

export default router

// Orders (share purchases)
router.get('/orders/export', requirePermission('orders:view'), validate(listAdminOrdersQuerySchema, 'query'), adminTrade.exportOrders)
router.get('/orders', requirePermission('orders:view'), validate(listAdminOrdersQuerySchema, 'query'), adminTrade.listOrders)
router.get('/orders/stats', requirePermission('orders:view'), adminTrade.getOrderStats)
router.get('/orders/:id', requirePermission('orders:view'), adminTrade.getOrder)
router.patch('/orders/:id/approve', requirePermission('orders:manage'), act('order.approve'), sealed(), adminTrade.approveOrder)
router.patch('/orders/:id/reject', requirePermission('orders:manage'), act('order.reject'), sealed(), validate(rejectOrderSchema), adminTrade.rejectOrder)
router.post('/orders/:id/certificate', requirePermission('orders:manage'), act('order.certificate_upload'), sealed({ upload: certificateUpload.single('certificate'), limit: '15mb' }), adminTrade.uploadCertificate)
router.delete('/orders/:id/certificate', requirePermission('orders:manage'), act('order.certificate_revoke'), adminTrade.revokeCertificate)
router.delete('/orders/:id', requirePermission('orders:manage'), act('order.delete'), adminTrade.deleteOrder)
router.get('/orders/:id/certificate',requirePermission('orders:view'), adminTrade.getCertificate)
router.patch('/orders/:id/note', requirePermission('orders:manage'), act('order.note_update'), validate(orderNoteSchema), adminTrade.updateOrderNote)

// Operational parameters (share prices, commission, payment methods)
router.get('/settings', requirePermission('parameters:view'), adminTrade.getSettingsHandler)
router.put('/settings', requirePermission('parameters:manage'), act('settings.update'), validate(updateSettingsSchema), adminTrade.updateSettings)
router.patch('/settings/access', requirePermission('parameters:manage'), act('settings.access'), validate(updateAccessSchema), adminTrade.updateAccess)
router.post('/settings/zelle-qr', requirePermission('parameters:manage'), requireSuperAdminFor('change the Zelle QR code'), act('settings.zelle_qr'), settingsUpload.single('qr'), adminTrade.uploadZelleQr)
router.get('/settings/zelle-qr', requirePermission('parameters:view'), adminTrade.getZelleQrAdmin)

// Support tickets
router.get('/support/tickets', requirePermission('support:view'), validate(adminListTicketsQuerySchema, 'query'), adminSupport.listTickets)
router.get('/support/tickets/stats', requirePermission('support:view'), adminSupport.getTicketStats)
router.get('/support/agents', requirePermission('support:view'), adminSupport.listAgents)
router.get('/support/tickets/:id', requirePermission('support:view'), adminSupport.getTicket)
router.post('/support/tickets/:id/messages', requirePermission('support:manage'), act('ticket.reply'), supportUpload.array('attachments', MAX_TICKET_ATTACHMENTS), validate(adminReplySchema), adminSupport.replyToTicket)
router.patch('/support/tickets/:id', requirePermission('support:manage'), act('ticket.update'), validate(updateTicketSchema), adminSupport.updateTicket)
router.post('/support/tickets/:id/notes', requirePermission('support:manage'), act('ticket.note'), validate(noteSchema), adminSupport.addNote)
router.post('/support/tickets/:id/escalate', requirePermission('support:manage'), act('ticket.escalate'), adminSupport.escalateTicket)
router.get('/support/tickets/:id/attachments/:attachmentId', requirePermission('support:view'), adminSupport.getAttachment)

// Error catalog (help articles shown to investors)
router.get('/support/articles', requirePermission('support:view'), validate(listArticlesQuerySchema, 'query'), adminSupport.listArticles)
router.post('/support/articles', requirePermission('support:manage'), act('article.create'), validate(articleSchema), adminSupport.createArticle)
router.put('/support/articles/:id', requirePermission('support:manage'), act('article.update'), validate(articleSchema), adminSupport.updateArticle)
router.delete('/support/articles/:id', requirePermission('support:manage'), act('article.delete'), adminSupport.deleteArticle)

// Audit logs (read-only — entries can never be edited or deleted)
router.get('/audit-logs', requirePermission('audit:view'), validate(listAuditLogsQuerySchema, 'query'), auditLog.listAuditLogs)
router.get('/audit-logs/stats', requirePermission('audit:view'), validate(auditStatsQuerySchema, 'query'), auditLog.getAuditStats)
router.get('/audit-logs/meta', requirePermission('audit:view'), auditLog.getAuditMeta)
router.get('/audit-logs/export', requirePermission('audit:view'), validate(exportAuditLogsQuerySchema, 'query'), auditLog.exportAuditLogs)
router.get('/audit-logs/:id', requirePermission('audit:view'), auditLog.getAuditLog)
