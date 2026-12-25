import mongoose from 'mongoose'
import Order, { ORDER_STATUS } from '../models/Order.js'
import { getSettings } from '../models/Setting.js'
import User, { ACCOUNT_STATUS, USER_STATUS, idPhotosStatus, isKycComplete } from '../models/User.js'
import WalletTransaction from '../models/WalletTransaction.js'
import { fromCents } from '../utils/money.js'
import Withdrawal, { netCents } from '../models/Withdrawal.js'
import { getWalletSummary } from '../models/WalletTransaction.js'
import { toCents } from '../utils/money.js'
import { roundShares } from '../utils/shares.js'
import { assertSensitiveAuth, requestWithdrawal, walletCooldownEnds, withdrawalFeeCents } from '../services/withdrawal.service.js'
import { sendWalletChangedEmail } from '../services/mail.service.js'
import env from '../config/env.js'
import { teamSales } from '../services/network.service.js'
import { VI, sendExcel, stamp } from '../utils/excel.js'
import { TIME_ZONE, dayKey } from '../utils/timezone.js'

const MAX_LEVELS = 3 // network is shown down to F3; commission is paid on F1 only
const MAX_MEMBERS = 5000
const DAY = 24 * 60 * 60 * 1000
const RANGE_DAYS = { '7D': 7, '30D': 30, '3M': 90, '1Y': 365 }

/** Breadth-first walk of the referral tree (registered = email verified). */
async function loadNetwork(rootId) {
  const members = []
  let parents = [rootId]
  for (let level = 1; level <= MAX_LEVELS && parents.length && members.length < MAX_MEMBERS; level++) {
    const rows = await User.find({ referredBy: { $in: parents }, emailVerified: true, deletedAt: null })
      .select('fullName referredBy createdAt status accountStatus faceVerified identity')
      .sort({ createdAt: -1 })
      .limit(MAX_MEMBERS - members.length)
      .lean()
    rows.forEach((u) => members.push({ ...u, level }))
    parents = rows.map((u) => u._id)
  }

  // Active = KYC complete (the identity photos approved and the face), not rejected or locked, and at least one completed purchase
  const buyers = new Set(
    (await Order.distinct('user', { user: { $in: members.map((m) => m._id) }, status: ORDER_STATUS.COMPLETED })).map(String),
  )
  return members.map((m) => ({
    id: String(m._id),
    parentId: String(m.referredBy),
    name: m.fullName,
    level: m.level,
    joinedAt: m.createdAt,
    active: m.status !== USER_STATUS.REJECTED && isKycComplete(m) && m.accountStatus === ACCOUNT_STATUS.ACTIVE && buyers.has(String(m._id)),
  }))
}

const commissionFilter = (userId, { q, days, status }) => ({
  user: new mongoose.Types.ObjectId(String(userId)),
  type: 'referral_commission',
  ...(status && { status }),
  ...(days && { createdAt: { $gte: new Date(Date.now() - days * DAY) } }),
})

/** Commission ledger rows joined with the originating order and buyer. */
async function findCommissions(userId, filters, { skip = 0, limit = 10_000 } = {}) {
  const pipeline = [
    { $match: commissionFilter(userId, filters) },
    { $sort: { createdAt: -1 } },
    { $lookup: { from: 'orders', localField: 'order', foreignField: '_id', as: 'order' } },
    { $unwind: '$order' },
    { $lookup: { from: 'users', localField: 'fromUser', foreignField: '_id', as: 'fromUser', pipeline: [{ $project: { fullName: 1, status: 1, faceVerified: 1 } }] } },
    { $unwind: { path: '$fromUser', preserveNullAndEmptyArrays: true } },
  ]
  if (filters.q) pipeline.push({ $match: { 'order.orderCode': { $regex: filters.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } } })

  const [result] = await WalletTransaction.aggregate([
    ...pipeline,
    { $facet: { items: [{ $skip: skip }, { $limit: limit }], total: [{ $count: 'n' }] } },
  ])
  return {
    total: result.total[0]?.n ?? 0,
    items: result.items.map((t) => ({
      id: String(t._id),
      status: t.status ?? 'available',
      date: t.createdAt,
      member: t.fromUser?.fullName ?? 'Member',
      // A pending commission waits for the buyer's face scan to be approved
      pendingReason: (t.status ?? 'available') !== 'pending' ? null : 'buyer_face',
      orderCode: t.order.orderCode,
      level: 1,
      ratePct: t.commissionPct,
      amount: fromCents(t.amountCents),
      shares: t.order.shares,
      shareType: t.order.shareType,
    })),
  }
}

export async function getSummary(req, res) {
  const userId = req.user._id
  const [network, settings, commission, f1Orders, wallet] = await Promise.all([
    loadNetwork(userId),
    getSettings(),
    WalletTransaction.aggregate([
      { $match: { user: userId, type: 'referral_commission' } },
      { $group: { _id: '$status', cents: { $sum: '$amountCents' }, count: { $sum: 1 } } },
    ]),
    // Shares bought by direct referrals (the purchases that earned commission)
    Order.aggregate([
      { $match: { status: ORDER_STATUS.COMPLETED, user: { $in: await User.find({ referredBy: userId, deletedAt: null }).distinct('_id') } } },
      { $group: { _id: '$shareType', shares: { $sum: '$shares' } } },
    ]),
    getWalletSummary(userId),
  ])

  // Sales: what the WHOLE downline (every level, not just F1–F3) has paid for completed purchases
  const sales = await teamSales(userId)

  const monthStart = new Date(`${dayKey().slice(0, 8)}01T00:00:00+07:00`) // 1st of this month, Vietnam time
  const byLevel = [1, 2, 3].map((l) => network.filter((m) => m.level === l).length)
  const shares = Object.fromEntries(f1Orders.map((s) => [s._id, s.shares]))

  res.json({
    referralCode: req.user.referralCode,
    network: {
      total: network.length,
      newThisMonth: network.filter((m) => new Date(m.joinedAt) >= monthStart).length,
      active: network.filter((m) => m.active).length,
      levels: { f1: byLevel[0], f2: byLevel[1], f3: byLevel[2] },
    },
    teamSales: {
      total: fromCents(sales.totalCents),
      f1: fromCents(sales.levelCents[0]),
      f2: fromCents(sales.levelCents[1]),
      f3: fromCents(sales.levelCents[2]),
      deeper: fromCents(sales.deeperCents), // F4 and below
    },
    commission: {
      // earned = everything credited; only "available" can be withdrawn, "pending" waits for the buyer's face scan
      total: fromCents(wallet.earnedCents),
      available: fromCents(wallet.availableCents),
      pending: fromCents(wallet.pendingCents),
      requested: fromCents(wallet.requestedCents),
      withdrawn: fromCents(wallet.withdrawnCents),
      count: commission.reduce((s, c) => s + c.count, 0),
      ratePct: { A: settings.commissionPct.A, B: settings.commissionPct.B },
    },
    referralShares: { A: roundShares(shares.A ?? 0), B: roundShares(shares.B ?? 0), total: roundShares((shares.A ?? 0) + (shares.B ?? 0)) },
  })
}

export async function getNetwork(req, res) {
  res.json({ root: { name: req.user.fullName }, members: await loadNetwork(req.user._id) })
}

export async function listCommissions(req, res) {
  const { page, limit, ...filters } = req.validatedQuery
  const { items, total } = await findCommissions(req.user._id, filters, { skip: (page - 1) * limit, limit })
  res.json({ data: items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } })
}

export async function exportCommissions(req, res) {
  const { page: _p, limit: _l, ...filters } = req.validatedQuery
  const { items } = await findCommissions(req.user._id, filters)
  await sendExcel(res, {
    filename: `hoa-hong-${stamp()}.xlsx`,
    sheet: 'Hoa hồng',
    columns: [
      { header: 'Ngày', key: 'date', width: 18, format: 'datetime' },
      { header: 'Thành viên', key: 'member', width: 26 },
      { header: 'Mã giao dịch gốc', key: 'orderCode', width: 18 },
      { header: 'Cấp (F)', key: 'level', width: 10 },
      { header: 'Trạng thái', key: 'status', width: 24 },
      { header: 'Tỷ lệ hoa hồng (%)', key: 'ratePct', width: 16, format: 'percent' },
      { header: 'Hoa hồng (USDT)', key: 'amount', width: 16, format: 'money' },
      { header: 'Số cổ phần', key: 'shares', width: 14, format: 'integer' },
      { header: 'Loại cổ phần (Class)', key: 'shareType', width: 14 },
    ],
    rows: items.map((c) => ({
      date: c.date,
      member: c.member,
      orderCode: c.orderCode,
      level: `F${c.level}`,
      status: VI.commissionStatus[c.status] ?? c.status,
      ratePct: c.ratePct,
      amount: c.amount,
      shares: c.shares,
      shareType: `Class ${c.shareType}`,
    })),
  })
}

/** Daily commission totals for the performance chart, plus the previous period for comparison. */
export async function getCommissionChart(req, res) {
  const { range } = req.validatedQuery
  const userId = req.user._id
  const end = Date.now()
  let start
  if (range === 'ALL') {
    const first = await WalletTransaction.findOne({ user: userId, type: 'referral_commission' }).sort({ createdAt: 1 }).select('createdAt')
    start = Math.min(first?.createdAt.getTime() ?? end, end - 7 * DAY)
  } else {
    start = end - RANGE_DAYS[range] * DAY
  }
  const periodMs = end - start

  const [daily, previous] = await Promise.all([
    WalletTransaction.aggregate([
      { $match: { user: userId, type: 'referral_commission', createdAt: { $gte: new Date(start) } } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: TIME_ZONE } }, cents: { $sum: '$amountCents' } } },
    ]),
    WalletTransaction.aggregate([
      { $match: { user: userId, type: 'referral_commission', createdAt: { $gte: new Date(start - periodMs), $lt: new Date(start) } } },
      { $group: { _id: null, cents: { $sum: '$amountCents' } } },
    ]),
  ])

  const byDay = Object.fromEntries(daily.map((d) => [d._id, d.cents]))
  const points = []
  for (let t = start; t <= end + DAY / 2; t += DAY) {
    const key = dayKey(new Date(t))
    points.push({ date: key, amount: fromCents(byDay[key] ?? 0) })
  }
  const totalCents = daily.reduce((s, d) => s + d.cents, 0)
  const previousCents = previous[0]?.cents ?? 0

  res.json({
    points,
    total: fromCents(totalCents),
    changePct: previousCents ? ((totalCents - previousCents) / previousCents) * 100 : null,
  })
}

// ---- Commission wallet & withdrawals ----

const toWithdrawalDto = (w) => ({
  id: w.id,
  code: w.code,
  amount: fromCents(w.amountCents), // what was asked for (and left the balance)
  fee: fromCents(w.feeCents ?? 0),
  net: fromCents(netCents(w)), // what is sent to the wallet
  address: w.address,
  status: w.status,
  txHash: w.txHash ?? null,
  rejectionReason: w.rejectionReason ?? null,
  createdAt: w.createdAt,
  processedAt: w.processedAt ?? null,
})

/** Balances (withdrawable / held for referrals' face scans / requested / paid), whether the user may withdraw, the saved wallet and the latest withdrawals. */
export async function getWallet(req, res) {
  const [settings, wallet, recent, adjustments] = await Promise.all([
    getSettings(),
    getWalletSummary(req.user._id),
    Withdrawal.find({ user: req.user._id }).sort({ createdAt: -1 }).limit(5),
    WalletTransaction.find({ user: req.user._id, type: 'admin_adjustment' }).sort({ createdAt: -1 }).limit(5),
  ])
  res.json({
    balance: {
      available: fromCents(wallet.availableCents),
      pending: fromCents(wallet.pendingCents),
      requested: fromCents(wallet.requestedCents),
      withdrawn: fromCents(wallet.withdrawnCents),
      earned: fromCents(wallet.earnedCents),
    },
    address: req.user.withdrawalWallet?.address ?? null,
    // Withdrawals are paused for a while after the wallet changes
    withdrawalsPausedUntil: walletCooldownEnds(req.user),
    // Withdrawing needs the user's own KYC: the 3 identity photos approved by an admin, and the face
    canWithdraw: isKycComplete(req.user),
    photosStatus: idPhotosStatus(req.user),
    faceStatus: req.user.faceVerified ? 'approved' : 'none',
    network: 'BNB Smart Chain (BEP20)',
    token: 'USDT',
    minWithdrawal: settings.withdrawal.minUsdt,
    // Deducted from every withdrawal: the user asks for X and is sent X minus this
    withdrawalFee: fromCents(withdrawalFeeCents(settings)),
    // 'manual': an admin sends the USDT by hand after the request is created ('auto' is planned)
    withdrawalMode: settings.withdrawal.mode,
    withdrawals: recent.map(toWithdrawalDto),
    // Manual changes made by an admin, with the reason, so a balance never moves without an explanation
    adjustments: adjustments.map((a) => ({ id: a.id, amount: fromCents(a.amountCents), reason: a.reason, date: a.createdAt })),
  })
}

/** Saves where withdrawals are paid. Needs a fresh authenticator code, or the password without 2FA. */
export async function setWallet(req, res) {
  await assertSensitiveAuth(req.user._id, req.body)
  const user = await User.findById(req.user._id)
  // Saving the same address again must not restart the waiting period
  if (user.withdrawalWallet?.address?.toLowerCase() === req.body.address.toLowerCase()) return res.json({ address: user.withdrawalWallet.address })
  const now = new Date()
  const previousAddress = user.withdrawalWallet?.address
  // Keep the first address too, so the history starts from what the user originally saved
  if (previousAddress && !user.withdrawalWalletHistory?.length) {
    user.withdrawalWalletHistory = [{ address: previousAddress, changedAt: user.withdrawalWallet.updatedAt ?? user.createdAt }]
  }
  user.withdrawalWalletHistory = [...(user.withdrawalWalletHistory ?? []), { address: req.body.address, previousAddress, changedAt: now, ip: req.ip }]
  user.withdrawalWallet = { address: req.body.address, updatedAt: now }
  await user.save()
  sendWalletChangedEmail(user, user.withdrawalWallet.address, env.withdrawal.walletCooldownHours).catch((err) => console.error('Failed to send wallet email:', err.message))
  res.json({ address: user.withdrawalWallet.address })
}

/** Needs the face approved and a face check from the last 10 minutes (requestWithdrawal). */
export async function createWithdrawal(req, res) {
  const user = await User.findById(req.user._id)
  const withdrawal = await requestWithdrawal(user, toCents(req.body.amount), { faceAt: req.faceAt })
  res.status(201).json({ withdrawal: toWithdrawalDto(withdrawal) })
}

export async function listWithdrawals(req, res) {
  const { page, limit } = req.validatedQuery
  const filter = { user: req.user._id }
  const [items, total] = await Promise.all([
    Withdrawal.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
    Withdrawal.countDocuments(filter),
  ])
  res.json({ data: items.map(toWithdrawalDto), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } })
}
