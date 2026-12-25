import AuditLog from '../models/AuditLog.js'
import Order, { ORDER_STATUS } from '../models/Order.js'
import User from '../models/User.js'
import WalletTransaction from '../models/WalletTransaction.js'
import Withdrawal, { WITHDRAWAL_STATUS, netCents } from '../models/Withdrawal.js'
import { fromCents } from '../utils/money.js'
import { roundShares } from '../utils/shares.js'
import { TIME_ZONE, startOfDay } from '../utils/timezone.js'

const DAY = 24 * 60 * 60 * 1000
const LINE_CAP = 1000 // ledger lines kept per side (money in / money out)
const CLASSES = ['A', 'B']

/** [start, end) of a Vietnamese day given as "YYYY-MM-DD". */
export function dayWindow(day) {
  const start = startOfDay(new Date(`${day}T12:00:00+07:00`))
  return { start, end: new Date(start.getTime() + DAY) }
}

void User // registers the model that populate() uses
const ref = (u) => u && { id: String(u._id ?? u.id), name: u.fullName, code: u.referralCode }

/**
 * Everything an admin needs to tally one day's money against the wallet / Zelle statement:
 * money in (completed orders), money out (paid withdrawals), the shares sold per class with the price(s)
 * they sold at, and a line-by-line ledger.
 */
export async function computeDailyReport(day) {
  const { start, end } = dayWindow(day)
  const range = { $gte: start, $lt: end }
  // An order counts on the day it was completed (older rows without completedAt fall back to createdAt)
  const completedToday = { status: ORDER_STATUS.COMPLETED, $or: [{ completedAt: range }, { completedAt: null, createdAt: range }] }
  const at = { $ifNull: ['$completedAt', '$createdAt'] }
  const hourOf = (field) => ({ $dateToString: { format: '%H', date: field, timezone: TIME_ZONE } })
  const noCash = { $eq: ['$manual.kind', 'convert'] } // admin credited shares without a payment: no money moved
  // A withdrawal sends the requested amount minus its fee: that difference is what really left the wallet
  const sentCents = { $subtract: ['$amountCents', { $ifNull: ['$feeCents', 0] }] }

  const [classPrice, methodRows, inHourly, inLines, paidRows, outHourly, outLines, rejectedWd, pendingWd, commissionRows, adjustRows, priceLogs, createdRows, pendingReview] =
    await Promise.all([
      Order.aggregate([
        { $match: completedToday },
        { $addFields: { at, cash: { $cond: [noCash, false, true] } } },
        {
          $group: {
            _id: { shareType: '$shareType', priceCents: '$priceCents' },
            orders: { $sum: 1 },
            shares: { $sum: '$shares' },
            amountCents: { $sum: { $cond: ['$cash', '$amountCents', 0] } },
            firstAt: { $min: '$at' },
            lastAt: { $max: '$at' },
          },
        },
        { $sort: { firstAt: 1 } },
      ]),
      Order.aggregate([
        { $match: completedToday },
        { $addFields: { channel: { $cond: [noCash, 'convert', { $ifNull: ['$paymentMethod', 'other'] }] } } },
        { $group: { _id: '$channel', orders: { $sum: 1 }, amountCents: { $sum: '$amountCents' } } },
      ]),
      Order.aggregate([
        { $match: completedToday },
        { $match: { 'manual.kind': { $ne: 'convert' } } },
        { $addFields: { at } },
        { $group: { _id: hourOf('$at'), amountCents: { $sum: '$amountCents' } } },
      ]),
      Order.find(completedToday)
        .sort({ completedAt: 1, createdAt: 1 })
        .limit(LINE_CAP + 1)
        .select('orderCode user shareType priceCents shares amountCents paymentMethod txHash zelleReference manual completedAt createdAt')
        .populate('user', 'fullName referralCode')
        .lean(),
      Withdrawal.aggregate([
        { $match: { status: WITHDRAWAL_STATUS.PAID, processedAt: range } },
        { $group: { _id: null, n: { $sum: 1 }, amountCents: { $sum: sentCents }, feeCents: { $sum: { $ifNull: ['$feeCents', 0] } } } },
      ]),
      Withdrawal.aggregate([
        { $match: { status: WITHDRAWAL_STATUS.PAID, processedAt: range } },
        { $group: { _id: hourOf('$processedAt'), amountCents: { $sum: sentCents } } },
      ]),
      Withdrawal.find({ status: WITHDRAWAL_STATUS.PAID, processedAt: range })
        .sort({ processedAt: 1 })
        .limit(LINE_CAP + 1)
        .select('code user amountCents feeCents address txHash processedAt')
        .populate('user', 'fullName referralCode')
        .lean(),
      Withdrawal.countDocuments({ status: WITHDRAWAL_STATUS.REJECTED, processedAt: range }),
      Withdrawal.aggregate([
        { $match: { status: WITHDRAWAL_STATUS.PENDING } },
        { $group: { _id: null, n: { $sum: 1 }, amountCents: { $sum: '$amountCents' } } },
      ]),
      WalletTransaction.aggregate([
        { $match: { type: 'referral_commission', createdAt: range } },
        { $group: { _id: '$status', n: { $sum: 1 }, amountCents: { $sum: '$amountCents' } } },
      ]),
      WalletTransaction.aggregate([
        { $match: { type: 'admin_adjustment', createdAt: range } },
        { $group: { _id: { $cond: [{ $gte: ['$amountCents', 0] }, 'credit', 'debit'] }, n: { $sum: 1 }, amountCents: { $sum: '$amountCents' } } },
      ]),
      AuditLog.find({ action: 'settings.update', result: 'success', createdAt: range, 'changes.field': /^Class [AB] price/ })
        .sort({ createdAt: 1 })
        .select('createdAt actorName changes')
        .lean(),
      Order.aggregate([{ $match: { createdAt: range } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
      Order.countDocuments({ status: ORDER_STATUS.PENDING_REVIEW }),
    ])

  // ---- Shares per class, with the price(s) they sold at in the order the prices appeared
  const classes = Object.fromEntries(
    CLASSES.map((t) => {
      const tiers = classPrice
        .filter((r) => r._id.shareType === t)
        .map((r) => ({
          price: fromCents(r._id.priceCents),
          orders: r.orders,
          shares: roundShares(r.shares),
          amount: fromCents(r.amountCents),
          firstAt: r.firstAt,
          lastAt: r.lastAt,
        }))
      const changes = priceLogs.flatMap((l) =>
        l.changes.filter((c) => c.field.startsWith(`Class ${t} price`)).map((c) => ({ at: l.createdAt, from: c.from, to: c.to, by: l.actorName })),
      )
      return [
        t,
        {
          orders: tiers.reduce((s, x) => s + x.orders, 0),
          shares: roundShares(tiers.reduce((s, x) => s + x.shares, 0)),
          amount: tiers.reduce((s, x) => s + x.amount, 0),
          tiers,
          // Price updates made that day (from the audit trail), so "since what time" is on record
          changes,
        },
      ]
    }),
  )

  // ---- Money in / out
  const channel = (k) => methodRows.find((r) => r._id === k)
  const inRow = (k) => ({ orders: channel(k)?.orders ?? 0, amount: fromCents(channel(k)?.amountCents ?? 0) })
  const moneyIn = { bep20: inRow('bep20'), zelle: inRow('zelle'), other: inRow('other') }
  const cashIn = moneyIn.bep20.amount + moneyIn.zelle.amount + moneyIn.other.amount
  const converted = inRow('convert')
  const paid = { count: paidRows[0]?.n ?? 0, amount: fromCents(paidRows[0]?.amountCents ?? 0), fees: fromCents(paidRows[0]?.feeCents ?? 0) }

  const hours = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0'))
  const byHour = (rows) => Object.fromEntries(rows.map((r) => [r._id, fromCents(r.amountCents)]))
  const hin = byHour(inHourly)
  const hout = byHour(outHourly)
  const hourly = hours.map((h) => ({ hour: h, in: hin[h] ?? 0, out: hout[h] ?? 0 }))

  // ---- Ledger
  const methodOf = (o) => (o.manual?.kind === 'convert' ? 'convert' : (o.paymentMethod ?? 'other'))
  const lines = [
    ...inLines.slice(0, LINE_CAP).map((o) => ({
      type: 'in',
      at: o.completedAt ?? o.createdAt,
      ref: o.orderCode,
      method: methodOf(o),
      party: ref(o.user),
      detail: o.txHash ?? o.zelleReference ?? o.manual?.reference ?? null,
      amount: methodOf(o) === 'convert' ? 0 : fromCents(o.amountCents),
      shareType: o.shareType,
      shares: o.shares,
      price: fromCents(o.priceCents),
    })),
    ...outLines.slice(0, LINE_CAP).map((w) => ({
      type: 'out',
      at: w.processedAt,
      ref: w.code,
      method: 'bep20',
      party: ref(w.user),
      detail: w.txHash ?? null,
      address: w.address,
      amount: fromCents(netCents(w)), // sent to the wallet
      fee: fromCents(w.feeCents ?? 0), // kept from the requested amount
    })),
  ].sort((a, b) => new Date(a.at) - new Date(b.at))

  const com = Object.fromEntries(commissionRows.map((r) => [r._id, { count: r.n, amount: fromCents(r.amountCents) }]))
  const adj = Object.fromEntries(adjustRows.map((r) => [r._id, { count: r.n, amount: fromCents(r.amountCents) }]))
  const created = Object.fromEntries(createdRows.map((r) => [r._id, r.n]))

  return {
    date: day,
    window: { from: start, to: end },
    summary: {
      in: { ...moneyIn, total: cashIn, orders: moneyIn.bep20.orders + moneyIn.zelle.orders + moneyIn.other.orders },
      converted,
      out: { withdrawals: paid, total: paid.amount },
      net: cashIn - paid.amount,
    },
    classes,
    hourly,
    // Not cash: what the day added to what the platform owes its referrers, and manual balance changes
    commissions: { pending: com.pending ?? { count: 0, amount: 0 }, available: com.available ?? { count: 0, amount: 0 } },
    adjustments: { credit: adj.credit ?? { count: 0, amount: 0 }, debit: adj.debit ?? { count: 0, amount: 0 } },
    open: {
      // Orders started that day that did not end up paid, and what is still waiting on an admin right now
      createdToday: Object.fromEntries(Object.values(ORDER_STATUS).map((s) => [s, created[s] ?? 0])),
      pendingReviewNow: pendingReview,
      withdrawalsPendingNow: { count: pendingWd[0]?.n ?? 0, amount: fromCents(pendingWd[0]?.amountCents ?? 0) },
      withdrawalsRejected: rejectedWd,
    },
    ledger: lines,
    truncated: inLines.length > LINE_CAP || outLines.length > LINE_CAP,
  }
}
