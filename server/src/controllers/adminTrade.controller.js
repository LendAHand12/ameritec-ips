import fs from 'fs'
import path from 'path'
import env from '../config/env.js'
import Order, { ORDER_STATUS } from '../models/Order.js'
import { getSettings } from '../models/Setting.js'
import ApiError from '../utils/ApiError.js'
import { sendPrivateFile } from '../utils/atRest.js'
import { withLineBreaks } from '../utils/text.js'
import { VI, dateRange, sendExcel, stamp } from '../utils/excel.js'
import { fromCents, toCents } from '../utils/money.js'
import { roundShares } from '../utils/shares.js'
import { completeOrder } from '../services/order.service.js'
import { toOrderDto } from './trade.controller.js'
import { describeAudit, diff, investorOf, summarizeChanges } from '../services/audit.service.js'
import User from '../models/User.js'
import Admin from '../models/Admin.js'
import WalletTransaction from '../models/WalletTransaction.js'
import { verifyTwoFactorCode } from '../services/twoFactor.service.js'
import { readTwoFactorSecret } from '../utils/atRest.js'

const orderRecord = (o) => ({ type: 'order', id: String(o._id ?? o.id), ref: o.orderCode })

/** Flat, human-labelled view of the settings for before/after audit diffs. */
const settingsSnapshot = (s) => ({
  ...Object.fromEntries(
    ['A', 'B'].flatMap((t) => [
      [`Class ${t} price (USDT)`, fromCents(s.shares[t].priceCents)],
      [`Class ${t} F1 commission (%)`, s.commissionPct[t]],
      [`Class ${t} shares available`, s.allocation[t]],
      [`Class ${t} name`, s.shares[t].label],
      [`Class ${t} description`, s.shares[t].description],
    ]),
  ),
  'Minimum first purchase (USDT)': fromCents(s.minPurchaseCents.first),
  'Minimum later purchase (USDT)': fromCents(s.minPurchaseCents.next),
  'Withdrawal mode': s.withdrawal.mode,
  'Minimum withdrawal (USDT)': s.withdrawal.minUsdt,
  'Withdrawal fee (USDT)': s.withdrawal.feeUsdt ?? 1,
  'USDT (BEP20) enabled': s.payment.bep20.enabled,
  'BEP20 wallet address': s.payment.bep20.address,
  'Zelle enabled': s.payment.zelle.enabled,
})

/** Where customer money goes is the most valuable thing to hijack: the admin must give a fresh authenticator code. */
async function assertFreshTwoFactor(req, message) {
  const admin = await Admin.findById(req.admin._id).select('+twoFactor.secret +twoFactor.lastUsedStep')
  const code = req.body.twoFactorCode
  const step = code && admin?.twoFactor?.secret ? verifyTwoFactorCode(readTwoFactorSecret(admin.twoFactor.secret, admin._id), code, admin.twoFactor.lastUsedStep) : null
  if (step === null) throw new ApiError(400, message, { twoFactorCode: 'Authenticator code required' }, 'TWO_FACTOR_REQUIRED')
  admin.twoFactor.lastUsedStep = step
  await admin.save()
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const removeFile = (dir, filename) => filename && fs.promises.unlink(path.resolve(dir, path.basename(filename))).catch(() => {})

const noteOf = (o) => withLineBreaks(o.internalNote) ?? null

const toAdminOrderDtoWith = (o, adminNames) => ({
  ...toOrderDto(o),
  user: o.user && { id: o.user.id, fullName: o.user.fullName, email: o.user.email, phone: o.user.phone, referralCode: o.user.referralCode },
  completedBy: o.completedBy ?? null,
  reviewedBy: o.reviewedBy ? (adminNames.get(String(o.reviewedBy)) ?? 'Deleted admin') : null,
  manual: o.manual?.createdBy ? { createdBy: adminNames.get(String(o.manual.createdBy)) ?? 'Deleted admin', reference: o.manual.reference ?? null, commissionPaid: !!o.manual.commissionPaid, kind: o.manual.kind ?? 'payment' } : null,
  // Background on-chain audit of an instantly-completed wallet payment
  chainCheck: o.chainCheck?.state ? { state: o.chainCheck.state, reason: o.chainCheck.reason ?? null } : null,
  internalNote: noteOf(o),
  certificate: o.certificate?.filename ? { originalName: o.certificate.originalName, mimeType: o.certificate.mimeType ?? null, uploadedAt: o.certificate.uploadedAt } : null,
})

/** Orders → admin DTOs, with the name of the admin who created each manual order. */
async function adminNamesOf(orders) {
  const ids = [...new Set(orders.flatMap((o) => [o.manual?.createdBy, o.reviewedBy]).filter(Boolean).map(String))]
  const admins = ids.length ? await Admin.find({ _id: { $in: ids } }).select('fullName') : []
  return new Map(admins.map((a) => [String(a._id), a.fullName]))
}
async function toAdminOrderDtos(orders) {
  const adminNames = await adminNamesOf(orders)
  return orders.map((o) => toAdminOrderDtoWith(o, adminNames))
}
const toAdminOrderDto = async (o) => (await toAdminOrderDtos([o]))[0]

async function findOrderOrThrow(id) {
  const order = await Order.findById(id).populate('user', 'fullName email phone referralCode')
  if (!order) throw new ApiError(404, 'Order not found')
  return order
}

/** The filter the Transactions list and its Excel export share. */
async function buildOrderFilter({ userId, q, status, paymentMethod, shareType, from, to }) {
  const filter = {
    ...(userId && { user: userId }),
    ...(from || to ? { createdAt: dateRange(from, to) } : {}),
    ...(status && { status }),
    ...(paymentMethod && { paymentMethod }),
    ...(shareType && { shareType }),
  }
  if (q) {
    const rx = new RegExp(escapeRegex(q), 'i')
    const users = await User.find({ $or: [{ fullName: rx }, { email: rx }, { referralCode: rx }] }).select('_id').limit(200)
    filter.$or = [{ orderCode: rx }, { txHash: rx }, { zelleReference: rx }, { user: { $in: users.map((u) => u._id) } }]
  }
  return filter
}

export async function listOrders(req, res) {
  const { page, limit } = req.validatedQuery
  const filter = await buildOrderFilter(req.validatedQuery)

  const [items, total] = await Promise.all([
    Order.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).populate('user', 'fullName email phone referralCode'),
    Order.countDocuments(filter),
  ])
  res.json({ data: await toAdminOrderDtos(items), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } })
}

/** The Transactions list (current filters, every page) as an Excel file. */
export async function exportOrders(req, res) {
  const filter = await buildOrderFilter(req.validatedQuery)
  const orders = await Order.find(filter).sort({ createdAt: -1 }).limit(50_000).populate('user', 'fullName email phone referralCode')
  const adminNames = await adminNamesOf(orders)

  await sendExcel(res, {
    filename: `danh-sach-giao-dich-${stamp()}.xlsx`,
    sheet: 'Giao dịch',
    columns: [
      { header: 'Mã giao dịch', key: 'orderCode', width: 18 },
      { header: 'Ngày tạo', key: 'createdAt', width: 18, format: 'datetime' },
      { header: 'Ngày hoàn tất', key: 'completedAt', width: 18, format: 'datetime' },
      { header: 'Họ và tên', key: 'fullName', width: 26 },
      { header: 'Email', key: 'email', width: 32 },
      { header: 'Số điện thoại', key: 'phone', width: 18 },
      { header: 'Mã giới thiệu', key: 'referralCode', width: 16 },
      { header: 'Loại cổ phần (Class)', key: 'shareType', width: 14 },
      { header: 'Số cổ phần', key: 'shares', width: 14, format: 'integer' },
      { header: 'Giá (USDT/cổ phần)', key: 'price', width: 16, format: 'money' },
      { header: 'Tổng tiền (USDT)', key: 'amount', width: 16, format: 'money' },
      { header: 'Phương thức thanh toán', key: 'paymentMethod', width: 20 },
      { header: 'Loại giao dịch', key: 'kind', width: 22 },
      { header: 'Trạng thái', key: 'status', width: 18 },
      { header: 'Mã giao dịch blockchain (tx hash)', key: 'txHash', width: 40 },
      { header: 'Mã xác nhận Zelle', key: 'zelleReference', width: 22 },
      { header: 'Trả hoa hồng (đơn tạo tay)', key: 'commissionPaid', width: 22 },
      { header: 'Ghi chú nội bộ', key: 'note', width: 44 },
    ],
    rows: orders.map((o) => ({
      orderCode: o.orderCode,
      createdAt: o.createdAt,
      completedAt: o.completedAt,
      fullName: o.user?.fullName,
      email: o.user?.email,
      phone: o.user?.phone,
      referralCode: o.user?.referralCode,
      shareType: `Class ${o.shareType}`,
      shares: o.shares,
      price: fromCents(o.priceCents),
      amount: fromCents(o.amountCents),
      paymentMethod: o.manual?.kind === 'convert' ? '—' : (VI.paymentMethod[o.paymentMethod] ?? ''),
      kind: !o.manual?.createdBy ? 'Người dùng tự mua' : o.manual.kind === 'convert' ? `Quy đổi cổ phần (${adminNames.get(String(o.manual.createdBy)) ?? 'admin đã xóa'})` : `Admin tạo tay (${adminNames.get(String(o.manual.createdBy)) ?? 'admin đã xóa'})`,
      status: VI.orderStatus[o.status] ?? o.status,
      txHash: o.txHash,
      zelleReference: o.zelleReference,
      commissionPaid: o.manual?.createdBy ? VI.yesNo(o.manual.commissionPaid) : '',
      note: noteOf(o),
    })),
  })
}

export async function getOrderStats(req, res) {
  const [byStatus, revenue, missingCertificates] = await Promise.all([
    Order.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    Order.aggregate([{ $match: { status: ORDER_STATUS.COMPLETED } }, { $group: { _id: null, cents: { $sum: '$amountCents' }, shares: { $sum: '$shares' } } }]),
    Order.countDocuments({ status: ORDER_STATUS.COMPLETED, 'certificate.filename': { $exists: false } }),
  ])
  const counts = Object.fromEntries(byStatus.map((s) => [s._id, s.count]))
  res.json({
    data: {
      total: byStatus.reduce((sum, s) => sum + s.count, 0),
      pendingReview: counts[ORDER_STATUS.PENDING_REVIEW] ?? 0,
      verifying: counts[ORDER_STATUS.VERIFYING] ?? 0,
      completed: counts[ORDER_STATUS.COMPLETED] ?? 0,
      missingCertificates,
      revenue: fromCents(revenue[0]?.cents ?? 0),
      sharesSold: roundShares(revenue[0]?.shares ?? 0),
    },
  })
}

export async function getOrder(req, res) {
  res.json({ data: await toAdminOrderDto(await findOrderOrThrow(req.params.id)) })
}

/** Confirms payment manually (Zelle, or a BEP20 payment the system couldn't verify). */
export async function approveOrder(req, res) {
  describeAudit(req, { record: { type: 'order', id: req.params.id } })
  const completed = await completeOrder(req.params.id, { by: 'admin', adminId: req.admin._id })
  if (!completed) throw new ApiError(409, 'Only open orders can be approved')
  describeAudit(req, { investor: investorOf(await User.findById(completed.user).select('fullName referralCode')), record: orderRecord(completed), description: `Payment confirmed: ${fromCents(completed.amountCents)} USDT, ${completed.shares} Class ${completed.shareType} shares` })
  res.json({ data: await toAdminOrderDto(await findOrderOrThrow(req.params.id)) })
}

export async function rejectOrder(req, res) {
  describeAudit(req, { record: { type: 'order', id: req.params.id }, description: `Rejected: ${req.body.reason}` })
  const order = await Order.findOneAndUpdate(
    { _id: req.params.id, status: { $in: [ORDER_STATUS.AWAITING_PAYMENT, ORDER_STATUS.PAYING, ORDER_STATUS.VERIFYING, ORDER_STATUS.PENDING_REVIEW] } },
    { status: ORDER_STATUS.REJECTED, rejectionReason: req.body.reason, reviewedBy: req.admin._id },
    { new: true },
  )
  if (!order) throw new ApiError(409, 'Only open orders can be rejected')
  describeAudit(req, { investor: investorOf(await User.findById(order.user).select('fullName referralCode')), record: orderRecord(order) })
  res.json({ data: await toAdminOrderDto(await findOrderOrThrow(order._id)) })
}

export async function uploadCertificate(req, res) {
  describeAudit(req, { record: { type: 'order', id: req.params.id } })
  if (!req.file) throw new ApiError(400, 'Choose a certificate file', { certificate: 'Required' })
  const order = await findOrderOrThrow(req.params.id)
  describeAudit(req, { investor: investorOf(order.user), record: orderRecord(order), description: `${order.certificate?.filename ? 'Replaced' : 'Uploaded'} certificate (${req.file.originalname})` })
  if (order.status !== ORDER_STATUS.COMPLETED) throw new ApiError(409, 'Certificates can only be added to completed orders')

  const previous = order.certificate?.filename
  order.certificate = {
    filename: req.file.filename,
    originalName: req.file.originalname,
    mimeType: req.file.mimetype,
    uploadedAt: new Date(),
    uploadedBy: req.admin._id,
  }
  await order.save()
  if (previous) removeFile(env.certificates.dir, previous)

  res.json({ data: await toAdminOrderDto(order) })
}

/** Removes the certificate file so the admin can upload a fresh one. */
export async function revokeCertificate(req, res) {
  describeAudit(req, { record: { type: 'order', id: req.params.id } })
  const order = await findOrderOrThrow(req.params.id)
  if (!order.certificate?.filename) throw new ApiError(404, 'No certificate uploaded')
  describeAudit(req, { investor: investorOf(order.user), record: orderRecord(order), description: `Revoked certificate (${order.certificate.originalName})` })

  const previous = order.certificate.filename
  order.certificate = undefined
  await order.save()
  removeFile(env.certificates.dir, previous)

  res.json({ data: await toAdminOrderDto(order) })
}

export async function updateOrderNote(req, res) {
  describeAudit(req, { record: { type: 'order', id: req.params.id } })
  const order = await findOrderOrThrow(req.params.id)
  describeAudit(req, { investor: investorOf(order.user), record: orderRecord(order), description: 'Edited internal note' })
  order.internalNote = req.body.note
  await order.save()
  res.json({ data: await toAdminOrderDto(order) })
}

/** Deletes an order an admin created by hand (share conversion or manual payment), unless a referral commission was paid for it. */
export async function deleteOrder(req, res) {
  describeAudit(req, { record: { type: 'order', id: req.params.id } })
  const order = await findOrderOrThrow(req.params.id)
  const manual = order.manual
  const kind = manual?.kind === 'convert' ? 'conversion' : 'manual'
  const commission = await WalletTransaction.findOne({ order: order._id })
  const creator = manual?.createdBy ? (await Admin.findById(manual.createdBy).select('fullName'))?.fullName ?? 'deleted admin' : null
  const what = `${kind} order ${order.orderCode}${creator ? ` created by ${creator}` : ''} (${order.status}): ${fromCents(order.amountCents)} USDT, ${order.shares} Class ${order.shareType} shares${manual?.reference ? `, reference ${manual.reference}` : ''}${order.txHash ? `, tx ${order.txHash}` : ''}`
  describeAudit(req, { investor: investorOf(order.user), record: orderRecord(order) })
  if (!manual?.createdBy) throw new ApiError(409, 'Only orders created by an admin can be deleted')
  if (commission) {
    describeAudit(req, { description: `Blocked deleting ${what}: referral commission of ${fromCents(commission.amountCents)} USDT (${commission.status}) was already credited` })
    throw new ApiError(409, 'A referral commission was paid for this order, so it cannot be deleted')
  }

  await Order.deleteOne({ _id: order._id })
  if (order.certificate?.filename) removeFile(env.certificates.dir, order.certificate.filename)
  describeAudit(req, { description: `Deleted ${what}; no referral commission was linked${order.certificate?.filename ? '; certificate file removed' : ''}` })
  res.json({ data: { id: String(order._id) } })
}

export async function getCertificate(req, res) {
  const order = await findOrderOrThrow(req.params.id)
  if (!order.certificate?.filename) throw new ApiError(404, 'No certificate uploaded')
  await sendPrivateFile(res, env.certificates.dir, order.certificate.filename)
}

// ---- Operational parameters ----

const settingsDto = (s) => ({
  shares: Object.fromEntries(
    ['A', 'B'].map((t) => [
      t,
      { label: s.shares[t].label, description: s.shares[t].description, price: fromCents(s.shares[t].priceCents), commissionPct: s.commissionPct[t], allocation: s.allocation[t] },
    ]),
  ),
  minPurchase: { first: fromCents(s.minPurchaseCents.first), next: fromCents(s.minPurchaseCents.next) },
  withdrawal: { mode: s.withdrawal.mode, minUsdt: s.withdrawal.minUsdt, feeUsdt: s.withdrawal.feeUsdt ?? 1 },
  access: { registrationOpen: s.access.registrationOpen, purchasesOpen: s.access.purchasesOpen },
  payment: {
    bep20: { enabled: s.payment.bep20.enabled, address: s.payment.bep20.address },
    zelle: {
      enabled: s.payment.zelle.enabled,
      hasQr: !!s.payment.zelle.qrImage,
    },
  },
  updatedAt: s.updatedAt,
})

export async function getSettingsHandler(req, res) {
  res.json({ data: settingsDto(await getSettings()) })
}

export async function updateSettings(req, res) {
  const { shares, minPurchase, payment, withdrawal } = req.body
  if (withdrawal?.mode === 'auto') {
    throw new ApiError(400, 'Automatic withdrawals are not available yet. Use manual processing for now.', { 'withdrawal.mode': 'Not available yet' })
  }
  if (payment.bep20.enabled && !payment.bep20.address) {
    throw new ApiError(400, 'Enter the receiving wallet address to enable USDT payments', { 'payment.bep20.address': 'Required when enabled' })
  }

  const settings = await getSettings()
  // Changing where every customer payment goes: super admins only, with a fresh authenticator code
  if (payment.bep20.address.toLowerCase() !== (settings.payment.bep20.address ?? '').toLowerCase()) {
    if (!req.admin.isSuperAdmin()) {
      throw new ApiError(403, 'Only a super admin can change the receiving wallet', { 'payment.bep20.address': 'Super admin only' }, 'SUPER_ADMIN_ONLY')
    }
    await assertFreshTwoFactor(req, 'Enter a fresh authenticator code to change the receiving wallet')
  }
  // Payment methods are a super admin matter: turning one on or off moves where customers can pay
  if (!req.admin.isSuperAdmin() && (payment.bep20.enabled !== settings.payment.bep20.enabled || payment.zelle.enabled !== settings.payment.zelle.enabled)) {
    throw new ApiError(403, 'Only a super admin can turn payment methods on or off', undefined, 'SUPER_ADMIN_ONLY')
  }
  if (payment.zelle.enabled && !settings.payment.zelle.qrImage) {
    throw new ApiError(400, 'Upload the Zelle QR code to enable Zelle payments', { 'payment.zelle.enabled': 'Upload the QR code first' })
  }
  const before = settingsSnapshot(settings)
  for (const t of ['A', 'B']) {
    settings.shares[t].label = shares[t].label
    settings.shares[t].description = shares[t].description
    settings.shares[t].priceCents = toCents(shares[t].price)
    settings.commissionPct[t] = shares[t].commissionPct
    settings.allocation[t] = shares[t].allocation
  }
  settings.minPurchaseCents.first = toCents(minPurchase.first)
  settings.minPurchaseCents.next = toCents(minPurchase.next)
  if (withdrawal) {
    settings.withdrawal.mode = withdrawal.mode
    settings.withdrawal.minUsdt = withdrawal.minUsdt
    // An older admin page that does not send the fee leaves it as it is
    if (withdrawal.feeUsdt != null) settings.withdrawal.feeUsdt = withdrawal.feeUsdt
  }
  settings.payment.bep20.enabled = payment.bep20.enabled
  settings.payment.bep20.address = payment.bep20.address
  settings.payment.zelle.enabled = payment.zelle.enabled
  await settings.save()

  const changes = diff(before, settingsSnapshot(settings))
  describeAudit(req, { record: { type: 'settings', id: 'global', ref: 'Operational Parameters' }, changes, description: summarizeChanges(changes) })

  res.json({ data: settingsDto(settings) })
}

const ACCESS_LABEL = { registrationOpen: 'Registration page', purchasesOpen: 'Payment / purchases' }

/** Opens or closes sign-up or buying shares. Saved on its own so it takes effect (and is logged) immediately. */
export async function updateAccess(req, res) {
  const { key, open } = req.body
  const settings = await getSettings()
  const was = settings.access[key]
  describeAudit(req, { record: { type: 'settings', id: 'global', ref: 'Operational Parameters' }, description: `${ACCESS_LABEL[key]}: ${was ? 'Open' : 'Closed'} → ${open ? 'Open' : 'Closed'}` })
  settings.access[key] = open
  await settings.save()
  res.json({ data: settingsDto(settings) })
}

export async function uploadZelleQr(req, res) {
  if (!req.file) throw new ApiError(400, 'Choose an image', { qr: 'Required' })
  // The image is already on disk by now: drop it if the authenticator code is wrong
  try {
    await assertFreshTwoFactor(req, 'Enter a fresh authenticator code to change the Zelle QR code')
  } catch (err) {
    removeFile(env.settingsDir, req.file.filename)
    throw err
  }
  const settings = await getSettings()
  describeAudit(req, { record: { type: 'settings', id: 'global', ref: 'Operational Parameters' }, description: `${settings.payment.zelle.qrImage ? 'Replaced' : 'Uploaded'} Zelle QR code` })
  const previous = settings.payment.zelle.qrImage
  settings.payment.zelle.qrImage = req.file.filename
  await settings.save()
  if (previous) removeFile(env.settingsDir, previous)
  res.json({ data: settingsDto(settings) })
}

export async function getZelleQrAdmin(req, res) {
  const { payment } = await getSettings()
  if (!payment.zelle.qrImage) throw new ApiError(404, 'No QR uploaded')
  await sendPrivateFile(res, env.settingsDir, payment.zelle.qrImage)
}

